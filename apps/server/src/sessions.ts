import {
  hostHandshake,
  isAssetRead,
  plainWire,
  PROTOCOL_VERSION,
  randomKey,
  relayInit,
  relayStep,
  RELAY_EVENTS,
  REMOTE_ACCESS,
  windowOpen,
  type Bytes,
  type Device,
  type DeviceAccess,
  type Hello,
  type Key,
  type Prove,
  type RelayEffect,
  type RelayEvent,
  type RelayStatus,
  type RpcMethod,
  type ServerEvent,
  type Wire,
} from "@elabox/protocol";
import type { StateStore } from "./store.ts";
import { sha256 } from "./util.ts";

/** How long the pairing window stays open. */
export const PAIRING_MS = 10 * 60_000;
export const INVITE_MS = 24 * 60 * 60_000;
/** Devices waiting for a decision at the same time. */
const MAX_PENDING = 3;

const RELAY_EVENT_SET = new Set<string>(RELAY_EVENTS);

export interface TailscaleNode {
  id: string;
  name: string;
}
/** `null`: not one of the user's own devices. `"unknown"`: Tailscale did not answer, which decides nothing. */
export type TailnetVerdict = TailscaleNode | "unknown" | null;

/** One connection, as its transport hands it over. */
export interface Link {
  source: "relay" | "direct" | "tailscale";
  send: (frame: string) => void;
  close: () => void;
  /** Ask Tailscale who is at the other end. */
  tailnet?: () => Promise<TailnetVerdict>;
}

export interface Session {
  /** Fresh per connection and handshake: a relay `cid` announced again after a reconnect is another session. */
  id: string;
  link: Link;
  /** Frames of one session are opened and authorized strictly in order. */
  queue: Promise<void>;
  hs?: Awaited<ReturnType<typeof hostHandshake>>;
  /** It announced an invite, which comes with its first sealed frame. */
  invited: boolean;
  device?: Device;
  name?: string;
  sas?: string;
  wire?: Wire;
  /** Let in as one of the user's own Tailscale devices, not by its key. */
  node?: TailscaleNode;
  ready: boolean;
  /** What it was last told it may do. */
  access?: DeviceAccess;
}

export interface SessionsDeps {
  state: StateStore;
  host: { privateKey: Key; publicKey: Bytes };
  call: (method: RpcMethod, params: unknown, access: DeviceAccess, sid: string) => Promise<unknown>;
  /** Session `sid` is gone, or may no longer write: forget what it had begun. */
  ended: (sid: string) => void;
  changed: () => void;
  /** What a Tailscale device may do now; `null`: nothing. */
  nodeAccess: (nodeId: string) => DeviceAccess | null;
  /** Whether a read-only device may learn that `path` changed. */
  canReadAsset?: (path: string) => Promise<boolean>;
}

export type Sessions = ReturnType<typeof createSessions>;

