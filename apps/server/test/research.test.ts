import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MAX_CHUNK, type PublishStatus, type ServerEvent } from "@elabox/protocol";
import { runCli } from "../src/bin.ts";
import type { RpcCaller } from "../src/client.ts";
import { configFile, readUserConfig } from "../src/config.ts";
import { listen, resolveSocketPath } from "../src/http.ts";
import { TOOLS } from "../src/mcp.ts";
import { jobOf, PNG, settle, setup, tempWorkspace } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function start(notes: Record<string, string | Uint8Array>, research: Record<string, string | Uint8Array> = {}) {
  const lab = tempWorkspace(research);
  const e = await setup(notes, lab);
  cleanups.push(
    () => e.fake.stop(),
    () => e.app.close(),
  );
  const publish = async (path: string): Promise<PublishStatus> => {
    const review = await e.app.call("publish.review", { path });
    expect(review.blockers).toEqual([]);
    const approvalId = randomUUID();
    await e.app.call("publish.approve", { reviewId: review.reviewId, approvalId });
    await settle(e.app, path);
    return e.app.call("publish.status", { path, approvalId });
  };
  const status = async (path: string) => (await e.app.call("notes.open", { path })).summary.status;
  const pull = async (path: string) => {
    const { sha256: openSha256 } = await e.app.call("notes.open", { path });
    return e.app.call("notes.pull", { path, openSha256 });
  };
  const blobs = () => (e.app.state.db.prepare("SELECT count(*) AS n FROM blob").get() as { n: number }).n;
  return { ...e, lab, publish, status, pull, blobs };
}

const svg = (n: number) => `<svg xmlns="http://www.w3.org/2000/svg"><text>${n}</text></svg>`;
const base64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64");

describe("the path boundary of both roots", () => {
  test("hidden segments and symlinks out are refused, as written and as resolved", async () => {
    const { app, root, lab } = await start(
      { "a.md": "# a\n", "assets/ok.txt": "ok" },
      { ".env": "KEY", "p/.git/config": "x", "p/fig.svg": svg(1) },
    );
    const outside = tempWorkspace({ "secret.txt": "s" });
    for (const [dir, prefix] of [
      [root, ""],
      [lab, "research:"],
    ] as const) {
      writeFileSync(join(dir, ".hidden"), "x");
      symlinkSync(join(outside, "secret.txt"), join(dir, "out.txt"));
      symlinkSync(outside, join(dir, "outdir"));
      symlinkSync(join(dir, ".hidden"), join(dir, "plain.txt"));
      for (const p of [".hidden", "../x", "out.txt", "outdir/secret.txt", "plain.txt", "a/../.hidden"])
        await expect(app.call("asset.get", { path: prefix + p }), prefix + p).rejects.toThrow(/hidden|outside/);
      await expect(app.call("files.list", { dir: `${prefix}outdir` })).rejects.toThrow(/outside/);
    }
    for (const p of ["research:.env", "research:p/.git/config", "research:/etc/hosts"])
      await expect(app.call("asset.get", { path: p }), p).rejects.toThrow(/hidden|outside/);
    expect((await app.call("asset.get", { path: "research:p/fig.svg" })).type).toBe("image/svg+xml");
    // the research root is only ever read
    await expect(
      app.call("notes.create", { path: "research:x.md", title: "x", entityType: "items" }),
    ).rejects.toThrow();
    await expect(app.ws.writeBytes("research:x.txt", PNG)).rejects.toThrow(/read-only/);
    await expect(app.call("files.mkdir", { path: "research:new" })).rejects.toThrow();
    await expect(app.call("companion.open", { id: "files", dir: "research:" })).rejects.toThrow(/outside/);
  });

  test("a notes folder inside the research root keeps its own paths; the reverse is refused", async () => {
    const lab = tempWorkspace({ "p/data.csv": "a,b\n" });
    mkdirSync(join(lab, "notes"));
    const { app } = await start({});
    await expect(app.call("config.set", { notesDir: lab, researchRoot: join(lab, "p") })).rejects.toThrow(/inside/);
    await expect(app.call("config.set", { notesDir: lab, researchRoot: lab })).rejects.toThrow(/inside/);
    await expect(app.call("config.set", { researchRoot: "relative" })).rejects.toThrow(/absolute/);

    const { app: inner, root } = await start({ "a.md": "# a\n", "assets/fig.png": PNG });
    await inner.call("config.set", { notesDir: null, researchRoot: join(root, "..") });
    const inNotes = join(root, "assets/fig.png");
    expect(await inner.call("files.ref", { path: inNotes })).toEqual({ path: "assets/fig.png" });
    await expect(inner.call("asset.get", { path: `research:${basename(root)}/assets/fig.png` })).rejects.toThrow(
      /in the notes folder/,
    );
    expect(readUserConfig(configFile()).researchRoot).toBe(join(root, ".."));
    await inner.call("config.set", { researchRoot: null });
    expect((await inner.call("session.info", {})).research).toBe("none");
  });
});

