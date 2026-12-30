import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { EntityType } from "@elabox/protocol";
import { sha256 } from "../src/util.ts";
import { jobOf, OWNER_KEY, PNG, settle, setup } from "./helpers.ts";

const PEER_KEY = "elabox-contract-peer-key";
let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

async function start(files: Record<string, string | Uint8Array> = {}) {
  const env = await setup(files);
  cleanup = async () => {
    env.app.close();
    await env.fake.stop();
  };
  const web = async (method: string, path: string, body?: object | FormData, key = OWNER_KEY) => {
    const form = body instanceof FormData;
    const res = await fetch(`${env.fake.url}/api/v2/${path}`, {
      method,
      headers: { Authorization: key, ...(!form && { "content-type": "application/json" }) },
      body: body && (form ? body : JSON.stringify(body)),
    });
    expect(res.ok, `${method} ${path}`).toBe(true);
    return Number(res.headers.get("location")?.split("/").pop());
  };
  /** An entry written on the Web: a figure in the body and a file that is only attached. */
  const entry = async (type: EntityType = "experiments", key = OWNER_KEY) => {
    const id = await web("POST", type, {}, key);
    const upload = async (name: string, bytes: Uint8Array | string) => {
      const form = new FormData();
      form.set("file", new File([bytes as Uint8Array<ArrayBuffer>], name));
      const up = await web("POST", `${type}/${id}/uploads`, form, key);
      return env.fake.uploads.find((u) => u.id === up)!.long_name;
    };
    const png = await upload("図 1.png", PNG);
    await upload("raw.zip", "zip bytes");
    const src = `app/download.php?f=${encodeURIComponent(png)}&amp;name=x.png&amp;storage=1`;
    await web(
      "PATCH",
      `${type}/${id}`,
      {
        title: "Pd/C: 水素添加",
        date: "2026-12-20",
        category: 1,
        body: `<h2>結果</h2><p><strong>「収率」</strong>は 88%</p><figure><img src="${src}" width="60%"><figcaption>図 1</figcaption></figure>`,
      },
      key,
    );
    return id;
  };
  const writes = () => env.fake.requests.filter((r) => r.method !== "GET").length;
  const save = async (path: string, edit: (text: string) => string) => {
    const o = await env.app.call("notes.open", { path });
    const text = edit(o.text);
    expect(await env.app.call("notes.save", { path, text, openSha256: o.sha256 })).toMatchObject({ ok: true });
    return text;
  };
  const publish = async (path: string) => {
    const r = await env.app.call("publish.review", { path });
    expect(r.blockers).toEqual([]);
    await env.app.call("publish.approve", { reviewId: r.reviewId, approvalId: randomUUID() });
    await settle(env.app, path);
    return r;
  };
  return { ...env, web, entry, writes, save, publish };
}

