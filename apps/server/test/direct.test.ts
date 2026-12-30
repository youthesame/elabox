/**
 * The port other devices reach this computer on without a relay: whom Tailscale vouches for, and what the port
 * answers to whom. The connection's ends are injected, for a test's own are always loopback; everything else is
 * real sockets.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { REMOTE_ACCESS, type RpcMethod, type ServerEvent } from "@elabox/protocol";
import { FakeElabServer } from "@elabox/testkit";
import { createApp } from "../src/app.ts";
import { identify, type Ends } from "../src/tailscale.ts";
import { nodeNet, OWNER_KEY, tempWorkspace, xlsxOf } from "./helpers.ts";
import { DESK, fakeTailnet, ME, peer, PHONE } from "./tailnet.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const ENDS: Ends = { local: DESK, remote: PHONE, remotePort: 50_000 };
const NOTE = "---\ntitle: Alpha\n---\n\nhello\n";

describe("whom Tailscale vouches for", () => {
  const who = (t: ReturnType<typeof fakeTailnet>, ends: Partial<Ends> = {}, accept = () => true) =>
    identify(t.run, { ...ENDS, ...ends }, accept);

  test("another device of the same login, by its stable id", async () => {
    expect(await who(fakeTailnet())).toEqual({ id: "phone", name: "phone" });
  });

  test.each<[string, (t: ReturnType<typeof fakeTailnet>) => void]>([
    ["another user", (t) => (t.status.Peer = { a: peer("phone", PHONE, { UserID: 2002 }) })],
    ["another user according to whois alone", (t) => (t.node.User = 2002)],
    ["another machine according to whois", (t) => (t.node.StableID = "other")],
    ["a tagged machine", (t) => (t.status.Peer!.a!.Tags = ["tag:server"])],
    ["a machine whois calls tagged", (t) => (t.node.Tags = ["tag:server"])],
    ["a machine shared in", (t) => (t.status.Peer!.a!.ShareeNode = true)],
    ["a machine shared by another user", (t) => (t.status.Peer!.a!.AltSharerUserID = 7)],
    ["a machine whois calls shared", (t) => (t.node.Sharer = 7)],
    ["an address no peer has", (t) => (t.status.Peer = {})],
    ["a host that is tagged itself", (t) => (t.status.Self!.Tags = ["tag:server"])],
    ["a host that is logged out", (t) => (t.status.BackendState = "NeedsLogin")],
  ])("never %s", async (_name, change) => {
    const t = fakeTailnet();
    change(t);
    expect(await who(t)).toBeNull();
  });

  test("never this computer itself, loopback, the LAN, or a login the user did not allow", async () => {
    const t = fakeTailnet();
    expect(await who(t, { remote: DESK })).toBeNull();
    expect(await who(t, { local: "100.64.0.9" })).toBeNull();
    expect(await who(t, {}, () => false)).toBeNull();
    t.asked.length = 0;
    for (const ip of ["127.0.0.1", "::1", "192.168.1.5", "100.128.0.1"]) {
      expect(await who(t, { remote: ip })).toBeNull();
      expect(await who(t, { local: ip })).toBeNull();
    }
    expect(t.asked).toEqual([]); // nothing to ask about
  });

  test("a CLI that fails decides nothing", async () => {
    const t = fakeTailnet();
    t.broken = true;
    expect(await who(t)).toBe("unknown");
  });
});

/** The app with its port open, reached as `ends` says; `elsewhere` answers what is asked of others than eLabFTW. */
async function host(elsewhere: (url: string) => Response = () => new Response(null, { status: 404 })) {
  const fake = new FakeElabServer();
  await fake.start();
  const tail = fakeTailnet();
  const root = tempWorkspace({ "a.md": NOTE });
  const web = tempWorkspace({
    "index.html": "<p>app</p>",
    "app.js": "1",
    "assets/font.woff2": "w",
    "assets/w.mjs": "1",
  });
  const ends = { ...ENDS };
  const app = await createApp({
    notesDir: root,
    researchRoot: null,
    baseUrl: fake.url,
    apiKey: OWNER_KEY,
    ...nodeNet,
    transport: async (url, init) => (url.startsWith(fake.url) ? nodeNet.transport(url, init) : elsewhere(url)),
    webDir: web,
    tailscale: tail.run,
    ends: () => ends,
  });
  cleanups.push(async () => {
    app.close();
    await fake.stop();
  });
  await app.startRemote();
  const { port } = await app.call("direct.set", { enabled: true, port: 0 });
  const name = `desk.tail1.ts.net:${port}`;
  const get = (path: string, o: { method?: string; host?: string } = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((ok, ko) => {
      const req = request(
        { host: "127.0.0.1", port, path, method: o.method ?? "GET", headers: { Host: o.host ?? name } },
        (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, body }));
        },
      );
      req.on("error", ko);
      req.end();
    });
  /** A WebSocket and all it hears; `open` is the HTTP status when it was refused. */
  const dial = (path: string, o: { origin?: string; host?: string } = {}) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
      headers: { Host: o.host ?? name },
      ...(o.origin !== undefined && { origin: o.origin }),
    });
    const heard: any[] = [];
    cleanups.push(() => ws.terminate());
    ws.on("message", (b: Buffer) => heard.push(JSON.parse(b.toString("utf8"))));
    ws.on("error", () => {});
    const open = new Promise<number | "open" | "cut">((ok) => {
      ws.on("open", () => ok("open"));
      ws.on("unexpected-response", (_q, res) => ok(res.statusCode!));
      ws.on("close", () => ok("cut"));
    });
    const closed = new Promise<void>((ok) => ws.on("close", () => ok()));
    let id = 0;
    const call = async (method: RpcMethod, params: unknown = {}) => {
      const n = ++id;
      ws.send(JSON.stringify({ id: n, method, params }));
      return vi.waitFor(() => {
        const r = heard.find((m) => m.id === n);
        if (!r) throw new Error(`no answer to ${method}`);
        return r as { ok: boolean; error?: string; result?: any };
      });
    };
    return { ws, heard, open, closed, call };
  };
  const page = async () => {
    const p = dial("/t/ws", { origin: `http://${name}` });
    await vi.waitFor(() => expect(p.heard[0]).toMatchObject({ ready: true }));
    return p;
  };
  return { app, tail, ends, root, port, name, get, dial, page };
}

