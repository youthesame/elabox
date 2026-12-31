import {
  limiter,
  MAX_CHUNK,
  MAX_FILE,
  type AssetRef,
  type DesktopUpdateState,
  type EntityType,
  type HostTarget,
  type RpcMethod,
  type RpcParams,
  type RpcResponse,
  type RpcResult,
  type ServerEvent,
  type UploadResult,
} from "@elabox/protocol";
import { randomUuid } from "./compat.ts";

type Listener = (e: ServerEvent) => void;

export interface RpcTransport {
  /** `fresh`: never answered from the offline cache. */
  call<M extends RpcMethod>(method: M, params: RpcParams<M>, fresh?: boolean): Promise<RpcResult<M>>;
  subscribe(f: Listener): () => void;
}
/** The connection went away: whether the host acted on the call is not known. */
export class Disconnected extends Error {}
/** Installed once a remote session stops, so nothing falls back to asking the page's own origin. */
export const closedTransport: RpcTransport = {
  call: () => Promise.reject(new Disconnected("接続されていません")),
  subscribe: () => () => {},
};

/** What the desktop shell's preload script adds to its own window. */
export interface DesktopBridge {
  /** Absolute path of a dropped file (host window only), `""` when it has none (clipboard images). */
  pathForFile?(f: File): string;
  /** Ask for a folder of this computer (host window only); `null` when cancelled. */
  pickFolder?: (defaultPath?: string) => Promise<string | null>;
  /** Computers with an elabox on this network and tailnet (host window only). */
  discover?: () => Promise<HostTarget[]>;
  /** Where the host this app is a client of is now, as `ip:port` (client window only). */
  find?: () => Promise<string[]>;
  /** This computer's name, for the host to show (client window only). */
  computerName?: string;
  /** New versions of the desktop app itself. `act` does the next thing: check, download or install. */
  update?: {
    get(): Promise<DesktopUpdateState | null>;
    subscribe(cb: (state: DesktopUpdateState) => void): () => void;
    act(): Promise<void>;
  };
  /** The host this app is a client of; `null` when it is a host itself. */
  remote: HostTarget | null;
  /** Restart as a client of another computer's elabox (found, or by its invite code or pairing link), or (`null`) as a host again. */
  connect(to: HostTarget | string | null): Promise<void>;
}
export const desktop = () => (globalThis as { elaboxDesktop?: DesktopBridge }).elaboxDesktop;

let remote: RpcTransport | null = null;
let transportGen = 0;
const onSwitch: (() => void)[] = [];
/** `f` forgets what the host before said, whenever another one is asked from now on. */
export const onTransport = (f: () => void) => void onSwitch.push(f);
/** Route every `rpc` / `onServerEvent` through `t` (the remote client's E2EE session). */
export const setTransport = (t: RpcTransport | null) => {
  remote = t;
  transportGen++;
  forgetThumbs();
  for (const f of onSwitch) f();
};

/** `rpc` for the parts of one file: the next host is not asked for the rest of what the one before began. */
function rpcOfOneHost(): typeof rpc {
  const gen = transportGen;
  const check = () => {
    if (transportGen !== gen) throw new Disconnected("接続先が変わりました");
  };
  return async (...call) => {
    check();
    const r = await rpc(...call);
    check();
    return r;
  };
}

export async function rpc<M extends RpcMethod>(
  method: M,
  params: RpcParams<M>,
  opts?: { keepalive?: boolean; fresh?: boolean },
): Promise<RpcResult<M>> {
  if (remote) return remote.call(method, params, opts?.fresh);
  const r = await fetch("/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params }),
    ...(opts?.keepalive && { keepalive: true }),
  });
  if (!r.ok) throw new Error(await r.text());
  const j = (await r.json()) as RpcResponse<M>;
  if (!j.ok) throw new Error(j.error);
  return j.result;
}

const listeners = new Set<Listener>();
let source: EventSource | null = null;