export function createSessions(d: SessionsDeps) {
  const loadDevices = (): Device[] => d.state.devices().map((x) => ({ id: x.deviceId, pubKey: x.publicKey }));
  let rs = { ...relayInit(""), devices: loadDevices() };
  const sessions = new Map<string, Session>();
  let windowTimer: ReturnType<typeof setTimeout> | undefined;
  /** The access given with the approval being carried out. */
  let granting: DeviceAccess = "read";

  const isLive = (s: Session) => sessions.get(s.id) === s;
  /** `seal` numbers frames in call order, and its result is sent in that order too. */
  const say = async (s: Session, msg: unknown) => {
    if (!isLive(s)) return;
    const frame = await s.wire!.seal(msg);
    if (isLive(s)) s.link.send(frame);
  };
  const forget = (s: Session) => {
    if (sessions.delete(s.id)) d.ended(s.id);
  };
  /** Hang up without a verdict: the device keeps its key and tries again. */
  const hangUp = (s: Session) => {
    if (!isLive(s)) return;
    forget(s);
    s.link.close();
  };
  /** Turn a device away for good. */
  const drop = async (s: Session, reason: string) => {
    if (!isLive(s)) return;
    forget(s);
    s.link.send(s.wire ? await s.wire.seal({ denied: reason }) : JSON.stringify({ t: "denied", reason }));
    s.link.close();
  };
  const sessionsOf = (deviceId: string) => [...sessions.values()].filter((s) => s.device?.id === deviceId);
  const waiting = (deviceId: string) => rs.pending.some((p) => p.id === deviceId);
  const livePendingSession = (deviceId: string) => sessionsOf(deviceId).find((s) => !s.ready && s.sas);
  /** Joins nobody is connected for any more. */
  const clearPending = () => {
    const before = rs.pending.length;
    for (const p of rs.pending) if (!livePendingSession(p.id)) [rs] = relayStep(rs, { reject: { id: p.id } });
    if (rs.pending.length !== before) d.changed();
  };

  function accessOf(s: Session): DeviceAccess | null {
    if (s.node) return d.nodeAccess(s.node.id);
    const [, [eff]] = relayStep(rs, { rpc: { device: s.device! } }); // judges only: an rpc never moves the machine
    return typeof eff === "object" && "dispatch" in eff ? d.state.deviceAccess(s.device!.id) : null;
  }

  async function ready(s: Session) {
    if (!isLive(s)) return;
    const access = accessOf(s);
    if (!access) return drop(s, "not authorized");
    Object.assign(s, { ready: true, access });
    if (s.node) d.state.touchNode(s.node.id, s.node.name);
    else d.state.touchDevice(s.device!.id);
    await say(s, { ready: true, access });
    d.changed();
  }

  /** Make every live session follow what its device may do now. */
  async function sync() {
    for (const s of [...sessions.values()].filter((x) => x.ready)) {
      const access = accessOf(s);
      if (!access) await drop(s, s.node ? "tailscale" : "revoked");
      else if (access !== s.access) {
        s.access = access;
        if (access === "read") d.ended(s.id);
        await say(s, { ready: true, access });
      }
    }
    d.changed();
  }

  /**
   * Run `relayStep` and carry out its effects; the machine is the only one deciding. The device table is
   * written before `rs` moves, so a throwing SQLite write leaves both unchanged (a retried revoke works,
   * and a restart never resurrects a device that looked revoked).
   */
  async function step(ev: RelayEvent): Promise<RelayEffect[]> {
    const [next, effects] = relayStep(rs, ev);
    // read-only events (rpc, join, pairing window) take no SQLite write lock
    if (effects.some((e) => typeof e === "object" && ("registered" in e || "disconnect" in e))) {
      d.state.tx(() => {
        for (const e of effects) {
          if (typeof e !== "object") continue;
          if ("registered" in e) {
            const dev = next.devices.find((x) => x.id === e.registered.id)!;
            d.state.addDevice({
              deviceId: dev.id,
              name: sessionsOf(dev.id)[0]?.name ?? "device",
              publicKey: dev.pubKey,
              access: granting,
            });
          } else if ("disconnect" in e) d.state.removeDevice(e.disconnect.id);
        }
      });
    }
    rs = next;
    for (const e of effects) {
      if (typeof e !== "object") continue;
      if ("registered" in e) {
        for (const x of sessionsOf(e.registered.id)) await ready(x);
      } else if ("rejected" in e) {
        for (const x of sessionsOf(e.rejected.id)) await drop(x, "rejected");
      } else if ("disconnect" in e) {
        for (const x of sessionsOf(e.disconnect.id)) if (!x.node) await drop(x, "revoked");
      }
    }
    if (effects.length) d.changed();
    return effects;
  }

  /** Register the device of `s` with the invite it brought, in one transaction with using the invite up. */
  function redeem(s: Session, token: unknown): boolean {
    if (typeof token !== "string") return false;
    const device = s.device!;
    const access = d.state.tx(() => {
      const granted = d.state.takeInvite(sha256(token), Date.now());
      if (granted) d.state.addDevice({ deviceId: device.id, name: s.name!, publicKey: device.pubKey, access: granted });
      return granted;
    });
    if (access) rs = { ...rs, devices: loadDevices(), pending: rs.pending.filter((p) => p.id !== device.id) };
    return access !== null;
  }

  /** A device whose key is proven but not paired. */
  async function enter(s: Session) {
    const node = (await s.link.tailnet?.()) ?? null;
    if (!isLive(s)) return;
    if (node === "unknown") return hangUp(s);
    if (node && d.nodeAccess(node.id)) {
      s.node = node;
      return ready(s);
    }
    const { id } = s.device!;
    // Replace any half-dead earlier attempt from the same device key so a phone reconnecting mid-SAS is not rejected as a duplicate.
    if (waiting(id)) {
      for (const old of sessionsOf(id)) if (old !== s && !old.ready) hangUp(old);
      [rs] = relayStep(rs, { reject: { id } });
    }
    if (rs.pending.length >= MAX_PENDING) return hangUp(s);
    await step({ join: { device: s.device!, now: Date.now() } });
  }

  async function onFrame(s: Session, data: string) {
    if (!isLive(s)) return;
    if (!s.wire) {
      if (!s.hs) {
        const hello = JSON.parse(data) as Hello;
        if (hello.t !== "hello" || typeof hello.commit !== "string") return hangUp(s);
        if (hello.v !== PROTOCOL_VERSION) {
          s.link.send(JSON.stringify({ t: "denied", reason: "protocol mismatch: update elabox" }));
          return hangUp(s);
        }
        s.hs = await hostHandshake(d.host, hello);
        s.invited = hello.invite === true;
        return s.link.send(JSON.stringify(s.hs.keys));
      }
      const hs = s.hs;
      s.hs = undefined;
      const v = await hs.verify(JSON.parse(data) as Prove);
      if (!isLive(s)) return;
      Object.assign(s, { device: v.device, name: v.name, sas: v.sas, wire: v.channel });
      s.link.send(JSON.stringify(v.accept));
      if (rs.devices.some((x) => x.id === v.device.id && x.pubKey === v.device.pubKey)) return ready(s);
      return s.invited ? undefined : enter(s);
    }
    const req = await s.wire.open<{ id: number; method: unknown; params: unknown; invite?: unknown }>(data);
    if (!isLive(s)) return;
    if (s.invited) {
      s.invited = false;
      if (s.ready) return; // paired before: its invite stays unused
      return redeem(s, req.invite) ? ready(s) : drop(s, "invite");
    }
    if (!req || typeof req !== "object" || typeof req.id !== "number") return hangUp(s);
    const access = s.ready ? accessOf(s) : null;
    if (!access) return drop(s, "not authorized");
    void answer(s, req as { id: number; method: string; params: unknown }, access).catch(() => hangUp(s));
  }

  const OPERATE_READS = new Set<string>(["files.fresh", "files.list", "publish.review", "history.list", "history.get"]);

  async function mayReceiveReply(method: RpcMethod, params: unknown, now: DeviceAccess | null): Promise<boolean> {
    if (OPERATE_READS.has(method)) return now === "operate";
    if (isAssetRead(method)) {
      if (now === null) return false;
      if (now === "operate") return true;
      const p = (params ?? {}) as { path?: unknown; reviewId?: unknown };
      if ("reviewId" in p) return false;
      if ("path" in p) return typeof p.path === "string" && (await (d.canReadAsset?.(p.path) ?? false));
      return true;
    }
    if (Object.hasOwn(REMOTE_ACCESS, method) && REMOTE_ACCESS[method] === "read") return now !== null;
    // Already-committed mutations were authorized at arrival: report their actual outcome so clients do not misreport committed writes.
    return true;
  }

  /** Run one authorized call and reply. Not awaited: a slow review must not hold up a save. */
  async function answer(s: Session, req: { id: number; method: string; params: unknown }, access: DeviceAccess) {
    const method = req.method as RpcMethod;
    const reply = await d.call(method, req.params ?? {}, access, s.id).then(
      (result) => ({ id: req.id, ok: true, result }),
      (e: Error) => ({ id: req.id, ok: false, error: e.message }),
    );
    // what the device may do can have been cut down while a read/discovery call ran
    const denied = reply.ok && !(await mayReceiveReply(method, req.params, accessOf(s)));
    await say(s, denied ? { id: req.id, ok: false, error: `${req.method}: this device may only read` } : reply);
  }

  return {
    /** A new connection. With `node`, Tailscale has already said who it is and encrypts it: no handshake. */
    open(link: Link, node?: TailscaleNode): Session {
      const s: Session = {
        id: randomKey(),
        link,
        queue: Promise.resolve(),
        invited: false,
        ready: false,
        ...(node && { node, wire: plainWire() }),
      };
      sessions.set(s.id, s);
      if (node) s.queue = ready(s).catch(() => hangUp(s));
      return s;
    },
    frame(s: Session, data: string) {
      s.queue = s.queue.then(() => onFrame(s, data)).catch(() => hangUp(s));
    },
    /** The other end is gone. */
    closed(s: Session) {
      forget(s);
      clearPending();
      if (s.ready) d.changed();
    },
    /** Hang up every session of a transport that stopped; the devices keep their keys. */
    hangUpAll(...sources: Link["source"][]) {
      for (const s of sessions.values()) if (sources.includes(s.link.source)) hangUp(s);
      clearPending();
    },
    /** Neither let in nor waiting for a decision. */
    undecided: (s: Session) => isLive(s) && !s.ready && !(s.device && waiting(s.device.id)),
    sync,
    nodes: () => [...sessions.values()].flatMap((s) => (s.ready && s.node ? [s.node] : [])),
    windowOpen: () => windowOpen(rs, Date.now()),
    /** Forward a server event to every authorized device session. */
    async broadcast(e: ServerEvent) {
      if (!RELAY_EVENT_SET.has(e.type)) return;
      const out: ServerEvent = e.type === "notes.changed" && !e.path.endsWith(".md") ? { ...e, path: "" } : e;
      const live = [...sessions.values()].filter((s) => s.ready);
      let readersMaySee = true;
      if (
        out.type === "file.changed" &&
        out.path !== "research:" &&
        d.canReadAsset &&
        live.some((s) => s.access === "read")
      )
        readersMaySee = await d.canReadAsset(out.path);
      await Promise.all(live.filter((s) => s.access !== "read" || readersMaySee).map((s) => say(s, { event: out })));
    },
    status: (): Pick<RelayStatus, "pairing" | "devices"> => ({
      pairing: {
        open: windowOpen(rs, Date.now()),
        expiresAt: rs.window,
        pending: rs.pending.flatMap((p) => {
          const s = livePendingSession(p.id);
          return s ? [{ attemptId: s.id, deviceId: p.id, name: s.name ?? "device", sas: s.sas! }] : [];
        }),
      },
      devices: d.state.devices().map(({ publicKey: _publicKey, ...device }) => device),
    }),
    async pairing(open: boolean) {
      clearTimeout(windowTimer);
      if (open) {
        await step({ openPairing: { expires: Date.now() + PAIRING_MS } });
        windowTimer = setTimeout(() => void step("closePairing"), PAIRING_MS);
      } else await step("closePairing");
      d.changed();
    },
    async decide(deviceId: string, attemptId: string, decision: DeviceAccess | "reject") {
      const live = livePendingSession(deviceId);
      if (decision === "read" || decision === "operate") {
        if (!live) {
          await step({ reject: { id: deviceId } });
          throw new Error("端末の接続が切れました — もう一度ペアリングしてください");
        }
        if (live.id !== attemptId) {
          throw new Error("確認コードのセッションが更新されました — 表示中の 6 桁をもう一度確認してください");
        }
        granting = decision;
        await step({ approve: { id: deviceId, now: Date.now() } });
      } else if (!live || live.id === attemptId) {
        await step({ reject: { id: deviceId } });
      }
    },
    async setAccess(deviceId: string, access: DeviceAccess) {
      if (access !== "read" && access !== "operate") throw new Error("access must be read or operate");
      d.state.setDeviceAccess(deviceId, access);
      await sync();
    },
    revoke: (deviceId: string) => step({ revoke: { id: deviceId } }),
    invite(access: DeviceAccess) {
      if (access !== "read" && access !== "operate") throw new Error("access must be read or operate");
      const token = randomKey();
      const now = Date.now();
      d.state.addInvite(sha256(token), access, now + INVITE_MS, now);
      return { token, expiresAt: now + INVITE_MS };
    },
    stop() {
      clearTimeout(windowTimer);
      for (const s of sessions.values()) hangUp(s);
    },
  };
}