describe("files under the research root", () => {
  test("files.list reads one folder, folders first and capped; no note is ever found there", async () => {
    const many = Object.fromEntries(Array.from({ length: 520 }, (_, i) => [`many/f${i}.csv`, ""]));
    const { app } = await start(
      { "a.md": "# a\n" },
      { ...many, "p/deep/x.md": "# not a note\n", "p/z.csv": "1", "node_modules/m.js": "", ".git/x": "" },
    );
    const top = await app.call("files.list", { dir: "research:" });
    expect(top.entries.map((e) => [e.path, e.kind])).toEqual(
      expect.arrayContaining([
        ["research:many", "dir"],
        ["research:p", "dir"],
      ]),
    );
    expect(top.entries).toHaveLength(2);
    expect((await app.call("files.list", { dir: "research:p" })).entries.map((e) => e.path)).toEqual([
      "research:p/deep",
      "research:p/z.csv",
    ]);
    const capped = await app.call("files.list", { dir: "research:many" });
    expect([capped.entries.length, capped.truncated]).toEqual([500, true]);
    expect((await app.call("files.list", { dir: "research:many", query: "F519" })).entries).toHaveLength(1);
    expect((await app.call("notes.list", {})).map((n) => n.path)).toEqual(["a.md"]);
  });

  test("a preview reads the head of a huge file; attaching it is refused without reading it", async () => {
    const { app, lab, blobs } = await start({ "a.md": "[d](research:p/huge.csv)\n" }, { "p/huge.csv": "t,v\n1,2\n" });
    truncateSync(join(lab, "p/huge.csv"), 5 * 1024 ** 3); // sparse: reading it whole would fail
    const head = await app.call("asset.get", { path: "research:p/huge.csv", offset: 0, length: 65536 });
    expect(Buffer.from(head.base64, "base64")).toHaveLength(65536);
    expect(head.size).toBe(5 * 1024 ** 3);
    const review = await app.call("publish.review", { path: "a.md" });
    expect(review.blockers).toEqual([{ kind: "tooLargeAttachment", path: "research:p/huge.csv" }]);
    expect(blobs()).toBe(0);
  });

  test("a file rewritten between two chunks is refused, not spliced", async () => {
    const { app, lab } = await start({ "a.md": "# a\n" }, { "p/d.bin": new Uint8Array(3 * MAX_CHUNK).fill(1) });
    const first = await app.call("asset.get", { path: "research:p/d.bin" });
    expect(Buffer.from(first.base64, "base64")).toHaveLength(MAX_CHUNK);
    writeFileSync(join(lab, "p/d.bin"), new Uint8Array(3 * MAX_CHUNK).fill(2));
    await expect(
      app.call("asset.get", { path: "research:p/d.bin", offset: MAX_CHUNK, version: first.version }),
    ).rejects.toThrow(/changed while it was read/);
  });

  test("only the folders of shown figures are watched; a redraw is file.changed, never notes.changed", async () => {
    const { app, lab } = await start(
      { "a.md": "![](research:p/plots/fig.svg)\n![](research:p/plots/b.svg)\n" },
      { "p/plots/fig.svg": svg(1), "p/plots/b.svg": svg(1), "q/other.svg": svg(1) },
    );
    const watcher = app.watch();
    cleanups.push(() => watcher.close());
    await app.call("notes.open", { path: "a.md" });
    expect(app.watchedFolders()).toEqual(["research:p/plots"]);
    await new Promise((r) => setTimeout(r, 300)); // events of the setup itself
    const events: ServerEvent[] = [];
    app.events.on("event", (e: ServerEvent) => events.push(e));
    writeFileSync(join(lab, "q/other.svg"), svg(2));
    writeFileSync(join(lab, "p/plots/unrelated.txt"), "x");
    writeFileSync(join(lab, "p/plots/fig.svg.new"), svg(2));
    renameSync(join(lab, "p/plots/fig.svg.new"), join(lab, "p/plots/fig.svg")); // as plotting tools save
    await vi.waitFor(() => expect(events).toContainEqual({ type: "file.changed", path: "research:p/plots/fig.svg" }));
    expect(events.every((e) => e.type === "file.changed" && e.path.endsWith("fig.svg"))).toBe(true);
  });
});

