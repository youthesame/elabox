/**
 * Isomorphic E2EE over the personal relay (WebCrypto only: browsers, Node 24, workerd).
 *
 * Identities are Ed25519 keys; a device and the host know each other by `fingerprint(publicKey)`
 * (base64url SHA-256), the host's travelling in the pairing URL fragment `#<fingerprint>`.
 *
 * One handshake serves first pairing and every reconnect:
 *
 *   device → host  hello  { commit = H(devEph ‖ devKey ‖ devNonce ‖ name) } (device commits to every input …)
 *   host → device  keys   { eph, host, nonce }                               (… so neither side can grind the SAS)
 *   device → host  prove  { eph, device, nonce, name, sig = Sign_dev(T) }    (device checks fingerprint(host) first)
 *   host → device  accept { sig = Sign_host(T) }                             (mutual authentication)
 *
 * with the transcript `T = H(host ‖ hostEph ‖ hostNonce ‖ devEph ‖ devKey ‖ devNonce ‖ name)`. Both sides
 * show `sas(T)` (6 digits, bound to both ephemeral and both static keys incl. the host fingerprint) while a
 * new device awaits approval. Session keys: X25519(eph, eph') → HKDF-SHA-256(salt T) → one AES-256-GCM key
 * per direction; every sealed frame carries a strictly increasing counter as its IV (replays and reordering
 * are rejected). Sealed frames are `~<base64url(counter ‖ ciphertext)>`; handshake frames are JSON.
 */

export type Bytes = Uint8Array<ArrayBuffer>;
/** WebCrypto key types, spelled through `crypto.subtle` so they resolve under DOM, Node and workerd typings alike. */
export type Key = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;
export interface KeyPair {
  publicKey: Key;
  privateKey: Key;
}

const subtle = () => globalThis.crypto.subtle;
const utf8 = (s: string): Bytes => new TextEncoder().encode(s) as Bytes;

export function b64u(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const unb64u = (s: string): Bytes =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export const sha256 = async (b: Bytes): Promise<Bytes> => new Uint8Array(await subtle().digest("SHA-256", b));
export const randomBytes = (n: number): Bytes => globalThis.crypto.getRandomValues(new Uint8Array(n));
/** A random 128-bit token (the relay's `<url-key>`). */
export const randomKey = () => b64u(randomBytes(16));

export const fingerprint = async (publicKey: Bytes) => b64u(await sha256(publicKey));

export const newIdentity = (extractable = false) =>
  subtle().generateKey({ name: "Ed25519" }, extractable, ["sign", "verify"]) as unknown as Promise<KeyPair>;
export const rawPublic = async (k: Key): Promise<Bytes> => new Uint8Array(await subtle().exportKey("raw", k));
export const sign = async (k: Key, data: Bytes): Promise<Bytes> =>
  new Uint8Array(await subtle().sign("Ed25519", k, data));

export async function verify(publicKey: Bytes, data: Bytes, sig: Bytes): Promise<boolean> {
  const k = await subtle().importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
  return subtle().verify("Ed25519", k, sig, data);
}

// ---- domain-separated messages ----

const L = {
  commit: utf8("elabox/commit/v1"),
  transcript: utf8("elabox/pair/v1"),
  sas: utf8("elabox/sas/v1"),
  device: utf8("elabox/device/v1"),
  host: utf8("elabox/host/v1"),
  relayHost: utf8("elabox/relay-host/v1"),
  relayPut: utf8("elabox/relay-put/v1"),
};

/** Length-prefixed concatenation: no two different part lists hash alike. */
const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
};
const framed = (...parts: Bytes[]) => concat(...parts.flatMap((p) => [u32(p.length), p]));

/** The relay's host challenge answer: proves the WebSocket caller holds the host key pinned at deploy. */
export const relayHostMessage = (challenge: string) => concat(L.relayHost, utf8(challenge));
/** What the host signs to stage or commit SPA assets over HTTP (`ts` in ms bounds replays). */
export const relayPutMessage = (method: string, pathAndQuery: string, bodySha: string, ts: string) =>
  concat(L.relayPut, utf8(`${method} ${pathAndQuery} ${bodySha} ${ts}`));

/** Six decimal digits derived from the transcript. */
export async function sas(t: Bytes): Promise<string> {
  const h = await sha256(concat(L.sas, t));
  return String(new DataView(h.buffer).getUint32(0) % 1_000_000).padStart(6, "0");
}

// ---- handshake ----

export interface Hello {
  t: "hello";
  commit: string;
  /** The first sealed frame will be `{ invite }`: decide about this device only then. */
  invite?: true;
}
export interface Keys {
  t: "keys";
  eph: string;
  host: string;
  nonce: string;
}
export interface Prove {
  t: "prove";
  eph: string;
  device: string;
  nonce: string;
  name: string;
  sig: string;
}
export interface Accept {
  t: "accept";
  sig: string;
}
export interface Denied {
  t: "denied";
  reason: string;
}
export type HandshakeFrame = Hello | Keys | Prove | Accept | Denied;

const newEph = () => subtle().generateKey({ name: "X25519" }, false, ["deriveBits"]) as unknown as Promise<KeyPair>;

async function sessionKeys(eph: Key, peerEph: Bytes, t: Bytes, mine: "c2h" | "h2c"): Promise<Channel> {
  const peer = await subtle().importKey("raw", peerEph, { name: "X25519" }, false, []);
  const shared = await subtle().deriveBits({ name: "X25519", public: peer }, eph, 256);
  const ikm = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const key = (info: string) =>
    subtle().deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: t, info: utf8(info) },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  return new Channel(await key(mine), await key(mine === "c2h" ? "h2c" : "c2h"));
}

