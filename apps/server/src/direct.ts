import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";
import {
  inviteCode,
  type DeviceAccess,
  type DirectStatus,
  type NodeAccess,
  type TailscaleAccess,
} from "@elabox/protocol";
import { answerDiscovery, APP_ORIGIN, computerName, ipv4s } from "./discovery.ts";
import { serveSpa } from "./http.ts";
import type { Session, Sessions, TailnetVerdict } from "./sessions.ts";
import type { StateStore } from "./store.ts";
import {
  endsOf,
  hostPort,
  identify,
  isTailnetIp,
  loginOf,
  NoTailscale,
  ownPeers,
  stateOf,
  tailscaleStatus,
  type Ends,
  type TailscaleRunner,
  type TailscaleStatus,
} from "./tailscale.ts";

const DECIDE_MS = 10_000;
const MAX_UNDECIDED = 8;
const PING_MS = 25_000;
const TICK_MS = 30_000;
const STATUS_MS = 5_000;
/** A 1 MiB file chunk is 1.8 MB once it is base64, sealed and base64 again. */
const MAX_FRAME = 4 * 1024 * 1024;

export interface DirectDeps {
  state: StateStore;
  sessions: Sessions;
  hostFp: string;
  webDir: string;
  run: TailscaleRunner;
  ends?: (s: Socket) => Ends;
  changed: () => void;
}

/** What a Tailscale device may do now. */
export function nodeAccess(state: StateStore, nodeId: string): DeviceAccess | null {
  const { enabled, suspended, tailscaleAccess } = state.direct();
  if (!enabled || suspended || tailscaleAccess === "off") return null;
  const own = state.nodeAccess(nodeId);
  return own === "blocked" ? null : (own ?? tailscaleAccess);
}

