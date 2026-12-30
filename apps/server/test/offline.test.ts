import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeElabServer } from "@elabox/testkit";
import { createApp } from "../src/app.ts";
import { fetchHandler } from "../src/http.ts";
import { OfflineFiles } from "../src/offline.ts";
import { jobOf, nodeNet, OWNER_KEY, settle, tempWorkspace } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** A fake eLabFTW plus a switchable network: `down` makes every request fail like an unreachable LAN. */
async function lab() {
  const fake = new FakeElabServer();
  await fake.start();
  cleanups.push(() => fake.stop());
  const net = { down: false, me: null as object | null, deny: null as { path: RegExp; status: number } | null };
  const boot = async (root: string) => {
    const app = await createApp({
      notesDir: root,
      baseUrl: fake.url,
      apiKey: OWNER_KEY,
      ...nodeNet,
      transport: (url, init) => {
        const path = new URL(url).pathname;
        if (net.down) return Promise.reject(new TypeError("fetch failed"));
        if (net.me && path.endsWith("/users/me")) return Promise.resolve(Response.json(net.me));
        if (net.deny?.path.test(path)) return Promise.resolve(Response.json({ message: "denied" }, net.deny));
        return fetch(url, init);
      },
    });
    let open = true;
    const close = () => {
      if (open) app.close();
      open = false;
    };
    cleanups.push(close);
    return Object.assign(app, { shut: close });
  };
  const H = { Authorization: OWNER_KEY, "content-type": "application/json" };
  /** A remote entry with `files` as uploads; returns its id and upload ids by name. */
  const seed = async (kind: "experiments" | "items", title: string, files: Record<string, string | Uint8Array>) => {
    const res = await fetch(`${fake.url}/api/v2/${kind}`, { method: "POST", headers: H, body: "{}" });
    const id = Number(res.headers.get("location")!.split("/").pop());
    await fetch(`${fake.url}/api/v2/${kind}/${id}`, {
      method: "PATCH",
      headers: H,
      body: JSON.stringify({ title, content_type: 1, body: `<p>${title} body</p>` }),
    });
    const ups: Record<string, number> = {};
    for (const [name, bytes] of Object.entries(files)) {
      const fd = new FormData();
      fd.set("file", new File([bytes], name));
      const r = await fetch(`${fake.url}/api/v2/${kind}/${id}/uploads`, {
        method: "POST",
        headers: { Authorization: OWNER_KEY },
        body: fd,
      });
      ups[name] = Number(r.headers.get("location")!.split("/").pop());
    }
    return { id, ups };
  };
  return { fake, net, boot, seed };
}

const NOTE = "pub.md";
const publish = async (app: Awaited<ReturnType<Awaited<ReturnType<typeof lab>>["boot"]>>) => {
  await app.call("steps.addLocal", { path: NOTE, body: "weigh" });
  await app.call("publish.approve", {
    reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
    approvalId: randomUUID(),
  });
  await settle(app, NOTE);
  return app.binding(NOTE)!.entityId!;
};

