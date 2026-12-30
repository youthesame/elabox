/** A `tailscale` CLI that answers from memory, and what the machines of a small tailnet look like in it. */
import { WebSocket } from "ws";
import type { TailscalePeer, TailscaleRunner, TailscaleStatus } from "../src/tailscale.ts";

/** The desktop app's WebSocket, as Chromium opens it; what crosses the wire is kept in `frames`. */
export const frames: string[] = [];
export class AppSocket extends WebSocket {
  constructor(url: string) {
    super(url, { origin: "elabox://app" });
    this.on("message", (b: Buffer) => frames.push(b.toString("utf8")));
    this.on("error", () => {}); // a browser only closes it
  }
  override send(data: string) {
    frames.push(data);
    super.send(data);
  }
}

export const ME = 1001;
export const DESK = "100.64.0.1";
export const PHONE = "100.64.0.2";

export const peer = (ID: string, ip: string, over: Partial<TailscalePeer> = {}): TailscalePeer => ({
  ID,
  HostName: ID,
  DNSName: `${ID}.tail1.ts.net.`,
  UserID: ME,
  TailscaleIPs: [ip],
  Online: true,
  ...over,
});

export function fakeTailnet() {
  const status: TailscaleStatus = {
    BackendState: "Running",
    Self: peer("desk", DESK),
    Peer: { a: peer("phone", PHONE) },
    CurrentTailnet: { Name: "me@example.com", MagicDNSEnabled: true },
  };
  const t: {
    status: TailscaleStatus;
    /** What `whois` says beyond what the status does. */
    node: Record<string, unknown>;
    broken: boolean;
    asked: string[];
    run: TailscaleRunner;
  } = {
    status,
    node: {},
    broken: false,
    asked: [],
    run: async (args) => {
      t.asked.push(args[0]!);
      if (t.broken) throw new Error("tailscaled did not answer");
      if (args[0] === "status") return JSON.stringify(t.status);
      const ip = args
        .at(-1)!
        .replace(/^\[([^\]]+)\]:\d+$/, "$1")
        .replace(/:\d+$/, "");
      const p = Object.values(t.status.Peer ?? {}).find((x) => x.TailscaleIPs?.includes(ip));
      if (!p) throw new Error("peer not found");
      return JSON.stringify({ Node: { StableID: p.ID, User: p.UserID, Tags: p.Tags, ...t.node } });
    },
  };
  return t;
}
