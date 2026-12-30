import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { checkTarget, parseTarget, REMOTE_ACCESS, type HostTarget, type RpcMethod } from "@elabox/protocol";
import { FakeElabServer } from "@elabox/testkit";
import { createApp } from "../../../apps/server/src/app.ts";
import { answerDiscovery, discoverLan, findHost, ipv4s } from "../../../apps/server/src/discovery.ts";
import type { Ends } from "../../../apps/server/src/tailscale.ts";
import { nodeNet, OWNER_KEY, tempWorkspace } from "../../../apps/server/test/helpers.ts";
import { AppSocket, DESK, fakeTailnet, frames, PHONE } from "../../../apps/server/test/tailnet.ts";
import {
  DeviceSession,
  memoryKv,
  routesTo,
  storeKey,
  type Conn,
  type Kv,
  type Paired,
} from "../../../apps/web/src/remote.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const NOTE = "---\ntitle: Alpha\n---\n\nhello secret\n";
const LAN: Ends = { local: "192.168.1.2", remote: "192.168.1.3", remotePort: 50_000 };

async function host() {
  const fake = new FakeElabServer();
  await fake.start();
  const tail = fakeTailnet();
  const ends = { ...LAN };
  const root = tempWorkspace({ "a.md": NOTE });
  const app = await createApp({
    notesDir: root,
    researchRoot: null,
    baseUrl: fake.url,
    apiKey: OWNER_KEY,
    ...nodeNet,
    tailscale: tail.run,
    ends: () => ends,
  });
  cleanups.push(async () => {
    app.close();
    await fake.stop();
  });
  await app.startRemote();
  const { port } = await app.call("direct.set", { enabled: true, port: 0 });
  const { fingerprint } = await app.call("relay.status", {});
  const target: HostTarget = { fp: fingerprint, name: "desk", addrs: [`127.0.0.1:${port}`] };
  return { app, tail, ends, root, port, target };
}

async function client(
  to: HostTarget,
  kv: Kv = memoryKv(),
  over: { routes?: string[]; find?: () => Promise<string[]> } = {},
) {
  const conns: Conn[] = [];
  const s = new DeviceSession({
    kv,
    routes: routesTo(to),
    hostFp: to.fp,
    name: "laptop",
    paired: (await kv.get<Paired>(`device:${storeKey(to.fp, to.tailscale)}`)) ?? null,
    invite: to.invite,
    unverified: to.unverified,
    tailscale: to.tailscale,
    onChange: (st) => conns.push(st.conn),
    WebSocketImpl: AppSocket as unknown as typeof WebSocket,
    ...over,
  });
  cleanups.push(() => s.stop());
  s.start();
  return { s, kv, conns };
}
const until = (s: DeviceSession, conn: Conn) =>
  vi.waitFor(() => expect(s.state.conn).toBe(conn), { timeout: 10_000, interval: 10 });