describe("offline cold boot and the verified-scope gate", () => {
  test("boots from the last verified account when unreachable, writes nothing upstream until me() verifies the scope", async () => {
    const { net, boot } = await lab();
    const root = tempWorkspace({ [NOTE]: "---\ntitle: Pub\n---\n\nbody\n" });
    const first = await boot(root);
    const id = await publish(first);
    const stepId = (await first.call("steps.list", { path: NOTE }))[0]!.id!;
    expect(await first.call("session.info", {})).toMatchObject({ user: "Owner Contract", team: 1, online: true });
    first.shut();

    net.down = true;
    const app = await boot(root);
    expect(app.scope).toBe("1@1");
    expect(await app.call("session.info", {})).toMatchObject({ user: "Owner Contract", team: 1, online: false });
    const recover = vi.spyOn(app.outbox, "recover");
    await app.recover();
    expect(recover).not.toHaveBeenCalled();
    // explicit upstream writes surface the unreachable server and dispatch nothing
    const steps = { path: NOTE, id: stepId, localIndex: null, body: "weigh", finished: true };
    await expect(app.call("steps.set", steps)).rejects.toThrow(/fetch failed/);
    await expect(app.call("steps.addLocal", { path: NOTE, body: "upstream" })).rejects.toThrow(/fetch failed/);
    await expect(
      app.call("publish.resolve", { path: NOTE, action: "retry", approvalId: jobOf(app, NOTE) }),
    ).rejects.toThrow(/fetch failed/);
    expect(app.binding(NOTE)!.kernel).toMatchObject({ steps: [], stepCreates: [], job: null, entityId: id });

    net.down = false;
    await app.recover();
    expect(recover).toHaveBeenCalledTimes(1);
    expect((await app.call("session.info", {})).online).toBe(true);
    await app.call("steps.set", steps);
    expect((await app.call("steps.list", { path: NOTE }))[0]).toMatchObject({ id: stepId, finished: true });
  });

  test("a foreign account behind the cached key is refused; a 401 and a first-ever offline start never boot", async () => {
    const { net, boot } = await lab();
    const root = tempWorkspace({ [NOTE]: "# Pub\n" });
    (await boot(root)).shut();

    net.down = true;
    const app = await boot(root);
    net.down = false;
    net.me = { userid: 2, team: 1, fullname: "Peer Contract" };
    const recover = vi.spyOn(app.outbox, "recover");
    await expect(app.verify()).rejects.toThrow(/refusing cross-account access: .* 2@1, not 1@1/);
    await expect(app.call("remote.pin", { entityType: "experiments", id: 1 })).rejects.toThrow(
      /refusing cross-account access/,
    );
    expect(app.state.pins(app.cfg.baseUrl, app.scope)).toEqual([]);
    await app.recover();
    expect(recover).not.toHaveBeenCalled();
    app.shut();

    net.me = null;
    net.deny = { path: /users\/me$/, status: 401 };
    await expect(boot(root)).rejects.toThrow(/^401/);
    net.deny = null;
    (await boot(root)).shut(); // the lock was released

    net.down = true;
    const fresh = tempWorkspace({});
    await expect(boot(fresh)).rejects.toThrow(/users\/me: fetch failed/);
    net.down = false;
    (await boot(fresh)).shut();
  });

  test("a published note lists its latest toggled/added Steps and post-pin comments offline; 403 and concurrent ordinal reuse are safe", async () => {
    const { fake, net, boot } = await lab();
    const root = tempWorkspace({ [NOTE]: "# Pub\n" });
    let app = await boot(root);
    const id = await publish(app);
    // fresh disposable index without an entity row: steps.list still caches Steps for offline reads
    app.shut();
    for (const f of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"])
      rmSync(join(root, ".elabox", f), { force: true });
    app = await boot(root);
    const stepId = (await app.call("steps.list", { path: NOTE }))[0]!.id!;
    net.down = true;
    expect((await app.call("steps.list", { path: NOTE }))[0]).toMatchObject({ id: stepId, body: "weigh" });
    net.down = false;

    await app.call("remote.pin", { entityType: "experiments", id });
    await app.call("steps.set", { path: NOTE, id: stepId, localIndex: null, body: "weigh", finished: true });
    // network drops right after POST .../steps 201 (before follow-up GET .../steps): created Step still appears offline
    const origFetch = globalThis.fetch;
    let dropAfterCreate = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const res = await origFetch(input, init);
      if (init?.method === "POST" && typeof input === "string" && input.endsWith("/steps")) net.down = dropAfterCreate;
      return res;
    });
    dropAfterCreate = true;
    const createdOffline = await app.call("steps.addLocal", { path: NOTE, body: "heat" });
    vi.restoreAllMocks();
    expect(createdOffline.map((s) => [s.body, s.finished, s.phase])).toEqual([
      ["weigh", true, "confirmed"],
      ["heat", false, "remote"],
    ]);
    net.down = false;

    await fetch(`${fake.url}/api/v2/experiments/${id}/comments`, {
      method: "POST",
      headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
      body: JSON.stringify({ comment: "after pin" }),
    });
    expect((await app.call("comments.list", { path: NOTE })).map((c) => c.comment)).toEqual(["after pin"]);

    net.deny = { path: /\/steps$/, status: 403 };
    await expect(app.call("steps.addLocal", { path: NOTE, body: "denied draft", draft: true })).rejects.toThrow(/^403/);
    expect(app.state.localSteps(app.binding(NOTE)!.id)).toEqual([]);
    net.deny = null;

    // concurrent draft replacement at the same ordinal (even with identical body) during steps.set is rejected
    await app.call("steps.addLocal", { path: NOTE, body: "same", draft: true });
    const bid = app.binding(NOTE)!.id;
    let releaseSteps!: () => void;
    const gate = new Promise<void>((r) => (releaseSteps = r));
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (input, init) => {
      await gate;
      return origFetch(input, init);
    });
    const pendingToggle = app.call("steps.set", { path: NOTE, id: null, localIndex: 1, finished: true });
    app.state.clearLocalSteps(bid);
    app.state.addLocalStep(bid, "same");
    releaseSteps();
    await expect(pendingToggle).rejects.toThrow(/draft step changed or was published/);
    expect(app.state.localSteps(bid)).toMatchObject([{ ordinal: 1, body: "same", finished: false }]);
    app.state.clearLocalSteps(bid);
    vi.restoreAllMocks();

    // if upstream reverts a Step so entity JSON matches the older entity row, putEntity still resyncs entity_steps
    const toggleRaw = () =>
      fetch(`${fake.url}/api/v2/experiments/${id}/steps/${stepId}`, {
        method: "PATCH",
        headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
        body: JSON.stringify({ action: "finish" }),
      });
    await toggleRaw(); // finished: 0
    await app.call("remote.view", { entityType: "experiments", id, refresh: true }); // entity JSON now stores finished: 0
    await toggleRaw(); // finished: 1
    await app.call("steps.list", { path: NOTE }); // entity_steps alone stores finished: 1
    await toggleRaw(); // finished: 0 again -> mergedJson === prevJson!
    await app.call("remote.view", { entityType: "experiments", id, refresh: true });

    net.down = true;
    expect((await app.call("steps.list", { path: NOTE })).map((s) => [s.body, s.finished, s.phase])).toEqual([
      ["weigh", false, "confirmed"],
      ["heat", false, "remote"],
    ]);
    expect((await app.call("comments.list", { path: NOTE })).map((c) => c.comment)).toEqual(["after pin"]);
    const after = await app.call("steps.addLocal", { path: NOTE, body: "AI: check pH", draft: true });
    expect(after.map((s) => [s.body, s.finished, s.phase])).toEqual([
      ["weigh", false, "confirmed"],
      ["heat", false, "remote"],
      ["AI: check pH", false, "local"],
    ]);
    expect(app.state.localSteps(app.binding(NOTE)!.id).map((s) => s.body)).toEqual(["AI: check pH"]);
  });
});