describe("research figures in published notes", () => {
  const TWO = "![](research:p/fig.svg)\n\n![](research:q/fig.svg)\n";

  test("published as uploads, kept as research: by a pull after a redraw", async () => {
    const { app, fake, lab, root, publish, status, pull, blobs } = await start(
      { "a.md": "![図](research:p/図%20%231%20(a).svg)\n\ntext\n\n[d](research:q/d%2525.csv)\n" },
      { "p/図 #1 (a).svg": svg(1), "q/d%25.csv": "1,2\n" },
    );
    expect((await publish("a.md")).approval?.outcome).toBe("published");
    expect(blobs()).toBe(0);
    const id = app.binding("a.md")!.entityId!;
    const body = fake.entities.experiments.get(id)!.body!;
    expect(body).not.toContain("research:");
    expect(body.match(/app\/download\.php/g)).toHaveLength(2);
    expect(await status("a.md")).toBe("published");

    writeFileSync(join(lab, "p/図 #1 (a).svg"), svg(2));
    expect(await status("a.md")).toBe("modified");
    const pulled = await pull("a.md");
    expect(pulled.assets.map((a) => a.relPath)).toEqual(["research:p/図 #1 (a).svg", "research:q/d%25.csv"]);
    expect(pulled.summary.status).toBe("modified"); // eLabFTW still has the first drawing
    expect((await app.call("files.list", { dir: "" })).entries.map((e) => e.path)).toEqual(["a.md"]);

    // the note file is lost: checking the entry out again finds the same files
    rmSync(join(root, "a.md"));
    const again = await app.call("notes.checkout", { entityType: "experiments", id });
    expect(again.assets.map((a) => a.relPath)).toEqual(["research:p/図 #1 (a).svg", "research:q/d%25.csv"]);
  });

  test("a pull is refused when the note is not the version the caller saw", async () => {
    const { app, root, publish } = await start({ "a.md": "one\n" });
    await publish("a.md");
    const { sha256: openSha256 } = await app.call("notes.open", { path: "a.md" });
    writeFileSync(join(root, "a.md"), "typed meanwhile\n");
    await expect(app.call("notes.pull", { path: "a.md", openSha256 })).rejects.toThrow(/changed meanwhile/);
    expect(readFileSync(join(root, "a.md"), "utf8")).toBe("typed meanwhile\n");
  });

  test("identical bytes in two projects stay two references; a redraw matching another figure keeps both; when nobody can tell, a copy is made", async () => {
    const { app, lab, publish, pull, fake } = await start(
      { "a.md": TWO, "b.md": TWO },
      { "p/fig.svg": svg(1), "q/fig.svg": svg(1) },
    );
    await publish("a.md");
    expect((await pull("a.md")).assets.map((a) => a.relPath)).toEqual(["research:p/fig.svg", "research:q/fig.svg"]);
    const e = fake.entities.experiments.get(app.binding("a.md")!.entityId!)!;
    e.body = /<figure>.*?<\/figure>|<p>.*?<\/p>/s.exec(e.body!)![0]; // one of the two was removed in eLabFTW
    e.modified_at = "2030-01-01 00:00:00";
    const { assets } = await pull("a.md");
    expect(assets.map((a) => a.relPath)).toEqual(["a.assets/fig.svg"]);

    // distinct figures published, then the first is redrawn to match the second's bytes
    writeFileSync(join(lab, "q/fig.svg"), svg(2));
    await publish("b.md");
    writeFileSync(join(lab, "p/fig.svg"), svg(2));
    expect((await pull("b.md")).assets.map((a) => a.relPath)).toEqual(["research:p/fig.svg", "research:q/fig.svg"]);
  });

  test("folders are 0 / 1 / N, not files of the root itself, and survive an unmounted drive", async () => {
    const { app, lab, publish, status } = await start(
      {
        "none.md": "![](research:summary.png)\n",
        "one.md": "![](research:p/x/fig.svg)\n[d](research:p/d.csv)\n",
        "two.md": TWO,
      },
      { "summary.png": PNG, "p/x/fig.svg": svg(1), "p/d.csv": "1", "p/fig.svg": svg(2), "q/fig.svg": svg(3) },
    );
    const folders = async () =>
      Object.fromEntries((await app.call("notes.list", {})).map((n) => [n.path, n.folders] as const));
    const all = { "none.md": [], "one.md": ["p"], "two.md": ["p", "q"] };
    expect(await folders()).toEqual(all);
    const note = { path: "two.md", sha256: "", dirty: false, status: "saved", mode: "rich", selection: null } as const;
    await app.call("ui.report", { viewId: "v", seq: 1, visible: true, focused: true, note, remote: null });
    expect(await app.call("ui.here", {})).toMatchObject({ folders: ["p", "q"], researchRoot: lab });

    await publish("two.md");
    renameSync(lab, `${lab}-gone`);
    expect((await app.call("session.info", {})).research).toBe("disconnected");
    expect(await folders()).toEqual(all);
    expect(await status("two.md")).toBe("published"); // not "modified": nobody edited anything
    expect((await app.call("publish.review", { path: "two.md" })).blockers).toEqual([
      { kind: "disconnectedAttachment", path: "research:p/fig.svg" },
      { kind: "disconnectedAttachment", path: "research:q/fig.svg" },
    ]);
    renameSync(`${lab}-gone`, lab);
    rmSync(join(lab, "q/fig.svg"));
    expect((await app.call("publish.review", { path: "two.md" })).blockers).toEqual([
      { kind: "missingAttachment", path: "research:q/fig.svg" },
    ]);
  });
});

