import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { runCli } from "../src/bin.ts";
import { attach } from "../src/client.ts";
import { childEnv, detectCompanions, resolveCompanionLaunch } from "../src/companions.ts";
import { listen, resolveSocketPath } from "../src/http.ts";
import { refreshInstalledSkills, SKILL_MARKER, SKILL_MD } from "../src/skills.ts";
import { sha256 } from "../src/util.ts";
import { nodeNet, OWNER_KEY, PNG, settle, setup } from "./helpers.ts";

const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const NO_CREDENTIALS = { ELAB_API_KEY: "", ELAB_BASE_URL: "" };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function env(files: Record<string, string | Uint8Array>) {
  const e = await setup(files);
  let open = true;
  const closeApp = () => {
    if (open) e.app.close();
    open = false;
  };
  cleanups.push(() => e.fake.stop(), closeApp);
  return { ...e, closeApp };
}

async function daemon(e: Awaited<ReturnType<typeof env>>) {
  const server = await listen(e.app, {
    webDir: join(e.root, "no-web"),
    socketPath: resolveSocketPath(e.root),
    tcp: false,
  });
  cleanups.push(() => server.close());
  return server;
}

/** Run the CLI as a child process (async: an in-test daemon must keep answering meanwhile). */
function cli(args: string[], extraEnv: Record<string, string> = NO_CREDENTIALS) {
  const p = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, ...extraEnv } });
  let out = "",
    err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  return new Promise<{ code: number | null; out: string; err: string }>((r) =>
    p.on("close", (code) => r({ code, out, err })),
  );
}

/** Run the CLI in-process: same argv, env, output and exit code as `cli`, minus a Node startup per call. */
async function run(
  args: string[],
  extraEnv: Record<string, string> = NO_CREDENTIALS,
  opts: { stdinText?: string; cwd?: string } = {},
) {
  let out = "",
    err = "";
  const code = await runCli(args, {
    env: { ...process.env, ...extraEnv },
    out: (line) => (out += `${line}\n`),
    err: (text) => (err += text),
    ...(opts.stdinText !== undefined && { stdin: Readable.from([opts.stdinText]) }),
    ...(opts.cwd !== undefined && { cwd: opts.cwd }),
  });
  return { code, out, err };
}