describe("notes.checkout", () => {
  test("a Web entry opens clean as a Markdown note, and an edit publishes back to the same entry", async () => {
    const { app, fake, root, entry, writes, save, publish } = await start();
    const id = await entry();
    const before = writes();
    const note = await app.call("notes.checkout", { entityType: "experiments", id });
    expect(note.path).toBe("2026-12-20_Pd_C_水素添加.md");
    expect(note.meta).toEqual({
      id,
      title: "Pd/C: 水素添加",
      date: "2026-12-20",
      category: "Synthesis",
      read: "team",
      write: "owner+admin",
    });
    expect(note.text).toContain("## 結果\n\n<strong>「収率」</strong>は 88%\n");
    expect(note.text).toContain('<figure><img src="2026-12-20_Pd_C_水素添加.assets/図 1.png" width="60%">');
    expect(note.summary).toMatchObject({ status: "published", entityId: id, entityType: "experiments" });
    expect(readFileSync(join(root, "2026-12-20_Pd_C_水素添加.assets/図 1.png"))).toEqual(Buffer.from(PNG));
    expect(writes()).toBe(before);

    // the file that only hangs on the entry stays there, listed but not downloaded into the workspace
    const files = await app.call("attachments.list", { path: note.path });
    expect(files.remote.map((u) => u.real_name)).toEqual(["図 1.png", "raw.zip"]);
    // asking again opens the same note
    expect((await app.call("notes.checkout", { entityType: "experiments", id })).path).toBe(note.path);

    await save(note.path, (t) => t.replace("88%", "91%"));
    const r = await publish(note.path);
    expect(r.dest).toEqual({ entityType: "experiments", entityId: id });
    expect(r.attachments.map((a) => a.action)).toEqual(["reuse"]);
    expect(fake.entities.experiments.size).toBe(1);
    expect(fake.entities.experiments.get(id)!.body).toContain("91%");
    expect(fake.uploads).toHaveLength(2);
  });

  test("an item keeps its type; a colleague's read-only entry is refused, one shared for writing is not", async () => {
    const { app, fake, entry } = await start();
    const item = await app.call("notes.checkout", { entityType: "items", id: await entry("items") });
    expect(item.meta.entity).toBe("items");
    expect(item.summary).toMatchObject({ entityType: "items", status: "published" });
    const peer = await entry("experiments", PEER_KEY);
    await app.call("remote.refresh", { entityType: "experiments" });
    const row = async () => (await app.call("remote.list", { entityType: "experiments" }))[0]!;
    expect(await row()).toMatchObject({ id: peer, userid: 2, canWrite: false, categoryTitle: "Synthesis", tags: [] });
    await expect(app.call("notes.checkout", { entityType: "experiments", id: peer })).rejects.toThrow(/read-only/);
    fake.entities.experiments.get(peer)!.canwrite = '{"teams": [], "users": [1], "teamgroups": []}';
    await app.call("remote.refresh", { entityType: "experiments" });
    expect((await row()).canWrite).toBe(true);
    expect((await app.call("notes.checkout", { entityType: "experiments", id: peer })).summary.entityId).toBe(peer);
  });
});

describe("notes.pull", () => {
  test("takes the Web version as text and base, keeping unknown frontmatter and unchanged files", async () => {
    const { app, root, web, entry, save, publish } = await start();
    const id = await entry();
    const { path } = await app.call("notes.checkout", { entityType: "experiments", id });
    await save(path, (t) => t.replace("---\n", "---\nx-keep: 1\n").replace("88%", "90%"));
    const body = (await app.call("remote.view", { entityType: "experiments", id })).entity.body!;
    await web("PATCH", `experiments/${id}`, { title: "Web title", body: body.replace("88%", "93%") });

    const blocked = await app.call("publish.review", { path });
    expect(blocked.remoteChanged).toBe(true);
    expect(blocked.blockers).toHaveLength(1);

    const { sha256: openSha256 } = await app.call("notes.open", { path });
    const pulled = await app.call("notes.pull", { path, openSha256 });
    expect(pulled.meta).toMatchObject({ id, title: "Web title" });
    expect(pulled.text).toContain("x-keep: 1");
    expect(pulled.text).toContain("93%");
    expect(pulled.summary.status).toBe("published");
    expect(readdirSync(root, { recursive: true }).filter((f) => String(f).endsWith(".png"))).toHaveLength(1);

    await save(path, (t) => t.replace("93%", "94%"));
    expect((await publish(path)).dest.entityId).toBe(id);
    expect(readFileSync(join(root, path), "utf8")).toContain("94%");
  });

  test("adopting the Web version as the base publishes the local text over it", async () => {
    const { app, fake, web, entry, save, publish } = await start();
    const id = await entry();
    const { path } = await app.call("notes.checkout", { entityType: "experiments", id });
    await save(path, (t) => t.replace("88%", "90%"));
    await web("PATCH", `experiments/${id}`, { body: "<p>web</p>" });
    expect((await app.call("publish.review", { path })).remoteChanged).toBe(true);
    await app.call("publish.resolve", { path, action: "adoptRemote", approvalId: jobOf(app, path) });
    const r = await publish(path);
    expect(r.remoteChanged).toBe(false);
    expect(fake.entities.experiments.get(id)!.body).toContain("90%");
  });
});

