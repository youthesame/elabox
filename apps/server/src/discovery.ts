import { createSocket, type Socket } from "node:dgram";
import { hostname, networkInterfaces } from "node:os";
import { WebSocket } from "ws";
import { checkTarget, DIRECT_PORT, randomKey, type HostTarget } from "@elabox/protocol";
import { hostPort, ownPeers, tailscaleCli, tailscaleStatus, type TailscaleRunner } from "./tailscale.ts";
import { sha256 } from "./util.ts";

const GROUP = "239.255.41.140";
const WAIT_MS = 1500;
const PROBE_MS = 2500;
/** `Origin` of the desktop app: a page in a browser cannot send it. */
export const APP_ORIGIN = "elabox://app";

export const computerName = () => hostname().replace(/\.local$/i, "") || "PC";
/** This computer's IPv4 addresses other devices may reach (LAN, VPN, Tailscale). */
export const ipv4s = () =>
  Object.values(networkInterfaces())
    .flatMap((nic) => nic ?? [])
    .filter((a) => a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254."))
    .map((a) => a.address);

type Message = { t?: unknown; n?: unknown; h?: unknown; r?: unknown; name?: unknown; fp?: unknown; port?: unknown };
const parse = (b: Buffer): Message => {
  try {
    return (JSON.parse(b.toString("utf8")) as Message | null) ?? {};
  } catch {
    return {};
  }
};
const asked = (fp: string, n: string) => sha256(`${fp}:${n}`);
const proof = (fp: string, n: string) => sha256(`r:${fp}:${n}`);

/** The host's side, on the UDP port with the number of its TCP port. */
export async function answerDiscovery(o: { port: number; fp: string; name: string; open: () => boolean }) {
  const sock = createSocket({ type: "udp4", reuseAddr: true });
  sock.on("message", (b, from) => {
    const m = parse(b);
    if (typeof m.n !== "string" || m.n.length < 16 || m.n.length > 64) return;
    const reply =
      m.t === "discover" && o.open()
        ? { t: "here", n: m.n, name: o.name, fp: o.fp, port: o.port }
        : m.t === "find" && m.h === asked(o.fp, m.n)
          ? { t: "found", n: m.n, r: proof(o.fp, m.n), port: o.port }
          : null;
    if (reply) sock.send(JSON.stringify(reply), from.port, from.address, () => {});
  });
  await new Promise<void>((ok, ko) => {
    sock.once("error", ko);
    sock.bind(o.port, ok);
  });
  sock.on("error", () => {});
  /** Networks come and go: join on every interface there is now. */
  const join = () => {
    for (const ip of ipv4s())
      try {
        sock.addMembership(GROUP, ip);
      } catch {
        /* joined already, or the interface cannot */
      }
  };
  join();
  return { join, close: () => sock.close() };
}

/** Send `query` to the group on every interface and to `known` addresses; hear the answers for a moment. */
async function ask(
  query: (n: string) => object,
  port: number,
  known: string[],
  take: (m: Message, ip: string) => void,
) {
  const n = randomKey();
  const packet = JSON.stringify({ ...query(n), n });
  const socks: Socket[] = [];
  const socket = (bind: string | undefined, to: string[]) => {
    const sock = createSocket("udp4");
    socks.push(sock);
    sock.on("error", () => {});
    sock.on("message", (b, from) => {
      const m = parse(b);
      if (m.n === n) take(m, from.address);
    });
    sock.bind(0, bind, () => {
      try {
        if (bind) sock.setMulticastInterface(bind);
      } catch {
        return;
      }
      const send = () => to.forEach((ip) => sock.send(packet, port, ip, () => {}));
      send();
      setTimeout(() => socks.includes(sock) && send(), WAIT_MS / 4); // one packet may get lost
    });
  };
  for (const ip of ipv4s()) socket(ip, [GROUP]);
  if (known.length) socket(undefined, known);
  await new Promise((r) => setTimeout(r, WAIT_MS));
  for (const s of socks.splice(0)) s.close();
}

const validPort = (p: unknown): p is number => typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535;

/** Computers on the local network whose pairing window is open. What they say of themselves is unverified. */
export async function discoverLan(port = DIRECT_PORT, known: string[] = []): Promise<HostTarget[]> {
  const found = new Map<string, HostTarget>();
  await ask(
    () => ({ t: "discover" }),
    port,
    known,
    (m, ip) => {
      if (m.t !== "here" || !validPort(m.port)) return;
      const t = checkTarget({ fp: m.fp, name: m.name, addrs: [hostPort(ip, m.port)], unverified: true });
      if (!t) return;
      const addrs = found.get(t.fp)?.addrs ?? [];
      found.set(t.fp, { ...t, addrs: [...new Set([...addrs, ...t.addrs])].slice(0, 16) });
    },
  );
  return [...found.values()];
}

/** Where the host with this fingerprint is now. */
export async function findHost(fp: string, port = DIRECT_PORT, known: string[] = []): Promise<string[]> {
  const addrs = new Set<string>();
  const query = (n: string) => ({ t: "find", h: asked(fp, n) });
  await ask(query, port, known, (m, ip) => {
    if (m.t === "found" && m.r === proof(fp, m.n as string) && validPort(m.port)) addrs.add(hostPort(ip, m.port));
  });
  return [...addrs];
}

/** Ask the elabox at a Tailscale address who it is: it answers only the user's own devices. */
function who(ip: string, port: number): Promise<{ name: unknown; fp: unknown } | null> {
  return new Promise((done) => {
    const ws = new WebSocket(`ws://${hostPort(ip, port)}/ws`, { origin: APP_ORIGIN, handshakeTimeout: PROBE_MS });
    const end = (v: { name: unknown; fp: unknown } | null) => {
      clearTimeout(timer);
      done(v);
      ws.terminate();
    };
    const timer = setTimeout(() => end(null), PROBE_MS * 2);
    ws.on("error", () => end(null));
    ws.on("close", () => end(null));
    ws.on("open", () => ws.send(JSON.stringify({ t: "who" })));
    ws.on("message", (b: Buffer) => {
      const { d } = parse(b) as { d?: unknown };
      if (typeof d !== "string") return;
      const m = parse(Buffer.from(d));
      end(m.t === "here" ? { name: m.name, fp: m.fp } : null);
    });
  });
}

/** The user's own Tailscale devices with an elabox that lets them in. Tailscale vouches for who answers there. */
export async function discoverTailscale(
  run: TailscaleRunner = tailscaleCli(),
  port = DIRECT_PORT,
): Promise<HostTarget[]> {
  const st = await tailscaleStatus(run).catch(() => null);
  const found = await Promise.all(
    (st ? ownPeers(st) : []).map(async (p) => {
      const ips = p.TailscaleIPs ?? [];
      const me = ips[0] ? await who(ips[0], port) : null;
      return me && checkTarget({ ...me, addrs: ips.map((ip) => hostPort(ip, port)), tailscale: true });
    }),
  );
  return found.filter((t) => t !== null);
}
