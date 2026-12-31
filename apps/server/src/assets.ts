import { extname, posix } from "node:path";
import { IMAGE_RE } from "@elabox/notemd";
import {
  limiter,
  MAX_CHUNK,
  MAX_FILE,
  type AssetBytes,
  type AssetRef,
  type ElabEntity,
  type EntityType,
  type FilePeek,
  type PinResult,
  type RpcMethods,
  type ServerEvent,
  type UploadResult,
} from "@elabox/protocol";
import { assertEntityType, assertId, ElabClient, LostResponse } from "./elab.ts";
import { office } from "./office.ts";
import { officePages } from "./officePages.ts";
import { attachmentExt, OfflineFiles } from "./offline.ts";
import { MAX_PEEK, peekFile } from "./peek.ts";
import type { PinnedReviewAsset } from "./review.ts";
import type { IndexStore, PinFileRow, ScopedState } from "./store.ts";
import { sha256 } from "./util.ts";
import { filePath, visiblePath, type Workspace } from "./workspace.ts";

/** An upload whose next chunk does not come is dropped. */
const PUT_TTL_MS = 10 * 60_000;
const MAX_OWNER_PUTS = 4;
/** Uploads `remote.pin` saves without being asked for them by id. */
const AUTO_PIN_MAX_BYTES = 20 * 1024 * 1024;
const MAX_PIN_BYTES = 512 * 1024 * 1024;
const TEXT_PREVIEW_MAX = 64 * 1024;
/** How long an upload stays in memory after the last part read of it: a PDF is read as its pages are. */
const READING_IDLE_MS = 60_000;
const OFFLINE_ATTACHMENT = "offline: attachment is not saved locally (pin the entry while online first)";

/** Mime types of attachment bytes sent to remote devices (rendered from blob URLs, so no active types). */
const ASSET_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".txt": "text/plain",
};

