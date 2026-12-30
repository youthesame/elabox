import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { App } from "../src/app.ts";
import { StateStore } from "../src/store.ts";
import { PNG, settle, setup, tempWorkspace } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function start(files: Record<string, string | Uint8Array>) {
  const env = await setup(files);
  cleanups.push(async () => {
    env.app.close();
    await env.fake.stop();
  });
  return env;
}
const open = (app: App, path: string) => app.call("notes.open", { path });
const save = async (app: App, path: string, text: string) => {
  const r = await app.call("notes.save", { path, text, openSha256: (await open(app, path)).sha256 });
  expect(r.ok).toBe(true);
};
const list = (app: App, path: string) => app.call("history.list", { path });
/** Kind and text of every version kept here, newest first. */
const kept = async (app: App, path: string) =>
  Promise.all(
    (await list(app, path))
      .filter((v) => v.kind !== "elabftw")
      .map(async (v) => [v.kind, Object.values(await app.call("history.get", { path, ...v }))[0]]),
  );
const publish = async (app: App, path: string) => {
  const r = await app.call("publish.review", { path });
  expect(r.blockers).toEqual([]);
  await app.call("publish.approve", { reviewId: r.reviewId, approvalId: randomUUID() });
  await settle(app, path);
};

describe("which versions are kept", () => {
  const MIN = 60_000;
  const store = () => {
    const state = new StateStore(tempWorkspace());
    cleanups.push(() => state.close());
    const note = state.noteKey("a.md", null, () => false);
    const texts = () => state.versions(note).map((v) => [v.kind, state.versionText(note, v.id)]);
    return { state, note, texts };
  };

  test("one writer's saves within 10 minutes are one version, however long the writing goes on", () => {
    const { state, note, texts } = store();
    state.keepVersion(note, "external", "0", 0);
    state.keepVersion(note, "local", "1", MIN);
    for (let m = 2; m <= 25; m++) state.keepVersion(note, "local", String(m), m * MIN);
    expect(texts()).toEqual([
      ["local", "25"],
      ["local", "20"],
      ["local", "10"],
      ["external", "0"],
    ]);
    state.keepVersion(note, "external", "x", 25 * MIN);
    state.keepVersion(note, "local", "y", 25 * MIN);
    expect(texts().slice(0, 3)).toEqual([
      ["local", "y"],
      ["external", "x"],
      ["local", "25"],
    ]);
  });

  test("the same text is not kept twice, except as the one that was published", () => {
    const { state, note, texts } = store();
    state.keepVersion(note, "local", "a", 0);
    state.keepVersion(note, "external", "a", MIN);
    state.keepVersion(note, "local", "a", 60 * MIN);
    state.keepVersion(note, "published", "a", 60 * MIN);
    expect(texts()).toEqual([
      ["published", "a"],
      ["local", "a"],
    ]);
  });

  test("a sealed version is not written over, and the oldest go when there are too many", () => {
    const { state, note, texts } = store();
    state.keepVersion(note, "local", "before", 60 * MIN);
    state.sealVersion(note);
    state.keepVersion(note, "local", "after", 61 * MIN);
    expect(texts().map(([, t]) => t)).toEqual(["after", "before"]);
    for (let n = 0; n < 150; n++) state.keepVersion(note, n % 2 ? "local" : "external", String(n), n);
    expect(texts()).toHaveLength(100);
    expect(texts()[0]).toEqual(["local", "149"]);
  });
});

