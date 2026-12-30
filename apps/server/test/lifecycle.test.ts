import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import { parseFrontmatter } from "@elabox/notemd";
import type { App } from "../src/app.ts";
import { PNG, settle, setup } from "./helpers.ts";

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

async function start(files: Record<string, string | Uint8Array>) {
  const env = await setup(files);
  cleanup = async () => {
    env.app.close();
    await env.fake.stop();
  };
  const writes = () => env.fake.requests.filter((r) => r.method !== "GET").length;
  return { ...env, writes };
}
const approve = async (app: App, path: string) => {
  const r = await app.call("publish.review", { path });
  expect(r.blockers).toEqual([]);
  await app.call("publish.approve", { reviewId: r.reviewId, approvalId: randomUUID() });
};
const publish = async (app: App, path: string) => {
  await approve(app, path);
  await settle(app, path);
};
const open = (app: App, path: string) => app.call("notes.open", { path });
const remove = async (app: App, path: string) =>
  app.call("notes.delete", { path, openSha256: (await open(app, path)).sha256 });
const summary = async (app: App, path: string) => (await app.call("notes.list", {})).find((n) => n.path === path);

describe("notes.duplicate", () => {
  test("makes an unbound draft beside a published note, with its text and files but not its id", async () => {
    const { app, root, writes } = await start({
      "exp/a.md":
        "---\ntitle: 合成\ntags: [Pd]\nlinks: [items/3]\nread: owner\nwrite: owner\n---\n![f](assets/f.png)\n",
      "exp/assets/f.png": PNG,
    });
    await publish(app, "exp/a.md");
    const id = (await summary(app, "exp/a.md"))!.entityId;
    const [before, source] = [writes(), readFileSync(join(root, "exp/a.md"), "utf8")];

    const copy = await app.call("notes.duplicate", { path: "exp/a.md" });
    expect(copy.path).toMatch(/^exp\/.*合成.*\.md$/);
    expect(copy.meta).toEqual({
      title: "合成 のコピー",
      tags: ["Pd"],
      links: ["items/3"],
      read: "owner",
      write: "owner",
    });
    expect(copy.text).toContain("![f](assets/f.png)");
    expect(copy.assets).toEqual([expect.objectContaining({ size: PNG.length })]);
    expect(copy.summary).toMatchObject({ status: "unpublished", entityId: null, entityType: "experiments" });
    expect((await app.call("notes.duplicate", { path: "exp/a.md" })).path).not.toBe(copy.path);

    expect(readFileSync(join(root, "exp/a.md"), "utf8")).toBe(source);
    expect(await summary(app, "exp/a.md")).toMatchObject({ entityId: id, status: "published" });
    expect(writes()).toBe(before);
  });

  test("a resource stays one, and a private note does not become a team-wide one", async () => {
    const { app } = await start({
      "r.md":
        "---\nentity: items\ntitle: R\npermissions: {canread: {base: 10, users: [2]}, canwrite: {base: 10}}\n---\nx\n",
    });
    const copy = await app.call("notes.duplicate", { path: "r.md" });
    expect(copy.meta).toMatchObject({ entity: "items", read: "owner", write: "owner" });
    expect(parseFrontmatter(copy.text).raw.permissions).toBeUndefined();
    expect(copy.summary.entityType).toBe("items");
  });

  test("rejects malformed permissions instead of dropping them and widening visibility", async () => {
    const { app } = await start({
      "bad.md": "---\ntitle: Secret\npermissions: {canread: {base: 10}}\n---\nx\n",
    });
    await expect(app.call("notes.duplicate", { path: "bad.md" })).rejects.toThrow(/permissions must declare both/);
  });
});

describe("notes.delete", () => {
  test("removes a draft with its Steps and its search row, and leaves its files", async () => {
    const { app, root, writes } = await start({ "a.md": "zirconocene ![f](assets/f.png)\n", "assets/f.png": PNG });
    await app.call("steps.addLocal", { path: "a.md", body: "weigh" });
    expect(await app.call("search", { q: "zirconocene" })).toHaveLength(1);
    expect(await remove(app, "a.md")).toEqual({ ok: true });
    expect(existsSync(join(root, "a.md"))).toBe(false);
    expect(existsSync(join(root, "assets/f.png"))).toBe(true);
    expect(await app.call("notes.list", {})).toEqual([]);
    expect(await app.call("search", { q: "zirconocene" })).toEqual([]);
    expect(app.binding("a.md")).toBeNull();
    // a new note of the same name starts from nothing
    writeFileSync(join(root, "a.md"), "new\n");
    expect(await app.call("steps.list", { path: "a.md" })).toEqual([]);
    expect(writes()).toBe(0);
  });

  test("refuses a published note, one being sent, one that names an entry, and one changed meanwhile", async () => {
    const { app, root } = await start({
      "pub.md": "x\n",
      "busy.md": "x\n",
      "id.md": "---\nid: 9\n---\nx\n",
      "moved.md": "x\n",
    });
    await publish(app, "pub.md");
    await expect(remove(app, "pub.md")).rejects.toThrow(/never sent/);
    await approve(app, "busy.md");
    await expect(remove(app, "busy.md")).rejects.toThrow(/never sent/);
    await settle(app, "busy.md");
    await expect(remove(app, "id.md")).rejects.toThrow(/never sent/);
    const { sha256 } = await open(app, "moved.md");
    writeFileSync(join(root, "moved.md"), "edited\n");
    await expect(app.call("notes.delete", { path: "moved.md", openSha256: sha256 })).rejects.toThrow(/changed/);
    for (const f of ["pub.md", "busy.md", "id.md", "moved.md"]) expect(existsSync(join(root, f)), f).toBe(true);
  });

  test("the local socket cannot delete or duplicate", async () => {
    const { app, root } = await start({ "a.md": "x\n" });
    const { sha256 } = await open(app, "a.md");
    await expect(app.socketCall("notes.delete", { path: "a.md", openSha256: sha256 })).rejects.toThrow(/not allowed/);
    await expect(app.socketCall("notes.duplicate", { path: "a.md" })).rejects.toThrow(/not allowed/);
    expect(existsSync(join(root, "a.md"))).toBe(true);
  });

  test("refuses deleting a note published under another account or team scope", async () => {
    const { app, root } = await start({ "shared.md": "x\n" });
    app.state.createBinding("shared.md", "https://other.elab.example", "9@2", "experiments", 42);
    await expect(remove(app, "shared.md")).rejects.toThrow(/never sent/);
    expect(existsSync(join(root, "shared.md"))).toBe(true);
  });
});