/** Subscribe to server events (one shared EventSource). Returns the unsubscribe function. */
export function onServerEvent(f: Listener): () => void {
  if (remote) return remote.subscribe(f);
  if (!source) {
    const emit = (e: ServerEvent) => listeners.forEach((l) => l(e));
    source = new EventSource("/events");
    source.onmessage = (m) => emit(JSON.parse(m.data as string) as ServerEvent);
    let opened = false;
    source.onopen = () => {
      if (opened) emit({ type: "resync" });
      opened = true;
    };
  }
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
}

// ---------- files ----------

export const MAX_THUMB = 2 * 1024 * 1024;
export const MAX_HOST_STRUCTURE_THUMB = 5 * 1024 * 1024;
export const MAX_IMAGE = 15 * 1024 * 1024;
const MAX_HEAD = 64 * 1024;

/** Where the host's own window loads a file from. A paired device turns the same URL back into the reference and asks for it. */
export const urlOfRef = (r: AssetRef): string =>
  "path" in r
    ? `/asset?path=${encodeURIComponent(r.path)}`
    : "reviewId" in r
      ? `/review-asset/${r.reviewId}/${r.slotId}`
      : `/remote-upload/${r.entityType}/${r.id}/${r.uploadId}`;
export function refOfUrl(url: string): AssetRef | null {
  if (url.startsWith("/asset?")) return { path: new URLSearchParams(url.slice(7)).get("path") ?? "" };
  const review = /^\/review-asset\/([^/]+)\/(\d+)$/.exec(url);
  if (review) return { reviewId: review[1]!, slotId: Number(review[2]) };
  const up = /^\/remote-upload\/(experiments|items)\/(\d+)\/(\d+)$/.exec(url);
  return up && { entityType: up[1] as "experiments" | "items", id: Number(up[2]), uploadId: Number(up[3]) };
}

/** A whole file over the relay as base64: chunks of a multiple of 3 bytes join without padding between them. */
async function readChunks(ref: AssetRef, max: number, localOnly = false): Promise<{ type: string; base64: string }> {
  const ask = rpcOfOneHost();
  const length = MAX_CHUNK - (MAX_CHUNK % 3);
  const parts: string[] = [];
  let version: string | undefined;
  for (let offset = 0; ; offset += length) {
    const a = await ask("asset.get", {
      ...ref,
      offset,
      length,
      ...(version !== undefined && { version }),
      ...(localOnly && { localOnly }),
    });
    if (a.size > max) throw new Error("ファイルが大きすぎます");
    version = a.version;
    parts.push(a.base64);
    if (offset + length >= a.size) return { type: a.type, base64: parts.join("") };
  }
}

/** What an `<img>` shows the file with. An SVG drawn by `<img>` never runs its scripts, from a `data:` URL either. */
export function assetSrc(ref: AssetRef, max = MAX_IMAGE, localOnly = false): string | Promise<string> {
  if (!remote)
    return urlOfRef(ref) + ("path" in ref ? `&max=${max}` : localOnly && "uploadId" in ref ? "?local=1" : "");
  return readChunks(ref, max, localOnly).then((a) => `data:${a.type};base64,${a.base64}`);
}

const inTurn = limiter(3);
const MAX_THUMBS = 60;
let thumbGen = 0;
const onDowngradeHooks: (() => void)[] = [];
/** Register a cache clearer invoked when a remote session is downgraded to read-only (not on every `file.changed`). */
export const onDowngrade = (f: () => void) => void onDowngradeHooks.push(f);
export const forgetDowngraded = () => {
  for (const f of onDowngradeHooks) f();
};
/** The last small pictures a paired device was sent. */
const thumbs = new Map<string, string>();
export const forgetThumbs = () => {
  thumbGen++;
  thumbs.clear();
};
/** Whether `thumbSrc` has it without asking the host for the bytes again. */
export const thumbReady = (ref: AssetRef) => !remote || thumbs.has(JSON.stringify(ref));
/** `assetSrc` of a picture of at most `MAX_THUMB`: a paired device fetches a few at a time, and each one once. */
export async function thumbSrc(ref: AssetRef, localOnly = false): Promise<string> {
  if (!remote) return assetSrc(ref, MAX_THUMB, localOnly);
  const key = JSON.stringify(ref);
  const cached = thumbs.get(key);
  if (cached !== undefined) return cached;
  const gen = thumbGen;
  const src = await inTurn(async () => {
    if (thumbGen !== gen) throw new Error("thumbnail invalidated");
    return assetSrc(ref, MAX_THUMB, localOnly);
  });
  if (thumbGen !== gen) throw new Error("thumbnail invalidated");
  thumbs.set(key, src);
  if (thumbs.size > MAX_THUMBS) thumbs.delete(thumbs.keys().next().value!);
  return src;
}

