/**
 * Server ↔ workerd ↔ remote app, end to end: the real App (against the fake eLabFTW) deploys through a mock
 * Cloudflare API whose script upload boots the bundled Worker in workerd (miniflare) with exactly the
 * bindings that were uploaded; the phone is the PWA's own `DeviceSession` (apps/web/src/remote.ts).
 * Every frame crossing the relay is recorded: none may carry note content in the clear.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { MAX_CHUNK, parseTarget, REMOTE_ACCESS, type DeviceAccess, type ServerEvent } from "@elabox/protocol";
import { FakeElabServer } from "@elabox/testkit";
import { createApp, type App } from "../../../apps/server/src/app.ts";
import { CF_API } from "../../../apps/server/src/deploy.ts";
import type { Net } from "../../../apps/server/src/transport.ts";
import { AppSocket } from "../../../apps/server/test/tailnet.ts";
import { DeviceSession, openKv, parsePairing, type Conn, type Kv, type Paired } from "../../../apps/web/src/remote.ts";
import { importFile, inlineAssets, readHead, setTransport, uploadAsset } from "../../../apps/web/src/rpc.ts";
import { startRelay, type Relay } from "./harness.ts";

const OWNER_KEY = "elabox-contract-owner-key";
const SECRET_TITLE = "Secret synthesis Zr-MOF";
const NOTE = `---\ntitle: ${SECRET_TITLE}\n---\n\nYield **83 %** after reflux.\n\n![fig](assets/fig.png)\n\n[raw data](assets/data.csv)\n\n![leak](assets/leak.png)\n`;
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("figure-bytes-e2e"),
]);
const CSV = "time,temp\n0,25\n60,80\n";
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="9" height="9"/></svg>';
/** Two and a bit chunks, no two alike. */
const BIG = Buffer.from(Array.from({ length: 2 * MAX_CHUNK + 77 }, (_, i) => (i * 31 + (i >> 12)) & 255));
/** 温度,収率 as an instrument's Windows software writes it. */
const SJIS = Buffer.from([0x89, 0xb7, 0x93, 0x78, 0x2c, 0x8e, 0xfb, 0x97, 0xa6]);

/** What the host answers to a method above the device's access. */
const REFUSED = /may only read|only available on the host itself/;
/** What it answers for a path that is no note of its notes folder: never more than the path itself. */
const UNSEEN = /^(no such note|hidden or outside path|symlink leads to a hidden or outside path): /;

const frames: string[] = [];
const record = (ws: WebSocket) => {
  ws.addEventListener("message", (e) => frames.push(String(e.data)));
  const send = ws.send.bind(ws);
  ws.send = (d) => {
    frames.push(typeof d === "string" ? d : Buffer.from(d as ArrayBuffer).toString("utf8"));
    send(d);
  };
  return ws;
};
/** The phone's WebSocket, recording what it sends and receives. */
class PhoneSocket extends WebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    record(this);
  }
}

let fake: FakeElabServer;
let app: App;
let root: string;
let research: string;
let relay: Relay | null = null;
let pairingUrl: string;
let closed = false;
const closeApp = () => {
  if (!closed) app.close();
  closed = true;
};
const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
const local = (url: string) =>
  url.replace(/^(https|wss):\/\/[a-z0-9-]+\.lab\.workers\.dev/, (_m, s: string) =>
    s === "https" ? relay!.origin : relay!.origin.replace(/^http/, "ws"),
  );

/** Cloudflare's API answered here; `*.workers.dev` routed to workerd once the script is "uploaded". */
const net: Net = {
  async transport(url, init) {
    if (!url.startsWith(CF_API)) return fetch(local(url), init);
    const path = url.slice(CF_API.length);
    if (path.startsWith("/accounts?")) return ok([{ id: "acc" }]);
    if (path.endsWith("/subscriptions")) return ok([]);
    if (path.endsWith("/workers/subdomain")) return ok({ subdomain: "lab" });
    if (/\/scripts\/[a-z0-9-]+$/.test(path)) {
      const meta = JSON.parse(await ((init.body as FormData).get("metadata") as Blob).text()) as {
        bindings: { name: string; text?: string }[];
      };
      const binding = (n: string) => meta.bindings.find((b) => b.name === n)!.text!;
      relay = await startRelay({ urlKey: binding("URL_KEY"), hostKey: binding("HOST_KEY") });
      return ok({});
    }
    return ok(null);
  },
  webSocket: (url, protocols) => record(new WebSocket(local(url), protocols)),
};