describe("the page in the tailnet (/t)", () => {
  test("serves the built app and nothing else, under this computer's Tailscale names only", async () => {
    const h = await host();
    const index = await h.get("/t/");
    expect([index.status, index.body]).toEqual([200, "<p>app</p>"]);
    expect(index.headers).toMatchObject({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
    expect(index.headers["content-security-policy"]).toMatch(/frame-ancestors 'none'; base-uri 'none'/);
    expect((await h.get("/t/app.js")).headers["cache-control"]).toBe("no-cache");
    expect((await h.get("/t/assets/font.woff2")).headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect((await h.get("/t/app.js")).body).toBe("1");
    // the worker of pdf.js and its image decoders
    expect((await h.get("/t/assets/w.mjs")).headers["content-type"]).toBe("text/javascript");
    expect(index.headers["content-security-policy"]).toContain("script-src 'self' 'wasm-unsafe-eval';");
    expect((await h.get("/t")).headers.location).toBe("/t/");
    for (const host of [`desk:${h.port}`, `${DESK}:${h.port}`]) expect((await h.get("/t/", { host })).status).toBe(200);
    for (const host of [`127.0.0.1:${h.port}`, `evil.example:${h.port}`, "desk.tail1.ts.net", `phone:${h.port}`])
      expect((await h.get("/t/", { host })).status, host).toBe(404);
    for (const path of ["/", "/rpc", "/events", "/asset?path=a.md", "/upload", "/tx/"])
      expect(await h.get(path), path).toMatchObject({ status: 404, body: "" });
    expect((await h.get("/t/../../../../../../etc/hosts")).body).toBe("<p>app</p>"); // no way out of the build
    expect((await h.get("/rpc", { method: "POST" })).status).toBe(404);
    expect((await h.get("/t/", { method: "POST" })).status).toBe(404);
    for (const local of ["127.0.0.1", "192.168.1.2", "100.64.0.9"]) {
      h.ends.local = local;
      expect((await h.get("/t/")).status, local).toBe(404);
    }
  });

  test("its socket needs the page's own Origin and a device of the user; a CLI that does not answer hangs up without a verdict", async () => {
    const h = await host();
    const own = `http://${h.name}`;
    for (const origin of [undefined, "null", "https://evil.example", `https://${h.name}`, "elabox://app"])
      expect(await h.dial("/t/ws", { origin }).open, String(origin)).toBe(403);
    expect(await h.dial("/t/ws", { origin: "http://evil.example", host: "evil.example" }).open).toBe(403);
    expect(await h.dial("/rpc", { origin: own }).open).toBe(404);

    h.tail.status.Peer!.a!.UserID = 2002;
    const other = h.dial("/t/ws", { origin: own });
    await other.closed;
    expect(other.heard).toEqual([{ denied: "tailscale" }]);
    h.tail.status.Peer!.a!.UserID = ME;

    h.ends.remote = DESK; // another account of this very computer
    const self = h.dial("/t/ws", { origin: own });
    await self.closed;
    expect(self.heard).toEqual([{ denied: "tailscale" }]);
    h.ends.remote = PHONE;

    expect((await h.get("/t/")).status).toBe(200); // the status is fresh: only the question who it is fails now
    h.tail.broken = true;
    const cut = h.dial("/t/ws", { origin: own });
    expect(await cut.open).toBe("cut");
    expect(cut.heard).toEqual([]);
    h.tail.broken = false;
    await h.page();
  });

  test("gives what the host allows such devices, never the host's own methods, and registers nothing", async () => {
    const h = await host();
    const p = await h.page();
    expect(p.heard[0]).toEqual({ ready: true, access: "operate" });
    expect((await p.call("notes.open", { path: "a.md" })).result.text).toBe(NOTE);
    for (const [m, access] of Object.entries(REMOTE_ACCESS))
      if (access === "host")
        expect(await p.call(m as RpcMethod), m).toMatchObject({
          ok: false,
          error: expect.stringMatching(/host itself/),
        });
    expect((await p.call("session.info")).result.notesDir).toBeNull();
    const seen: string[] = [];
    h.app.events.on("event", (e: ServerEvent) => seen.push(e.type));
    await h.app.call("ui.openReview", { path: "a.md" });
    await h.app.call("remote.refresh", { entityType: "experiments" });
    await vi.waitFor(() => expect(p.heard).toContainEqual({ event: { type: "remote.changed" } }));
    expect(seen).toContain("ui.openReview");
    expect(p.heard.map((m) => m.event?.type)).not.toContain("ui.openReview");
    expect((await h.app.call("relay.status", {})).devices).toEqual([]);
    expect((await h.app.call("direct.status", {})).tailscale.nodes).toMatchObject([
      { nodeId: "phone", access: "operate", connected: true },
    ]);
  });

  test("a device asks about papers only while the host lets its lookup be, and cannot turn it on itself", async () => {
    const out: string[] = [];
    const csl = { headers: { "content-type": "application/vnd.citationstyles.csl+json" } };
    const h = await host((url) => {
      out.push(url);
      return new Response('{"title":"T"}', csl);
    });
    await h.app.call("direct.set", { tailscaleAccess: "read" });
    const p = await h.page();
    const key = "doi:10.1234/x";
    await h.app.call("config.set", { paperLookup: false });
    await vi.waitFor(() => expect(p.heard).toContainEqual({ event: { type: "remote.changed" } }));
    expect((await p.call("papers", { keys: [key] })).result).toEqual({ papers: { [key]: null } });
    expect(await p.call("config.set", { paperLookup: true })).toMatchObject({ ok: false, error: /host itself/ });
    expect((await p.call("papers", { keys: [key] })).result).toEqual({ papers: { [key]: null } });
    expect(out).toEqual([]);
    await h.app.call("config.set", { paperLookup: true });
    expect((await p.call("papers", { keys: [key] })).result.papers[key]).toMatchObject({ title: "T" });
    expect(out).toEqual(["https://doi.org/10.1234/x"]);
  });

  test("a downgrade, a block and OFF reach a live page at once, and an unfinished upload is gone", async () => {
    const h = await host();
    const p = await h.page();
    const chunk = { uploadId: crypto.randomUUID(), dir: "assets", name: "late.bin", base64: "AAAA" };
    expect(await p.call("asset.put", { ...chunk, offset: 0, done: false })).toMatchObject({ ok: true });
    await h.app.call("direct.set", { tailscaleAccess: "read" });
    await vi.waitFor(() => expect(p.heard).toContainEqual({ ready: true, access: "read" }));
    for (const m of ["asset.put", "notes.save", "history.list", "history.get", "bookings.create"] as const)
      expect(await p.call(m, { ...chunk, offset: 3, done: true })).toMatchObject({ ok: false, error: /only read/ });
    await h.app.call("direct.setNode", { nodeId: "phone", access: "operate" });
    await vi.waitFor(() => expect(p.heard.at(-1)).toEqual({ ready: true, access: "operate" }));
    expect((await p.call("asset.put", { ...chunk, offset: 3, done: true })).ok).toBe(false); // begun before: forgotten
    const files = existsSync(join(h.root, "assets")) ? readdirSync(join(h.root, "assets")) : [];
    expect(files).not.toContain("late.bin");
    expect(readFileSync(join(h.root, "a.md"), "utf8")).toBe(NOTE);

    await h.app.call("direct.setNode", { nodeId: "phone", access: "blocked" });
    await p.closed;
    expect(p.heard.at(-1)).toEqual({ denied: "tailscale" });
    const again = h.dial("/t/ws", { origin: `http://${h.name}` });
    await again.closed;
    expect(again.heard).toEqual([{ denied: "tailscale" }]);

    await h.app.call("direct.setNode", { nodeId: "phone", access: null });
    const q = await h.page();
    await h.app.call("direct.set", { tailscaleAccess: "off" });
    await q.closed;
    expect(q.heard.at(-1)).toEqual({ denied: "tailscale" });
    expect((await h.get("/t/")).status).toBe(404);

    await h.app.call("direct.set", { tailscaleAccess: "operate" });
    const r = await h.page();
    await h.app.call("direct.set", { enabled: false });
    await r.closed;
    await expect(h.get("/t/")).rejects.toThrow(/ECONNREFUSED/);
  });

  test("a device that only reads gets cards of visible notes, and never what lies in the research folder, not even in an answer under way", async () => {
    const h = await host();
    writeFileSync(join(h.root, ".secret.md"), "secret");
    const p = await h.page();
    const since = "2026-01-01T00:00:00.000Z";
    expect(await p.call("files.fresh", { path: "a.md", since })).toMatchObject({ ok: true, result: [] });
    expect(await p.call("files.fresh", { path: ".secret.md", since })).toMatchObject({ ok: false });

    let answer = () => {};
    const asked = new Promise<void>((started) => {
      h.app.handlers["files.fresh"] = () =>
        new Promise((ok) => {
          answer = () => ok([{ path: "research:p/x.png", kind: "file", size: 1, modifiedAt: since }]);
          started();
        });
    });
    const late = p.call("files.fresh", { path: "a.md", since });
    await asked;
    await h.app.call("direct.set", { tailscaleAccess: "read" });
    answer();
    expect(await late).toMatchObject({ ok: false, error: /only read/ });
    expect(await p.call("files.fresh", { path: "a.md", since })).toMatchObject({ ok: false, error: /only read/ });

    // H2: mid-flight downgrade also blocks unreferenced asset.get responses, while an already-committed write reports its real outcome
    await h.app.call("direct.set", { tailscaleAccess: "operate" });
    await h.app.upload("assets", "only-operate.png", new Uint8Array([1, 2, 3]));
    await h.app.upload("assets", "only-operate.xlsx", xlsxOf());
    const operateOnly = {
      "asset.get": { path: "assets/only-operate.png", offset: 0, length: 3 },
      "asset.office": { path: "assets/only-operate.xlsx" },
      "asset.peek": { path: "assets/only-operate.xlsx" },
    } as const;
    for (const [m, params] of Object.entries(operateOnly) as ["asset.get", { path: string }][]) {
      await h.app.call("direct.set", { tailscaleAccess: "operate" });
      expect(await p.call(m, params)).toMatchObject({ ok: true });
      let releaseAsset = () => {};
      const origAsset = h.app.handlers[m];
      const assetStarted = new Promise<void>((started) => {
        h.app.handlers[m] = async (arg) => {
          started();
          await new Promise<void>((r) => (releaseAsset = r));
          return origAsset(arg);
        };
      });
      const lateAsset = p.call(m, params);
      await assetStarted;
      await h.app.call("direct.set", { tailscaleAccess: "read" });
      releaseAsset();
      expect(await lateAsset, m).toMatchObject({ ok: false, error: /only read/ });
      h.app.handlers[m] = origAsset;
      expect(await p.call(m, params), m).toMatchObject({ ok: false, error: /not attached to a visible note/ });
      expect(await p.call(m, { reviewId: "x", slotId: 1 } as never), m).toMatchObject({
        ok: false,
        error: /only read/,
      });
    }

    // H1: mid-flight downgrade also blocks history.list and history.get responses
    await h.app.call("direct.set", { tailscaleAccess: "operate" });
    await h.app.call("notes.open", { path: "a.md" });
    const [ver] = await h.app.call("history.list", { path: "a.md" });
    let releaseHist = () => {};
    const origHist = h.app.handlers["history.get"];
    const histStarted = new Promise<void>((started) => {
      h.app.handlers["history.get"] = async (arg) => {
        started();
        await new Promise<void>((r) => (releaseHist = r));
        return origHist(arg);
      };
    });
    const lateHist = p.call("history.get", { path: "a.md", kind: ver!.kind, id: ver!.id });
    await histStarted;
    await h.app.call("direct.set", { tailscaleAccess: "read" });
    releaseHist();
    expect(await lateHist).toMatchObject({ ok: false, error: /only read/ });
    h.app.handlers["history.get"] = origHist;

    const of = [{ path: "a.md" }, { path: ".secret.md" }, { path: "../a.md" }, { path: "a.txt" }];
    const { result } = await p.call("cards", { of });
    expect(result).toEqual([{ excerpt: "hello", image: null, steps: null, facts: [] }, null, null, null]);
    expect(JSON.stringify(p.heard)).not.toMatch(/research:p|"secret"/);
  });

  test("logged in to another account, everything stops until the user allows it again", async () => {
    const h = await host();
    const p = await h.page();
    h.tail.status.CurrentTailnet!.Name = "other@example.com";
    h.tail.status.Self!.UserID = h.tail.status.Peer!.a!.UserID = 3003;
    const late = h.dial("/t/ws", { origin: `http://${h.name}` }); // the first to be asked about sees the change
    await late.closed;
    expect(late.heard).toEqual([{ denied: "tailscale" }]);
    await p.closed;
    expect((await h.app.call("direct.status", {})).tailscale).toMatchObject({ state: "changed", link: null });
    // back in the old account it stays stopped: only the user decides
    h.tail.status.CurrentTailnet!.Name = "me@example.com";
    h.tail.status.Self!.UserID = h.tail.status.Peer!.a!.UserID = ME;
    const back = h.dial("/t/ws", { origin: `http://${h.name}` });
    expect(await back.open).toBe(403);
    await h.app.call("direct.set", { tailscaleAccess: "operate" });
    await h.page();
  });

  test("rejects non-string RPC methods, preserves account pin on CLI failure, hides unreferenced file events from readers, and drops peers that become tagged", async () => {
    const h = await host();
    const p = await h.page();
    await h.app.call("direct.set", { tailscaleAccess: "read" });
    await vi.waitFor(() => expect(p.heard).toContainEqual({ ready: true, access: "read" }));
    for (const bad of [["session.info"], ["asset.get"], 123, null]) {
      expect(await p.call(bad as unknown as RpcMethod, { path: "a.md" })).toMatchObject({ ok: false });
    }
    // unreferenced file events are not leaked to read-only sessions, and folder names are redacted
    await h.app.upload("assets", "unreferenced-secret.csv", new Uint8Array([1]));
    await h.app.call("files.mkdir", { path: "private-folder" });
    await vi.waitFor(() => expect(p.heard).toContainEqual({ event: { type: "notes.changed", path: "" } }));
    expect(p.heard.some((m) => m.event?.path === "assets/unreferenced-secret.csv")).toBe(false);
    expect(p.heard.some((m) => m.event?.path === "private-folder")).toBe(false);

    // CLI failure during direct.set preserves the pinned account instead of clearing pin to null
    h.tail.broken = true;
    await h.app.call("direct.set", { tailscaleAccess: "operate" });
    h.tail.broken = false;
    h.tail.status.CurrentTailnet!.Name = "attacker@example.com";
    h.tail.status.Self!.UserID = h.tail.status.Peer!.a!.UserID = 9999;
    expect((await h.app.call("direct.status", {})).tailscale).toMatchObject({ state: "changed", link: null });
    await h.app.revalidateDirect();
    await p.closed;

    // re-authorize, connect, then mark the connected peer tagged and revalidate
    await h.app.call("direct.set", { tailscaleAccess: "operate" });
    const q = await h.page();
    h.tail.status.Peer!.a!.Tags = ["tag:server"];
    await h.app.revalidateDirect();
    await q.closed;
    expect(q.heard.at(-1)).toEqual({ denied: "tailscale" });
  });
});

describe("the socket of the desktop app (/ws)", () => {
  test("no page of a browser gets in, and only a few may be undecided at a time", async () => {
    const h = await host();
    for (const origin of [undefined, `http://${h.name}`, "https://evil.example", "null"])
      expect(await h.dial("/ws", { origin }).open, String(origin)).toBe(403);
    const eight = Array.from({ length: 8 }, () => h.dial("/ws", { origin: "elabox://app" }));
    for (const c of eight) expect(await c.open).toBe("open");
    expect(await h.dial("/ws", { origin: "elabox://app" }).open).toBe(503);
    eight[0]!.ws.terminate();
    await vi.waitFor(async () => expect(await h.dial("/ws", { origin: "elabox://app" }).open).toBe("open"));
  });

  test("says who it is to the user's own Tailscale devices only, and a frame that is no handshake ends it", async () => {
    const h = await host();
    const ask = async () => {
      const c = h.dial("/ws", { origin: "elabox://app" });
      await c.open;
      c.ws.send('{"t":"who"}');
      await c.closed;
      return c.heard.flatMap((m) => (m.d ? [JSON.parse(m.d)] : []));
    };
    const { fingerprint } = await h.app.call("relay.status", {});
    expect(await ask()).toMatchObject([{ t: "here", fp: fingerprint }]);
    h.ends.remote = "192.168.1.7";
    expect(await ask()).toEqual([]);
    const c = h.dial("/ws", { origin: "elabox://app" });
    await c.open;
    c.ws.send(JSON.stringify({ id: 1, method: "notes.list", params: {} }));
    await c.closed;
    expect(JSON.stringify(c.heard)).not.toContain("Alpha");
  });
});