describe("frontmatter `id`", () => {
  test("a moved note keeps its entry; reading it never writes the binding", async () => {
    const { app, fake, root, entry, save, publish } = await start();
    const id = await entry();
    const { path } = await app.call("notes.checkout", { entityType: "experiments", id });
    const b = app.binding(path)!;
    mkdirSync(join(root, "moved"));
    renameSync(join(root, path), join(root, "moved/a.md"));
    renameSync(join(root, path.replace(".md", ".assets")), join(root, "moved", path.replace(".md", ".assets")));

    const list = await app.call("notes.list", {});
    expect(list).toMatchObject([{ path: "moved/a.md", entityId: id }]);
    await app.call("notes.open", { path: "moved/a.md" });
    await app.call("steps.list", { path: "moved/a.md" });
    await app.call("comments.list", { path: "moved/a.md" });
    expect((await app.call("attachments.list", { path: "moved/a.md" })).remote).toHaveLength(2);
    expect((await app.call("publish.status", { path: "moved/a.md" })).entityId).toBe(id);
    expect(app.binding("moved/a.md")).toBeNull();
    expect(app.state.bindingById(b.id).notePath).toBe(path);

    await save("moved/a.md", (t) => t.replace("88%", "89%"));
    expect(app.binding("moved/a.md")!.id).toBe(b.id);
    await publish("moved/a.md");
    expect(fake.entities.experiments.size).toBe(1);
    expect(fake.entities.experiments.get(id)!.body).toContain("89%");
  });

  test("a note naming an entry this workspace never saw is reviewed against it, never published as a new one", async () => {
    const { app, fake, root, entry } = await start();
    const id = await entry();
    writeFileSync(join(root, "from-elsewhere.md"), `---\nid: ${id}\ntitle: Mine\n---\n\nlocal\n`);
    expect(await app.call("notes.list", {})).toMatchObject([{ entityId: id, status: "modified" }]);
    expect(app.state.bindings(app.cfg.baseUrl, app.scope)).toEqual([]);
    const r = await app.call("publish.review", { path: "from-elsewhere.md" });
    expect(r).toMatchObject({ dest: { entityId: id }, remoteChanged: true });
    await expect(app.call("publish.approve", { reviewId: r.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      /cannot publish/,
    );
    expect(fake.entities.experiments.size).toBe(1);

    // a second file claiming the same entry cannot publish over the first
    writeFileSync(join(root, "copy.md"), `---\nid: ${id}\n---\n\ncopy\n`);
    await expect(app.call("publish.review", { path: "copy.md" })).rejects.toThrow(/already belongs to/);
  });
});

describe("visibility, date and attachments from the frontmatter", () => {
  test("levels, date and non-inline files reach the entry; sharing with people is kept", async () => {
    const { app, fake, root, web, save, publish } = await start({ "exp/raw.zip": "zip bytes", "exp/run.csv": "a,b\n" });
    const item = await web("POST", "items", {});
    writeFileSync(
      join(root, "exp/n.md"),
      `---\ntitle: N\ndate: 2026-12-01\nread: owner\nwrite: owner\nattachments: [raw.zip, run.csv]\n---\n\nbody [Pd](items/${item})\n`,
    );
    const r = await publish("exp/n.md");
    expect(r.visibility).toEqual({ read: 10, write: 10 });
    expect(r.linksToAdd).toEqual([`items/${item}`]);
    expect(r.attachments.map((a) => a.realName)).toEqual(["raw.zip", "run.csv"]);
    const id = app.binding("exp/n.md")!.entityId!;
    const e = fake.entities.experiments.get(id)!;
    expect(e).toMatchObject({ canread_base: 10, canwrite_base: 10, date: "2026-12-01" });
    expect(e.body).toBe(`<p>body <a href="database.php?mode=view&amp;id=${item}">Pd</a></p>\n`);
    expect(fake.uploads.map((u) => u.real_name)).toEqual(["raw.zip", "run.csv"]);
    expect((await app.call("notes.list", {}))[0]!.status).toBe("published");

    // replacing an attached file marks the note modified and uploads only that file
    writeFileSync(join(root, "exp/raw.zip"), "new bytes");
    expect((await app.call("notes.list", {}))[0]!.status).toBe("modified");
    e.canread = '{"teams": [], "users": [2], "teamgroups": []}';
    await app.call("publish.resolve", { path: "exp/n.md", action: "adoptRemote", approvalId: jobOf(app, "exp/n.md") });
    await save("exp/n.md", (t) => t.replace("read: owner", "read: team"));
    const patches = () => fake.requests.filter((q) => q.method === "PATCH").length;
    const before = patches();
    expect((await publish("exp/n.md")).attachments.map((a) => a.action)).toEqual(["upload", "reuse"]);
    expect(patches()).toBe(before + 2); // visibility, then body
    expect(e).toMatchObject({ canread_base: 30, canread: '{"teams": [], "users": [2], "teamgroups": []}' });

    // unchanged levels send no visibility PATCH
    await save("exp/n.md", (t) => t.replace("body", "text"));
    await publish("exp/n.md");
    expect(patches()).toBe(before + 3);
  });

  test("a mistyped level blocks the review", async () => {
    const { app } = await start({ "n.md": "---\nread: everyone\n---\n\nx\n" });
    expect((await app.call("publish.review", { path: "n.md" })).blockers).toEqual([
      { kind: "invalidFrontmatter", detail: expect.stringMatching(/read must be owner/) },
    ]);
  });
});

describe("notes.create without a path", () => {
  test("names notes by the day, never reusing a name, even when two are created at once", async () => {
    const { app } = await start();
    const create = () => app.call("notes.create", { title: "", entityType: "experiments" });
    const made = await Promise.all([create(), create(), create()]);
    const day = new Date().toLocaleDateString("sv-SE");
    expect(made.map((n) => n.path).sort()).toEqual([`${day}-2.md`, `${day}-3.md`, `${day}.md`]);
    expect(made[0]!.text).toBe("");
    expect(made[0]!.sha256).toBe(sha256(""));
  });
});

describe("comments", () => {
  test("are posted to an entry or a published note at once; never over the socket", async () => {
    const { app, fake, entry } = await start({ "draft.md": "x\n" });
    const id = await entry("experiments", PEER_KEY);
    const at = { entityType: "experiments" as const, id };
    expect((await app.call("comments.add", { ...at, comment: " いいですね \n" })).map((c) => c.comment)).toEqual([
      "いいですね",
    ]);
    expect(fake.comments).toHaveLength(1);
    expect(await app.call("comments.list", at)).toHaveLength(1);
    await expect(app.call("comments.add", { ...at, comment: "  " })).rejects.toThrow(/empty/);
    await expect(app.call("comments.add", { path: "draft.md", comment: "x" })).rejects.toThrow(/publish the note/);
    await expect(app.socketCall("comments.add", { ...at, comment: "x" })).rejects.toThrow(/not allowed/);
    expect(fake.comments).toHaveLength(1);
  });
});

describe("automatic offline copies", () => {
  test("viewing an entry online keeps its attachments readable offline", async () => {
    const { app, fake, entry } = await start();
    const id = await entry();
    const v = await app.call("remote.view", { entityType: "experiments", id });
    const binary = () => fake.requests.filter((r) => r.path.includes("/uploads/")).length;
    await vi.waitFor(() => expect(binary()).toBe(4)); // metadata + bytes of both uploads
    await fake.stop();
    for (const u of v.entity.uploads) {
      const f = await vi.waitFor(() =>
        app.call("remote.attachment", { entityType: "experiments", id, uploadId: u.id }),
      );
      expect(f).toMatchObject({ realName: u.real_name, pinned: false });
    }
  });
});