describe("search over cached entries", () => {
  test("finds an entry by #id, bare id and author; an index from before that is rebuilt from its own cache, offline", async () => {
    const { net, boot, seed } = await lab();
    const root = tempWorkspace({ [NOTE]: "# Pub\n\nsee #1 and 1\n" });
    const first = await boot(root);
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) ids.push((await seed("items", `Reagent ${"abcdefghijkl"[i]}`, {})).id);
    await first.call("remote.refresh", { entityType: "items" });
    const refs = async (app: typeof first, q: string) => (await app.call("search", { q })).map((h) => h.ref);
    const check = async (app: typeof first) => {
      for (const q of [`#${ids[0]}`, `${ids[0]}`]) expect((await refs(app, q))[0]).toBe(`items/${ids[0]}`); // the exact id first
      expect((await refs(app, "owner contract")).sort()).toEqual(ids.map((id) => `items/${id}`).sort());
    };
    await check(first);
    first.shut();

    const db = new DatabaseSync(join(root, ".elabox", "index.sqlite"));
    db.exec("UPDATE search SET text = 'old' WHERE kind = 'remote'; PRAGMA user_version = 0;");
    db.close();
    net.down = true;
    await check(await boot(root));
  });
});

describe("a large library", () => {
  test("is listed beyond 1,000 entries; what is deleted upstream goes, except a pinned copy and a half-read list", async () => {
    const { fake, boot, seed } = await lab();
    const app = await boot(tempWorkspace());
    const { id: first } = await seed("experiments", "Perovskite", { "run.txt": "x" });
    const resource = (await seed("items", "Perovskite reagent", {})).id;
    const table = fake.entities.experiments;
    const ids = Array.from({ length: 1100 }, (_, i) => 10_000 + i);
    for (const id of ids) table.set(id, { ...table.get(first)!, id, title: `Perovskite ${id}` });
    const refresh = (entityType: "experiments" | "items") => app.call("remote.refresh", { entityType });
    const listed = async () => (await app.call("remote.list", { entityType: "experiments" })).map((r) => r.id);
    const hits = async (q: string) => (await app.call("search", { q })).map((h) => h.ref);

    expect((await refresh("experiments")).count).toBe(1101);
    await refresh("items");
    expect(await listed()).toHaveLength(1101);
    expect(await hits("Perovskite")).toHaveLength(500);
    expect(await hits("Pe")).toHaveLength(500); // too short for the trigram index

    await app.call("remote.view", { entityType: "experiments", id: first });
    await app.call("remote.pin", { entityType: "experiments", id: ids[0]! });
    for (const id of [first, ids[0]!, ids[1]!]) table.delete(id);
    const list = app.client.list.bind(app.client);
    app.client.list = (t, offset, limit) =>
      offset >= 1000 ? Promise.reject(new Error("connection lost")) : list(t, offset, limit);
    await expect(refresh("experiments")).rejects.toThrow("connection lost");
    expect(await listed()).toHaveLength(1101);
    app.client.list = list;
    await refresh("experiments");
    const left = await listed();
    expect(left).toHaveLength(1099);
    expect(left).toContain(ids[0]);
    expect(left).not.toContain(first);
    expect(app.index.steps("experiments", first)).toBeNull();
    expect(await hits(`Perovskite ${ids[1]}`)).toEqual([]);
    expect(await hits(`Perovskite ${ids[2]}`)).toEqual([`experiments/${ids[2]}`]);
    expect(await hits("Perovskite reagent")).toEqual([`items/${resource}`]); // the other kind is untouched
  });

  test("an entry published while the list is being read is not taken for a deleted one", async () => {
    const { boot, seed } = await lab();
    const app = await boot(tempWorkspace({ [NOTE]: "---\ntitle: Pub\n---\n\nbody\n" }));
    await seed("experiments", "Old", {});
    const list = app.client.list.bind(app.client);
    let id = 0;
    app.client.list = async (t, offset, limit) => {
      const rows = await list(t, offset, limit);
      id = await publish(app);
      return rows;
    };
    await app.call("remote.refresh", { entityType: "experiments" });
    expect((await app.call("remote.list", { entityType: "experiments" })).map((r) => r.id)).toContain(id);
  });

  test("an upstream delete mid-scan does not prune a live entry skipped at a page boundary, and short searches handle wildcards and emoji", async () => {
    const { fake, boot, seed } = await lab();
    const app = await boot(
      tempWorkspace({
        "wild.md": "---\ntitle: Wild\n---\n\n100% yield and 🤖a marker\n",
        "plain.md": "---\ntitle: Plain\n---\n\nnothing special here\n",
      }),
    );
    const { id: tmplId } = await seed("experiments", "Base", {});
    const table = fake.entities.experiments;
    const base = table.get(tmplId)!;
    table.clear();
    for (let id = 1; id <= 101; id++)
      table.set(id, { ...base, id, title: `Exp ${id}`, modified_at: "2026-12-28 10:00:00" });
    await app.call("remote.refresh", { entityType: "experiments" });
    expect(await app.call("remote.list", { entityType: "experiments" })).toHaveLength(101);

    const origList = app.client.list.bind(app.client);
    app.client.list = async (t, offset, limit) => {
      const rows = await origList(t, offset, limit);
      if (offset === 0) table.delete(101); // shifts id 1 from offset 100 into offset 99 before page 2 reads offset 100
      return rows;
    };
    await app.call("remote.refresh", { entityType: "experiments" });
    app.client.list = origList;
    const afterShift = (await app.call("remote.list", { entityType: "experiments" })).map((r) => r.id);
    expect(afterShift).toContain(1);

    // A stale summary list row with an older modified_at does not overwrite a newer cached version
    app.index.putEntity("experiments", {
      ...(await app.client.entity("experiments", 2)),
      title: "Newer 2",
      modified_at: "2026-12-28 12:00:00",
    });
    app.index.putEntity("experiments", {
      ...(await origList("experiments", 0, 1))[0]!,
      id: 2,
      title: "Stale 2",
      modified_at: "2026-12-28 09:00:00",
    });
    expect(app.index.entity("experiments", 2)?.title).toBe("Newer 2");

    // Short queries escape SQLite LIKE `%` / `_` wildcards and count Unicode code points for astral emoji
    expect((await app.call("search", { q: "%" })).map((h) => h.ref)).toEqual(["wild.md"]);
    expect((await app.call("search", { q: "_" })).map((h) => h.ref)).toEqual([]);
    expect((await app.call("search", { q: "🤖a" })).map((h) => h.ref)).toEqual(["wild.md"]);
  });
});

