/**
 * A remote client's side: where the page was served from (relay, tailnet or the desktop app), the device's
 * IndexedDB store (its Ed25519 key pair, pinned host fingerprint, cached reads), and the device session that
 * carries `rpc` / `onServerEvent` over whichever WebSocket reaches the host.
 */
import {
  REMOTE_ACCESS,
  deviceHandshake,
  isAssetRead,
  isSealed,
  newIdentity,
  plainWire,
  type Accept,
  type Denied,
  type DeviceAccess,
  type HostTarget,
  type Keys,
  type KeyPair,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  type ServerEvent,
  type Wire,
} from "@elabox/protocol";
import { Disconnected, desktop, type RpcTransport } from "./rpc.ts";
import { tr } from "./i18n.ts";

/** `/s/<url-key>/` when this page is served by the relay, else `null` (the local app is untouched). */
export const relayBase = (pathname = location.pathname) => /^\/s\/[A-Za-z0-9_-]{16,}\//.exec(pathname)?.[0] ?? null;

/** Whether the host itself serves this page to a browser in its tailnet (`/t/`). */
export const onTailnet = (pathname = location.pathname) => /^\/t(\/|$)/.test(pathname);

const FP_RE = /^[A-Za-z0-9_-]{43}$/;
/** The host fingerprint in a pasted pairing URL, `#<fingerprint>`, or a bare fingerprint (`null` if none). */
export function parsePairing(input: string): string | null {
  const s = input.trim();
  const frag = s.includes("#") ? s.slice(s.lastIndexOf("#") + 1) : s;
  return FP_RE.test(frag) ? frag : null;
}

export const isIos = () =>
  /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const isStandalone = () =>
  matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
export const deviceName = () =>
  /iPhone/.test(navigator.userAgent)
    ? "iPhone"
    : /iPad|Macintosh/.test(navigator.userAgent) && isIos()
      ? "iPad"
      : /Android/.test(navigator.userAgent)
        ? "Android"
        : (desktop()?.computerName ?? tr("ブラウザ", "Browser"));

// ---------- key/value store: IndexedDB (CryptoKeys are stored as non-extractable objects), in memory without it ----------

export interface Kv {
  get<T>(k: string): Promise<T | undefined>;
  set(k: string, v: unknown): Promise<void>;
  del(k: string): Promise<void>;
  /** Delete every key that starts with `prefix`. */
  clear(prefix: string): Promise<void>;
}

function idbKv(name: string): Kv {
  const db = new Promise<IDBDatabase>((ok, ko) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => ok(r.result);
    r.onerror = () => ko(r.error);
  });
  const run = <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest) =>
    db.then(
      (d) =>
        new Promise<T>((ok, ko) => {
          const req = f(d.transaction("kv", mode).objectStore("kv"));
          req.onsuccess = () => ok(req.result as T);
          req.onerror = () => ko(req.error);
        }),
    );
  return {
    get: (k) => run("readonly", (s) => s.get(k)),
    set: (k, v) => run("readwrite", (s) => s.put(v, k)),
    del: (k) => run("readwrite", (s) => s.delete(k)),
    clear: (p) => run("readwrite", (s) => s.delete(IDBKeyRange.bound(p, `${p}\uffff`))),
  };
}

export function memoryKv(): Kv {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => m.get(k) as T | undefined,
    set: async (k, v) => {
      m.set(k, v);
    },
    del: async (k) => {
      m.delete(k);
    },
    clear: async (p) => {
      for (const k of m.keys()) if (k.startsWith(p)) m.delete(k);
    },
  };
}

export const openKv = (name = "elabox"): Kv => (globalThis.indexedDB ? idbKv(name) : memoryKv());

export interface Paired {
  deviceId: string;
  keys: KeyPair;
  hostFp: string;
  name: string;
}
/** Keys and caches of one host, wherever it is reached. A Tailscale login and a pairing with it are kept apart. */
export const storeKey = (hostFp: string, tailscale = false) => (tailscale ? `ts:${hostFp}` : hostFp);

/** Every WebSocket that may lead to a host, the direct ones first. */
export const routesTo = (t: Pick<HostTarget, "addrs" | "relayUrl">) => [
  ...t.addrs.map((a) => `ws://${a}/ws`),
  ...(t.relayUrl ? [`${t.relayUrl.replace(/^http/, "ws")}ws`] : []),
];

// ---------- the device session ----------