describe("steps.removeLocal", () => {
  test("drops one local draft Step, over the socket too, and makes an older review stale", async () => {
    const { app, writes } = await start({ "a.md": "x\n" });
    for (const body of ["one", "two", "three"]) await app.call("steps.addLocal", { path: "a.md", body });
    const review = await app.call("publish.review", { path: "a.md" });
    const at = async (body: string) =>
      (await app.call("steps.list", { path: "a.md" })).find((s) => s.body === body)!.localIndex!;
    const left = await app.socketCall("steps.removeLocal", { path: "a.md", localIndex: await at("two") });
    expect(left.map((s) => s.body)).toEqual(["one", "three"]);
    await expect(
      app.call("publish.approve", { reviewId: review.reviewId, approvalId: randomUUID() }),
    ).rejects.toThrow();
    await app.call("steps.removeLocal", { path: "a.md", localIndex: await at("one") });
    await app.call("steps.addLocal", { path: "a.md", body: "four" });
    expect((await app.call("steps.list", { path: "a.md" })).map((s) => s.body)).toEqual(["three", "four"]);
    await expect(app.call("steps.removeLocal", { path: "a.md", localIndex: 99 })).rejects.toThrow(/no local draft/);
    expect(writes()).toBe(0);
  });

  test("never touches a Step that is in eLabFTW or on its way there", async () => {
    const { app, writes } = await start({ "a.md": "x\n" });
    await app.call("steps.addLocal", { path: "a.md", body: "weigh" });
    const [step] = await app.call("steps.list", { path: "a.md" });
    await approve(app, "a.md");
    const gone = () => app.call("steps.removeLocal", { path: "a.md", localIndex: step!.localIndex! });
    await expect(gone()).rejects.toThrow(/already being sent/);
    await settle(app, "a.md");
    const before = writes();
    await expect(gone()).rejects.toThrow(/no local draft/);
    expect(writes()).toBe(before);
    expect(await app.call("steps.list", { path: "a.md" })).toEqual([
      expect.objectContaining({ body: "weigh", id: expect.any(Number) }),
    ]);
  });

  test("does not reuse a deleted tail ordinal and rejects a stale step body", async () => {
    const { app } = await start({ "a.md": "x\n" });
    for (const body of ["one", "two", "weigh sample"]) await app.call("steps.addLocal", { path: "a.md", body });
    const stale = (await app.call("steps.list", { path: "a.md" })).find((s) => s.body === "weigh sample")!;
    await app.call("steps.removeLocal", { path: "a.md", localIndex: stale.localIndex! });
    await app.call("steps.addLocal", { path: "a.md", body: "dispose solvent" });
    const replacement = (await app.call("steps.list", { path: "a.md" })).find((s) => s.body === "dispose solvent")!;
    expect(replacement.localIndex).not.toBe(stale.localIndex);
    await expect(
      app.call("steps.removeLocal", { path: "a.md", localIndex: stale.localIndex!, body: "weigh sample" }),
    ).rejects.toThrow(/no local draft/);
    await expect(
      app.call("steps.removeLocal", { path: "a.md", localIndex: replacement.localIndex!, body: "weigh sample" }),
    ).rejects.toThrow(/changed meanwhile/);
    expect((await app.call("steps.list", { path: "a.md" })).map((s) => s.body)).toEqual([
      "one",
      "two",
      "dispose solvent",
    ]);
  });
});

describe("kind and links of a note", () => {
  test("a draft turns into a resource and back; a published note keeps its kind", async () => {
    const { app, fake } = await start({ "a.md": "x\n" });
    const set = async (entity: "experiments" | "items") =>
      app.call("notes.setMeta", { path: "a.md", meta: { entity }, openSha256: (await open(app, "a.md")).sha256 });
    await app.call("steps.addLocal", { path: "a.md", body: "keep me" });
    expect(await set("items")).toMatchObject({ ok: true });
    expect((await summary(app, "a.md"))!.entityType).toBe("items");
    expect(await set("experiments")).toMatchObject({ ok: true });
    expect((await open(app, "a.md")).text).not.toContain("entity");
    expect((await summary(app, "a.md"))!.entityType).toBe("experiments");
    await set("items");
    expect((await app.call("steps.list", { path: "a.md" })).map((s) => s.body)).toEqual(["keep me"]);
    await publish(app, "a.md");
    expect([fake.entities.items.size, fake.entities.experiments.size]).toEqual([1, 0]);
    await expect(set("experiments")).rejects.toThrow(/only a draft/);
  });

  test("notes.list names what a note links to in its frontmatter and its text, once each", async () => {
    const { app } = await start({
      "a.md": "---\nlinks: [items/3, experiments/4]\n---\n[r](items/3) [e](experiments/5) [w](https://x.org)\n",
    });
    expect((await summary(app, "a.md"))!.refs.toSorted()).toEqual(["experiments/4", "experiments/5", "items/3"]);
  });
});