describe("approvals by id", () => {
  test("the same approvalId sent twice is one job; published, cancelled and unknown are told apart", async () => {
    const { app, fake, blobs } = await start({ "a.md": "![](fig.png)\n", "fig.png": PNG });
    const path = "a.md";
    const { reviewId } = await app.call("publish.review", { path });
    const approvalId = randomUUID();
    const both = [1, 2].map(() => app.call("publish.approve", { reviewId, approvalId }));
    for (const s of await Promise.all(both)) expect(s.approval?.id).toBe(approvalId);
    await settle(app, path);
    expect((await app.call("publish.approve", { reviewId, approvalId })).approval).toEqual({
      id: approvalId,
      outcome: "published",
    });
    expect(fake.entities.experiments.size).toBe(1);

    // a job stopped by a failing server, then cancelled: idle again, but not published
    const o = await app.call("notes.open", { path });
    await app.call("notes.save", { path, text: `${o.text}more\n`, openSha256: o.sha256 });
    const second = randomUUID();
    const request = app.client.request.bind(app.client);
    const next = await app.call("publish.review", { path });
    app.client.request = async (method, ...rest) => {
      if (method === "PATCH") throw new Error("HTTP 500");
      return request(method, ...rest);
    };
    await app.call("publish.approve", { reviewId: next.reviewId, approvalId: second });
    await settle(app, path);
    expect((await app.call("publish.status", { path })).approval).toEqual({ id: second, outcome: "failed" });
    expect(blobs()).toBe(1); // still needed by a retry
    await expect(app.call("publish.resolve", { path, action: "cancel", approvalId })).rejects.toThrow(/has changed/);
    const done = await app.call("publish.resolve", { path, action: "cancel", approvalId: jobOf(app, path) });
    expect([done.phase, done.approval]).toEqual(["idle", { id: second, outcome: "cancelled" }]);
    expect(blobs()).toBe(0);
    expect((await app.call("publish.status", { path, approvalId })).approval?.outcome).toBe("published");
    expect((await app.call("publish.status", { path, approvalId: randomUUID() })).approval).toBeNull();
  });

  test("concurrent pull and approve serialize on the binding queue without deadlocking", async () => {
    const { app, fake, publish } = await start({ "a.md": "v1\n" });
    await publish("a.md");
    const id = app.binding("a.md")!.entityId!;
    const o = await app.call("notes.open", { path: "a.md" });
    const saved = await app.call("notes.save", { path: "a.md", text: `${o.text}v2\n`, openSha256: o.sha256 });
    if (!saved.ok) throw new Error("expected save ok");
    const { reviewId } = await app.call("publish.review", { path: "a.md" });

    // Edit upstream too so pull brings in a real change while paused mid-flight
    const remote = fake.entities.experiments.get(id)!;
    remote.body = "<p>from web</p>";
    remote.modified_at = "2030-01-02 00:00:00";

    let enteredPullGet!: () => void;
    const pullInFlight = new Promise<void>((r) => (enteredPullGet = r));
    let releasePullGet!: () => void;
    const holdPullGet = new Promise<void>((r) => (releasePullGet = r));
    const origEntity = app.client.entity.bind(app.client);
    let gate = true;
    app.client.entity = async (...args) => {
      if (gate) {
        gate = false;
        enteredPullGet();
        await holdPullGet;
      }
      return origEntity(...args);
    };

    const pulling = app.call("notes.pull", { path: "a.md", openSha256: saved.sha256 });
    await pullInFlight;
    const approving = expect(app.call("publish.approve", { reviewId, approvalId: randomUUID() })).rejects.toThrow(
      /changed after review|stale/,
    );
    releasePullGet();

    const [pulled] = await Promise.all([pulling, approving]);
    expect(pulled.text).toContain("from web");
  });
});