describe("computer to computer", () => {
  test("found on the network, it is let in on both sides' word: the host approves, and the 6 digits are typed here first", async () => {
    const { app, target } = await host();
    const outside = await client(target);
    await until(outside.s, "denied"); // the window is closed
    await app.call("relay.pairing", { open: true });
    const { s, conns } = await client({ ...target, unverified: true });
    await until(s, "verify");
    expect(s.state.sas).toBeNull();
    const [p] = await vi.waitFor(async () => {
      const { pending } = (await app.call("relay.status", {})).pairing;
      expect(pending).toHaveLength(1);
      return pending;
    });
    // the other side says yes at once: it counts for nothing until the user has compared the digits
    await app.call("relay.decide", { deviceId: p!.deviceId, attemptId: p!.attemptId, decision: "operate" });
    await new Promise((r) => setTimeout(r, 100));
    expect(s.state.conn).toBe("verify");
    expect(s.verify(p!.sas === "111111" ? "222222" : "111111")).toBe(false);
    expect(s.verify(`${p!.sas.slice(0, 3)} ${p!.sas.slice(3)}`)).toBe(true);
    await until(s, "online");
    expect(conns.indexOf("online")).toBeGreaterThan(conns.indexOf("verify"));
    expect(s.state.access).toBe("operate");
    expect((await s.call("notes.open", { path: "a.md" })).text).toBe(NOTE);
    expect(frames.join("\n")).not.toContain("hello secret");
    for (const [m, access] of Object.entries(REMOTE_ACCESS))
      if (access === "host") await expect(s.call(m as RpcMethod, {} as never), m).rejects.toThrow(/host itself/);

    // M1: if connection drops right after client verifies SAS and host approves (before `ready` arrives), reconnect still completes
    const second = await client({ ...target, unverified: true });
    await until(second.s, "verify");
    const [p2] = await vi.waitFor(async () => {
      const { pending } = (await app.call("relay.status", {})).pairing;
      expect(pending).toHaveLength(1);
      return pending;
    });
    expect(second.s.verify(p2!.sas)).toBe(true);
    (second.s as unknown as { ws: WebSocket }).ws.close();
    await app
      .call("relay.decide", { deviceId: p2!.deviceId, attemptId: p2!.attemptId, decision: "read" })
      .catch(() => {});
    // simulate already-registered key reconnecting after verified SAS before `paired` was saved locally
    const dev = (await app.call("relay.status", {})).devices;
    if (dev.length === 1) {
      // host dropped pending when socket closed; re-open and approve right before client receives ready
      await until(second.s, "pairing");
      const [p3] = await vi.waitFor(async () => {
        const { pending } = (await app.call("relay.status", {})).pairing;
        expect(pending).toHaveLength(1);
        return pending;
      });
      await app.call("relay.decide", { deviceId: p3!.deviceId, attemptId: p3!.attemptId, decision: "read" });
    }
    await until(second.s, "online");
    expect(second.s.state.access).toBe("read");
  });

  test("an invite code registers one device with nobody at the host, once; that device then comes back on its key", async () => {
    const { app, target, port } = await host();
    const { code, expiresAt } = await app.call("direct.invite", { access: "read" });
    expect(expiresAt - Date.now()).toBeGreaterThan(23 * 3_600_000);
    const invited = parseTarget(code)!;
    expect(invited).toMatchObject({ fp: target.fp, invite: expect.any(String) });
    expect(invited.addrs.every((a) => a.endsWith(`:${port}`))).toBe(true);
    const to = { ...invited, addrs: target.addrs };
    const { s, kv } = await client(to);
    await until(s, "online");
    expect(s.state.access).toBe("read");
    expect((await app.call("relay.status", {})).devices).toMatchObject([{ name: "laptop", access: "read" }]);
    expect(frames.join("\n")).not.toContain(to.invite!);
    s.stop();

    const thief = await client(to);
    await until(thief.s, "denied");
    // an invalid invite is still explicitly denied even when the pairing window is open or on Tailscale
    await app.call("relay.pairing", { open: true });
    const expiredWithWindow = await client(to);
    await until(expiredWithWindow.s, "denied");
    await app.call("relay.pairing", { open: false });

    const back = await client(to, kv);
    await until(back.s, "online");
    const { devices } = await app.call("relay.status", {});
    expect(devices).toHaveLength(1);
    await app.call("relay.revoke", { deviceId: devices[0]!.deviceId });
    await until(back.s, "denied");
    expect(await kv.get(`device:${target.fp}`)).toBeUndefined();
  });

  test("the user's own Tailscale device needs neither, and is not registered; blocked, it is cut off", async () => {
    const { app, tail, ends, target } = await host();
    Object.assign(ends, { local: DESK, remote: PHONE });
    const { s, kv } = await client({ ...target, tailscale: true });
    await until(s, "online");
    expect(s.state.access).toBe("operate");
    expect((await app.call("relay.status", {})).devices).toEqual([]);
    expect(await kv.get(`device:ts:${target.fp}`)).toBeDefined();
    expect(await kv.get(`device:${target.fp}`)).toBeUndefined();
    await app.call("direct.setNode", { nodeId: "phone", access: "blocked" });
    await until(s, "denied");

    // Tailscale does not answer: no verdict, so the client keeps trying and gets in once it does
    await app.call("direct.setNode", { nodeId: "phone", access: null });
    tail.broken = true;
    const slow = await client({ ...target, tailscale: true });
    await vi.waitFor(() => expect(slow.conns.filter((c) => c === "offline").length).toBeGreaterThan(1));
    expect(slow.conns).not.toContain("denied");
    tail.broken = false;
    await until(slow.s, "online");
  });

  test("moved to another address, the host is found again by a key only its devices know", async () => {
    const { app, target } = await host();
    const { code } = await app.call("direct.invite", { access: "read" });
    const find = vi.fn(async () => routesTo(target));
    const { s } = await client({ ...parseTarget(code)!, addrs: ["127.0.0.1:9"] }, memoryKv(), { find });
    await until(s, "online");
    expect(find).toHaveBeenCalled();
  });

  test("falls back past a silent upgraded socket, and a malformed frame hangs up without erasing paired keys", async () => {
    const { app, target } = await host();
    const silentSrv = createServer();
    silentSrv.on("upgrade", (req, sock) => {
      const accept = createHash("sha1")
        .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      // accepts upgrade, never sends an application frame
    });
    await new Promise<void>((r) => silentSrv.listen(0, "127.0.0.1", r));
    cleanups.push(() => {
      silentSrv.closeAllConnections();
      silentSrv.close();
    });
    const deadPort = (silentSrv.address() as AddressInfo).port;
    const { code } = await app.call("direct.invite", { access: "operate" });
    const kv = memoryKv();
    const { s } = await client({ ...parseTarget(code)!, addrs: [`127.0.0.1:${deadPort}`, ...target.addrs] }, kv);
    await until(s, "online");
    expect(await kv.get(`device:${target.fp}`)).toBeDefined();
    // inject garbage frame on the raw socket: server hangs up without sending `{ denied }`, so client keeps its key and reconnects
    (s as unknown as { ws: WebSocket }).ws.send("not-json-nor-sealed");
    await vi.waitFor(() => expect(s.state.conn).toBe("online"));
    expect(await kv.get(`device:${target.fp}`)).toBeDefined();
  }, 15_000);
});