/** The page in a browser of the tailnet: only its own scripts, and nobody frames it. */
const csp = (host: string) =>
  [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'", // the image decoders of pdf.js
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src 'self' ${host.startsWith("[") ? "ws:" : `ws://${host}`}`,
    "object-src 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");

export function createDirect(d: DirectDeps) {
  const { state, sessions, run, changed } = d;
  const ends = d.ends ?? endsOf;
  const name = computerName();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  /** Connections of both WebSockets; without a session nobody has said anything yet. */
  const conns = new Set<{ s?: Session }>();
  let started = false;
  let server: Server | null = null;
  let udp: Awaited<ReturnType<typeof answerDiscovery>> | null = null;
  let error: string | null = null;
  let timers: ReturnType<typeof setInterval>[] = [];
  let turn: Promise<void> = Promise.resolve();
  let cfgGen = 0;
  let eligibleNodes: Set<string> | null = null;

  const port = () => (server?.address() as AddressInfo | null)?.port ?? state.direct().port;
  const liveNodeAccess = (nodeId: string): DeviceAccess | null =>
    eligibleNodes !== null && !eligibleNodes.has(nodeId) ? null : nodeAccess(state, nodeId);

  /** Side-effect-free check of whether `st` still matches the pinned login. */
  function matchesLogin(st: TailscaleStatus): boolean {
    const { pin, suspended } = state.direct();
    return !suspended && (!pin || isDeepStrictEqual(pin, loginOf(st)));
  }

  /** Whether this computer is still logged in to Tailscale as when the user allowed it. The first login seen is that one. */
  function verifyLogin(st: TailscaleStatus, gen = cfgGen): boolean {
    const { enabled, tailscaleAccess, pin, suspended } = state.direct();
    if (gen !== cfgGen || !enabled || tailscaleAccess === "off" || suspended) return false;
    const login = loginOf(st);
    if (!pin) state.setDirect({ pin: login });
    else if (!isDeepStrictEqual(pin, login)) {
      state.setDirect({ suspended: true });
      eligibleNodes = new Set();
      void sessions.sync();
      return false;
    }
    return true;
  }
  const whoIs = async (e: Ends): Promise<TailnetVerdict> => {
    const gen = cfgGen;
    const { enabled, tailscaleAccess, suspended } = state.direct();
    if (!enabled || suspended || tailscaleAccess === "off") return null;
    const res = await identify(run, e, (st) => verifyLogin(st, gen));
    if (gen !== cfgGen) return "unknown";
    if (res && res !== "unknown") eligibleNodes?.add(res.id);
    return res;
  };

  let seen: { at: number; status: Promise<TailscaleStatus> } | null = null;
  /** For what is no secret: the page and its address. Failed probes are never cached. */
  const recentStatus = () => {
    if (!seen || Date.now() - seen.at > STATUS_MS) {
      const status = tailscaleStatus(run).catch((e) => {
        if (seen?.status === status) seen = null;
        throw e;
      });
      seen = { at: Date.now(), status };
    }
    return seen.status;
  };
  const dnsName = (st: TailscaleStatus) => st.Self!.DNSName.replace(/\.$/, "").toLowerCase();
  /** Whether a request came in on this computer's Tailscale address, under one of its names (no DNS rebinding). */
  async function onTailnet(req: IncomingMessage): Promise<boolean> {
    const { local } = ends(req.socket);
    if (!isTailnetIp(local) || state.direct().tailscaleAccess === "off") return false;
    const gen = cfgGen;
    const st = await recentStatus().catch(() => null);
    if (!st || stateOf(st) !== "ready" || !verifyLogin(st, gen)) return false;
    const ips = st.Self!.TailscaleIPs ?? [];
    const dns = dnsName(st);
    const p = port();
    const names = [...ips.map((ip) => (ip.includes(":") ? `[${ip}]` : ip)), dns, dns.split(".")[0]!];
    const hosts = names.flatMap((h) => (p === 80 ? [`${h}:80`, h] : [`${h}:${p}`]));
    return ips.includes(local) && hosts.includes((req.headers.host ?? "").toLowerCase());
  }

  async function page(req: IncomingMessage, res: ServerResponse) {
    const path = (req.url ?? "").split("?")[0]!;
    if (req.method !== "GET" || !/^\/t(\/|$)/.test(path) || !(await onTailnet(req))) return res.writeHead(404).end();
    if (path === "/t") return res.writeHead(302, { Location: "/t/" }).end();
    const r = serveSpa(d.webDir, new URL(path.slice(2), "http://spa"));
    const type = r.headers.get("content-type")!;
    res.writeHead(r.status, {
      "Content-Type": type,
      "Cache-Control": type.startsWith("text/html") ? "no-store" : (r.headers.get("cache-control") ?? "no-cache"),
      "Content-Security-Policy": csp(req.headers.host!),
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(new Uint8Array(await r.arrayBuffer()));
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    const conn: { s?: Session } = {};
    const undecided = (c: { s?: Session }) => !c.s || sessions.undecided(c.s);
    if ([...conns].filter(undecided).length >= MAX_UNDECIDED) return refuse("503 Busy");
    conns.add(conn);
    const timer = setTimeout(() => undecided(conn) && socket.destroy(), DECIDE_MS);
    socket.on("close", () => {
      clearTimeout(timer);
      conns.delete(conn);
      if (conn.s) sessions.closed(conn.s);
    });
    const accept = (use: (ws: WebSocket, say: (m: string | object) => void) => void) =>
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => ws.terminate());
        use(ws, (m) => ws.readyState === ws.OPEN && ws.send(typeof m === "string" ? m : JSON.stringify(m)));
      });
    const { origin, host } = req.headers;
    const from = ends(req.socket);

    if (req.url === "/ws") {
      if (origin !== APP_ORIGIN) return refuse("403 Forbidden");
      return accept((ws, say) => {
        const who = async () => {
          const node = await whoIs(from);
          if (node && node !== "unknown" && liveNodeAccess(node.id))
            say({ d: JSON.stringify({ t: "here", name, fp: d.hostFp }) });
          ws.close();
        };
        ws.on("message", (b: Buffer) => {
          const frame = b.toString("utf8");
          if (!conn.s && frame === '{"t":"who"}') return void who();
          conn.s ??= sessions.open({
            source: "direct",
            send: (x) => say({ d: x }),
            close: () => ws.close(),
            tailnet: () => whoIs(from),
          });
          sessions.frame(conn.s, frame);
        });
        say({ r: "up" });
      });
    }
    if (req.url === "/t/ws") {
      if (!host || origin !== `http://${host}` || !(await onTailnet(req))) return refuse("403 Forbidden");
      const node = await whoIs(from);
      if (node === "unknown") return socket.destroy();
      return accept((ws, say) => {
        if (!node || !liveNodeAccess(node.id)) {
          say({ denied: "tailscale" });
          return ws.close();
        }
        const s = sessions.open({ source: "tailscale", send: say, close: () => ws.close() }, node);
        conn.s = s;
        ws.on("message", (b: Buffer) => sessions.frame(s, b.toString("utf8")));
      });
    }
    refuse("404 Not Found");
  }

  function close() {
    timers.forEach(clearInterval);
    timers = [];
    sessions.hangUpAll("direct", "tailscale");
    for (const ws of wss.clients) ws.terminate();
    server?.close();
    server?.closeAllConnections();
    udp?.close();
    server = udp = null;
  }

  async function open() {
    const wanted = state.direct().port;
    for (let tries = wanted === 0 ? 5 : 1; tries > 0; tries--) {
      const srv = createServer({ headersTimeout: DECIDE_MS, requestTimeout: DECIDE_MS }, (req, res) => {
        page(req, res).catch(() => res.destroy());
      });
      srv.maxConnections = 256;
      srv.on("upgrade", (req, socket, head) => {
        socket.on("error", () => socket.destroy());
        upgrade(req, socket, head).catch(() => socket.destroy());
      });
      try {
        // Windows lets `[::]` bind a port that HTTP.sys already owns on `0.0.0.0`, which would then steal IPv4 traffic.
        const chosen = await new Promise<number>((ok, ko) => {
          const v4 = createServer();
          v4.once("error", ko);
          v4.listen(wanted, "0.0.0.0", () => {
            const p = (v4.address() as AddressInfo).port;
            v4.close(() => ok(p));
          });
        });
        await new Promise<void>((ok, ko) => {
          srv.once("error", ko);
          srv.listen(chosen, ok);
        });
        server = srv;
        udp = await answerDiscovery({ port: chosen, fp: d.hostFp, name, open: sessions.windowOpen });
        error = null;
        break;
      } catch (e) {
        const { code, message } = e as NodeJS.ErrnoException;
        if (srv.listening) srv.close();
        close();
        error = code === "EADDRINUSE" || code === "EACCES" ? `ポート ${wanted} はほかのアプリが使っています` : message;
        if (tries === 1) return;
      }
    }
    const alive = new WeakSet<WebSocket>();
    const asked = new WeakSet<WebSocket>();
    timers = [
      setInterval(() => {
        for (const ws of wss.clients) {
          if (asked.has(ws) && !alive.has(ws)) {
            ws.terminate();
            continue;
          }
          alive.delete(ws);
          asked.add(ws);
          ws.once("pong", () => alive.add(ws));
          ws.ping();
          ws.send('{"r":"hb"}'); // a page cannot see pings: this tells it that the line is not dead
        }
      }, PING_MS),
      setInterval(() => {
        udp?.join();
        const gen = cfgGen;
        if (sessions.nodes().length || state.direct().pin)
          tailscaleStatus(run).then(
            (st) => {
              if (gen !== cfgGen) return;
              eligibleNodes =
                stateOf(st) === "ready" && verifyLogin(st, gen) ? new Set(ownPeers(st).map((p) => p.ID)) : new Set();
              void sessions.sync();
            },
            () => {}, // no answer decides nothing
          );
      }, TICK_MS),
    ];
  }

  /** Bring the port in line with the settings, one change after another. */
  const apply = () =>
    (turn = turn.then(async () => {
      close();
      if (started && state.direct().enabled) await open();
      changed();
    }));

  async function status(): Promise<DirectStatus> {
    const c = state.direct();
    const st = c.enabled
      ? await recentStatus().catch((e: unknown) => (e instanceof NoTailscale ? "missing" : "unknown"))
      : "unknown";
    const now =
      typeof st === "string"
        ? st
        : c.suspended || (stateOf(st) === "ready" && !matchesLogin(st))
          ? "changed"
          : stateOf(st);
    const link = (s: TailscaleStatus) =>
      `http://${s.CurrentTailnet?.MagicDNSEnabled && dnsName(s) ? `${dnsName(s)}:${port()}` : hostPort(s.Self!.TailscaleIPs![0]!, port())}/t/`;
    const live = new Map(sessions.nodes().map((n) => [n.id, n.name]));
    const own = new Map(state.tailscaleNodes().map((n) => [n.nodeId, n]));
    return {
      enabled: c.enabled,
      port: port(),
      error,
      tailscale: {
        access: c.tailscaleAccess,
        state: now as DirectStatus["tailscale"]["state"],
        link: c.tailscaleAccess !== "off" && now === "ready" ? link(st as TailscaleStatus) : null,
        nodes: [...new Set([...own.keys(), ...live.keys()])].map((nodeId) => ({
          nodeId,
          name: live.get(nodeId) ?? own.get(nodeId)!.name,
          access: own.get(nodeId)?.access ?? (c.tailscaleAccess === "off" ? "blocked" : c.tailscaleAccess),
          own: own.has(nodeId),
          connected: live.has(nodeId),
        })),
      },
    };
  }

  const handlers = {
    "direct.status": status,
    "direct.set": async (p: { enabled?: boolean; port?: number; tailscaleAccess?: TailscaleAccess }) => {
      if (p.enabled !== undefined && typeof p.enabled !== "boolean") throw new Error("enabled must be a boolean");
      if (p.port !== undefined && !(Number.isInteger(p.port) && p.port >= 0 && p.port < 65536))
        throw new Error("port must be 0 to 65535");
      if (p.tailscaleAccess !== undefined && !["read", "operate", "off"].includes(p.tailscaleAccess))
        throw new Error("tailscaleAccess must be read, operate or off");
      const prev = state.direct();
      const gen = ++cfgGen;
      seen = null;
      eligibleNodes = null;
      const allow = p.enabled === true || (p.tailscaleAccess !== undefined && p.tailscaleAccess !== "off");
      const next = {
        enabled: p.enabled ?? prev.enabled,
        port: p.port ?? prev.port,
        tailscaleAccess: p.tailscaleAccess ?? prev.tailscaleAccess,
      };
      let pinPatch: { pin?: ReturnType<typeof loginOf>; suspended?: boolean } = {};
      if (allow && next.enabled && next.tailscaleAccess !== "off") {
        const st = await tailscaleStatus(run).catch(() => null);
        if (gen !== cfgGen) return status();
        if (st && stateOf(st) === "ready") {
          const login = loginOf(st);
          if (!prev.pin || prev.suspended) pinPatch = { pin: login, suspended: false };
          else if (!isDeepStrictEqual(prev.pin, login)) pinPatch = { suspended: true };
          if (pinPatch.suspended !== true) eligibleNodes = new Set(ownPeers(st).map((x) => x.ID));
        }
      }
      state.setDirect({ ...next, ...pinPatch });
      if (p.enabled !== undefined || p.port !== undefined) await apply();
      await sessions.sync();
      return status();
    },
    "direct.setNode": async ({ nodeId, access }: { nodeId: string; access: NodeAccess | null }) => {
      if (typeof nodeId !== "string" || !nodeId) throw new Error("nodeId is required");
      if (access !== null && !["read", "operate", "blocked"].includes(access))
        throw new Error("access must be read, operate or blocked");
      state.setNode(nodeId, sessions.nodes().find((n) => n.id === nodeId)?.name ?? nodeId, access);
      await sessions.sync();
      return status();
    },
    "direct.invite": async ({ access }: { access: DeviceAccess }) => {
      const { workerUrl, urlKey } = state.relay()!;
      const addrs = ipv4s().map((ip) => hostPort(ip, port()));
      if (!addrs.length && !workerUrl) throw new Error("ネットワークに接続していません");
      const { token, expiresAt } = sessions.invite(access);
      const code = inviteCode({
        fp: d.hostFp,
        name,
        addrs: addrs.slice(0, 16),
        ...(workerUrl && urlKey && { relayUrl: `${workerUrl}/s/${urlKey}/` }),
        invite: token,
      });
      return { code, expiresAt };
    },
  };

  return {
    handlers,
    nodeAccess: liveNodeAccess,
    /** Refresh Tailscale eligibility immediately (used by periodic timer and tests). */
    async revalidate() {
      const gen = cfgGen;
      const st = await tailscaleStatus(run).catch(() => null);
      if (!st || gen !== cfgGen) return;
      eligibleNodes =
        stateOf(st) === "ready" && verifyLogin(st, gen) ? new Set(ownPeers(st).map((p) => p.ID)) : new Set();
      await sessions.sync();
    },
    /** Open the port if the user turned it on (the long-running owner only). */
    start() {
      started = true;
      return apply();
    },
    stop() {
      started = false;
      close();
    },
  };
}
