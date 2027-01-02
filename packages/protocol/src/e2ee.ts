import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";

export type Bytes = Uint8Array<ArrayBuffer>;
/** WebCrypto key types, spelled through `crypto.subtle` so they resolve under DOM, Node and workerd typings alike. */
export type Key = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;
export interface KeyPair {
  publicKey: Key;
  privateKey: Key;
}

export const PROTOCOL_VERSION = 2;

const ECDSA = { name: "ECDSA", namedCurve: "P-384" } as const;
const ECDSA_SIGN = { name: "ECDSA", hash: "SHA-384" } as const;
const ECDH = { name: "ECDH", namedCurve: "P-384" } as const;
const P384_PUB_LEN = 97;
const P384_SIG_LEN = 96;
const MLKEM_LEN = 1568;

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
export const sha384 = async (b: Bytes): Promise<Bytes> => new Uint8Array(await subtle().digest("SHA-384", b));
export const randomBytes = (n: number): Bytes => globalThis.crypto.getRandomValues(new Uint8Array(n));
/** A random 128-bit token (the relay's `<url-key>`). */
export const randomKey = () => b64u(randomBytes(16));

export const fingerprint = async (publicKey: Bytes) => b64u(await sha256(publicKey));

export const newIdentity = (extractable = false) =>
  subtle().generateKey(ECDSA, extractable, ["sign", "verify"]) as unknown as Promise<KeyPair>;
export const importPrivate = (pkcs8: Bytes): Promise<Key> => subtle().importKey("pkcs8", pkcs8, ECDSA, false, ["sign"]);
export const rawPublic = async (k: Key): Promise<Bytes> => new Uint8Array(await subtle().exportKey("raw", k));
export const sign = async (k: Key, data: Bytes): Promise<Bytes> =>
  new Uint8Array(await subtle().sign(ECDSA_SIGN, k, data));

export async function verify(publicKey: Bytes, data: Bytes, sig: Bytes): Promise<boolean> {
  if (publicKey.byteLength !== P384_PUB_LEN || sig.byteLength !== P384_SIG_LEN) return false;
  try {
    const k = await subtle().importKey("raw", publicKey, ECDSA, false, ["verify"]);
    return await subtle().verify(ECDSA_SIGN, k, sig, data);
  } catch {
    return false;
  }
}

// ---- domain-separated messages ----

const L = {
  commit: utf8("elabox/commit/v2"),
  transcript1: utf8("elabox/pair-t1/v2"),
  transcript2: utf8("elabox/pair-t2/v2"),
  sas: utf8("elabox/sas/v2"),
  device: utf8("elabox/device/v2"),
  host: utf8("elabox/host/v2"),
  relayHost: utf8("elabox/relay-host/v2"),
  relayPut: utf8("elabox/relay-put/v2"),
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

/** Six decimal digits derived from the pre-ciphertext transcript `t1`. */
export async function sas(t: Bytes): Promise<string> {
  const h = await sha384(concat(L.sas, t));
  return String(new DataView(h.buffer).getUint32(0) % 1_000_000).padStart(6, "0");
}

// ---- handshake ----

export interface Hello {
  t: "hello";
  v: number;
  commit: string;
  /** The first sealed frame will be `{ invite }`: decide about this device only then. */
  invite?: true;
}
export interface Keys {
  t: "keys";
  eph: string;
  kem: string;
  host: string;
  nonce: string;
}
export interface Prove {
  t: "prove";
  eph: string;
  kem: string;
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

const newEph = () => subtle().generateKey(ECDH, false, ["deriveBits"]) as unknown as Promise<KeyPair>;

async function sessionKeys(
  eph: Key,
  peerEph: Bytes,
  pqShared: Bytes,
  t2: Bytes,
  mine: "c2h" | "h2c",
): Promise<Channel> {
  let ecdhShared: Bytes | undefined;
  let rawIkm: Bytes | undefined;
  try {
    if (peerEph.byteLength !== P384_PUB_LEN) throw new Error("invalid ephemeral public key");
    const peer = await subtle().importKey("raw", peerEph, ECDH, false, []);
    ecdhShared = new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: peer }, eph, 384)) as Bytes;
    rawIkm = concat(ecdhShared, pqShared);
    const ikm = await subtle().importKey("raw", rawIkm, "HKDF", false, ["deriveKey"]);
    const key = (info: string) =>
      subtle().deriveKey(
        { name: "HKDF", hash: "SHA-384", salt: t2, info: utf8(info) },
        ikm,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    return new Channel(await key(mine), await key(mine === "c2h" ? "h2c" : "c2h"));
  } finally {
    pqShared.fill(0);
    ecdhShared?.fill(0);
    rawIkm?.fill(0);
  }
}

const transcript1 = (
  host: Bytes,
  hostEph: Bytes,
  ek: Bytes,
  hostNonce: Bytes,
  devEph: Bytes,
  device: Bytes,
  devNonce: Bytes,
  name: string,
) => sha384(concat(L.transcript1, framed(host, hostEph, ek, hostNonce, devEph, device, devNonce, utf8(name))));

const transcript2 = (t1: Bytes, ct: Bytes) => sha384(concat(L.transcript2, framed(t1, ct)));