const SRC_RE = /\ssrc\s*=\s*"(\/(?:asset|review-asset|remote-upload)[^"]*)"/gi;
const refOfAttr = (v: string) => refOfUrl(v.replace(/&amp;/g, "&"));
/** Entry or note HTML whose images a paired device can draw: `now` without them, `all` fetches them. */
export function inlineAssets(html: string): { now: string; all: () => Promise<string> } | null {
  if (!remote) return null;
  const gen = transportGen;
  const urls = [...new Set([...html.matchAll(SRC_RE)].map((m) => m[1]!))].filter(refOfAttr);
  const fill = (got: Map<string, string>) =>
    // `data-src` still says which file it is, to show it at full size
    html.replace(SRC_RE, (all, u: string) =>
      got.has(u) ? ` src="${got.get(u)}" data-src="${u}"` : refOfAttr(u) ? "" : all,
    );
  const all = async () => {
    const got = new Map<string, string>();
    for (const u of urls) {
      if (transportGen !== gen) throw new Disconnected("接続先が変わりました");
      const src = await Promise.resolve(assetSrc(refOfAttr(u)!)).catch((e) => {
        if (transportGen !== gen) throw new Disconnected("接続先が変わりました", { cause: e });
        return null;
      });
      if (transportGen !== gen) throw new Disconnected("接続先が変わりました");
      if (src) got.set(u, src);
    }
    return fill(got);
  };
  return { now: fill(new Map()), all };
}

const catalogCache = new Map<EntityType, Promise<RpcResult<"catalog">>>();
export const clearCatalogCache = () => catalogCache.clear();
/** Cached catalog per entityType so switching notes/entries never repeats `catalog` RPCs. */
export function cachedCatalog(entityType: EntityType): Promise<RpcResult<"catalog">> {
  let p = catalogCache.get(entityType);
  if (!p) {
    p = rpc("catalog", { entityType }).catch((e) => {
      if (catalogCache.get(entityType) === p) catalogCache.delete(entityType);
      throw e;
    });
    catalogCache.set(entityType, p);
  }
  return p;
}
onTransport(clearCatalogCache);

const fromBase64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> }).fromBase64;
export function bytesOf(base64: string): Uint8Array<ArrayBuffer> {
  if (fromBase64) return fromBase64(base64);
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Direct binary chunk endpoint over Electron's in-process `elabox://` protocol (skips JSON + base64). */
const isDirectBinary = () => !remote && typeof location !== "undefined" && location.protocol === "elabox:";
function directChunkUrl(
  ref: AssetRef,
  offset: number,
  length: number,
  opts?: { version?: string; localOnly?: boolean },
): string {
  const base = urlOfRef(ref);
  const sep = base.includes("?") ? "&" : "?";
  const q = new URLSearchParams({ offset: String(offset), length: String(length) });
  if (opts?.version !== undefined) q.set("version", opts.version);
  if (opts?.localOnly) q.set("local", "1");
  return `${base}${sep}${q.toString()}`;
}

/** UTF-8, or else Shift_JIS as instruments write it. `more`: the bytes stop mid-file, maybe inside a character. */
export function decodeText(bytes: Uint8Array, more = false): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: more });
  } catch {
    return new TextDecoder("shift_jis").decode(bytes);
  }
}