const wsUrl = () => `${relay!.origin.replace(/^http/, "ws")}/s/${relay!.urlKey}/ws`;
const deviceKey = () => `device:${parsePairing(pairingUrl)!}`;
const sessions: DeviceSession[] = [];
function phone(name: string, kv: Kv, paired: Paired | null) {
  const s = new DeviceSession({
    routes: [wsUrl()],
    kv,
    hostFp: parsePairing(pairingUrl)!,
    name,
    paired,
    onChange: () => {},
    WebSocketImpl: PhoneSocket,
  });
  sessions.push(s);
  return s.start();
}
const until = (s: DeviceSession, conn: Conn) =>
  vi.waitFor(() => expect(s.state.conn).toBe(conn), { timeout: 15_000, interval: 20 });

/** Open the window, pair, compare the codes on both screens, approve. */
async function pair(name: string, access: DeviceAccess = "read") {
  const kv = openKv();
  await app.call("relay.pairing", { open: true });
  const s = phone(name, kv, null);
  await until(s, "pairing");
  const pending = await vi.waitFor(async () => {
    const p = (await app.call("relay.status", {})).pairing.pending.find((x) => x.name === name);
    expect(p).toBeDefined();
    return p!;
  });
  expect(pending.sas).toBe(s.state.sas); // the commitment-bound 6-digit code agrees on host and phone
  // S14: host reconnect re-announces the phone's existing relay `cid`, so the host must mint a fresh `attemptId` for the new SAS handshake
  const firstAttemptId = pending.attemptId;
  app.reconnectRelay();
  const refreshed = await vi.waitFor(async () => {
    const p = (await app.call("relay.status", {})).pairing.pending.find((x) => x.name === name);
    expect(p).toBeDefined();
    expect(p!.attemptId).not.toBe(firstAttemptId);
    return p!;
  });
  await until(s, "pairing");
  expect(refreshed.sas).toBe(s.state.sas);
  await expect(
    app.call("relay.decide", { deviceId: refreshed.deviceId, attemptId: firstAttemptId, decision: access }),
  ).rejects.toThrow(/セッションが更新/);
  await app.call("relay.decide", { deviceId: refreshed.deviceId, attemptId: refreshed.attemptId, decision: access });
  await until(s, "online");
  await app.call("relay.pairing", { open: false });
  return { s, kv, deviceId: refreshed.deviceId };
}

beforeAll(async () => {
  fake = new FakeElabServer();
  await fake.start();
  root = mkdtempSync(join(tmpdir(), "elabox-e2e-"));
  for (const [p, c] of Object.entries({
    "exp/a.md": NOTE,
    "exp/assets/fig.png": PNG,
    "exp/assets/data.csv": CSV,
    ".secret": "TOP_SECRET_ENV=1",
    "exp/unreferenced.txt": "NOT_IN_NOTE",
  })) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  symlinkSync(join(root, ".secret"), join(root, "exp/assets/leak.png"));
  symlinkSync(join(root, "exp/a.md"), join(root, "exp/link.md"));
  mkdirSync(join(root, "exp/dir.md"));
  research = mkdtempSync(join(tmpdir(), "elabox-e2e-research-"));
  for (const [p, c] of Object.entries({
    "261224_acene/fig.svg": SVG,
    "261224_acene/big.bin": BIG,
    "261224_acene/run.csv": Buffer.concat([SJIS, Buffer.from("\n1,2\n".repeat(20_000))]),
    "261224_acene/.env": "RESEARCH_SECRET",
  })) {
    mkdirSync(dirname(join(research, p)), { recursive: true });
    writeFileSync(join(research, p), c);
  }
  app = await createApp({
    notesDir: root,
    researchRoot: research,
    baseUrl: fake.url,
    apiKey: OWNER_KEY,
    ...net,
  });
  const r = await app.call("relay.deploy", { cfToken: "cf-e2e-token", slug: "elabox-e2e" });
  if (!("status" in r)) throw new Error("one account: nothing to choose");
  pairingUrl = r.status.pairingUrl!;
  await app.startRemote();
  await vi.waitFor(async () => expect((await app.call("relay.status", {})).connected).toBe(true), { timeout: 15_000 });
});

afterAll(async () => {
  for (const s of sessions) s.stop();
  closeApp();
  await relay?.stop();
  await fake.stop();
});