/** Device side. `hostFp` is the pinned host fingerprint (from the pairing URL, or stored at pairing). */
export async function deviceHandshake(device: KeyPair, hostFp: string, name: string) {
  const cleanName = name.slice(0, 80);
  const eph = await newEph();
  const ephPub = await rawPublic(eph.publicKey);
  const devPub = await rawPublic(device.publicKey);
  const nonce = randomBytes(16);
  const hello: Hello = {
    t: "hello",
    v: PROTOCOL_VERSION,
    commit: b64u(await sha384(concat(L.commit, framed(ephPub, devPub, nonce, utf8(cleanName))))),
  };
  return {
    hello,
    deviceId: await fingerprint(devPub),
    async prove(keys: Keys) {
      if (
        typeof keys.host !== "string" ||
        typeof keys.eph !== "string" ||
        typeof keys.kem !== "string" ||
        typeof keys.nonce !== "string"
      )
        throw new Error("invalid keys message");
      const host = unb64u(keys.host);
      if (host.byteLength !== P384_PUB_LEN || (await fingerprint(host)) !== hostFp)
        throw new Error("母艦の公開鍵フィンガープリントが一致しません");
      const hostEph = unb64u(keys.eph);
      const ek = unb64u(keys.kem);
      if (hostEph.byteLength !== P384_PUB_LEN) throw new Error("invalid ephemeral public key");
      if (ek.byteLength !== MLKEM_LEN) throw new Error("invalid ML-KEM public key");
      const t1 = await transcript1(host, hostEph, ek, unb64u(keys.nonce), ephPub, devPub, nonce, cleanName);
      const { cipherText: ct, sharedSecret: pqShared } = ml_kem1024.encapsulate(ek);
      try {
        const t2 = await transcript2(t1, ct);
        const prove: Prove = {
          t: "prove",
          eph: b64u(ephPub),
          kem: b64u(ct),
          device: b64u(devPub),
          nonce: b64u(nonce),
          name: cleanName,
          sig: b64u(await sign(device.privateKey, concat(L.device, t2))),
        };
        const channel = await sessionKeys(eph.privateKey, hostEph, pqShared, t2, "c2h");
        return {
          prove,
          sas: await sas(t1),
          /** The host's signature over the same transcript: only then is the channel trusted. */
          async accept(a: Accept): Promise<Channel> {
            if (typeof a.sig !== "string" || !(await verify(host, concat(L.host, t2), unb64u(a.sig))))
              throw new Error("母艦の署名を検証できません");
            return channel;
          },
        };
      } finally {
        pqShared.fill(0);
      }
    },
  };
}

/** Host side, answering one `hello`. */
export async function hostHandshake(host: { privateKey: Key; publicKey: Bytes }, hello: Hello) {
  if (hello.v !== PROTOCOL_VERSION) throw new Error("protocol mismatch: update elabox");
  const eph = await newEph();
  const ephPub = await rawPublic(eph.publicKey);
  const { publicKey: ek, secretKey: dk } = ml_kem1024.keygen();
  const nonce = randomBytes(16);
  const keys: Keys = {
    t: "keys",
    eph: b64u(ephPub),
    kem: b64u(ek),
    host: b64u(host.publicKey),
    nonce: b64u(nonce),
  };
  let used = false;
  return {
    keys,
    async verify(p: Prove) {
      if (used) throw new Error("handshake already used");
      used = true;
      let pqShared: Bytes | undefined;
      try {
        if (typeof p.name !== "string" || p.name.length > 80) throw new Error("invalid device name");
        if (
          typeof p.eph !== "string" ||
          typeof p.kem !== "string" ||
          typeof p.device !== "string" ||
          typeof p.nonce !== "string" ||
          typeof p.sig !== "string"
        )
          throw new Error("invalid prove message");
        const [devEph, ct, devPub, devNonce] = [unb64u(p.eph), unb64u(p.kem), unb64u(p.device), unb64u(p.nonce)];
        if (devEph.byteLength !== P384_PUB_LEN) throw new Error("invalid ephemeral public key");
        if (ct.byteLength !== MLKEM_LEN) throw new Error("invalid ML-KEM ciphertext");
        if (b64u(await sha384(concat(L.commit, framed(devEph, devPub, devNonce, utf8(p.name))))) !== hello.commit)
          throw new Error("commitment mismatch");
        const t1 = await transcript1(host.publicKey, ephPub, ek, nonce, devEph, devPub, devNonce, p.name);
        const t2 = await transcript2(t1, ct);
        if (!(await verify(devPub, concat(L.device, t2), unb64u(p.sig)))) throw new Error("device signature invalid");
        pqShared = ml_kem1024.decapsulate(ct, dk);
        return {
          device: { id: await fingerprint(devPub), pubKey: p.device },
          name: p.name,
          sas: await sas(t1),
          accept: { t: "accept", sig: b64u(await sign(host.privateKey, concat(L.host, t2))) } satisfies Accept,
          channel: await sessionKeys(eph.privateKey, devEph, pqShared, t2, "h2c"),
        };
      } finally {
        dk.fill(0);
        pqShared?.fill(0);
      }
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
