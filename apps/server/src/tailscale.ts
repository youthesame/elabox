import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { TailnetVerdict } from "./sessions.ts";
import type { TailscalePin } from "./store.ts";

const TIMEOUT_MS = 3000;
const MAX_CONCURRENT = 4;

/** Runs `tailscale <args>` and answers its output. Throws `NoTailscale` where it is not installed. */
export type TailscaleRunner = (args: string[]) => Promise<string>;
export class NoTailscale extends Error {}

function cliPath(): string {
  const known = {
    darwin: [
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
    ],
    win32: [join(process.env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe")],
    linux: ["/usr/bin/tailscale", "/usr/local/bin/tailscale"],
  }[process.platform as string];
  return known?.find((p) => existsSync(p)) ?? (process.platform === "win32" ? "tailscale.exe" : "tailscale");
}

export function tailscaleCli(): TailscaleRunner {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (args) => {
    if (running >= MAX_CONCURRENT) await new Promise<void>((r) => waiting.push(r));
    else running++;
    try {
      return await new Promise<string>((ok, ko) =>
        execFile(
          cliPath(),
          args,
          {
            timeout: TIMEOUT_MS,
            maxBuffer: 32 * 1024 * 1024,
            windowsHide: true,
            env: { ...process.env, ELAB_API_KEY: undefined, TAILSCALE_BE_CLI: "1" },
          },
          (e, stdout) => {
            if (!e) ok(stdout);
            else ko(e.code === "ENOENT" ? new NoTailscale("tailscale is not installed") : e);
          },
        ),
      );
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

export interface TailscalePeer {
  /** `StableID` of the node. */
  ID: string;
  HostName: string;
  DNSName: string;
  UserID: number;
  TailscaleIPs: string[] | null;
  Tags?: string[];
  Online?: boolean;
  ShareeNode?: boolean;
  AltSharerUserID?: number;
}
export interface TailscaleStatus {
  BackendState: string;
  Self: TailscalePeer | null;
  Peer: Record<string, TailscalePeer> | null;
  CurrentTailnet: { Name: string; StableID?: string; MagicDNSEnabled?: boolean } | null;
}
interface Whois {
  Node: {
    StableID: string;
    User: number;
    Sharer?: number;
    Tags?: string[];
    Hostinfo?: { ShareeNode?: boolean };
  };
}

/** The ends of a connection, from the socket itself: no header ever says who is calling. */
export interface Ends {
  local: string;
  remote: string;
  remotePort: number;
}
const plainIp = (ip = "") => ip.replace(/^::ffff:(?=\d+\.)/i, "").toLowerCase();
export const endsOf = (s: Socket): Ends => ({
  local: plainIp(s.localAddress),
  remote: plainIp(s.remoteAddress),
  remotePort: s.remotePort ?? 0,
});
export const hostPort = (ip: string, port: number) => (ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`);
/** Whether `ip` is in the ranges Tailscale assigns from: any other address never needs asking. */
export const isTailnetIp = (ip: string) =>
  ip.startsWith("fd7a:115c:a1e0:") || (/^100\.(\d+)\./.test(ip) && (Number(ip.split(".")[1]) & 0xc0) === 64);

export const tailscaleStatus = async (run: TailscaleRunner) =>
  JSON.parse(await run(["status", "--json"])) as TailscaleStatus;

export const loginOf = (st: TailscaleStatus): TailscalePin => ({
  tailnetId: st.CurrentTailnet?.StableID || (st.CurrentTailnet?.Name ?? ""),
  ownerId: st.Self!.UserID,
  hostNodeId: st.Self!.ID,
});
export const machineName = (p: TailscalePeer) => p.DNSName.split(".")[0] || p.HostName;
const isPersonal = (p: TailscalePeer) => !p.Tags?.length && !p.ShareeNode && !p.AltSharerUserID;
const has = (p: TailscalePeer, ip: string) => (p.TailscaleIPs ?? []).includes(ip);

export type TailscaleState = "ready" | "stopped" | "tagged";
export const stateOf = (st: TailscaleStatus): TailscaleState =>
  st.BackendState !== "Running" || !st.Self ? "stopped" : isPersonal(st.Self) ? "ready" : "tagged";

/** The user's own other devices that are on now. */
export const ownPeers = (st: TailscaleStatus): TailscalePeer[] =>
  stateOf(st) === "ready"
    ? Object.values(st.Peer ?? {}).filter((p) => p.Online && p.UserID === st.Self!.UserID && isPersonal(p))
    : [];

/**
 * Who is at the other end, asked anew for every connection. `accept` judges the login of this computer first
 * (the one the user allowed).
 */
export async function identify(
  run: TailscaleRunner,
  ends: Ends,
  accept: (st: TailscaleStatus) => boolean,
): Promise<TailnetVerdict> {
  if (!isTailnetIp(ends.local) || !isTailnetIp(ends.remote)) return null;
  try {
    const st = await tailscaleStatus(run);
    if (stateOf(st) !== "ready" || !accept(st)) return null;
    const self = st.Self!;
    // user ids are int64: beyond 2^53 two of them could read alike
    if (!Number.isSafeInteger(self.UserID) || self.UserID <= 0) return null;
    if (!has(self, ends.local) || has(self, ends.remote)) return null;
    const peer = Object.values(st.Peer ?? {}).find((p) => has(p, ends.remote));
    if (!peer?.ID || peer.UserID !== self.UserID || !isPersonal(peer)) return null;
    const { Node: node } = JSON.parse(
      await run(["whois", "--proto=tcp", "--json", hostPort(ends.remote, ends.remotePort)]),
    ) as Whois;
    if (node.StableID !== peer.ID || node.User !== self.UserID) return null;
    if (node.Tags?.length || node.Sharer || node.Hostinfo?.ShareeNode) return null;
    return { id: peer.ID, name: machineName(peer) };
  } catch (e) {
    return e instanceof NoTailscale ? null : "unknown";
  }
}