/** Valid UTF-8 text without NUL bytes, else `null`. */
function utf8(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export interface LocalUpload {
  bytes: Uint8Array;
  realName: string;
  sha256: string;
  path: string;
  pinned: boolean;
}

export interface AssetsDeps {
  ws: Workspace;
  scoped: ScopedState;
  index: IndexStore;
  client: ElabClient;
  offline: OfflineFiles;
  fileHash: (rel: string) => Promise<{ sha256: string; size: number }>;
  reviewAsset: (reviewId: string, slotId: number) => PinnedReviewAsset | null;
  noteRefs: (path: string) => Promise<string[]>;
  emit: (e: ServerEvent) => void;
}

export function createAssets(d: AssetsDeps) {
  const { ws, scoped, index, client, offline, fileHash, emit } = d;
  let closed = false;

  async function allocateExclusiveAsset(
    dir: string,
    rawName: string,
    fallbackId: number,
    bytes: Uint8Array,
  ): Promise<{ path: string; created: boolean }> {
    // Validate and prepare `dir` once up front so directory case aliases (`Copy.assets` vs `copy.assets`) fail immediately.
    if (dir) await ws.ensureDir(dir); // "" is the workspace root, which always exists
    const clean = posix.basename(rawName.replace(/\\/g, "/")).replace(/^\.+$/, "") || `upload-${fallbackId}`;
    const ext = extname(clean);
    const stem = ext ? clean.slice(0, -ext.length) : clean;
    for (let n = 1; n <= 10_000; n++) {
      const candidate = posix.join(dir, n === 1 ? clean : `${stem}-${n}${ext}`);
      try {
        await ws.writeExclusiveBytes(candidate, bytes);
        return { path: candidate, created: true };
      } catch (e) {
        if (/case-insensitive path alias/.test((e as Error).message)) continue;
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const there = await fileHash(candidate).catch(() => null);
        if (there?.sha256 === sha256(bytes)) return { path: candidate, created: false };
      }
    }
    throw new Error(`could not allocate collision-free asset name in ${dir}`);
  }

  /** Upload into the notes folder. Never overwrites: another file of that name gives it a `-2`, `-3`… suffix. */
  async function upload(dir: string, name: string, bytes: Uint8Array): Promise<UploadResult> {
    const target = dir.trim() === "" || dir === "." ? "" : visiblePath(dir);
    const clean = posix.basename(name.replace(/\\/g, "/")).replace(/^\.+/, "");
    const { path } = await allocateExclusiveAsset(target, clean, Date.now(), bytes);
    emit({ type: "file.changed", path });
    return { ok: true, path, name: posix.basename(path), size: bytes.length };
  }

  const puts = new Map<string, { at: number; dir: string; name: string; size: number; chunks: Buffer[] }>();
  let putSweepTimer: ReturnType<typeof setTimeout> | undefined;
  const sweepPuts = (now = Date.now()) => {
    for (const [k, v] of puts) if (now - v.at >= PUT_TTL_MS) puts.delete(k);
    clearTimeout(putSweepTimer);
    putSweepTimer = undefined;
    if (puts.size > 0 && !closed) {
      const oldest = Math.min(...[...puts.values()].map((v) => v.at));
      putSweepTimer = setTimeout(() => sweepPuts(), Math.max(50, PUT_TTL_MS - (now - oldest)));
      putSweepTimer.unref();
    }
  };
  /** Forget the unfinished uploads of a device session that ended. */
  const dropPuts = (owner: string) => {
    for (const k of puts.keys()) if (k.startsWith(`${owner}\0`)) puts.delete(k);
    if (!puts.size) {
      clearTimeout(putSweepTimer);
      putSweepTimer = undefined;
    }
  };
  /** One chunk of an upload, kept in memory under its sender until the last one writes the file. */
  async function putChunk(
    owner: string,
    { uploadId, dir, name, offset, base64, done }: RpcMethods["asset.put"]["params"],
  ): Promise<UploadResult | null> {
    if (typeof uploadId !== "string" || typeof dir !== "string" || typeof name !== "string" || !name)
      throw new Error("uploadId, dir and name are required");
    if (typeof base64 !== "string" || base64.length > Math.ceil(MAX_CHUNK / 3) * 4)
      throw new Error("a chunk is at most 1 MiB");
    const now = Date.now();
    sweepPuts(now);
    const prefix = `${owner}\0`;
    const key = `${prefix}${uploadId}`;
    if (offset === 0) puts.delete(key);
    const put = offset === 0 ? { at: now, dir, name, size: 0, chunks: [] } : puts.get(key);
    if (!put || put.size !== offset) {
      puts.delete(key);
      throw new Error("upload interrupted — send the file again");
    }
    let ownerCount = 0;
    let ownerBytes = 0;
    let totalBytes = 0;
    for (const [k, v] of puts) {
      if (k === key) continue;
      totalBytes += v.size;
      if (k.startsWith(prefix)) {
        ownerCount++;
        ownerBytes += v.size;
      }
    }
    if (offset === 0 && ownerCount >= MAX_OWNER_PUTS)
      throw new Error("too many concurrent uploads — wait for current uploads to finish");
    const bytes = Buffer.from(base64, "base64");
    put.at = now;
    put.size += bytes.length;
    if (put.size > MAX_FILE || ownerBytes + put.size > MAX_FILE || totalBytes + put.size > MAX_FILE * 2) {
      puts.delete(key);
      throw new Error("files over 100 MB cannot be attached");
    }
    put.chunks.push(bytes);
    if (done !== true) {
      puts.set(key, put);
      sweepPuts(now);
      return null;
    }
    puts.delete(key);
    sweepPuts(now);
    return upload(put.dir, put.name, Buffer.concat(put.chunks));
  }

  /** The upload being read in parts, kept while it is so that no part reads and verifies the whole file again. */
  let reading: { key: string; file: Promise<LocalUpload>; idle: NodeJS.Timeout } | null = null;
  const dropReading = () => {
    clearTimeout(reading?.idle);
    reading = null;
  };
  async function readUpload(
    entityType: EntityType,
    id: number,
    uploadId: number,
    localOnly: boolean,
  ): Promise<LocalUpload> {
    const key = `${entityType}/${id}/${uploadId}`;
    if (localOnly) listedUpload(entityType, id, uploadId);
    if (reading?.key !== key) {
      const held = localOnly ? await heldUploadAsync(entityType, id, uploadId) : null;
      if (localOnly && !held) throw new Error("この添付ファイルは手元に保存されていません。");
      dropReading();
      reading = {
        key,
        file: held ? Promise.resolve(held) : uploadFile(entityType, id, uploadId, true),
        idle: setTimeout(dropReading, READING_IDLE_MS).unref(),
      };
    }
    const mine = reading;
    mine.idle.refresh();
    try {
      return await mine.file;
    } catch (e) {
      if (reading === mine) dropReading();
      throw e;
    }
  }
  async function readAsset(
    p: AssetRef,
    offset: number,
    length: number,
    localOnly = false,
  ): Promise<{ name: string; bytes: Uint8Array; size: number; version: string }> {
    if ("path" in p) {
      const path = filePath(p.path);
      return { name: path, ...(await ws.readChunk(path, offset, length)) };
    }
    const part = (name: string, whole: Uint8Array, version: string) => ({
      name,
      bytes: whole.subarray(offset, offset + length),
      size: whole.length,
      version,
    });
    if ("reviewId" in p) {
      const a = d.reviewAsset(p.reviewId, p.slotId);
      if (!a) throw new Error("review expired — open the review again");
      return part(a.realName, a.bytes, `${p.reviewId}:${p.slotId}`);
    }
    const f = await readUpload(p.entityType, p.id, p.uploadId, localOnly);
    return part(f.realName, f.bytes, f.sha256);
  }

  /** What is known here of an upload; throws unless its entry lists it. */
  function listedUpload(rawType: EntityType, rawId: number, rawUploadId: number) {
    const t = assertEntityType(rawType);
    const id = assertId(rawId);
    const uploadId = assertId(rawUploadId, "uploadId");
    const cached = index.entity(t, id);
    const sources = index.hasFreshDetail(t, id) ? [cached] : [cached, scoped.pin(t, id)?.entity];
    const listed = sources.flatMap((e) => e?.uploads ?? []).find((u) => u.id === uploadId);
    if (!listed) throw new Error(`upload #${uploadId} of ${t}/${id} is not known here`);
    return listed;
  }

  /** What `asset.peek` may read: files that are on this computer already. */
  async function peek(p: AssetRef): Promise<FilePeek> {
    if ("path" in p || "reviewId" in p) {
      const { name, size } = await readAsset(p, 0, 0);
      return peekFile(name, size, async (offset, length) => Buffer.from((await readAsset(p, offset, length)).bytes));
    }
    const { real_name: name, filesize: size } = listedUpload(p.entityType, p.id, p.uploadId);
    const held = size <= MAX_PEEK ? (await heldUploadAsync(p.entityType, p.id, p.uploadId))?.bytes : null;
    return peekFile(
      name,
      size,
      held ? async (offset, length) => Buffer.from(held.subarray(offset, offset + length)) : null,
    );
  }

  async function download(t: EntityType, id: number, u: { id: number; hash: string }): Promise<Uint8Array> {
    const bytes = await client.binary(t, id, u.id);
    if (sha256(bytes) !== u.hash) throw new Error(`upload #${u.id} of ${t}/${id} does not match its SHA-256`);
    return bytes;
  }

  const pinFile = (t: EntityType, id: number, uploadId: number) =>
    scoped.pinFiles(t, id).find((f) => f.uploadId === uploadId);

  /** An upload from `pins/` or `cache/`, if it is there. */
  async function heldUploadAsync(t: EntityType, id: number, uploadId: number): Promise<LocalUpload | null> {
    const pf = pinFile(t, id, uploadId);
    const pinned = pf && (await offline.readAsync("pins", t, id, uploadId, pf.ext, pf.sha256));
    if (pf && pinned) return { ...pinned, realName: pf.realName, sha256: pf.sha256, pinned: true };
    const known = index.upload(t, id, uploadId);
    const cached =
      known && (await offline.readAsync("cache", t, id, uploadId, attachmentExt(known.real_name), known.hash));
    return known && cached ? { ...cached, realName: known.real_name, sha256: known.hash, pinned: false } : null;
  }

  /** An upload from `pins/` or `cache/` when present; otherwise downloaded (images, or `materialize`: into `cache/`). */
  async function uploadFile(
    rawType: EntityType,
    rawId: number,
    uploadId: number,
    materialize = false,
  ): Promise<LocalUpload> {
    const t = assertEntityType(rawType);
    const id = assertId(rawId);
    assertId(uploadId, "uploadId");
    const held = await heldUploadAsync(t, id, uploadId);
    if (held) return held;
    const pf = pinFile(t, id, uploadId);
    try {
      const u = await client.upload(t, id, uploadId);
      if (u.filesize > MAX_PIN_BYTES) throw new Error(`upload #${uploadId} is larger than 512 MiB`);
      const bytes = await download(t, id, u);
      index.putUpload(t, id, u);
      const ext = attachmentExt(u.real_name);
      const repairPin = Boolean(pf && pf.sha256 === u.hash && pf.ext === ext);
      const path = repairPin
        ? offline.write("pins", t, id, uploadId, ext, bytes)
        : materialize || (IMAGE_RE.test(u.real_name) && u.filesize <= AUTO_PIN_MAX_BYTES)
          ? offline.write("cache", t, id, uploadId, ext, bytes)
          : "";
      return { bytes, path, realName: u.real_name, sha256: u.hash, pinned: repairPin };
    } catch (e) {
      if (e instanceof LostResponse) throw new Error(OFFLINE_ATTACHMENT);
      throw e;
    }
  }

  /**
   * Take an entry offline: a read-only snapshot (never the 3-way base of a binding) plus its uploads up to
   * `AUTO_PIN_MAX_BYTES`, those saved before (while unchanged), and `uploadId` whatever its size.
   */
  async function pinEntity(rawType: EntityType, rawId: number, uploadId?: number): Promise<PinResult> {
    const t = assertEntityType(rawType);
    const id = assertId(rawId);
    if (uploadId !== undefined) assertId(uploadId, "uploadId");
    const e = await client.entity(t, id);
    index.putEntity(t, e);
    const prev = new Map(scoped.pinFiles(t, id).map((f) => [f.uploadId, f]));
    const files: PinFileRow[] = [];
    const skippedUploads: PinResult["skippedUploads"] = [];
    for (const u of e.uploads ?? []) {
      if (u.id !== uploadId && u.filesize > AUTO_PIN_MAX_BYTES && prev.get(u.id)?.sha256 !== u.hash) {
        skippedUploads.push({ id: u.id, realName: u.real_name, size: u.filesize });
        continue;
      }
      if (u.filesize > MAX_PIN_BYTES) throw new Error(`upload #${u.id} is larger than 512 MiB`);
      const ext = attachmentExt(u.real_name);
      if (!offline.read("pins", t, id, u.id, ext, u.hash))
        offline.write("pins", t, id, u.id, ext, await download(t, id, u));
      files.push({ uploadId: u.id, realName: u.real_name, sha256: u.hash, size: u.filesize, ext });
    }
    if (uploadId !== undefined && !files.some((f) => f.uploadId === uploadId))
      throw new Error(`upload #${uploadId} does not belong to ${t}/${id}`);
    const pinnedAt = new Date().toISOString();
    scoped.putPin(t, e, pinnedAt, files);
    for (const old of prev.keys()) if (!files.some((f) => f.uploadId === old)) offline.remove("pins", t, id, old);
    return { pinned: true, pinnedAt, savedUploadIds: files.map((f) => f.uploadId), skippedUploads };
  }

  /** Keep a viewed entry's attachments for offline reading. Best effort: a failed download is fetched when asked for. */
  async function cacheUploads(t: EntityType, e: ElabEntity) {
    let added = false;
    for (const u of e.uploads ?? []) {
      if (closed) return;
      if (u.filesize > AUTO_PIN_MAX_BYTES || (await heldUploadAsync(t, e.id, u.id))) continue;
      await uploadFile(t, e.id, u.id, true).then(
        () => (added = true),
        () => {},
      );
    }
    if (added && !closed) emit({ type: "remote.changed", entityType: t, id: e.id });
  }

  /** Office files are unpacked one at a time: each may take many times its size in memory. */
  const oneOffice = limiter(1);
  const pages = officePages();

  async function belongsTo(entityType: EntityType, id: number, uploadId: number) {
    const has = (e: ElabEntity | null | undefined) => (e?.uploads ?? []).some((u) => u.id === uploadId);
    const cached = index.entity(entityType, id);
    if (index.hasFreshDetail(entityType, id) && has(cached)) return;
    const belongs = await client.entity(entityType, id).then(
      (e) => {
        index.putEntity(entityType, e);
        return has(e);
      },
      (err) => {
        // offline, a pin or the index that already lists the upload vouches for it
        if (err instanceof LostResponse && (has(scoped.pin(entityType, id)?.entity) || has(cached))) return true;
        throw err;
      },
    );
    if (!belongs) throw new Error(`upload #${uploadId} does not belong to ${entityType}/${id}`);
  }

  const handlers = {
    "asset.get": async ({
      offset = 0,
      length = MAX_CHUNK,
      version,
      localOnly,
      ...p
    }: RpcMethods["asset.get"]["params"]): Promise<AssetBytes> => {
      if (localOnly !== undefined && typeof localOnly !== "boolean") throw new Error("localOnly must be a boolean");
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0)
        throw new Error("offset and length must be non-negative integers");
      const a = await readAsset(p as AssetRef, offset, Math.min(length, MAX_CHUNK), localOnly);
      if (version !== undefined && version !== a.version) throw new Error("the file changed while it was read");
      return {
        type: ASSET_MIME[extname(a.name).toLowerCase()] ?? "application/octet-stream",
        base64: Buffer.from(a.bytes).toString("base64"),
        size: a.size,
        version: a.version,
      };
    },
    "asset.office": async ({ page, version, ...p }: RpcMethods["asset.office"]["params"]) => {
      if (version !== undefined && typeof version !== "string") throw new Error("invalid asset version");
      const ref = p as AssetRef;
      return oneOffice(async () => {
        if (closed) throw new Error("closed");
        if ("path" in ref) {
          const bytes = await ws.readBytes(filePath(ref.path));
          if (closed) throw new Error("closed");
          return office(pages, ref.path, bytes, page, version);
        }
        const a = await readAsset(ref, 0, MAX_FILE);
        if (closed) throw new Error("closed");
        if (a.size > MAX_FILE) throw new Error("ファイルが大きすぎるため、プレビューできません");
        return office(pages, a.name, Buffer.from(a.bytes), page, version);
      });
    },
    "asset.peek": (p: RpcMethods["asset.peek"]["params"]) => peek(p),
    "asset.put": async (p: RpcMethods["asset.put"]["params"]) => putChunk("local", p),
    "remote.pin": async ({ entityType, id, uploadId }: RpcMethods["remote.pin"]["params"]) => {
      const r = await pinEntity(entityType, id, uploadId);
      emit({ type: "remote.changed" });
      return r;
    },
    "remote.unpin": async ({ entityType, id }: RpcMethods["remote.unpin"]["params"]) => {
      const t = assertEntityType(entityType);
      scoped.deletePin(t, assertId(id));
      offline.remove("pins", t, id);
      emit({ type: "remote.changed" });
      return { pinned: false as const };
    },
    "remote.pinNoteLinks": async ({ path }: RpcMethods["remote.pinNoteLinks"]["params"]) => {
      const targets = [...new Set(await d.noteRefs(path))].map((r) => {
        const [t, id] = r.split("/");
        return { entityType: t as EntityType, id: Number(id) };
      });
      let savedFiles = 0;
      let skippedFiles = 0;
      try {
        for (const t of targets) {
          const r = await pinEntity(t.entityType, t.id);
          savedFiles += r.savedUploadIds.length;
          skippedFiles += r.skippedUploads.length;
        }
      } finally {
        emit({ type: "remote.changed" });
      }
      return { targets, savedFiles, skippedFiles };
    },
    "remote.attachment": async ({ entityType, id, uploadId }: RpcMethods["remote.attachment"]["params"]) => {
      const f = await uploadFile(entityType, id, uploadId, true);
      const textPreview = f.bytes.length <= TEXT_PREVIEW_MAX ? utf8(f.bytes) : null;
      return {
        entityType,
        id,
        uploadId,
        realName: f.realName,
        mimeType: ASSET_MIME[extname(f.realName).toLowerCase()] ?? "application/octet-stream",
        size: f.bytes.length,
        sha256: f.sha256,
        path: f.path,
        pinned: f.pinned,
        ...(textPreview !== null && { textPreview }),
      };
    },
  };

  return {
    handlers,
    allocateExclusiveAsset,
    upload,
    putChunk,
    dropPuts,
    download,
    uploadFile,
    readAsset,
    localUpload: async (entityType: EntityType, id: number, uploadId: number) => {
      listedUpload(entityType, id, uploadId);
      return heldUploadAsync(entityType, id, uploadId);
    },
    cacheUploads,
    belongsTo,
    close() {
      closed = true;
      clearTimeout(putSweepTimer);
      dropReading();
      puts.clear();
      pages.close();
    },
  };
}