describe("持ち出す: offline pins of remote entries and their attachments", () => {
  const BIG = 25 * 1024 * 1024;
  const files = {
    "table.xlsx": new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 1, 2]),
    "cell.CIF": "data_x\n_cell_length_a 4.2\n",
    "paper.pdf": "%PDF-1.7\n%\xff\n",
    "run.csv": "t,v\n1,2\n",
    "movie.mp4": new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]),
  };

  test("pins ≤ 20 MiB uploads (any format, 0444, hash-checked), saves big ones on request, survives index loss and serves offline", async () => {
    const { fake, net, boot, seed } = await lab();
    const root = tempWorkspace({ [NOTE]: "# Pub\n" });
    let app = await boot(root);
    const own = await publish(app);
    const a = await seed("experiments", "Crystal A", files);
    const b = await seed("items", "Reagent B", { "sds.pdf": "%PDF sds" });
    fake.uploads.find((u) => u.id === a.ups["movie.mp4"])!.filesize = BIG; // too big to pin automatically
    const meta = await app.call("notes.open", { path: NOTE });
    await app.call("notes.setMeta", {
      path: NOTE,
      meta: { links: [`experiments/${a.id}`, `items/${b.id}`, `experiments/${a.id}`] },
      openSha256: meta.sha256,
    });
    const binding = JSON.stringify(app.binding(NOTE));
    const store = new OfflineFiles(join(root, ".elabox"), fake.url, app.scope);
    const pinned = (t: string, id: number, uid: number, ext: string) =>
      join(store.root, "pins", t, String(id), String(uid), `attachment${ext}`);

    const r = await app.call("remote.pinNoteLinks", { path: NOTE });
    expect(r.targets).toEqual([
      { entityType: "experiments", id: own },
      { entityType: "experiments", id: a.id },
      { entityType: "items", id: b.id },
    ]);
    expect([r.savedFiles, r.skippedFiles]).toEqual([5, 1]);
    for (const [name, ext] of [
      ["table.xlsx", ".xlsx"],
      ["cell.CIF", ".cif"],
      ["paper.pdf", ".pdf"],
      ["run.csv", ".csv"],
    ] as const) {
      const p = pinned("experiments", a.id, a.ups[name]!, ext);
      expect(readFileSync(p)).toEqual(Buffer.from(files[name]));
      expect(statSync(p).mode & 0o777).toBe(0o444);
    }
    expect(existsSync(pinned("experiments", a.id, a.ups["movie.mp4"]!, ".mp4"))).toBe(false);
    const view = await app.call("remote.view", { entityType: "experiments", id: a.id });
    expect(view.pinnedAt).not.toBeNull();
    expect(view.savedUploadIds).not.toContain(a.ups["movie.mp4"]);
    expect((await app.call("remote.list", { entityType: "items" })).map((x) => [x.id, x.pinned])).toEqual([
      [b.id, true],
    ]);

    const big = await app.call("remote.pin", { entityType: "experiments", id: a.id, uploadId: a.ups["movie.mp4"] });
    expect(big.savedUploadIds).toContain(a.ups["movie.mp4"]);
    expect(big.skippedUploads).toEqual([]);
    // a plain re-pin keeps the explicitly saved big file and drops uploads deleted upstream
    fake.uploads.splice(
      fake.uploads.findIndex((u) => u.id === a.ups["run.csv"]),
      1,
    );
    const again = await app.call("remote.pin", { entityType: "experiments", id: a.id });
    expect(again.savedUploadIds).toEqual([
      a.ups["table.xlsx"],
      a.ups["cell.CIF"],
      a.ups["paper.pdf"],
      a.ups["movie.mp4"],
    ]);
    expect(existsSync(pinned("experiments", a.id, a.ups["run.csv"]!, ".csv"))).toBe(false);
    expect(JSON.stringify(app.binding(NOTE))).toBe(binding); // a pin never moves the 3-way base

    // the disposable index goes; offline, the pins bring entities, search and files back
    app.shut();
    for (const f of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"])
      rmSync(join(root, ".elabox", f), { force: true });
    net.down = true;
    app = await boot(root);
    expect((await app.call("remote.list", { entityType: "experiments" })).map((x) => x.title)).toContain("Crystal A");
    expect((await app.call("search", { q: "Crystal" })).map((h) => h.ref)).toContain(`experiments/${a.id}`);
    const off = await app.call("remote.view", { entityType: "experiments", id: a.id });
    expect([off.source, off.entity.title]).toEqual(["pinned", "Crystal A"]);
    const res = await fetchHandler(
      app,
      root,
    )(new Request(`http://app/remote-upload/experiments/${a.id}/${a.ups["paper.pdf"]}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="paper.pdf"/);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from(files["paper.pdf"]));
    net.down = false;
    expect(
      (await fetchHandler(app, root)(new Request(`http://app/remote-upload/experiments/${a.id}/999999`))).status,
    ).toBe(404);
    net.down = true;
    const cif = await app.call("remote.attachment", {
      entityType: "experiments",
      id: a.id,
      uploadId: a.ups["cell.CIF"]!,
    });
    expect(cif).toMatchObject({ realName: "cell.CIF", pinned: true, textPreview: files["cell.CIF"] });
    expect(cif.path).toBe(pinned("experiments", a.id, a.ups["cell.CIF"]!, ".cif"));
    const xlsx = await app.call("remote.attachment", {
      entityType: "experiments",
      id: a.id,
      uploadId: a.ups["table.xlsx"]!,
    });
    expect(xlsx.textPreview).toBeUndefined();

    // a loosened mode is restored to 0444 on read; a tampered file is refused offline and restored online
    chmodSync(xlsx.path, 0o644);
    expect(
      (await app.call("remote.attachment", { entityType: "experiments", id: a.id, uploadId: a.ups["table.xlsx"]! }))
        .path,
    ).toBe(xlsx.path);
    expect(statSync(xlsx.path).mode & 0o777).toBe(0o444);
    chmodSync(xlsx.path, 0o600);
    writeFileSync(xlsx.path, "tampered");
    const args = { entityType: "experiments" as const, id: a.id, uploadId: a.ups["table.xlsx"]! };
    await expect(app.call("remote.attachment", args)).rejects.toThrow(/offline: attachment is not saved locally/);
    net.down = false;
    expect((await app.call("remote.attachment", args)).pinned).toBe(true);
    expect(readFileSync(xlsx.path)).toEqual(Buffer.from(files["table.xlsx"]));
    expect(statSync(xlsx.path).mode & 0o777).toBe(0o444);

    // refresh → pin → view reports `pinned` despite property-order differences; newer index detail reports `cached`
    await app.call("remote.refresh", { entityType: "experiments" });
    await app.call("remote.pin", { entityType: "experiments", id: a.id });
    expect((await app.call("remote.view", { entityType: "experiments", id: a.id })).source).toBe("pinned");
    await fetch(`${fake.url}/api/v2/experiments/${a.id}`, {
      method: "PATCH",
      headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
      body: JSON.stringify({ title: "Crystal A v2" }),
    });
    expect((await app.call("remote.view", { entityType: "experiments", id: a.id, refresh: true })).source).toBe("live");
    expect((await app.call("remote.view", { entityType: "experiments", id: a.id })).source).toBe("cached");
    await app.call("remote.refresh", { entityType: "experiments" });
    net.down = true;
    const offPinned = await app.call("remote.view", { entityType: "experiments", id: a.id });
    expect([offPinned.source, offPinned.entity.title]).toEqual(["pinned", "Crystal A"]);
    net.down = false;

    fake.uploads.find((u) => u.id === a.ups["movie.mp4"])!.filesize = 600 * 1024 * 1024;
    await expect(
      fetchHandler(app, root)(new Request(`http://app/remote-upload/experiments/${a.id}/${b.ups["sds.pdf"]}`)),
    ).resolves.toMatchObject({ status: 404 });
    expect(await app.call("remote.unpin", { entityType: "experiments", id: a.id })).toEqual({ pinned: false });
    await expect(
      app.call("asset.get", { entityType: "experiments", id: a.id, uploadId: a.ups["movie.mp4"]! }),
    ).rejects.toThrow(/larger than 512 MiB/);
    expect(existsSync(join(store.root, "pins", "experiments", String(a.id)))).toBe(false);
    expect((await app.call("remote.view", { entityType: "experiments", id: a.id })).pinnedAt).toBeNull();
  });

  test("unpinned attachments download on demand into the disposable cache; HTTP denials are never hidden by a local copy", async () => {
    const { fake, net, boot, seed } = await lab();
    const root = tempWorkspace({});
    const app = await boot(root);
    const a = await seed("experiments", "Loose", files);
    const csv = await app.call("remote.attachment", {
      entityType: "experiments",
      id: a.id,
      uploadId: a.ups["run.csv"]!,
    });
    expect(csv).toMatchObject({ pinned: false, mimeType: "text/csv", textPreview: files["run.csv"], size: 8 });
    expect(csv.path).toBe(
      join(
        new OfflineFiles(join(root, ".elabox"), fake.url, app.scope).root,
        "cache",
        "experiments",
        String(a.id),
        String(a.ups["run.csv"]),
        "attachment.csv",
      ),
    );
    expect(statSync(csv.path).mode & 0o777).toBe(0o444);
    net.down = true;
    expect(
      (await app.call("remote.attachment", { entityType: "experiments", id: a.id, uploadId: a.ups["run.csv"]! })).path,
    ).toBe(csv.path);
    await expect(
      app.call("remote.attachment", { entityType: "experiments", id: a.id, uploadId: a.ups["paper.pdf"]! }),
    ).rejects.toThrow(/offline: attachment is not saved locally/);

    net.down = false;
    await app.call("remote.view", { entityType: "experiments", id: a.id });
    await app.call("remote.refresh", { entityType: "experiments" }); // the detail cache is no longer fresh
    net.deny = { path: /experiments\/\d+$/, status: 403 };
    await expect(app.call("remote.view", { entityType: "experiments", id: a.id })).rejects.toThrow(/^403/);
    net.deny = null;
    net.down = true;
    expect((await app.call("remote.view", { entityType: "experiments", id: a.id })).source).toBe("cached");
  });
});