/** The first 64 KiB of a file as text; a line cut in two is left out. */
export async function readHead(ref: AssetRef): Promise<{ text: string; more: boolean }> {
  if (isDirectBinary()) {
    const r = await fetch(directChunkUrl(ref, 0, MAX_HEAD));
    if (!r.ok) throw new Error(await r.text());
    const size = Number(r.headers.get("x-elabox-size") ?? "0");
    const more = size > MAX_HEAD;
    const text = decodeText(new Uint8Array(await r.arrayBuffer()), more);
    return { text: more && text.includes("\n") ? text.slice(0, text.lastIndexOf("\n") + 1) : text, more };
  }
  const a = await rpc("asset.get", { ...ref, offset: 0, length: MAX_HEAD });
  const more = a.size > MAX_HEAD;
  const text = decodeText(bytesOf(a.base64), more);
  return { text: more && text.includes("\n") ? text.slice(0, text.lastIndexOf("\n") + 1) : text, more };
}

/** A whole file, refused over `max` bytes; `localOnly`: also when the host would have to fetch it from eLabFTW. */
export async function readBytes(ref: AssetRef, max: number, localOnly = false): Promise<Uint8Array> {
  if (isDirectBinary()) {
    const r = await fetch(directChunkUrl(ref, 0, max + 1, { localOnly }));
    if (!r.ok) throw new Error(await r.text());
    const size = Number(r.headers.get("x-elabox-size") ?? "0");
    if (size > max) throw new Error("ファイルが大きすぎます");
    return new Uint8Array(await r.arrayBuffer());
  }
  return bytesOf((await readChunks(ref, max, localOnly)).base64);
}

/** The bytes from `begin` to `end` of a file that must not have changed since `version`. */
export async function readRange(ref: AssetRef, version: string, begin: number, end: number): Promise<Uint8Array> {
  if (isDirectBinary()) {
    const r = await fetch(directChunkUrl(ref, begin, Math.max(0, end - begin), { version }));
    if (!r.ok) throw new Error(await r.text());
    return new Uint8Array(await r.arrayBuffer());
  }
  const ask = rpcOfOneHost();
  const out = new Uint8Array(end - begin);
  for (let offset = begin; offset < end; offset += MAX_CHUNK) {
    const a = await ask("asset.get", { ...ref, version, offset, length: Math.min(MAX_CHUNK, end - offset) });
    out.set(bytesOf(a.base64), offset - begin);
  }
  return out;
}

/** Save a file of the host on this device. The bytes are inert: nothing opens in this page's origin. */
export async function downloadAsset(ref: AssetRef, name: string): Promise<void> {
  const save = (href: string) => Object.assign(document.createElement("a"), { href, download: name }).click();
  if (!remote) return save(urlOfRef(ref));
  const { base64 } = await readChunks(ref, MAX_FILE);
  const url = URL.createObjectURL(new Blob([bytesOf(base64)], { type: "application/octet-stream" }));
  save(url);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Add a file to a folder of the notes (`""` = root). The server never overwrites: `path` is where it actually landed. */
export async function uploadAsset(dir: string, file: Blob, name: string): Promise<UploadResult> {
  if (file.size > MAX_FILE) throw new Error(`${name} は 100 MB を超えているため取り込めません`);
  if (!remote) {
    const r = await fetch(`/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`, {
      method: "POST",
      body: file,
    });
    if (!r.ok) throw new Error(await r.text());
    return (await r.json()) as UploadResult;
  }
  const ask = rpcOfOneHost();
  const uploadId = randomUuid();
  for (let offset = 0; ; offset += MAX_CHUNK) {
    const chunk = new Uint8Array(await file.slice(offset, offset + MAX_CHUNK).arrayBuffer());
    let bin = "";
    for (let i = 0; i < chunk.length; i += 0x8000) bin += String.fromCharCode(...chunk.subarray(i, i + 0x8000));
    const done = offset + MAX_CHUNK >= file.size;
    const r = await ask("asset.put", { uploadId, dir, name, offset, base64: btoa(bin), done });
    if (done) return r!;
  }
}

/**
 * A file handed over by the OS as one a note can reference: itself when it lies in the notes or the research
 * folder of this computer, else a copy in `dir`. A remote client's own paths mean nothing to the host.
 */
export async function importFile(dir: string, file: File): Promise<string> {
  const abs = remote ? "" : (desktop()?.pathForFile?.(file) ?? "");
  const known = abs && (await rpc("files.ref", { path: abs })).path;
  return known || (await uploadAsset(dir, file, file.name)).path;
}