describe("Server ↔ workerd ↔ remote app", () => {
  test("the host's signed SPA generation is what the relay serves to phones", async () => {
    const res = await fetch(`${relay!.base}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(readFileSync(new URL("../../../apps/web/dist/index.html", import.meta.url), "utf8"));
    expect((await fetch(`${relay!.base}sw.js`)).headers.get("content-type")).toMatch(/javascript/);
    const inter = readdirSync(new URL("../../../apps/web/dist/assets/", import.meta.url)).find((n) =>
      /^InterVariable-.+\.woff2$/.test(n),
    );
    expect((await fetch(`${relay!.base}assets/${inter}`)).headers.get("content-type")).toBe("font/woff2");
  });

  test("outside the pairing window a new phone is turned away", async () => {
    const s = phone("stranger", openKv(), null);
    await until(s, "denied");
    expect((await app.call("relay.status", {})).devices).toEqual([]);
  });

  test("pairing for reading → RPC over E2EE, attachments included; everything else is refused; nothing readable crosses the relay", async () => {
    const { s } = await pair("lab-phone");
    expect((await app.call("relay.status", {})).devices.map((d) => d.name)).toEqual(["lab-phone"]);

    expect((await s.call("notes.list", {})).map((n) => n.title)).toEqual([SECRET_TITLE]);
    const note = await s.call("notes.open", { path: "exp/a.md" });
    expect(note.text).toBe(NOTE);
    expect(await s.call("steps.list", { path: "exp/a.md" })).toEqual([]);
    expect(await s.call("comments.list", { path: "exp/a.md" })).toEqual([]); // unbound: none, and no binding row
    expect(app.binding("exp/a.md")).toBeNull();
    expect(await s.call("remote.list", { entityType: "experiments" })).toEqual([]);
    const png = await s.call("asset.get", { path: "exp/assets/fig.png" });
    expect(png.type).toBe("image/png");
    expect(Buffer.from(png.base64, "base64")).toEqual(PNG);
    const csv = await s.call("asset.get", { path: "exp/assets/data.csv" });
    expect(Buffer.from(csv.base64, "base64").toString()).toBe(CSV);

    // what a reading device sees of this computer names none of its folders
    expect(await s.call("session.info", {})).toMatchObject({ notesDir: null, user: "Owner Contract" });
    const errors = await Promise.all(
      ["exp/none.md", "exp/dir.md"].map((path) => s.call("notes.open", { path }).catch((e: Error) => e.message)),
    );
    expect(JSON.stringify(errors)).not.toContain(root);

    for (const [method, access] of Object.entries(REMOTE_ACCESS))
      if (access !== "read")
        await expect(
          s.call(method as "notes.list", { path: "exp/a.md", text: "pwned", openSha256: note.sha256 } as never),
          method,
        ).rejects.toThrow(REFUSED);
    // Hidden files, unreferenced files, nonexistent paths and path-injected entity args are refused
    await expect(s.call("notes.open", { path: ".secret" })).rejects.toThrow(/hidden/);
    await expect(s.call("asset.get", { path: ".secret" })).rejects.toThrow(/hidden/);
    await expect(s.call("asset.get", { reviewId: "rev", slotId: 1 })).rejects.toThrow(/only read/);
    await expect(s.call("asset.get", { path: "exp/assets/leak.png" })).rejects.toThrow(/symlink leads/); // S1: referenced symlink blocked
    await expect(s.call("asset.get", { path: "exp/unreferenced.txt" })).rejects.toThrow(/not attached/);
    await expect(
      s.call("notes.open", { path: "exp/unreferenced.txt", entityType: "experiments" } as never),
    ).rejects.toThrow(UNSEEN);
    // an external edit dropping the reference revokes the asset at once (same size and inode: only mtime/ctime tell)
    writeFileSync(join(root, "exp/a.md"), NOTE.replace("](assets/fig.png)", "](assets/fig.pnx)"));
    await expect(s.call("asset.get", { path: "exp/assets/fig.png" })).rejects.toThrow(/not attached/);
    writeFileSync(join(root, "exp/a.md"), NOTE);
    expect((await s.call("asset.get", { path: "exp/assets/fig.png" })).type).toBe("image/png");
    await expect(s.call("steps.list", { path: "items/future.md" })).rejects.toThrow(UNSEEN);
    expect(app.binding("items/future.md")).toBeNull(); // S4: no phantom binding row created
    for (const path of [".secret", "exp/link.md", "exp/dir.md", "exp/assets/data.csv", "../a.md", "items/future.md"])
      await expect(s.call("comments.list", { path }), path).rejects.toThrow(UNSEEN);
    await expect(s.call("comments.list", { path: 7 as never })).rejects.toThrow(/path must be a string/);
    for (const path of ["exp/link.md", "exp/dir.md", "items/future.md"]) expect(app.binding(path), path).toBeNull();
    await expect(s.call("remote.view", { entityType: "../users/me" as never, id: 1 })).rejects.toThrow(
      /invalid entityType/,
    );
    await expect(
      s.call("asset.get", { entityType: "experiments", id: "1/../../users/me" as never, uploadId: 1 }),
    ).rejects.toThrow(/invalid id/);
    expect(readFileSync(join(root, "exp/a.md"), "utf8")).toBe(NOTE);
    expect(s.state.conn).toBe("online"); // a refused method is an answer, not a disconnect

    const wire = frames.join("\n");
    expect(frames.length).toBeGreaterThan(10);
    for (const secret of [
      SECRET_TITLE,
      "reflux",
      "exp/a.md",
      "fig.png",
      "time,temp",
      PNG.toString("base64"),
      "figure-bytes",
    ])
      expect(wire).not.toContain(secret);
  });

  test("a paired phone reconnects with its stored key and no approval; revocation cuts the live session and clears the key", async () => {
    const { s, kv, deviceId } = await pair("second-phone");
    const stored = await kv.get<Paired>(deviceKey());
    expect(stored?.deviceId).toBe(deviceId);
    s.stop();

    const again = phone("second-phone", kv, stored!); // the window is closed: only device authentication lets it in
    await until(again, "online");
    expect((await again.call("notes.list", {})).length).toBe(1);

    await app.call("relay.revoke", { deviceId });
    await until(again, "denied");
    expect(await kv.get(deviceKey())).toBeUndefined();
    expect((await app.call("relay.status", {})).devices.map((d) => d.deviceId)).not.toContain(deviceId);

    const revoked = phone("second-phone", openKv(), stored!);
    await until(revoked, "denied");
  });

  test("a device let to operate writes notes, reads the research folder and moves files in chunks; the host's own methods stay the host's", async () => {
    const { s } = await pair("desk", "operate");
    expect(s.state.access).toBe("operate");
    const made = await s.call("notes.create", { path: "exp/desk.md", title: "Desk", entityType: "experiments" });
    const text = `${made.text}\n![plot](research:261224_acene/fig.svg)\n`;
    expect(await s.call("notes.save", { path: made.path, text, openSha256: made.sha256 })).toMatchObject({ ok: true });
    expect(readFileSync(join(root, "exp/desk.md"), "utf8")).toBe(text);
    expect((await s.call("notes.list", {})).find((n) => n.path === made.path)?.folders).toEqual(["261224_acene"]);
    const names = (await s.call("files.list", { dir: "research:261224_acene" })).entries.map((f) => f.path);
    expect(names.sort()).toEqual(["big.bin", "fig.svg", "run.csv"].map((n) => `research:261224_acene/${n}`));
    await expect(s.call("asset.get", { path: "research:261224_acene/.env" })).rejects.toThrow(/hidden/);
    await expect(
      s.call("notes.save", {
        path: "exp/unreferenced.txt",
        text: "pwned",
        openSha256: "0".repeat(64),
        entityType: "experiments",
      } as never),
    ).rejects.toThrow(UNSEEN);
    for (const [method, access] of Object.entries(REMOTE_ACCESS))
      if (access === "host") await expect(s.call(method as "notes.list", {}), method).rejects.toThrow(REFUSED);

    setTransport(s); // the app's own file helpers, over this session
    try {
      const big = [];
      let version: string | undefined;
      for (let offset = 0; offset < BIG.length; offset += MAX_CHUNK) {
        const c = await s.call("asset.get", {
          path: "research:261224_acene/big.bin",
          offset,
          ...(version && { version }),
        });
        ({ version } = c);
        big.push(Buffer.from(c.base64, "base64"));
      }
      expect(big.map((c) => c.length)).toEqual([MAX_CHUNK, MAX_CHUNK, 77]);
      expect(Buffer.concat(big).equals(BIG)).toBe(true);
      const head = await readHead({ path: "research:261224_acene/run.csv" });
      expect(head.more).toBe(true);
      expect(head.text.startsWith("温度,収率\n1,2\n")).toBe(true);

      const up = await uploadAsset("exp/assets", new Blob([BIG]), "大きい (1).bin");
      expect(readFileSync(join(root, up.path)).equals(BIG)).toBe(true);
      const again = await uploadAsset("exp/assets", new Blob([BIG]), "大きい (1).bin"); // a retry makes no second copy
      expect(again.path).toBe(up.path);
      // a path of the client's own disk is never sent to the host
      vi.stubGlobal("elaboxDesktop", { pathForFile: () => join(research, "261224_acene/fig.svg") });
      expect(await importFile("exp/assets", new File([SVG], "mine.svg"))).toBe("exp/assets/mine.svg");

      // an SVG is drawn from a data: URL, from the live file and from the bytes a review froze
      const url = `data:image/svg+xml;base64,${Buffer.from(SVG).toString("base64")}`;
      const review = await s.call("publish.review", { path: made.path });
      expect(review.attachments.map((x) => x.relPath)).toEqual(["research:261224_acene/fig.svg"]);
      writeFileSync(join(research, "261224_acene/fig.svg"), "<svg/>");
      const frozen = inlineAssets(`<img src="/review-asset/${review.reviewId}/1">`)!;
      expect(frozen.now).toBe("<img>");
      expect(await frozen.all()).toBe(`<img src="${url}" data-src="/review-asset/${review.reviewId}/1">`);
      writeFileSync(join(research, "261224_acene/fig.svg"), SVG);
      const src = "/asset?path=research%3A261224_acene%2Ffig.svg&amp;max=9";
      const live = inlineAssets(`<img SRC = "${src}">`)!;
      expect(await live.all()).toBe(`<img src="${url}" data-src="${src}">`);
    } finally {
      setTransport(null);
      vi.unstubAllGlobals();
    }
  });

  test("the host raises and lowers what a connected device may do, without breaking its pairing", async () => {
    const { s, kv, deviceId } = await pair("tablet");
    const conns: Conn[] = [];
    const seen = setInterval(() => conns.push(s.state.conn), 5);
    const save = async () => {
      const n = await s.call("notes.open", { path: "exp/a.md" });
      return s.call("notes.save", { path: "exp/a.md", text: n.text, openSha256: n.sha256 });
    };
    try {
      await expect(save()).rejects.toThrow(REFUSED);
      for (const access of ["operate", "read", "operate"] as const) {
        await app.call("relay.setAccess", { deviceId, access });
        await vi.waitFor(() => expect(s.state.access).toBe(access));
        if (access === "operate") expect(await save()).toMatchObject({ ok: true });
        else await expect(save()).rejects.toThrow(REFUSED);
      }
    } finally {
      clearInterval(seen);
    }
    expect(new Set(conns)).toEqual(new Set(["online"]));
    expect((await kv.get<Paired>(deviceKey()))?.deviceId).toBe(deviceId);
    // an upload begun while it could operate is not finished once it may not
    const uploadId = crypto.randomUUID();
    const chunk = { uploadId, dir: "exp/assets", name: "late.bin", base64: "AAAA" };
    await s.call("asset.put", { ...chunk, offset: 0, done: false });
    await app.call("relay.setAccess", { deviceId, access: "read" });
    await expect(s.call("asset.put", { ...chunk, offset: 3, done: true })).rejects.toThrow(REFUSED);
    expect(readdirSync(join(root, "exp/assets"))).not.toContain("late.bin");
  });

  test("a slow request does not hold up a save sent after it", async () => {
    const { s } = await pair("fast", "operate");
    const done: string[] = [];
    fake.delayMs = 400;
    try {
      const n = await s.call("notes.open", { path: "exp/a.md" });
      const slow = s.call("remote.refresh", { entityType: "experiments" }).then(() => done.push("refresh"));
      const quick = s
        .call("notes.save", { path: "exp/a.md", text: n.text, openSha256: n.sha256 })
        .then(() => done.push("save"));
      await Promise.all([slow, quick]);
    } finally {
      fake.delayMs = 0;
    }
    expect(done).toEqual(["save", "refresh"]);
  });

  test("host-local UI events stay on the host: ui.openReview reaches local subscribers, never a paired phone", async () => {
    const { s } = await pair("ui-phone");
    const phoneSaw: string[] = [];
    const hostSaw: string[] = [];
    const off = s.subscribe((e) => phoneSaw.push(e.type));
    const onHost = (e: ServerEvent) => hostSaw.push(e.type);
    app.events.on("event", onHost);
    try {
      await app.call("ui.openReview", { path: "exp/a.md" });
      await app.call("remote.refresh", { entityType: "experiments" }); // sealed in order after any host-local event
      await vi.waitFor(() => expect(phoneSaw).toContain("remote.changed"));
      expect(hostSaw).toEqual(["ui.openReview", "remote.changed"]);
      expect(phoneSaw).not.toContain("ui.openReview");
      await expect(s.call("ui.here" as "notes.list", {})).rejects.toThrow(REFUSED);
      await expect(s.call("ui.report" as "notes.list", {} as never)).rejects.toThrow(REFUSED);
      await expect(s.call("companion.status" as "notes.list", {})).rejects.toThrow(REFUSED);
    } finally {
      off();
      app.events.off("event", onHost);
    }
  });

  test("the service worker stages full bodies in a per-generation cache during install so a mid-body stream error preserves the previous cache", async () => {
    const swCode = await (await fetch(`${relay!.base}sw.js`)).text();
    expect(swCode).toMatch(/self\.__ELAB_GEN = "\d+";/);
    const cachesByGen = new Map<string, Map<string, Response>>();
    cachesByGen.set("elabox-shell-prev", new Map([[relay!.base, new Response("<p>previous working shell</p>")]]));
    const listeners: Record<string, (e: any) => void> = {};
    let skipped = 0;
    const swSelf = {
      registration: { scope: relay!.base },
      location: new URL(relay!.base),
      skipWaiting: async () => {
        skipped++;
      },
      clients: { claim: async () => {} },
      addEventListener: (ev: string, fn: (e: any) => void) => {
        listeners[ev] = fn;
      },
    };
    const cachesMock = {
      keys: async () => [...cachesByGen.keys()],
      delete: async (name: string) => cachesByGen.delete(name),
      open: async (name: string) => {
        let m = cachesByGen.get(name);
        if (!m) {
          m = new Map();
          cachesByGen.set(name, m);
        }
        return {
          put: async (k: Request | string, v: Response) => {
            m!.set(typeof k === "string" ? k : k.url, v.clone());
          },
          match: async (k: Request | string) => m!.get(typeof k === "string" ? k : k.url),
        };
      },
    };
    let failStream = true;
    const flakyFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (failStream && u.includes("/assets/")) {
        // HTTP 200 headers arrive, then body stream fails mid-download!
        return new Response(
          new ReadableStream({
            start(c) {
              c.error(new Error("stream reset mid-body"));
            },
          }),
          { status: 200 },
        );
      }
      return fetch(input, init);
    };
    // oxlint-disable-next-line typescript/no-implied-eval -- sandboxed ServiceWorker script evaluation in test
    new Function("self", "caches", "fetch", "location", swCode)(swSelf, cachesMock, flakyFetch, swSelf.location);
    let failedInstall!: Promise<void>;
    listeners.install!({
      waitUntil: (p: Promise<void>) => {
        failedInstall = p;
      },
    });
    await expect(failedInstall).rejects.toThrow(/stream reset mid-body/); // S11: body failure rejects install and preserves prior generation cache
    expect(skipped).toBe(0);
    expect(await cachesByGen.get("elabox-shell-prev")!.get(relay!.base)!.text()).toBe("<p>previous working shell</p>");
    expect([...cachesByGen.keys()]).toEqual(["elabox-shell-prev"]);

    failStream = false;
    let installed!: Promise<void>;
    listeners.install!({
      waitUntil: (p: Promise<void>) => {
        installed = p;
      },
    });
    await installed;
    expect(skipped).toBe(1);
    const activeCacheName = [...cachesByGen.keys()].find((k) => k !== "elabox-shell-prev")!;
    expect(activeCacheName).toMatch(/^elabox-shell-\d+$/);
    const activeStore = cachesByGen.get(activeCacheName)!;
    expect(activeStore.has(relay!.base)).toBe(true);
    expect([...activeStore.keys()].some((u) => u.includes("/assets/index-"))).toBe(true);

    let activated!: Promise<void>;
    listeners.activate!({
      waitUntil: (p: Promise<void>) => {
        activated = p;
      },
    });
    await activated;
    expect([...cachesByGen.keys()]).toEqual([activeCacheName]); // old cache removed only after new install succeeded & activated

    // S11: an online navigation while a newer HTML exists on the network returns the network HTML WITHOUT overwriting the installed shell cache
    const cachedHtmlBefore = await activeStore.get(relay!.base)!.clone().text();
    let navResp!: Promise<Response>;
    const navReq = { method: "GET", url: relay!.base, mode: "navigate" };
    const newerHtmlFetch = async () =>
      new Response("<!doctype html><script src='./assets/missing-next.js'></script>", { status: 200 });
    swSelf.location = new URL(relay!.base);
    // oxlint-disable-next-line typescript/no-implied-eval -- sandboxed ServiceWorker script evaluation in test
    new Function("self", "caches", "fetch", "location", swCode)(swSelf, cachesMock, newerHtmlFetch, swSelf.location);
    listeners.fetch!({
      request: navReq,
      respondWith: (p: Promise<Response>) => {
        navResp = p;
      },
    });
    expect(await (await navResp).text()).toContain("missing-next.js");
    expect(await activeStore.get(relay!.base)!.clone().text()).toBe(cachedHtmlBefore); // immutable installed cache untouched!
  });

  test("a published note's eLabFTW comments reach the phone read-only", async () => {
    await app.call("notes.create", { path: "exp/bound.md", title: "Bound", entityType: "experiments" });
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: "exp/bound.md" })).reviewId,
      approvalId: crypto.randomUUID(),
    });
    await app.outbox.dispatch(app.binding("exp/bound.md")!.id, "tick");
    const id = app.binding("exp/bound.md")!.entityId!;
    const at = "2026-12-01 10:00:00";
    fake.comments.push({
      id: 77,
      item_id: id,
      type: "experiments",
      comment: "Check the\nyield",
      userid: 1,
      fullname: "Owner Contract",
      created_at: at,
    });
    await app.call("remote.view", { entityType: "experiments", id, refresh: true });
    const { s } = await pair("comments-phone");
    expect(await s.call("comments.list", { path: "exp/bound.md" })).toMatchObject([
      { id: 77, comment: "Check the\nyield", fullname: "Owner Contract", created_at: at },
    ]);
  });

  test("Cloudflare gone or set up anew: who is connected directly stays, and no device has to pair again", async () => {
    const { s: phoneSession, kv, deviceId } = await pair("roaming");
    const { port } = await app.call("direct.set", { enabled: true, port: 0 });
    const { invite, fp } = parseTarget((await app.call("direct.invite", { access: "read" })).code)!;
    const conns: Conn[] = [];
    const desk = new DeviceSession({
      routes: [`ws://127.0.0.1:${port}/ws`],
      kv: openKv(),
      hostFp: fp,
      name: "direct-desk",
      paired: null,
      invite,
      onChange: (st) => conns.push(st.conn),
      WebSocketImpl: AppSocket as unknown as typeof WebSocket,
    }).start();
    sessions.push(desk);
    await until(desk, "online");
    const devices = async () => (await app.call("relay.status", {})).devices.map((d) => d.deviceId);
    const before = await devices();

    app.reconnectRelay();
    await vi.waitFor(async () => expect((await app.call("relay.status", {})).connected).toBe(true));
    await app.call("relay.disconnect", {});
    await until(phoneSession, "offline");
    expect(await desk.call("notes.list", {}, true)).not.toEqual([]);
    expect(await devices()).toEqual(before);
    phoneSession.stop();

    const old = relay!;
    await app.call("relay.deploy", { cfToken: "cf-e2e-token", slug: "elabox-e2e" });
    await old.stop();
    await vi.waitFor(async () => expect((await app.call("relay.status", {})).connected).toBe(true), {
      timeout: 15_000,
    });
    const again = phone("roaming", kv, (await kv.get<Paired>(deviceKey()))!);
    await until(again, "online");
    expect(await devices()).toEqual(before);
    expect(before).toContain(deviceId);
    expect(conns.slice(conns.indexOf("online"))).toEqual(["online"]);
    await app.call("direct.set", { enabled: false });
  });

  test("with the host gone the phone keeps a read-only cache and says so", async () => {
    const { s } = await pair("cache-phone");
    const list = await s.call("notes.list", {});
    closeApp();
    await until(s, "offline");
    expect(await s.call("notes.list", {})).toEqual(list);
    await expect(s.call("notes.open", { path: "exp/a.md" })).rejects.toThrow("母艦と切断中");
  });
});