describe("asset.put and elabox ref", () => {
  test("chunks in order make one file; the same content again reuses it; a gap is refused", async () => {
    const { app } = await start({ "a.md": "# a\n" });
    const bytes = Buffer.alloc(MAX_CHUNK + 10, 7);
    const put = async (uploadId: string, name: string, content: Buffer) => {
      const p = { uploadId, dir: "assets", name };
      const first = content.subarray(0, MAX_CHUNK);
      if (content.length <= MAX_CHUNK)
        return app.call("asset.put", { ...p, offset: 0, base64: base64(first), done: true });
      expect(await app.call("asset.put", { ...p, offset: 0, base64: base64(first), done: false })).toBeNull();
      const rest = base64(content.subarray(MAX_CHUNK));
      return app.call("asset.put", { ...p, offset: MAX_CHUNK, base64: rest, done: true });
    };
    expect(await put("1", "d.bin", bytes)).toMatchObject({ path: "assets/d.bin", size: bytes.length });
    expect(await put("2", "d.bin", bytes)).toMatchObject({ path: "assets/d.bin" });
    expect(await put("3", "d.bin", Buffer.from("other"))).toMatchObject({ path: "assets/d-2.bin" });
    const gap = { uploadId: "4", dir: "", name: "x", offset: 5, base64: "", done: true };
    await expect(app.call("asset.put", gap)).rejects.toThrow(/send the file again/);
    await expect(app.call("asset.put", { ...gap, offset: 0, dir: "../x" })).rejects.toThrow(/outside/);
    for (let i = 0; i < 4; i++)
      expect(
        await app.call("asset.put", {
          uploadId: `hold-${i}`,
          dir: "assets",
          name: `h${i}.bin`,
          offset: 0,
          base64: base64(Buffer.from("part")),
          done: false,
        }),
      ).toBeNull();
    await expect(
      app.call("asset.put", {
        uploadId: "hold-4",
        dir: "assets",
        name: "h4.bin",
        offset: 0,
        base64: base64(Buffer.from("part")),
        done: false,
      }),
    ).rejects.toThrow(/too many concurrent uploads/);
  });

  test("elabox ref: relative to the caller's folder, escaped, and outside files only with --copy", async () => {
    const { app, root, lab } = await start(
      { "sub/a.md": "# a\n", "sub/in.png": PNG },
      { "p/図 #1 (a).svg": svg(1), "p/d [1].csv": "1" },
    );
    const server = await listen(app, { webDir: root, socketPath: resolveSocketPath(root), tcp: false });
    cleanups.push(() => server.close());
    const elsewhere = tempWorkspace({ "note.txt": "outside" });
    const ref = async (cwd: string, ...args: string[]) => {
      let [out, err] = ["", ""];
      const io = { cwd, env: {}, out: (l: string) => (out += `${l}\n`), err: (t: string) => (err += t) };
      const code = await runCli(["ref", "--workspace", root, ...args], io);
      return { code, out, err };
    };
    expect((await ref(join(lab, "p"), "図 #1 (a).svg", "d [1].csv")).out).toBe(
      '<figure><img src="research:p/図 %231 (a).svg"><figcaption></figcaption></figure>\n' +
        "[d \\[1\\].csv](research:p/d%20[1].csv)\n",
    );
    expect(JSON.parse((await ref(root, "sub/in.png", "--note", "sub/a.md", "--json")).out)).toMatchObject([
      { path: "sub/in.png", markdown: expect.stringContaining('src="in.png"') },
    ]);
    expect(await ref(elsewhere, "note.txt")).toMatchObject({ code: 1, err: expect.stringContaining("--copy") });
    expect((await ref(elsewhere, "note.txt", "--copy")).out).toBe("[note.txt](assets/note.txt)\n");
    expect(readFileSync(join(root, "assets/note.txt"), "utf8")).toBe("outside");

    const fileRef = TOOLS.find((t) => t.name === "file_ref")!;
    const call: RpcCaller = (m, p) => app.socketCall(m, p);
    await expect(fileRef.run({ path: "p/d.csv" }, call)).rejects.toThrow(/absolute/);
    expect(await fileRef.run({ path: join(lab, "p/d [1].csv") }, call)).toMatchObject({ path: "research:p/d [1].csv" });
  });
});