describe("the history of a note", () => {
  test("begins with what the note was when it was first opened, and goes on with every writer", async () => {
    const { app, root } = await start({ "a.md": "---\ntags: [Pd]\n---\nfirst\n" });
    await open(app, "a.md");
    await save(app, "a.md", "second\n");
    writeFileSync(join(root, "a.md"), "by another program\n");
    const watching = app.watch();
    cleanups.push(() => watching.close());
    await save(app, "a.md", "third\n");
    expect(await kept(app, "a.md")).toEqual([
      ["local", "third\n"],
      ["external", "by another program\n"],
      ["local", "second\n"],
      ["external", "---\ntags: [Pd]\n---\nfirst\n"],
    ]);
  });

  test("records an outside change of a note nobody has open, but not its own saves", async () => {
    const { app, root } = await start({ "a.md": "first\n" });
    await open(app, "a.md");
    const watching = app.watch();
    cleanups.push(() => watching.close());
    const versions = () => app.state.versions(app.state.noteKey("a.md", null, () => false));
    for (let n = 0; n < 10; n++) await save(app, "a.md", `mine ${n}\n`);
    writeFileSync(join(root, "a.md"), "outside\n");
    await vi.waitFor(() => expect(versions()[0]!.kind).toBe("external"), { timeout: 10_000 });
    expect(versions().map((v) => v.kind)).toEqual(["external", "local", "external"]);
  });

  test("is written without a binding, and looking at notes makes none", async () => {
    const { app } = await start({ "a.md": "x\n", "b.md": "---\nid: 9\n---\ny\n" });
    for (const p of ["a.md", "b.md"]) expect(await list(app, p)).toHaveLength(1);
    expect(app.binding("a.md")).toBeNull();
    expect(app.binding("b.md")).toBeNull();
  });

  test("a deleted draft leaves nothing to the next note of its name", async () => {
    const { app, root } = await start({});
    const { path } = await app.call("notes.create", { title: "", entityType: "experiments" });
    await save(app, path, "secret\n");
    await app.call("notes.delete", { path, openSha256: (await open(app, path)).sha256 });
    expect((await app.call("notes.create", { path, title: "", entityType: "experiments" })).path).toBe(path);
    expect(await kept(app, path)).toEqual([["local", ""]]);

    await save(app, path, "secret\n");
    rmSync(join(root, path)); // in the file manager
    await app.call("notes.create", { path, title: "", entityType: "experiments" });
    expect(await kept(app, path)).toEqual([["local", ""]]);
  });

  test("goes on when the draft is published and when its file is moved; a copied file starts its own", async () => {
    const { app, root } = await start({ "a.md": "draft\n" });
    await open(app, "a.md");
    await publish(app, "a.md");
    const id = app.binding("a.md")!.entityId!;
    await save(app, "a.md", `---\nid: ${id}\n---\nlater\n`);
    const before = await kept(app, "a.md");
    expect(before).toEqual([
      ["local", `---\nid: ${id}\n---\nlater\n`],
      ["published", "draft\n"],
      ["external", "draft\n"],
    ]);
    renameSync(join(root, "a.md"), join(root, "b.md"));
    expect(await kept(app, "b.md")).toEqual(before);
    writeFileSync(join(root, "c.md"), readFileSync(join(root, "b.md")));
    expect(await kept(app, "c.md")).toEqual([["external", `---\nid: ${id}\n---\nlater\n`]]);
    expect(await kept(app, "b.md")).toEqual(before);
  });

  test("lists the revisions of eLabFTW in between, read-only and with its own images; offline only what is here", async () => {
    const { app, fake } = await start({ "a.md": "![f](f.png)\n", "f.png": PNG });
    await open(app, "a.md");
    await publish(app, "a.md");
    const at = (await list(app, "a.md")).find((v) => v.kind === "elabftw")!;
    expect(at).toMatchObject({ by: "Owner Contract", at: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/) });
    const got = await app.call("history.get", { path: "a.md", kind: "elabftw", id: at.id });
    expect(got).toEqual({ html: expect.stringMatching(/src="\/remote-upload\/experiments\/\d+\/\d+"/) });
    expect(fake.requests.filter((r) => r.path.includes("/revisions")).every((r) => r.method === "GET")).toBe(true);
    const all = await list(app, "a.md");
    expect(all.map((v) => v.at)).toEqual(all.map((v) => v.at).toSorted((a, b) => b.localeCompare(a)));

    await fake.stop();
    await app.call("remote.view", { entityType: "experiments", id: 1, refresh: true }).catch(() => {});
    expect((await list(app, "a.md")).map((v) => v.kind)).toEqual(["published", "external"]);
  });

  test("a version belongs to its note, and is asked for only by paths that are notes", async () => {
    const { app } = await start({ "a.md": "a\n", "b.md": "b\n" });
    const [v] = await list(app, "a.md");
    await expect(app.call("history.get", { path: "b.md", kind: "local", id: v!.id })).rejects.toThrow("not kept");
    await expect(app.socketCall("history.list" as never, { path: "a.md" } as never)).rejects.toThrow("not allowed");
  });

  test("sealing keeps the text as it is now, whatever is saved next", async () => {
    const { app } = await start({ "a.md": "0\n" });
    await save(app, "a.md", "before\n");
    await app.call("history.seal", { path: "a.md" });
    await save(app, "a.md", "restored\n");
    expect((await kept(app, "a.md")).map(([, t]) => t)).toEqual(["restored\n", "before\n", "0\n"]);
  });

  test("first publication attaches history to the entity immediately, and draft rename/delete never mixes unrelated histories", async () => {
    const { app, root } = await start({ "draft.md": "v1\n", "move.md": "m1\n" });
    await open(app, "draft.md");
    await save(app, "draft.md", "v2\n");
    await publish(app, "draft.md");
    const entityId = app.binding("draft.md")!.entityId!;
    // Remove without ever reopening after publish, then check out under a different path: full pre-publish history follows
    rmSync(join(root, "draft.md"));
    const checked = await app.call("notes.checkout", { entityType: "experiments", id: entityId, path: "checked.md" });
    expect(checked.path).toBe("checked.md");
    expect((await kept(app, "checked.md")).length).toBeGreaterThanOrEqual(3);

    // Draft rename preserves history on the moved file while a new file at the old name starts fresh
    await open(app, "move.md");
    await save(app, "move.md", "m2\n");
    renameSync(join(root, "move.md"), join(root, "moved.md"));
    expect(await kept(app, "moved.md")).toEqual([
      ["local", "m2\n"],
      ["external", "m1\n"],
    ]);
    writeFileSync(join(root, "move.md"), "unrelated\n");
    expect(await kept(app, "move.md")).toEqual([["external", "unrelated\n"]]);
  });
});