/** This process's TCP listeners, or `null` where lsof is not installed (minimal Linux, Windows). */
const tcpListeners = () => {
  const r = spawnSync("lsof", ["-a", "-p", String(process.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  return r.error ? null : r.stdout.trim();
};

describe("socket-only listener and the in-process Fetch handler", () => {
  test("tcp: false opens no TCP port; the 0600 socket and handleFetch serve /rpc, /upload, /asset and /events", async () => {
    const e = await env({ "a.md": "# A\n" });
    const before = tcpListeners();
    if (before !== null) expect(before).toContain(new URL(e.fake.url).port); // lsof sees this process's listeners
    const server = await daemon(e);
    expect([server.url, server.loginUrl]).toEqual([null, null]);
    expect(tcpListeners()).toBe(before);
    if (process.platform !== "win32") expect(statSync(server.socketPath).mode & 0o777).toBe(0o600);
    expect((await (await attach(server.socketPath))!("notes.list", {})).map((n) => n.path)).toEqual(["a.md"]);

    const h = server.handleFetch;
    const rpc = async (method: string, params: unknown) =>
      (await (
        await h(new Request("http://app/rpc", { method: "POST", body: JSON.stringify({ method, params }) }))
      ).json()) as { ok: boolean; result: any };
    expect((await rpc("session.info", {})).result.notesDir).toBe(e.root);
    const up = await h(new Request("http://app/upload?dir=data&name=fig.png", { method: "POST", body: PNG }));
    expect(await up.json()).toEqual({ ok: true, path: "data/fig.png", name: "fig.png", size: PNG.length });
    const asset = await h(new Request("http://app/asset?path=data%2Ffig.png"));
    expect(asset.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await asset.arrayBuffer()).equals(PNG)).toBe(true);

    const ac = new AbortController();
    const sse = await h(new Request("http://app/events", { signal: ac.signal }));
    expect(sse.headers.get("content-type")).toBe("text/event-stream");
    const reader = sse.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toBe(": connected\n\n");
    const o = (await rpc("notes.open", { path: "a.md" })).result;
    await rpc("notes.save", { path: "a.md", text: "# A\n\nmore\n", openSha256: o.sha256 });
    expect((await reader.read()).value).toBe(`data: ${JSON.stringify({ type: "notes.changed", path: "a.md" })}\n\n`);
    expect(e.app.events.listenerCount("event")).toBe(1);
    ac.abort();
    expect((await reader.read()).done).toBe(true);
    expect(e.app.events.listenerCount("event")).toBe(0);
  });

  test("a live owner is never displaced; a stale socket (crashed owner) is detected and replaced", async () => {
    const e = await env({});
    const server = await daemon(e);
    await expect(listen(e.app, { webDir: e.root, socketPath: server.socketPath, tcp: false })).rejects.toThrow(
      /already serves/,
    );

    let stale = server.socketPath;
    if (process.platform !== "win32") {
      stale = join(e.root, ".elabox", "stale.sock");
      linkSync(server.socketPath, stale); // a second name for the socket outlives the listener, like a crash leftover
    }
    await server.close();
    if (process.platform !== "win32") expect(existsSync(stale)).toBe(true);
    expect(await attach(stale)).toBeNull(); // ECONNREFUSED on a stale Unix socket; ENOENT on a closed named pipe
    expect(await attach(join(e.root, "missing.sock"))).toBeNull(); // ENOENT
    const next = await listen(e.app, { webDir: e.root, socketPath: stale, tcp: false });
    cleanups.push(() => next.close());
    expect(await (await attach(stale))!("notes.list", {})).toEqual([]);
  });
});

describe("CLI", () => {
  test("attaches to the running owner without credentials; runs headless with them", async () => {
    const e = await env({ "a.md": "---\ntitle: Alpha\n---\n\nPCR with Taq\n" });
    await daemon(e);
    const ws = ["--workspace", e.root];
    expect(await cli(["status", ...ws])).toMatchObject({ code: 0, out: "unpublished  -\ta.md\tAlpha\n" });
    expect((await run(["new", "b.md", "--title", "Beta", ...ws])).out).toBe("b.md\n");
    expect(await e.app.ws.exists("b.md")).toBe(true); // written by the daemon's App
    expect((await run(["steps", "b.md", "--add", "weigh 1 g", ...ws])).out).toBe("1. [ ] weigh 1 g  (local draft)\n");
    expect((await run(["steps", "b.md", "--check", "1", ...ws])).out).toBe("1. [x] weigh 1 g  (local draft)\n");
    expect((await run(["search", "Taq", ...ws])).out).toMatch(/^a\.md\tAlpha/);
    expect(await cli(["serve", "--no-tcp", ...ws])).toMatchObject({
      code: 1,
      err: expect.stringMatching(/already owns this workspace/),
    });

    // no owner: headless needs credentials, then owns the workspace for one command
    for (const c of cleanups.splice(2)) await c(); // stop the daemon
    e.closeApp();
    expect(await run(["status", ...ws])).toMatchObject({
      code: 1,
      err: expect.stringMatching(/ELAB_BASE_URL and ELAB_API_KEY/),
    });
    const creds = { ELAB_API_KEY: OWNER_KEY, ELAB_BASE_URL: e.fake.url };
    const review = JSON.parse((await cli(["review", "b.md", "--json", ...ws], creds)).out) as {
      reviewId: string;
      blockers: unknown[];
      steps: unknown[];
    };
    expect(review).toMatchObject({ blockers: [], steps: [{ body: "weigh 1 g", finished: true }] });
    expect((await run(["review", "b.md", ...ws], creds)).out).toContain(
      `approve: elabox publish b.md --approve ${review.reviewId}`,
    );
    expect(await cli(["publish", "b.md", "--approve", "0".repeat(64), ...ws], creds)).toMatchObject({
      code: 1,
      err: expect.stringMatching(/changed since that review/),
    });
    expect(e.fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(await cli(["publish", "b.md", "--approve", review.reviewId, ...ws], creds)).toMatchObject({
      code: 0,
      out: "phase: idle\nentity: 1\n",
    });
    expect(e.fake.entities.experiments.get(1)!.title).toBe("Beta");
    expect(e.fake.steps.map((s) => [s.body, s.finished])).toEqual([["weigh 1 g", 1]]);
    expect((await run(["status", "b.md", ...ws], creds)).out).toBe("phase: idle\nentity: 1\n");
    expect((await run(["list", "--refresh", ...ws], creds)).out).toMatch(/^experiments\/1\t.+\tBeta$/m);
    expect((await run(["duplicate", "experiments/1", "c.md", ...ws], creds)).out).toBe("c.md\n");
  });
});

/** An MCP client over the CLI's stdio. Every stdout line must be a JSON-RPC message. */
function mcp(root: string, extraEnv: Record<string, string>, args: string[] = []) {
  const p = spawn(process.execPath, [BIN, "mcp", "--workspace", root, ...args], {
    env: { ...process.env, ...extraEnv },
  });
  const waiting = new Map<number, (m: any) => void>();
  const lines: any[] = [];
  createInterface({ input: p.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    lines.push(m);
    waiting.get(m.id)?.(m);
  });
  let stderr = "";
  p.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((r) => p.on("close", (code) => r(code)));
  let id = 0;
  const send = (m: object) => p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  const request = (method: string, params?: object) =>
    new Promise<any>((r) => {
      waiting.set(++id, r);
      send({ id, method, params });
    });
  const tool = async (name: string, args: object) => {
    const m = await request("tools/call", { name, arguments: args });
    const text = m.result.content[0].text as string;
    return { isError: m.result.isError === true, text, json: () => JSON.parse(text) };
  };
  return {
    request,
    tool,
    send,
    lines,
    stderr: () => stderr,
    close: () => {
      p.stdin.end();
      return exited;
    },
  };
}

describe("MCP server (stdio)", () => {
  test("AI edits stay local drafts: CAS saves, read-only eLabFTW access, no approval tool, 0 mutating requests", async () => {
    const e = await env({ "pub.md": "---\ntitle: Published\n---\n\n![fig](fig.png)\n", "fig.png": PNG });
    await e.app.call("steps.addLocal", { path: "pub.md", body: "measure" });
    await e.app.call("publish.approve", {
      reviewId: (await e.app.call("publish.review", { path: "pub.md" })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(e.app, "pub.md");
    const id = e.app.binding("pub.md")!.entityId!;
    e.closeApp();
    const baseline = e.fake.requests.length;

    const c = mcp(e.root, { ELAB_API_KEY: OWNER_KEY, ELAB_BASE_URL: e.fake.url });
    const init = await c.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "elabox" },
    });
    c.send({ method: "notifications/initialized" });
    expect((await c.request("ping")).result).toEqual({});
    const tools = (await c.request("tools/list")).result.tools as { name: string; inputSchema: { type: string } }[];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "attachments_list",
      "comments_list",
      "file_ref",
      "here",
      "notes_append",
      "notes_create",
      "notes_list",
      "notes_read",
      "notes_save",
      "notes_set_meta",
      "publish_dry_run",
      "publish_open_review",
      "publish_status",
      "remote_duplicate",
      "remote_get_attachment",
      "remote_list",
      "remote_pin",
      "remote_pin_note_links",
      "remote_unpin",
      "remote_view",
      "search",
      "steps_add_local",
      "steps_list",
    ]);
    expect(tools.every((t) => t.inputSchema.type === "object")).toBe(true);
    expect((await c.request("tools/call", { name: "publish_approve", arguments: {} })).error).toMatchObject({
      code: -32602,
    });

    // notes: create with a body, CAS conflict never overwrites, then a based save goes through
    const created = (
      await c.tool("notes_create", { path: "ai/plan.md", title: "AI plan", body: "Anneal at 450 °C\n" })
    ).json();
    expect(created.text).toContain("Anneal at 450");
    const stale = await c.tool("notes_save", { path: "ai/plan.md", text: "clobber\n", openSha256: "0".repeat(64) });
    expect(stale.isError).toBe(true);
    expect(stale.text).toMatch(/^conflict:/);
    expect((await c.tool("notes_read", { path: "ai/plan.md" })).json().text).toContain("Anneal at 450");
    const saved = (
      await c.tool("notes_save", {
        path: "ai/plan.md",
        text: `${created.text}Cool slowly\n`,
        openSha256: created.sha256,
      })
    ).json();
    expect(
      (await c.tool("notes_set_meta", { path: "ai/plan.md", meta: { tags: ["anneal"] }, openSha256: saved.sha256 }))
        .isError,
    ).toBe(false);
    expect((await c.tool("notes_read", { path: "ai/plan.md" })).json().meta).toEqual({
      title: "AI plan",
      tags: ["anneal"],
    });
    expect((await c.tool("search", { query: "slowly" })).json()).toMatchObject([{ kind: "local", ref: "ai/plan.md" }]);
    expect(
      (await c.tool("notes_list", {})).json().map((n: { path: string; status: string }) => [n.path, n.status]),
    ).toEqual([
      ["ai/plan.md", "unpublished"],
      ["pub.md", "published"],
    ]);

    // eLabFTW: read-only list / view / duplicate
    expect((await c.tool("remote_list", { entityType: "experiments", refresh: true })).json()).toMatchObject([
      { id, title: "Published" },
    ]);
    expect((await c.tool("remote_view", { entityType: "experiments", id })).json().entity.title).toBe("Published");
    expect(
      (await c.tool("remote_duplicate", { entityType: "experiments", id, path: "copy.md" })).json().text,
    ).toContain("copy.assets/fig.png");

    // Steps: a published Step is human-only; proposals on a published note stay local drafts
    const steps = (await c.tool("steps_list", { path: "pub.md" })).json() as { id: number | null; body: string }[];
    const remoteStep = steps.find((s) => s.body === "measure")!;
    expect(remoteStep.id).not.toBeNull();
    const toggle = await c.tool("steps_add_local", { path: "pub.md", id: remoteStep.id, finished: true });
    expect(toggle.isError).toBe(true);
    expect(toggle.text).toMatch(/human must confirm/);
    const proposed = (await c.tool("steps_add_local", { path: "pub.md", body: "AI: check pH" })).json() as {
      id: number | null;
      localIndex: number | null;
      body: string;
    }[];
    const draft = proposed.find((s) => s.body === "AI: check pH")!;
    expect(draft).toMatchObject({ id: null, phase: "local" });
    expect(
      (await c.tool("steps_add_local", { path: "pub.md", localIndex: draft.localIndex, finished: true })).json(),
    ).toContainEqual(expect.objectContaining({ body: "AI: check pH", finished: true }));

    // dry run: the full preflight, minus the approval handle
    const dry = (await c.tool("publish_dry_run", { path: "pub.md" })).json();
    expect(dry).not.toHaveProperty("reviewId");
    expect(dry).toMatchObject({
      dest: { entityType: "experiments", entityId: id },
      blockers: [],
      steps: [{ body: "AI: check pH", finished: true }],
    });
    expect(dry.attachments).toMatchObject([{ relPath: "fig.png", action: "reuse" }]);
    const planSha = (await c.tool("notes_read", { path: "ai/plan.md" })).json().sha256;
    await c.tool("notes_set_meta", { path: "ai/plan.md", meta: { category: "Nope" }, openSha256: planSha });
    expect((await c.tool("publish_dry_run", { path: "ai/plan.md" })).json().blockers).toEqual([
      'unknown category "Nope"',
    ]);

    // resources: the notes as text/markdown
    const res = (await c.request("resources/list")).result.resources as { uri: string }[];
    expect(res.map((r) => r.uri)).toContain("elabox://notes/ai/plan.md");
    expect((await c.request("resources/read", { uri: "elabox://notes/ai/plan.md" })).result.contents[0].text).toContain(
      "Cool slowly",
    );

    expect(await c.close()).toBe(0);
    expect(c.lines.every((m) => m.jsonrpc === "2.0" && m.id !== undefined)).toBe(true);
    expect(c.stderr()).toBe("elabox mcp: headless\n");
    expect(e.fake.requests.slice(baseline).filter((r) => r.method !== "GET")).toEqual([]);
    expect(e.fake.steps.map((s) => s.body)).toEqual(["measure"]);
  });

  test("attaches to the running owner's socket when one is live (no credentials needed)", async () => {
    const e = await env({ "a.md": "# A\n" });
    const server = await daemon(e);
    const c = mcp(e.root, NO_CREDENTIALS);
    await c.request("initialize", {});
    expect((await c.tool("notes_list", {})).json()).toMatchObject([{ path: "a.md" }]);
    expect(await c.close()).toBe(0);
    expect(c.stderr()).toBe(`elabox mcp: attached to ${server.socketPath}\n`);
  });

  test("a headless MCP session claims workspace ownership so a concurrent App cannot open a second save queue", async () => {
    const e = await env({ "a.md": "# A\n" });
    e.closeApp();
    const c = mcp(e.root, { ELAB_BASE_URL: e.fake.url, ELAB_API_KEY: OWNER_KEY });
    await c.request("initialize", {});
    await expect(createApp({ notesDir: e.root, baseUrl: e.fake.url, apiKey: OWNER_KEY, ...nodeNet })).rejects.toThrow(
      /already owns this workspace/,
    );
    expect(await c.close()).toBe(0);
    const after = await createApp({ notesDir: e.root, baseUrl: e.fake.url, apiKey: OWNER_KEY, ...nodeNet });
    after.close();
  });
});

describe("remote_get_attachment and --attach-only", () => {
  /** A remote entry with two uploads, created straight on the fake server. */
  async function seed(url: string) {
    const H = { Authorization: OWNER_KEY };
    const res = await fetch(`${url}/api/v2/experiments`, { method: "POST", headers: H, body: "{}" });
    const id = Number(res.headers.get("location")!.split("/").pop());
    const up = async (name: string, bytes: string) => {
      const fd = new FormData();
      fd.set("file", new File([bytes], name));
      const r = await fetch(`${url}/api/v2/experiments/${id}/uploads`, { method: "POST", headers: H, body: fd });
      return Number(r.headers.get("location")!.split("/").pop());
    };
    return { id, csv: await up("run.csv", "t,v\n1,2\n"), xyz: await up("mol.xyz", "1\nH\nH 0 0 0\n") };
  }

  test("attached to the owner or headless (online cache, offline pin): a read-only local file with the original extension", async () => {
    const e = await env({ "a.md": "# A\n" });
    const creds = { ELAB_API_KEY: OWNER_KEY, ELAB_BASE_URL: e.fake.url };
    const { id, csv, xyz } = await seed(e.fake.url);
    // started before elabox: it answers, and finds the owner once there is one
    const attached = mcp(e.root, NO_CREDENTIALS, ["--attach-only"]);
    await attached.request("initialize", {});
    expect(await attached.tool("notes_list", {})).toMatchObject({
      isError: true,
      text: expect.stringMatching(/not running/),
    });
    await daemon(e);
    const got = (await attached.tool("remote_get_attachment", { entityType: "experiments", id, uploadId: csv })).json();
    expect(got).toMatchObject({ realName: "run.csv", pinned: false, textPreview: "t,v\n1,2\n", mimeType: "text/csv" });
    expect(got.path).toMatch(/[/\\]cache[/\\]experiments[/\\]\d+[/\\]\d+[/\\]attachment\.csv$/);
    expect(readFileSync(got.path, "utf8")).toBe("t,v\n1,2\n");
    expect(statSync(got.path).mode & 0o777).toBe(0o444);
    expect(await attached.close()).toBe(0);
    expect(attached.stderr()).toContain("attaches to the running elabox");

    await e.app.call("remote.pin", { entityType: "experiments", id });
    for (const c of cleanups.splice(2)) await c(); // stop the daemon
    e.closeApp();
    await e.fake.stop(); // off campus: the headless MCP boots from the verified account and reads the pin
    const headless = mcp(e.root, creds);
    await headless.request("initialize", {});
    const pinned = (
      await headless.tool("remote_get_attachment", { entityType: "experiments", id, uploadId: xyz })
    ).json();
    expect(pinned).toMatchObject({ realName: "mol.xyz", pinned: true, textPreview: "1\nH\nH 0 0 0\n" });
    expect(pinned.path).toMatch(/[/\\]pins[/\\]experiments[/\\]\d+[/\\]\d+[/\\]attachment\.xyz$/);
    expect(await headless.close()).toBe(0);
    expect(headless.stderr()).toBe("elabox mcp: headless\n");
  });
});

describe("eLabFTW comments and appends (MCP + CLI)", () => {
  test("comments_list / `elabox comments` and notes_append: visible notes only, CAS, byte-exact appends, never a mutating request", async () => {
    const CRLF = "---\r\ntitle: CRLF\r\n# keep this comment\r\nx-unknown: [1, 2]\r\n---\r\n\r\nfirst line";
    const e = await env({
      "pub.md": "---\ntitle: Pub\n---\n\nbody\n",
      "crlf.md": CRLF,
      "empty.md": "",
      "notes.txt": "plain\n",
      "fig.png": "png\n",
      "dir.md/inner.md": "# inner\n",
      ".hidden.md": "secret\n",
    });
    symlinkSync(join(e.root, "pub.md"), join(e.root, "link.md"));
    await e.app.call("publish.approve", {
      reviewId: (await e.app.call("publish.review", { path: "pub.md" })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(e.app, "pub.md");
    const id = e.app.binding("pub.md")!.entityId!;
    const at = "2026-12-01 10:00:00";
    const row = { item_id: id, type: "experiments" as const, userid: 1, created_at: at };
    e.fake.comments.push(
      { ...row, id: 900, comment: "line one\r\nline two\n\nend", fullname: "Owner\nContract" },
      { ...row, id: 901, comment: "", fullname: "Owner Contract" },
    );
    const comments = [
      { id: 900, comment: "line one\r\nline two\n\nend", fullname: "Owner\nContract", created_at: at },
      { id: 901, comment: "", fullname: "Owner Contract", created_at: at },
    ];
    const ws = ["--workspace", e.root];
    const creds = { ELAB_API_KEY: OWNER_KEY, ELAB_BASE_URL: e.fake.url };
    const lines = `${at}\tOwner Contract\tline one line two end\n${at}\tOwner Contract\t(empty)\n`;

    // CLI attached to the running owner (in-process; the subprocess boundary is covered under "CLI")
    await daemon(e);
    expect(await run(["comments", "pub.md", ...ws])).toMatchObject({ code: 0, out: lines });
    expect(await run(["comments", "./pub.md", ...ws])).toMatchObject({ code: 0, out: lines });
    for (const path of ["dir.md", "fig.png", "link.md"])
      expect(await run(["comments", path, ...ws]), path).toMatchObject({
        code: 1,
        err: expect.stringMatching(/no such note/),
      });
    for (const c of cleanups.splice(2)) await c();
    e.closeApp();
    const baseline = e.fake.requests.length;

    // CLI headless: JSON keeps every field verbatim; unbound notes have none; a missing note is an error
    expect(JSON.parse((await run(["comments", "pub.md", "--json", ...ws], creds)).out)).toMatchObject(comments);
    expect(await run(["comments", "pub.md", ...ws], creds)).toMatchObject({ code: 0, out: lines });
    expect(await run(["comments", "crlf.md", ...ws], creds)).toMatchObject({ code: 0, out: "" });
    expect(await run(["comments", "missing.md", ...ws], creds)).toMatchObject({
      code: 1,
      err: expect.stringMatching(/no such note/),
    });
    expect(
      await run(
        ["append", "link.md", "--if-sha", sha256(readFileSync(join(e.root, "pub.md"), "utf8")), "--text", "x", ...ws],
        creds,
      ),
    ).toMatchObject({ code: 1, err: expect.stringMatching(/no such note/) });

    const c = mcp(e.root, creds);
    await c.request("initialize", {});
    expect((await c.tool("comments_list", { path: "pub.md" })).json()).toMatchObject(comments);
    expect((await c.tool("comments_list", { path: "./pub.md" })).json()).toMatchObject(comments);
    expect((await c.tool("comments_list", { path: "crlf.md" })).json()).toEqual([]);
    for (const path of [".hidden.md", "link.md", "dir.md", "notes.txt", "../x.md", "missing.md", 42]) {
      const r = await c.tool("comments_list", { path });
      expect(r.isError, String(path)).toBe(true);
      expect(r.text).toMatch(/no such note|hidden or outside path|path must be a string/);
    }

    // notes_append: argument types first, then a stale openSha256 never touches the disk
    const disk = (p: string) => readFileSync(join(e.root, p), "utf8");
    const append = (path: unknown, text: unknown, openSha256: unknown) =>
      c.tool("notes_append", { path, text, openSha256 });
    expect((await append("crlf.md", 1, sha256(CRLF))).text).toBe("text must be a string");
    expect((await append("crlf.md", "x", null)).text).toBe("openSha256 must be a 64-char hex sha256");
    expect((await append(["crlf.md"], "x", sha256(CRLF))).text).toBe("path must be a string");
    const stale = await append("crlf.md", "clobber", "0".repeat(64));
    expect(stale).toMatchObject({ isError: true, text: expect.stringMatching(/^conflict: .*now [0-9a-f]{64}/) });
    expect((await append("link.md", "x", sha256(disk("pub.md")))).isError).toBe(true);
    expect(disk("crlf.md")).toBe(CRLF);
    expect(disk("pub.md")).toBe("---\ntitle: Pub\n---\n\nbody\n");

    // CRLF frontmatter, comments and unknown keys stay byte-for-byte; one newline separates only when missing
    const one = (await append("crlf.md", "second line\n", sha256(CRLF))).json();
    expect(disk("crlf.md")).toBe(`${CRLF}\nsecond line\n`);
    expect(one).toEqual({ path: "crlf.md", sha256: sha256(disk("crlf.md")) });
    const two = (await append("crlf.md", "third", one.sha256)).json();
    expect(disk("crlf.md")).toBe(`${CRLF}\nsecond line\nthird`);
    expect((await append("crlf.md", "", two.sha256)).json().sha256).toBe(two.sha256);
    expect(disk("crlf.md")).toBe(`${CRLF}\nsecond line\nthird`);
    expect((await append("empty.md", "x", sha256(""))).json().sha256).toBe(sha256("x"));
    expect(disk("empty.md")).toBe("x");

    expect(await c.close()).toBe(0);
    expect(e.fake.requests.slice(baseline).filter((r) => r.method !== "GET")).toEqual([]);
    const after = await createApp({ notesDir: e.root, baseUrl: e.fake.url, apiKey: OWNER_KEY, ...nodeNet });
    cleanups.push(() => after.close());
    for (const p of ["crlf.md", "empty.md", "missing.md"]) expect(after.binding(p), p).toBeNull(); // no phantom bindings
    expect(await after.call("publish.status", { path: "pub.md" })).toMatchObject({ phase: "idle", pending: [] });
  });
});

describe("socket authority boundary, ui.here/openReview, extended CLI, MCP parity, skills & companions", () => {
  test("Unix socket refuses all upstream mutations, relay admin, companion launch, and ui.report with zero eLabFTW writes", async () => {
    const e = await env({ "pub.md": "---\ntitle: Pub\n---\n\nbody\n" });
    await e.app.call("steps.addLocal", { path: "pub.md", body: "remote step" });
    const rev = await e.app.call("publish.review", { path: "pub.md" });
    await e.app.call("publish.approve", { reviewId: rev.reviewId, approvalId: randomUUID() });
    await settle(e.app, "pub.md");
    const step = (await e.app.call("steps.list", { path: "pub.md" })).find((s) => s.id !== null)!;
    const server = await daemon(e);
    const sock = (await attach(server.socketPath))!;
    const baseline = e.fake.requests.length;

    const freshRev = await sock("publish.review", { path: "pub.md" });
    await expect(sock("publish.approve", { reviewId: freshRev.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      /not allowed over the local socket/,
    );
    await expect(sock("publish.resolve", { path: "pub.md", action: "cancel", approvalId: null })).rejects.toThrow(
      /not allowed over the local socket/,
    );
    await expect(sock("steps.addLocal", { path: "pub.md", body: "upstream" })).rejects.toThrow(/draft: true/);
    await expect(sock("steps.addLocal", { path: "pub.md", body: "upstream", draft: false })).rejects.toThrow(
      /draft: true/,
    );
    await expect(
      sock("steps.set", { path: "pub.md", id: step.id, localIndex: null, body: step.body, finished: true }),
    ).rejects.toThrow(/remote step toggles are not allowed/);
    await expect(sock("relay.status", {})).rejects.toThrow(/not allowed over the local socket/);
    await expect(sock("relay.pairing", { open: true })).rejects.toThrow(/not allowed over the local socket/);
    await expect(sock("companion.status", {})).rejects.toThrow(/not allowed over the local socket/);
    await expect(sock("companion.open", { id: "files", dir: "" })).rejects.toThrow(/not allowed over the local socket/);
    await expect(sock("companion.installSkill", {})).rejects.toThrow(/not allowed over the local socket/);
    await expect(
      sock("ui.report", { viewId: "spoof", seq: 1, visible: true, focused: true, note: null, remote: null }),
    ).rejects.toThrow(/not allowed over the local socket/);

    // Allowed draft step over socket succeeds locally without touching eLabFTW
    const stepsAfter = await sock("steps.addLocal", { path: "pub.md", body: "draft step", draft: true });
    const draft = stepsAfter.find((s) => s.body === "draft step")!;
    expect(draft).toMatchObject({ id: null, phase: "local" });
    const toggled = await sock("steps.set", {
      path: "pub.md",
      id: null,
      localIndex: draft.localIndex,
      finished: true,
    });
    expect(toggled.find((s) => s.body === "draft step")?.finished).toBe(true);

    // Zero mutating requests reached eLabFTW
    expect(e.fake.requests.slice(baseline).filter((r) => r.method !== "GET")).toEqual([]);
  });

  test("ui.report / ui.here focus priority, background dirty protection, and ui.openReview GUI signal", async () => {
    const e = await env({ "a.md": "---\ntitle: A\n---\n\nhello\n" });
    const server = await daemon(e);
    const sock = (await attach(server.socketPath))!;

    // No views yet
    expect(await sock("ui.here", {})).toEqual({
      available: false,
      focused: false,
      observedAt: null,
      note: null,
      remote: null,
      folders: [],
      researchRoot: null,
    });

    // Focused visible view beats unfocused visible view
    await e.app.call("ui.report", {
      viewId: "v-unfocused",
      seq: 1,
      visible: true,
      focused: false,
      note: { path: "a.md", sha256: "s1", dirty: false, status: "saved", mode: "rich", selection: null },
      remote: null,
    });
    await e.app.call("ui.report", {
      viewId: "v-focused",
      seq: 1,
      visible: true,
      focused: true,
      note: {
        path: "a.md",
        sha256: "s1",
        dirty: false,
        status: "saved",
        mode: "rich",
        selection: { text: "hello", truncated: false, blockMarkdown: "hello", blockTruncated: false },
      },
      remote: { entityType: "experiments", id: 42 },
    });
    expect(await sock("ui.here", {})).toMatchObject({
      available: true,
      focused: true,
      note: { path: "a.md", dirty: false, status: "saved", selection: { blockMarkdown: "hello" } },
      remote: { entityType: "experiments", id: 42 },
    });

    // Background tab (even hidden) holding dirty/conflict state for the same note protects it
    await e.app.call("ui.report", {
      viewId: "v-unfocused",
      seq: 2,
      visible: false,
      focused: false,
      note: { path: "a.md", sha256: "s1", dirty: true, status: "conflict", mode: "raw", selection: null },
      remote: null,
    });
    expect(await sock("ui.here", {})).toMatchObject({
      available: true,
      note: { path: "a.md", dirty: true, status: "conflict" },
    });

    // When the user switches focus to an external agent (both tabs unfocused), a background tab heartbeat
    // must NOT overtake the tab that was most recently focused
    await e.app.call("ui.report", {
      viewId: "v-focused",
      seq: 2,
      visible: true,
      focused: false,
      note: { path: "a.md", sha256: "s1", dirty: false, status: "saved", mode: "rich", selection: null },
      remote: { entityType: "experiments", id: 42 },
    });
    await e.app.call("ui.report", {
      viewId: "v-older",
      seq: 1,
      visible: true,
      focused: false,
      note: null,
      remote: null,
    });
    expect(await sock("ui.here", {})).toMatchObject({
      available: true,
      focused: false,
      note: { path: "a.md" },
      remote: { entityType: "experiments", id: 42 },
    });
    await e.app.call("ui.report", {
      viewId: "v-older",
      seq: 2,
      visible: false,
      focused: false,
      closed: true,
      note: null,
      remote: null,
    });

    // Closing the focused view falls back to the occluded (`visible: false`) live window (e.g. macOS window behind maximized T3 Code)
    await e.app.call("ui.report", {
      viewId: "v-focused",
      seq: 10,
      visible: false,
      focused: false,
      closed: true,
      note: null,
      remote: null,
    });
    // Out-of-order late report (`seq: 9`) after close tombstone (`seq: 10`) MUST NOT resurrect `v-focused`
    await e.app.call("ui.report", {
      viewId: "v-focused",
      seq: 9,
      visible: true,
      focused: true,
      note: { path: "a.md", sha256: "s1", dirty: false, status: "saved", mode: "rich", selection: null },
      remote: { entityType: "experiments", id: 99 },
    });
    expect(await sock("ui.here", {})).toMatchObject({
      available: true,
      focused: false,
      note: { path: "a.md", dirty: true, status: "conflict" },
      remote: null,
    });

    // Closing the remaining window leaves zero live views -> available: false
    await e.app.call("ui.report", {
      viewId: "v-unfocused",
      seq: 3,
      visible: false,
      focused: false,
      closed: true,
      note: null,
      remote: null,
    });
    expect((await sock("ui.here", {})).available).toBe(false);

    // ui.openReview reports openedInGui: false without SSE UI client, true with one
    const noGui = await sock("ui.openReview", { path: "a.md" });
    expect(noGui.openedInGui).toBe(false);
    expect(noGui.review.path).toBe("a.md");

    const ac = new AbortController();
    const sse = await server.handleFetch(new Request("http://app/events", { signal: ac.signal }));
    const reader = sse.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toBe(": connected\n\n");
    const withGui = await sock("ui.openReview", { path: "a.md" });
    expect(withGui.openedInGui).toBe(true);
    expect((await reader.read()).value).toBe(`data: ${JSON.stringify({ type: "ui.openReview", path: "a.md" })}\n\n`);
    ac.abort();
    expect((await reader.read()).done).toBe(true);
  });

  test("CLI --help, --skill, skills install (symlink dedup + marker safety + refresh), the configured notes folder, and full subcommand set", async () => {
    // --help, -h, help, --skill need no workspace or credentials
    expect(await run(["--help"])).toMatchObject({ code: 0, out: expect.stringContaining("elabox —") });
    expect(await run(["-h"])).toMatchObject({ code: 0, out: expect.stringContaining("here [--json]") });
    expect(await run(["help"])).toMatchObject({ code: 0, out: expect.stringContaining("skills") });
    expect(await run(["--skill"])).toMatchObject({ code: 0, out: `${SKILL_MD.trimEnd()}\n` });

    // skills install with parent-dir detection (~/.cursor without ~/.cursor/skills yet), symlink dedup, and unmanaged marker protection
    const fakeHome = mkdtempSync(join(tmpdir(), "elabox-home-"));
    const agentsDir = join(fakeHome, ".agents", "skills");
    const claudeParent = join(fakeHome, ".claude");
    const codexDir = join(fakeHome, ".codex", "skills");
    const cursorParent = join(fakeHome, ".cursor"); // parent exists, skills subdir does not yet exist!
    const antigravityConfig = join(fakeHome, ".gemini", "config");
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(claudeParent, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(cursorParent, { recursive: true });
    mkdirSync(antigravityConfig, { recursive: true });
    symlinkSync(agentsDir, join(claudeParent, "skills")); // symlink to ~/.agents/skills: must be written once!

    const installed = await run(["skills", "install", "--json"], { ...NO_CREDENTIALS, HOME: fakeHome });
    expect(installed.code).toBe(0);
    const instJson = JSON.parse(installed.out) as { written: string[]; skipped: string[] };
    expect(instJson.written).toHaveLength(4); // .agents/skills + .codex/skills + .cursor/skills + .gemini/config/skills (NOT .claude/skills duplicate)
    expect(instJson.skipped).toEqual([]);
    expect(readFileSync(join(agentsDir, "elabox", "SKILL.md"), "utf8")).toContain(SKILL_MARKER);
    expect(readFileSync(join(cursorParent, "skills", "elabox", "SKILL.md"), "utf8")).toContain(SKILL_MARKER);
    expect(readFileSync(join(antigravityConfig, "skills", "elabox", "SKILL.md"), "utf8")).toContain(SKILL_MARKER);

    // Dangling or active symlink at <root>/elabox/SKILL.md is refused (never overwrites symlink target)
    const outsideTarget = join(fakeHome, "do-not-clobber.txt");
    writeFileSync(outsideTarget, "keep me\n", "utf8");
    const opencodeSkills = join(fakeHome, ".config", "opencode", "skills", "elabox");
    mkdirSync(opencodeSkills, { recursive: true });
    symlinkSync(outsideTarget, join(opencodeSkills, "SKILL.md"));
    expect((await run(["skills", "install", "--replace"], { ...NO_CREDENTIALS, HOME: fakeHome })).code).toBe(1);
    expect(readFileSync(outsideTarget, "utf8")).toBe("keep me\n");
    rmSync(join(opencodeSkills, "SKILL.md"));

    // Unmanaged SKILL.md without marker is refused unless --replace
    const customPath = join(codexDir, "elabox", "SKILL.md");
    writeFileSync(customPath, "# hand-written custom skill\n", "utf8");
    const refused = await run(["skills", "install"], { ...NO_CREDENTIALS, HOME: fakeHome });
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/--replace/);
    expect(readFileSync(customPath, "utf8")).toBe("# hand-written custom skill\n");

    // refreshInstalledSkills updates ONLY outdated managed files and never touches unmanaged or missing ones
    writeFileSync(join(agentsDir, "elabox", "SKILL.md"), `${SKILL_MARKER}\nold version\n`, "utf8");
    const refreshed = refreshInstalledSkills(fakeHome);
    expect(refreshed).toEqual([join(agentsDir, "elabox", "SKILL.md")]);
    expect(readFileSync(join(agentsDir, "elabox", "SKILL.md"), "utf8")).toBe(SKILL_MD);
    expect(readFileSync(customPath, "utf8")).toBe("# hand-written custom skill\n");

    // --replace overwrites unmanaged SKILL.md
    expect((await run(["skills", "install", "--replace"], { ...NO_CREDENTIALS, HOME: fakeHome })).code).toBe(0);
    expect(readFileSync(customPath, "utf8")).toBe(SKILL_MD);

    // --project installs to <cwd>/.agents/skills/elabox/SKILL.md
    const projDir = mkdtempSync(join(tmpdir(), "elabox-proj-"));
    expect(
      (await run(["skills", "install", "--project"], { ...NO_CREDENTIALS, HOME: fakeHome }, { cwd: projDir })).code,
    ).toBe(0);
    expect(readFileSync(join(projDir, ".agents", "skills", "elabox", "SKILL.md"), "utf8")).toBe(SKILL_MD);

    // `elabox here --json` with no running owner does NOT demand ELAB_API_KEY
    const noOwnerHere = await run(["here", "--json"], NO_CREDENTIALS, { cwd: projDir });
    expect(noOwnerHere.code).toBe(0);
    expect(JSON.parse(noOwnerHere.out)).toEqual({
      available: false,
      focused: false,
      observedAt: null,
      note: null,
      remote: null,
      folders: [],
      researchRoot: null,
    });

    // Notes folder from config.json + full CLI subcommands over socket
    const e = await env({ "sub/note.md": "---\ntitle: Note\n---\n\nline 1\n", "sub/fig.png": PNG });
    // Seed a remote entry with an upload on the fake server
    const H = { Authorization: OWNER_KEY };
    const rCreate = await fetch(`${e.fake.url}/api/v2/experiments`, { method: "POST", headers: H, body: "{}" });
    const remoteId = Number(rCreate.headers.get("location")!.split("/").pop());
    const fd = new FormData();
    fd.set("file", new File(["a,b\n1,2\n"], "data.csv"));
    const rUp = await fetch(`${e.fake.url}/api/v2/experiments/${remoteId}/uploads`, {
      method: "POST",
      headers: H,
      body: fd,
    });
    const uploadId = Number(rUp.headers.get("location")!.split("/").pop());

    await daemon(e);
    const subDir = join(e.root, "sub");

    // a `.elabox` in a parent folder means nothing: only config.json names the notes folder
    const configDir = mkdtempSync(join(tmpdir(), "elabox-config-"));
    const CONFIGURED = { ...NO_CREDENTIALS, HOME: fakeHome, ELABOX_CONFIG_DIR: configDir };
    expect((await run(["status"], CONFIGURED, { cwd: subDir })).err).toMatch(/no running elabox/);
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ notesDir: e.root }));
    const statusJson = JSON.parse((await run(["status", "--json"], CONFIGURED, { cwd: subDir })).out) as {
      path: string;
    }[];
    expect(statusJson.map((n) => n.path)).toEqual(["sub/note.md"]);

    // read, append --if-sha --stdin, meta --if-sha, save --if-sha, new --text
    const read1 = JSON.parse((await run(["read", "sub/note.md", "--json"], CONFIGURED, { cwd: subDir })).out) as {
      sha256: string;
      text: string;
    };
    // Empty/missing `--text` followed by `--json` or `--stdin` MUST fail, never overwrite the note with `"--json"`
    expect(
      (
        await run(["save", "sub/note.md", "--if-sha", read1.sha256, "--text", "--json"], CONFIGURED, {
          cwd: subDir,
        })
      ).code,
    ).toBe(1);
    expect(readFileSync(join(e.root, "sub/note.md"), "utf8")).toBe(read1.text);
    // Socket refuses creating phantom bindings via steps on non-existent notes or notes.save with empty sha
    expect((await run(["steps", "ghost.md", "--add", "phantom"], CONFIGURED, { cwd: subDir })).code).toBe(1);
    expect(e.app.binding("ghost.md")).toBeNull();
    expect((await run(["save", "ghost.md", "--if-sha", "", "--text", "hi"], CONFIGURED, { cwd: subDir })).code).toBe(1);

    // Non-UTF-8 prefix bytes are preserved byte-for-byte by `append`
    const nonUtf8 = Buffer.from([0x82, 0xa0, 0x0a]); // Shift_JIS "あ\n"
    writeFileSync(join(e.root, "sub/rawbytes.md"), nonUtf8);
    expect(
      (
        await run(["append", "sub/rawbytes.md", "--if-sha", sha256(nonUtf8), "--text", "tail\n"], CONFIGURED, {
          cwd: subDir,
        })
      ).code,
    ).toBe(0);
    expect(readFileSync(join(e.root, "sub/rawbytes.md")).equals(Buffer.concat([nonUtf8, Buffer.from("tail\n")]))).toBe(
      true,
    );
    const app1 = JSON.parse(
      (
        await run(["append", "sub/note.md", "--if-sha", read1.sha256, "--stdin", "--json"], CONFIGURED, {
          cwd: subDir,
          stdinText: "line 2\n",
        })
      ).out,
    ) as { sha256: string };
    expect(readFileSync(join(e.root, "sub/note.md"), "utf8")).toContain("line 2\n");

    const meta1 = JSON.parse(
      (
        await run(
          [
            "meta",
            "sub/note.md",
            "--if-sha",
            app1.sha256,
            "--title",
            "Renamed",
            "--category",
            "Synthesis",
            "--tags",
            "t1, t2",
            "--links",
            `experiments/${remoteId}`,
            "--json",
          ],
          CONFIGURED,
          { cwd: subDir },
        )
      ).out,
    ) as { sha256: string };
    const meta2 = JSON.parse(
      (
        await run(["meta", "sub/note.md", "--if-sha", meta1.sha256, "--clear-category", "--json"], CONFIGURED, {
          cwd: subDir,
        })
      ).out,
    ) as { sha256: string };
    const read2 = JSON.parse((await run(["read", "sub/note.md", "--json"], CONFIGURED, { cwd: subDir })).out) as {
      meta: Record<string, unknown>;
      sha256: string;
    };
    expect(read2.meta).toEqual({ title: "Renamed", tags: ["t1", "t2"], links: [`experiments/${remoteId}`] });

    const saved1 = JSON.parse(
      (
        await run(
          [
            "save",
            "sub/note.md",
            "--if-sha",
            meta2.sha256,
            "--text",
            "---\ntitle: Saved\n---\n\n![f](fig.png)\n",
            "--json",
          ],
          CONFIGURED,
          {
            cwd: subDir,
          },
        )
      ).out,
    ) as { sha256: string };
    expect(saved1.sha256).toHaveLength(64);
    expect(
      JSON.parse((await run(["attachments", "sub/note.md", "--json"], CONFIGURED, { cwd: subDir })).out).local,
    ).toMatchObject([{ relPath: "sub/fig.png" }]);

    // new --text
    const created = JSON.parse(
      (
        await run(["new", "sub/created.md", "--title", "Created", "--text", "Hello body\n", "--json"], CONFIGURED, {
          cwd: subDir,
        })
      ).out,
    ) as { text: string };
    expect(created.text).toContain("Hello body\n");

    // view, attachment, pin, unpin
    expect(
      JSON.parse((await run(["view", `experiments/${remoteId}`, "--json"], CONFIGURED, { cwd: subDir })).out).entity.id,
    ).toBe(remoteId);
    const attPath = (
      await run(["attachment", `experiments/${remoteId}`, String(uploadId)], CONFIGURED, { cwd: subDir })
    ).out.trim();
    expect(readFileSync(attPath, "utf8")).toBe("a,b\n1,2\n");
    expect(
      JSON.parse((await run(["pin", `experiments/${remoteId}`, "--json"], CONFIGURED, { cwd: subDir })).out).pinned,
    ).toBe(true);
    expect(
      JSON.parse((await run(["unpin", `experiments/${remoteId}`, "--json"], CONFIGURED, { cwd: subDir })).out).pinned,
    ).toBe(false);

    // review over socket shows GUI approval hint (not publish --approve); publish over socket is refused
    const revOut = (await run(["review", "sub/note.md"], CONFIGURED, { cwd: subDir })).out;
    expect(revOut).toContain("approve in elabox GUI: elabox review sub/note.md --open");
    expect(revOut).not.toContain("elabox publish");
    expect(await run(["publish", "sub/note.md", "--approve", "abc"], CONFIGURED, { cwd: subDir })).toMatchObject({
      code: 1,
      err: expect.stringMatching(/not allowed over the local socket/),
    });

    // MCP parity: here, remote_pin, remote_unpin, publish_open_review (strips reviewId)
    const c = mcp(e.root, CONFIGURED, ["--attach-only"]);
    await c.request("initialize", {});
    expect((await c.tool("here", {})).json()).toMatchObject({ available: false });
    expect((await c.tool("remote_pin", { entityType: "experiments", id: remoteId })).json()).toMatchObject({
      pinned: true,
    });
    expect((await c.tool("remote_unpin", { entityType: "experiments", id: remoteId })).json()).toEqual({
      pinned: false,
    });
    const openRev = (await c.tool("publish_open_review", { path: "sub/note.md" })).json();
    expect(openRev).not.toHaveProperty("reviewId");
    expect(openRev).toMatchObject({ path: "sub/note.md", openedInGui: false });
    expect(await c.close()).toBe(0);
  });

  test("companions: childEnv strips secrets/unsafe overrides, 8-app detection, Antigravity never uses agy, Claude Desktop platform rules", () => {
    const prevKey = process.env.ELAB_API_KEY;
    const prevElec = process.env.ELECTRON_RUN_AS_NODE;
    process.env.ELAB_API_KEY = "secret";
    process.env.ELECTRON_RUN_AS_NODE = "1";
    try {
      const envMap = childEnv({
        SAFE_VAR: "ok",
        ELAB_EXTRA: "no",
        LD_PRELOAD: "/evil.so",
        DYLD_INSERT_LIBRARIES: "/evil.dylib",
        NODE_OPTIONS: "--require /evil.js",
        PATH: "/evil/bin",
        BASH_ENV: "/evil.sh",
        PYTHONPATH: "/evil/py",
      });
      expect(envMap.SAFE_VAR).toBe("ok");
      for (const blocked of [
        "ELAB_API_KEY",
        "ELECTRON_RUN_AS_NODE",
        "ELAB_EXTRA",
        "LD_PRELOAD",
        "DYLD_INSERT_LIBRARIES",
        "NODE_OPTIONS",
        "BASH_ENV",
        "PYTHONPATH",
      ])
        expect(envMap[blocked]).toBeUndefined();
      expect(envMap.PATH).not.toBe("/evil/bin");
    } finally {
      if (prevKey === undefined) delete process.env.ELAB_API_KEY;
      else process.env.ELAB_API_KEY = prevKey;
      if (prevElec === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
      else process.env.ELECTRON_RUN_AS_NODE = prevElec;
    }

    // macOS: checks BOTH /Applications and ~/Applications, prefers Codex.app, never uses `agy`
    const home = "/Users/tester";
    const macFiles = new Set([
      "/Applications/Codex.app",
      `${home}/Applications/T3 Code.app`,
      `${home}/Applications/Antigravity.app`,
      "/Applications/Claude.app",
      "/Applications/Cursor.app",
      "/Applications/Visual Studio Code.app",
      "/Applications/Zed.app",
    ]);
    const macEnv = {
      platform: "darwin" as const,
      home,
      exists: (p: string) => macFiles.has(p),
      which: (bin: string) => (bin === "agy" || bin === "claude" ? `/usr/local/bin/${bin}` : null),
    };
    expect(detectCompanions("/ws", macEnv).map((a) => [a.id, a.label])).toEqual([
      ["t3", "T3 Code"],
      ["codex", "Codex"],
      ["antigravity", "Antigravity"],
      ["claude", "Claude"],
      ["cursor", "Cursor"],
      ["vscode", "VS Code"],
      ["zed", "Zed"],
      ["files", "Finder"],
    ]);
    expect(resolveCompanionLaunch("t3", "/ws", macEnv)).toEqual([
      "open",
      ["-a", `${home}/Applications/T3 Code.app`, "/ws"],
    ]);
    expect(resolveCompanionLaunch("codex", "/ws", macEnv)).toEqual(["open", ["-a", "/Applications/Codex.app", "/ws"]]);
    expect(resolveCompanionLaunch("antigravity", "/ws", macEnv)).toEqual([
      "open",
      ["-a", `${home}/Applications/Antigravity.app`, "/ws"],
    ]);
    expect(resolveCompanionLaunch("claude", "/ws", macEnv)).toEqual(["/usr/local/bin/claude", ["--desktop"]]);

    // CRITICAL: Antigravity MUST NOT launch `agy` even when `agy` is on PATH and Antigravity.app/antigravity are absent
    const agyOnlyEnv = {
      platform: "darwin" as const,
      home,
      exists: () => false,
      which: (bin: string) => (bin === "agy" ? "/usr/local/bin/agy" : null),
    };
    expect(resolveCompanionLaunch("antigravity", "/ws", agyOnlyEnv)).toBeNull();
    expect(detectCompanions("/ws", agyOnlyEnv).map((a) => a.id)).toEqual(["files"]);

    // Linux: Claude Desktop is NOT advertised even when `claude` CLI is present
    const linuxEnv = {
      platform: "linux" as const,
      home: "/home/tester",
      exists: () => false,
      which: (bin: string) => (["claude", "codex", "antigravity", "xdg-open"].includes(bin) ? `/usr/bin/${bin}` : null),
    };
    expect(detectCompanions("/ws", linuxEnv).map((a) => [a.id, a.label])).toEqual([
      ["codex", "Codex"],
      ["antigravity", "Antigravity"],
      ["files", "Files"],
    ]);
    expect(resolveCompanionLaunch("claude", "/ws", linuxEnv)).toBeNull();
    expect(resolveCompanionLaunch("codex", "/ws", linuxEnv)).toEqual(["/usr/bin/codex", ["app", "/ws"]]);
    expect(resolveCompanionLaunch("antigravity", "/ws", linuxEnv)).toEqual(["/usr/bin/antigravity", ["/ws"]]);
  });
});