const transcript = (
  host: Bytes,
  hostEph: Bytes,
  hostNonce: Bytes,
  devEph: Bytes,
  device: Bytes,
  devNonce: Bytes,
  name: string,
) => sha256(concat(L.transcript, framed(host, hostEph, hostNonce, devEph, device, devNonce, utf8(name))));

/** Device side. `hostFp` is the pinned host fingerprint (from the pairing URL, or stored at pairing). */
export async function deviceHandshake(device: KeyPair, hostFp: string, name: string) {
  const cleanName = name.slice(0, 80);
  const eph = await newEph();
  const ephPub = await rawPublic(eph.publicKey);
  const devPub = await rawPublic(device.publicKey);
  const nonce = randomBytes(16);
  const hello: Hello = {
    t: "hello",
    commit: b64u(await sha256(concat(L.commit, framed(ephPub, devPub, nonce, utf8(cleanName))))),
  };
  return {
    hello,
    deviceId: await fingerprint(devPub),
    async prove(keys: Keys) {
      const host = unb64u(keys.host);
      if ((await fingerprint(host)) !== hostFp) throw new Error("母艦の公開鍵フィンガープリントが一致しません");
      const t = await transcript(host, unb64u(keys.eph), unb64u(keys.nonce), ephPub, devPub, nonce, cleanName);
      const prove: Prove = {
        t: "prove",
        eph: b64u(ephPub),
        device: b64u(devPub),
        nonce: b64u(nonce),
        name: cleanName,
        sig: b64u(await sign(device.privateKey, concat(L.device, t))),
      };
      const channel = await sessionKeys(eph.privateKey, unb64u(keys.eph), t, "c2h");
      return {
        prove,
        sas: await sas(t),
        /** The host's signature over the same transcript: only then is the channel trusted. */
        async accept(a: Accept): Promise<Channel> {
          if (!(await verify(host, concat(L.host, t), unb64u(a.sig)))) throw new Error("母艦の署名を検証できません");
          return channel;
        },
      };
    },
  };
}

/** Host side, answering one `hello`. */
export async function hostHandshake(host: { privateKey: Key; publicKey: Bytes }, hello: Hello) {
  const eph = await newEph();
  const ephPub = await rawPublic(eph.publicKey);
  const nonce = randomBytes(16);
  const keys: Keys = { t: "keys", eph: b64u(ephPub), host: b64u(host.publicKey), nonce: b64u(nonce) };
  return {
    keys,
    async verify(p: Prove) {
      if (typeof p.name !== "string" || p.name.length > 80) throw new Error("invalid device name");
      const [devEph, devPub, devNonce] = [unb64u(p.eph), unb64u(p.device), unb64u(p.nonce)];
      if (b64u(await sha256(concat(L.commit, framed(devEph, devPub, devNonce, utf8(p.name))))) !== hello.commit)
        throw new Error("commitment mismatch");
      const t = await transcript(host.publicKey, ephPub, nonce, devEph, devPub, devNonce, p.name);
      if (!(await verify(devPub, concat(L.device, t), unb64u(p.sig)))) throw new Error("device signature invalid");
      return {
        device: { id: await fingerprint(devPub), pubKey: p.device },
        name: p.name,
        sas: await sas(t),
        accept: { t: "accept", sig: b64u(await sign(host.privateKey, concat(L.host, t))) } satisfies Accept,
        channel: await sessionKeys(eph.privateKey, devEph, t, "h2c"),
      };
    },
  };
}

// ---- sealed frames ----

export const isSealed = (frame: string) => frame.startsWith("~");

/** Turns messages into frames and back. */
export interface Wire {
  seal(msg: unknown): Promise<string>;
  open<T = unknown>(frame: string): Promise<T>;
}
/** Messages as they are, for a connection that is encrypted and authenticated underneath (Tailscale). */
export const plainWire = (): Wire => ({
  seal: async (msg) => JSON.stringify(msg),
  open: async <T>(frame: string) => JSON.parse(frame) as T,
});

/** One direction pair of AES-256-GCM keys with strict counters. Seals and opens run in call order. */
export class Channel implements Wire {
  private sent = 0n;
  private received = 0n;
  private outQ: Promise<unknown> = Promise.resolve();
  private inQ: Promise<unknown> = Promise.resolve();
  private tx: Key;
  private rx: Key;
  constructor(tx: Key, rx: Key) {
    this.tx = tx;
    this.rx = rx;
  }

  private static iv(n: bigint): Bytes {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, n);
    return iv;
  }

  seal(msg: unknown): Promise<string> {
    const n = this.sent++;
    const p = this.outQ.then(async () => {
      const ct = new Uint8Array(
        await subtle().encrypt({ name: "AES-GCM", iv: Channel.iv(n) }, this.tx, utf8(JSON.stringify(msg))),
      );
      return `~${b64u(concat(Channel.iv(n).subarray(4), ct))}`;
    });
    this.outQ = p.catch(() => {});
    return p;
  }

  open<T = unknown>(frame: string): Promise<T> {
    const raw = isSealed(frame) ? unb64u(frame.slice(1)) : new Uint8Array(0);
    const n = raw.length > 8 ? new DataView(raw.buffer).getBigUint64(0) : -1n;
    if (n !== this.received) return Promise.reject(new Error(`replayed or reordered frame (${n} ≠ ${this.received})`));
    this.received++;
    const p = this.inQ.then(async () => {
      const pt = await subtle().decrypt({ name: "AES-GCM", iv: Channel.iv(n) }, this.rx, raw.subarray(8));
      return JSON.parse(new TextDecoder().decode(pt)) as T;
    });
    this.inQ = p.catch(() => {});
    return p;
  }
}
