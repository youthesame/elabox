import { b64u, unb64u } from "./e2ee.ts";

/** Default TCP and UDP port of the direct connection. */
export const DIRECT_PORT = 41140;

export interface HostTarget {
  /** Fingerprint of the host's key: whoever answers must hold it. */
  fp: string;
  name: string;
  /** `ip:port` or `[ip6]:port`, tried in order. */
  addrs: string[];
  /** `https://<worker>/s/<url-key>/`, tried last. */
  relayUrl?: string;
  /** One-time token that registers this device without anyone at the host. */
  invite?: string;
  /** Found among the user's own Tailscale devices: that login is the authorization, and no other route has it. */
  tailscale?: true;
  /** `fp` is only what an answer on the local network claimed: the 6 digits decide whether it is the right computer. */
  unverified?: true;
}

function isAddr(a: string): boolean {
  const m = /^(?:\[([0-9a-fA-F:]+)\]|(\d{1,3}(?:\.\d{1,3}){3})):(\d{1,5})$/.exec(a);
  if (!m) return false;
  const port = Number(m[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== m[3]) return false;
  if (m[2] && !m[2].split(".").every((o) => Number(o) <= 255 && String(Number(o)) === o)) return false;
  return URL.canParse(`http://${a}`);
}
const FP = /^[\w-]{43}$/;
const INVITE = "elabox:";
const isRelayUrl = (s: string) => {
  const u = URL.canParse(s) ? new URL(s) : null;
  const safe = u?.protocol === "https:" || (u?.protocol === "http:" && u.hostname === "127.0.0.1");
  return safe && /^\/s\/[\w-]{16,}\/$/.test(u.pathname) && !u.hash && !u.search;
};

/** `v` as a target with nothing else in it; `null` unless every part is well-formed. */
export function checkTarget(v: unknown): HostTarget | null {
  if (!v || typeof v !== "object") return null;
  const { fp, name, addrs, relayUrl, invite, tailscale, unverified } = v as Partial<HostTarget>;
  if (typeof fp !== "string" || !FP.test(fp) || typeof name !== "string") return null;
  if (!Array.isArray(addrs) || addrs.length > 16 || !addrs.every((a) => typeof a === "string" && isAddr(a)))
    return null;
  if (relayUrl !== undefined && !(typeof relayUrl === "string" && isRelayUrl(relayUrl))) return null;
  if (invite !== undefined && !(typeof invite === "string" && /^[\w-]{22}$/.test(invite))) return null;
  if (!addrs.length && !relayUrl) return null;
  return {
    fp,
    name: name.slice(0, 80),
    addrs,
    ...(relayUrl && { relayUrl }),
    ...(invite && { invite }),
    ...(tailscale && { tailscale: true }),
    ...(unverified && { unverified: true }),
  };
}

export const inviteCode = (t: HostTarget) => INVITE + b64u(new TextEncoder().encode(JSON.stringify(t)));

/** A pasted invite code or pairing link. */
export function parseTarget(text: string): HostTarget | null {
  const s = text.trim();
  if (s.startsWith(INVITE)) {
    try {
      return checkTarget(JSON.parse(new TextDecoder().decode(unb64u(s.slice(INVITE.length)))));
    } catch {
      return null;
    }
  }
  const [relayUrl, fp] = s.split("#");
  return URL.canParse(s) ? checkTarget({ fp, name: new URL(s).host, addrs: [], relayUrl }) : null;
}