describe("the search on the network", () => {
  const fp = "f".repeat(43);
  const ask = (port: number, m: object) =>
    new Promise<Record<string, unknown> | null>((ok) => {
      const u = createSocket("udp4");
      const done = (v: Record<string, unknown> | null) => (clearTimeout(t), u.close(), ok(v));
      const t = setTimeout(() => done(null), 200);
      u.on("message", (b) => done(JSON.parse(b.toString("utf8"))));
      u.send(JSON.stringify(m), port, "127.0.0.1");
    });
  /** A port free on both TCP (IPv4 and dual-stack) and UDP. */
  const free = async () => {
    for (let attempt = 0; attempt < 25; attempt++) {
      const probe = attempt === 0 ? 0 : 20_000 + Math.floor(Math.random() * 40_000);
      try {
        const port = await new Promise<number>((ok, ko) => {
          const v4 = createServer();
          v4.once("error", ko);
          v4.listen(probe, "0.0.0.0", () => {
            const p = (v4.address() as AddressInfo).port;
            v4.close(() => ok(p));
          });
        });
        await new Promise<void>((ok, ko) => {
          const srv = createServer();
          srv.once("error", ko);
          srv.listen(port, () => srv.close(() => ok()));
        });
        await new Promise<void>((ok, ko) => {
          const u = createSocket("udp4");
          u.once("error", (err) => {
            u.close();
            ko(err);
          });
          u.bind(port, () => u.close(() => ok()));
        });
        return port;
      } catch {
        // retry another port
      }
    }
    throw new Error("no free TCP+UDP port found");
  };

  test("a host answers strangers only while its pairing window is open, and never tells its key to who asks for another", async () => {
    let open = false;
    const port = await free();
    const a = await answerDiscovery({ port, fp, name: "Lab PC", open: () => open });
    cleanups.push(() => void a.close());
    const n = "n".repeat(22);
    expect(await ask(port, { t: "discover", n })).toBeNull();
    const search = (key: string) => findHost(key, port, ["127.0.0.1"]);
    const [closed, right, wrong] = await Promise.all([
      discoverLan(port, ["127.0.0.1"]),
      search(fp),
      search("g".repeat(43)),
    ]);
    expect([closed, wrong]).toEqual([[], []]);
    expect(right).toContain(`127.0.0.1:${port}`);
    expect(await ask(port, { t: "find", n, h: "0".repeat(64) })).toBeNull();
    expect(await ask(port, { t: "find", n: "short", h: "x" })).toBeNull();
    open = true;
    const [found] = await discoverLan(port, ["127.0.0.1"]);
    expect(found).toMatchObject({ fp, name: "Lab PC", unverified: true });
    expect(found!.addrs).toContain(`127.0.0.1:${port}`);
  });

  test("nothing listens on UDP or TCP until the user turns it on", async () => {
    const fake = new FakeElabServer();
    await fake.start();
    const app = await createApp({
      notesDir: tempWorkspace(),
      researchRoot: null,
      baseUrl: fake.url,
      apiKey: OWNER_KEY,
      ...nodeNet,
      tailscale: fakeTailnet().run,
    });
    cleanups.push(async () => {
      app.close();
      await fake.stop();
    });
    await app.startRemote();
    expect(await app.call("direct.status", {})).toMatchObject({ enabled: false, port: 41140, error: null });
    const port = await free();
    await app.call("direct.set", { port });
    await expect(fetch(`http://127.0.0.1:${port}/t/`)).rejects.toThrow();
    expect(await app.call("direct.set", { enabled: true })).toMatchObject({ enabled: true, error: null });
    expect((await fetch(`http://127.0.0.1:${port}/t/`)).status).toBe(404); // loopback is no tailnet
    for (const ip of ipv4s()) expect((await fetch(`http://${ip}:${port}/rpc`, { method: "POST" })).status).toBe(404);
    for (const bad of ["[abc]:41140", "256.0.0.1:41140", "192.168.1.1:65536", "192.168.1.1:0"])
      expect(checkTarget({ fp, name: "bad", addrs: [bad] }), bad).toBeNull();
    expect(checkTarget({ fp, name: "ok6", addrs: ["[fd7a:115c:a1e0::1]:41140"] })).not.toBeNull();
  });
});