/** `verify`: the user has yet to type the 6 digits the host shows; until they match, nothing it says counts. */
export type Conn = "connecting" | "verify" | "pairing" | "online" | "offline" | "denied";
export interface SessionState {
  conn: Conn;
  /** Shown for comparison, or `null` while it must be typed instead. */
  sas: string | null;
  error: string | null;
  /** What the host lets this device do; the last known answer while disconnected. */
  access: DeviceAccess;
}

const DISCONNECTED = "母艦と切断中です。再接続すると表示できます";

type Sealed = {
  ready?: true;
  access?: DeviceAccess;
  denied?: string;
  id?: number;
  ok?: boolean;
  result?: unknown;
  error?: string;
  event?: ServerEvent;
};

/** Cached for reading while the host is away: what every device may read, except the live state of a publish. */
const cacheable = (m: RpcMethod) => REMOTE_ACCESS[m] === "read" && m !== "publish.status";
/** Larger files are not kept in the cache. */
const MAX_CACHED_ASSET = 5 * 1024 * 1024;
/** An address nobody answers at is given up after this; through a proxy to the relay it may take longer. */
const openMs = (url: string) => (url.startsWith("wss:") ? 20_000 : 5000);
/** A host that sends heartbeats (every 25 s) and stops is gone. */
const SILENT_MS = 60_000;

/**
 * One device session: connects, (re)runs the handshake whenever the host is up, and answers `rpc` from
 * the host while online or from the read-only cache while the host is away. Its routes are tried in turn until one
 * leads to the host with the pinned key. Frames are handled strictly in order; a verdict (`denied`) is trusted only
 * when sealed by the host-authenticated channel.
 */
export class DeviceSession implements RpcTransport {
  state: SessionState = { conn: "connecting", sas: null, error: null, access: "read" };
  private ws: WebSocket | null = null;
  private channel: Wire | null = null;
  private onFrame: ((frame: string) => Promise<void>) | null = null;
  private queue: Promise<void> = Promise.resolve();
  private calls = new Map<number, { ok: (v: unknown) => void; ko: (e: Error) => void }>();
  private nextId = 1;
  private listeners = new Set<(e: ServerEvent) => void>();
  private retry = 1000;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private accessGen = 0;
  private opts: SessionOptions;
  private routes: string[];
  private route = 0;
  /** The code on the host's screen, and what waits for the user to type it. */
  private check: { sas: string; pass: () => void } | null = null;

  /** Kept over reconnects: a host that registered it and could not say so any more knows it again. */
  private identity: Promise<KeyPair> | null = null;
  private key: string;
  private hostKey: string;
  /** Another host's answers are never mixed up with this one's. */
  private cache: string;

  constructor(opts: SessionOptions) {
    this.opts = opts;
    this.routes = opts.routes;
    const key = storeKey(opts.hostFp, opts.tailscale);
    this.key = `device:${key}`;
    this.hostKey = `host:${opts.scopeKey ?? ""}`;
    this.cache = `cache:${key}:`;
  }

  private set(patch: Partial<SessionState>) {
    this.state = { ...this.state, ...patch };
    this.opts.onChange(this.state);
  }

  start() {
    void this.connect();
    return this;
  }

  stop() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.ws?.close();
  }

  /** The 6 digits as the user read them off the host's screen. `false`: they are not this connection's. */
  verify(code: string): boolean {
    if (!this.check || code.replace(/\D/g, "") !== this.check.sas) return false;
    const { pass } = this.check;
    this.check = null;
    this.opts.unverified = undefined;
    this.set({ conn: "pairing" });
    pass();
    return true;
  }

  private async connect() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    const { plain } = this.opts;
    const wire = plain ? plainWire() : null;
    const keys = plain ? null : (this.opts.paired?.keys ?? (await (this.identity ??= newIdentity())));
    if (this.closed) return;
    const url = this.routes[this.route]!;
    let ws: WebSocket;
    try {
      ws = new (this.opts.WebSocketImpl ?? WebSocket)(url);
    } catch (e) {
      this.set({ error: (e as Error).message });
      if (++this.route < this.routes.length) return void this.connect();
      this.route = 0;
      const delay = this.retry;
      this.retry = Math.min(30_000, this.retry * 2);
      this.retryTimer = setTimeout(() => void this.connect(), delay);
      return;
    }
    this.ws = ws;
    let tornDown = false;
    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      clearTimeout(quiet);
      // Run socket teardown behind any queued frames that arrived immediately before close (e.g. sealed revocation/denial).
      this.queue = this.queue.then(async () => {
        if (this.ws !== ws) return;
        const worked = this.channel !== null;
        this.offline();
        if (this.state.conn === "denied" || this.closed) return;
        if (!worked && ++this.route < this.routes.length) return void this.connect();
        if (!worked) {
          this.route = 0;
          const moved = (await this.opts.find?.().catch(() => [])) ?? [];
          this.routes = [...new Set([...moved, ...this.opts.routes])];
          if (this.closed) return;
        }
        const delay = this.retry;
        this.retry = Math.min(30_000, this.retry * 2);
        this.retryTimer = setTimeout(() => void this.connect(), delay);
      });
    };
    const cut = () => {
      ws.onmessage = null;
      ws.onopen = null;
      ws.onclose = null;
      (ws as unknown as { terminate?: () => void }).terminate?.();
      try {
        ws.close();
      } catch {}
      teardown();
    };
    let beats = false;
    let quiet = setTimeout(cut, openMs(url));
    const heard = () => {
      clearTimeout(quiet);
      quiet = setTimeout(cut, beats || this.channel ? SILENT_MS : openMs(url));
    };
    const fail = (e: Error) => {
      this.set({ error: e.message });
      ws.close();
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as Sealed & { r?: "up" | "down" | "hb"; d?: string };
      if (m.r === "hb") beats = true;
      heard();
      this.queue = this.queue
        .then(async () => {
          if (m.r === "hb") return;
          if (wire) await this.onSealed(m, wire, null);
          else if (m.r === "up") await this.handshake(keys!);
          else if (m.r === "down") {
            this.offline();
            if (this.routes.length > 1) ws.close(); // the relay is there, the host is not: look elsewhere
          } else if (typeof m.d === "string") await this.onFrame?.(m.d);
        })
        .catch(fail);
    };
    ws.onopen = () => {
      heard();
    };
    ws.onclose = teardown;
  }

  private offline() {
    this.channel = null;
    this.check = null;
    this.onFrame = null;
    for (const c of this.calls.values()) c.ko(new Disconnected(DISCONNECTED));
    this.calls.clear();
    if (this.state.conn !== "denied") this.set({ conn: "offline", sas: null });
  }

  /** The `@elabox/protocol` handshake, then sealed RPC. Re-run on every `host up`. */
  private async handshake(keys: KeyPair) {
    const ws = this.ws!;
    const { paired, unverified, invite } = this.opts;
    this.offline();
    this.set({ conn: "connecting", error: null });
    const hs = await deviceHandshake(keys, this.opts.hostFp, this.opts.name);
    let proving: Awaited<ReturnType<typeof hs.prove>> | null = null;
    let channel: Wire | null = null;
    /** What the host said before the user confirmed that it is the right one. */
    let held: Sealed[] | null = null;
    const me = { deviceId: hs.deviceId, keys };
    this.onFrame = async (frame) => {
      if (channel && isSealed(frame)) {
        const m = await channel.open<Sealed>(frame);
        // turned away: no matter by whom, there is nothing to confirm any more
        if (held && !m.denied) return void held.push(m);
        return this.onSealed(m, channel, me);
      }
      const msg = JSON.parse(frame) as Keys | Accept | Denied;
      if (msg.t === "keys" && !proving) {
        proving = await hs.prove(msg);
        ws.send(JSON.stringify(proving.prove));
      } else if (msg.t === "accept" && proving && !channel) {
        const wire = (channel = await proving.accept(msg));
        if (paired) return;
        if (invite) return ws.send(await wire.seal({ invite }));
        if (!unverified) return this.set({ conn: "pairing", sas: proving.sas });
        const early: Sealed[] = (held = []);
        this.check = {
          sas: proving.sas,
          pass: () => {
            held = null;
            this.queue = this.queue.then(async () => {
              for (const m of early) if (this.ws === ws) await this.onSealed(m, wire, me);
            });
          },
        };
        this.set({ conn: "verify" });
      } else if (msg.t === "denied" && !channel) {
        // anybody could have said this: try again rather than believe it
        this.set({ error: `母艦が接続を拒否しました: ${msg.reason}` });
        ws.close();
      }
    };
    ws.send(JSON.stringify({ ...hs.hello, ...(invite && !paired && { invite: true }) }));
  }

  /** `me`: who to remember once let in; `null` in a tailnet browser, which keeps nothing. */
  private async onSealed(m: Sealed, channel: Wire, me: { deviceId: string; keys: KeyPair } | null) {
    if (m.ready) {
      const access = m.access ?? "read";
      // files a reading device may not ask for were cached while it could operate
      if (access === "read") {
        this.accessGen++;
        await this.opts.kv.clear(`${this.cache}path:`);
      }
      this.retry = 1000;
      if (this.channel === channel) return this.set({ access });
      this.channel = channel;
      if (me && !this.opts.paired) {
        this.opts.paired = { ...me, hostFp: this.opts.hostFp, name: this.opts.name };
        await this.opts.kv.set(this.key, this.opts.paired);
        await this.opts.kv.set(this.hostKey, this.opts.hostFp);
      }
      this.set({ conn: "online", sas: null, error: null, access });
      for (const l of this.listeners) l({ type: "resync" });
    } else if (m.denied) {
      // Authenticated by the host: this key is not (or no longer) approved.
      const { paired, tailscale, plain, invite } = this.opts;
      if (paired) {
        this.opts.paired = null;
        await this.opts.kv.del(this.key);
        await this.opts.kv.del(this.hostKey);
        await this.opts.kv.clear(this.cache);
      }
      this.set({
        conn: "denied",
        sas: null,
        error:
          tailscale || plain
            ? "母艦がこの端末を受け付けていません。同じ Tailscale アカウントの端末か、母艦の 設定 → ほかの端末 を確かめてください。"
            : m.denied === "revoked" || paired
              ? "この端末は母艦で解除されました。もう一度ペアリングしてください。"
              : invite
                ? "この招待コードは使用済みか、期限が切れています。"
                : "母艦がペアリングを受け付けませんでした。",
      });
      this.ws?.close();
    } else if (m.event) for (const l of this.listeners) l(m.event);
    else if (m.id !== undefined) {
      const c = this.calls.get(m.id);
      this.calls.delete(m.id);
      if (m.ok) c?.ok(m.result);
      else c?.ko(new Error(m.error ?? "error"));
    }
  }

  async call<M extends RpcMethod>(method: M, params: RpcParams<M>, fresh = false): Promise<RpcResult<M>> {
    const isPathAsset = isAssetRead(method) && params !== null && typeof params === "object" && "path" in params;
    // a file is the same, wherever the host may take it from
    const named = JSON.stringify(params, (k, v: unknown) => (k === "localOnly" ? undefined : v));
    const key = `${this.cache}${isPathAsset ? "path:" : ""}${method}:${named}`;
    const channel = this.channel;
    if (this.state.conn !== "online" || !channel || !this.ws) {
      const cached = cacheable(method) && !fresh ? await this.opts.kv.get<RpcResult<M>>(key) : undefined;
      if (cached !== undefined) return cached;
      throw new Disconnected(DISCONNECTED);
    }
    const id = this.nextId++;
    const gen = this.accessGen;
    const frame = await channel.seal({ id, method, params });
    if (this.channel !== channel) throw new Disconnected(DISCONNECTED);
    const r = (await new Promise<unknown>((ok, ko) => {
      this.calls.set(id, { ok, ko });
      this.ws!.send(frame);
    })) as RpcResult<M>;
    const big =
      isAssetRead(method) &&
      ("reviewId" in (params as object) ||
        (method === "asset.get" && (r as RpcResult<"asset.get">).size > MAX_CACHED_ASSET) ||
        (method === "asset.office" && JSON.stringify(r).length > MAX_CACHED_ASSET));
    if (cacheable(method) && !big && this.channel === channel && this.accessGen === gen) await this.opts.kv.set(key, r);
    return r;
  }

  subscribe(f: (e: ServerEvent) => void) {
    this.listeners.add(f);
    return () => {
      this.listeners.delete(f);
    };
  }
}

export interface SessionOptions {
  /** WebSocket URLs of the host, tried in order. */
  routes: string[];
  /** More of them, asked for when none of `routes` works. */
  find?: () => Promise<string[]>;
  kv: Kv;
  hostFp: string;
  name: string;
  /** A stored pairing (reconnect), or `null` to pair a fresh key pair (stored once approved). */
  paired: Paired | null;
  /** `hostFp` is only what somebody on the network claimed: ask the user for the host's 6 digits before trusting it. */
  unverified?: boolean;
  invite?: string;
  /** Let in by the Tailscale login of this computer. */
  tailscale?: boolean;
  /** Inside the tailnet, on a page the host serves itself: no handshake, no keys (`hostFp` is unused). */
  plain?: boolean;
  /** Scope key for the stored host fingerprint pointer (e.g. relay path). */
  scopeKey?: string;
  onChange: (s: SessionState) => void;
  WebSocketImpl?: typeof WebSocket;
}
