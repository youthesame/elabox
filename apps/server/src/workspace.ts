import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, watch, type BigIntStats, type FSWatcher } from "node:fs";
import { lstat, mkdir, open, opendir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { isResearch, RESEARCH } from "@elabox/notemd";
import { MAX_FILE, type FileEntry, type FileList, type ResearchState, type SaveResult } from "@elabox/protocol";
import { sha256 } from "./util.ts";

export const DATA_DIR = ".elabox";
const LIST_MAX = 500;
/** A folder with more entries than this is not looked through for new files. */
const SCAN_MAX = 5000;

/** The folder a path belongs to is not there: an unmounted drive, not a deleted file. */
export class Disconnected extends Error {}
export class TooLarge extends Error {}

const sigOf = (st: BigIntStats) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

const outside = (rel: string) => rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
const hasHidden = (rel: string) => rel.split(sep).some((s) => s.startsWith("."));
/** Whether `dir` is `root` or below it (both real when they exist). */
const real = (p: string) => (existsSync(p) ? realpathSync.native(p) : resolve(p));
const within = (root: string, dir: string) => !outside(relative(real(root), real(dir)));

function realRoot(root: string): string {
  try {
    return realpathSync.native(root);
  } catch {
    throw new Disconnected(`folder is not available: ${basename(root)}`);
  }
}

/** The absolute path of `rel` under `root` with its symlinks followed, and its lock key. `alias`: the case it really has. */
function resolveIn(
  root: string,
  rel: string,
  cachedRootReal?: string,
): { abs: string; key: string; alias: string | null } {
  const rootResolved = resolve(root);
  const p = resolve(rootResolved, rel);
  const lexical = relative(rootResolved, p);
  if (outside(lexical) || hasHidden(lexical)) throw new Error(`hidden or outside path: ${rel}`);
  const rootReal = cachedRootReal ?? realRoot(root);
  const tail: string[] = [];
  let cur = p;
  let base: string;
  for (;;) {
    try {
      base = realpathSync.native(cur);
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code !== "ENOENT" && code !== "ENOTDIR") || dirname(cur) === cur) throw e;
      tail.unshift(basename(cur));
      cur = dirname(cur);
    }
  }
  const found = relative(rootReal, base);
  if (outside(found) || hasHidden(found)) throw new Error(`symlink leads to a hidden or outside path: ${rel}`);
  const asked = tail.length ? lexical.split(sep).slice(0, -tail.length).join(sep) : lexical;
  const abs = join(base, ...tail);
  return {
    abs,
    key: abs.toLowerCase(),
    alias: asked !== found && asked.toLowerCase() === found.toLowerCase() ? found.split(sep).join("/") : null,
  };
}

/** The research root may contain the notes folder, never the other way round. */
export function checkRoots(notesDir: string, researchRoot: string | null) {
  if (researchRoot === null) return;
  if (!isAbsolute(researchRoot)) throw new Error("the research root must be an absolute path");
  if (within(notesDir, researchRoot)) throw new Error("the research root must not be inside the notes folder");
}

/** A user-visible path in the notes folder: normalized, and never a hidden segment. */
export function visiblePath(path: string): string {
  const p = posix.normalize(path.split(sep).join("/")).replace(/\/+$/, ""); // POSIX keeps a literal `\` in names
  if (p === "" || p.startsWith("/") || isResearch(p) || p.split("/").some((seg) => seg.startsWith(".")))
    throw new Error(`hidden or outside path: ${path}`);
  return p;
}

/** `visiblePath`, or `research:` and such a path under the research root. */
export const filePath = (path: string) =>
  isResearch(path) ? RESEARCH + visiblePath(path.slice(RESEARCH.length)) : visiblePath(path);

export class Workspace {
  readonly root: string;
  private research: string | null = null;
  private locks = new Map<string, Promise<void>>();
  private rootRealCache: { path: string; at: number } | null = null;

  constructor(root: string, researchRoot: string | null = null) {
    this.root = root;
    this.researchRoot = researchRoot;
  }

  private cachedRootReal(): string {
    const now = Date.now();
    if (this.rootRealCache && now - this.rootRealCache.at < 2000) return this.rootRealCache.path;
    const path = realRoot(this.root);
    this.rootRealCache = { path, at: now };
    return path;
  }

  get researchRoot(): string | null {
    return this.research;
  }
  set researchRoot(dir: string | null) {
    checkRoots(this.root, dir);
    this.research = dir;
  }
  get researchState(): ResearchState {
    return this.research === null ? "none" : existsSync(this.research) ? "connected" : "disconnected";
  }

  /** Whether `path` cannot be looked at now, so nothing can be said about it. */
  unavailable(path: string): boolean {
    return isResearch(path) && this.researchState !== "connected";
  }

  private locate(path: string): { abs: string; key: string; alias: string | null } {
    if (isResearch(path)) {
      if (this.research === null) throw new Disconnected("no research folder is configured");
      const r = resolveIn(this.research, path.slice(RESEARCH.length));
      if (within(this.root, r.abs)) throw new Error(`${path} is in the notes folder: use its note-relative path`);
      return r;
    }
    return resolveIn(this.root, path, this.cachedRootReal());
  }
  private resolveChecked(path: string): { abs: string; key: string } {
    const r = this.locate(path);
    if (r.alias) throw new Error(`case-insensitive path alias "${path}" conflicts with existing "${r.alias}"`);
    return r;
  }

  /** Runs `fn` alone among calls on the same file, in call order. The notes folder only: nothing else is ever written. */
  private serialize<T>(rel: string, fn: (abs: string) => Promise<T>): Promise<T> {
    let key: string;
    try {
      if (isResearch(rel)) throw new Error(`the research root is read-only: ${rel}`);
      key = resolveIn(this.root, rel).key; // before any await: this order is the lock order
    } catch (e) {
      return Promise.reject(e as Error);
    }
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(() => fn(this.resolveChecked(rel).abs));
    const tailPromise = run.then(
      () => {},
      () => {},
    );
    this.locks.set(key, tailPromise);
    void tailPromise.finally(() => {
      if (this.locks.get(key) === tailPromise) this.locks.delete(key);
    });
    return run;
  }

  /** Absolute path of a logical path; refuses hidden segments, escapes (symlinks included) and case aliases. */
  abs(path: string): string {
    return this.resolveChecked(path).abs;
  }

  /** The logical path of an absolute one, or `null` outside both roots. */
  logical(abs: string): string | null {
    const target = realpathSync.native(abs);
    const under = (root: string | null) => {
      const rel = root !== null && existsSync(root) ? relative(realRoot(root), target) : "..";
      return outside(rel) ? null : rel.split(sep).join("/");
    };
    const note = under(this.root);
    const rel = under(this.research);
    const path = note ?? (rel === null ? null : RESEARCH + rel);
    if (path !== null) this.abs(path);
    return path;
  }

  /** The visible entries of one folder, never deeper: folders first, then the newest. */
  async list(dir: string, query = ""): Promise<FileList> {
    const root = dir === "" || dir === RESEARCH;
    const abs = dir === "" ? realRoot(this.root) : this.abs(dir);
    const q = query.trim().normalize("NFC").toLowerCase();
    const prefix = root ? dir : `${dir}/`;
    const rows = await Promise.all(
      (await readdir(abs, { withFileTypes: true })).map(async (d): Promise<FileEntry[]> => {
        if (d.name.startsWith(".") || d.name === "node_modules" || d.name.endsWith(".tmp")) return [];
        if (!d.isDirectory() && !d.isFile()) return []; // a symlink could lead out
        if (q && !d.name.normalize("NFC").toLowerCase().includes(q)) return [];
        const p = join(abs, d.name);
        if (isResearch(dir) && d.isDirectory() && within(this.root, p)) return [];
        const st = await stat(p).catch(() => null);
        if (!st) return [];
        const kind = d.isDirectory() ? "dir" : "file";
        return [
          {
            path: prefix + d.name,
            kind,
            size: kind === "dir" ? 0 : st.size,
            modifiedAt: st.mtime.toISOString(),
          },
        ];
      }),
    );
    const all = rows
      .flat()
      .sort((a, b) => a.kind.localeCompare(b.kind) || b.modifiedAt.localeCompare(a.modifiedAt))
      .slice(0, LIST_MAX + 1);
    return { dir, entries: all.slice(0, LIST_MAX), truncated: all.length > LIST_MAX };
  }

  /** The regular files directly in `dir` whose name `wanted` accepts, written after `since` and not empty. */
  async newer(dir: string, since: number, wanted: RegExp): Promise<FileEntry[]> {
    const abs = this.abs(dir);
    const names: string[] = [];
    let seen = 0;
    for await (const d of await opendir(abs)) {
      if (++seen > SCAN_MAX) return [];
      if (d.isFile() && !d.name.startsWith(".") && wanted.test(d.name)) names.push(d.name);
    }
    const files = await Promise.all(
      names.map(async (name): Promise<FileEntry[]> => {
        const st = await lstat(join(abs, name)).catch(() => null);
        if (!st?.isFile() || st.size === 0 || st.mtime.getTime() <= since) return [];
        return [{ path: `${dir}/${name}`, kind: "file", size: st.size, modifiedAt: st.mtime.toISOString() }];
      }),
    );
    return files.flat();
  }

  /** Every visible `.md` file of the notes folder, sorted. */
  async notes(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string) => {
      const subdirs: Promise<void>[] = [];
      for (const d of await readdir(join(this.root, dir), { withFileTypes: true })) {
        if (d.name.startsWith(".") || d.name === "node_modules") continue;
        const path = dir ? `${dir}/${d.name}` : d.name;
        if (d.isDirectory()) subdirs.push(walk(path));
        else if (d.isFile() && d.name.endsWith(".md")) out.push(path);
      }
      if (subdirs.length) await Promise.all(subdirs);
    };
    await walk("");
    return out.sort();
  }

  /** Lightweight `lstat` signature for a regular file without reading its bytes. */
  async fileSig(rel: string): Promise<string> {
    const st = await lstat(this.abs(rel), { bigint: true });
    if (!st.isFile()) throw new Error(`not a regular file: ${rel}`);
    return sigOf(st);
  }

  async read(rel: string): Promise<{ text: string; bytes: Buffer; sha256: string }> {
    const bytes = await readFile(this.abs(rel));
    return { text: bytes.toString("utf8"), bytes, sha256: sha256(bytes) };
  }

  /** The bytes a regular file has. */
  async size(rel: string): Promise<number> {
    const st = await stat(this.abs(rel));
    if (!st.isFile()) throw new Error(`not a regular file: ${rel}`);
    return st.size;
  }

  /** A whole file, refused over `max` bytes before anything is read. */
  async readBytes(rel: string, max = MAX_FILE): Promise<Buffer> {
    const abs = this.abs(rel);
    if ((await stat(abs)).size > max) throw new TooLarge(`${rel} is larger than ${Math.round(max / 1024 / 1024)} MB`);
    return readFile(abs);
  }

  /** `length` bytes from `offset`, reading nothing else. `version` changes whenever the file is written. */
  async readChunk(rel: string, offset: number, length: number) {
    const f = await open(this.abs(rel), "r");
    try {
      const st = await f.stat({ bigint: true });
      if (!st.isFile()) throw new Error(`not a regular file: ${rel}`);
      const size = Number(st.size);
      const buf = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
      const { bytesRead } = await f.read(buf, 0, buf.length, offset);
      return { bytes: buf.subarray(0, bytesRead), size, version: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` };
    } finally {
      await f.close();
    }
  }

  /**
   * `derive(bytes, rel)` of the regular file at `rel`, reused while its canonical target's lstat
   * (dev, ino, size, mtime, ctime) is unchanged. Content only: never an authorization or visibility
   * check, and never a substitute for the fresh reads that saves, reviews and approvals compare.
   */
  memo<T>(derive: (bytes: Buffer, rel: string, mtime: Date, sig: string) => T): (rel: string) => Promise<T> {
    const cache = new Map<string, { abs: string; rootDir: boolean; sig: string; value: T }>();
    return async (rel) => {
      const hit = cache.get(rel);
      // Fast path for previously verified regular files directly under the notes root: a single async lstat
      // validates the inode and ensures it was not swapped for a symlink, skipping synchronous realpathSync calls.
      if (hit?.rootDir) {
        const st = await lstat(hit.abs, { bigint: true }).catch(() => null);
        if (st?.isFile() && sigOf(st) === hit.sig) return hit.value;
      }
      const abs = this.abs(rel);
      const st = await lstat(abs, { bigint: true }).catch((e: unknown) => {
        cache.delete(rel);
        throw e;
      });
      if (!st.isFile()) {
        cache.delete(rel);
        throw new Error(`not a regular file: ${rel}`);
      }
      if (st.size > MAX_FILE) throw new TooLarge(`${rel} is larger than 100 MB`);
      const sig = sigOf(st);
      if (hit && hit.abs === abs && hit.sig === sig) return hit.value;
      // stat before read: a write in between leaves a stale `sig` (recomputed next time), never stale content
      const value = derive(await readFile(abs), rel, new Date(Number(st.mtimeMs)), sig);
      const rootDir =
        !isResearch(rel) && !rel.includes("/") && !rel.includes(sep) && abs === join(this.cachedRootReal(), rel);
      cache.set(rel, { abs, rootDir, sig, value });
      return value;
    };
  }

  async exists(rel: string): Promise<boolean> {
    return existsSync(this.locate(rel).abs);
  }

  async create(rel: string, text: string): Promise<string> {
    return this.serialize(rel, async (p) => {
      if (
        await stat(p).then(
          () => true,
          () => false,
        )
      )
        throw new Error(`${rel} already exists`);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, text, { flag: "wx" });
      return sigOf(await lstat(p, { bigint: true }));
    });
  }

  async writeBytes(rel: string, bytes: Uint8Array): Promise<void> {
    await this.serialize(rel, async (p) => {
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, bytes);
    });
  }

  async writeExclusiveBytes(rel: string, bytes: Uint8Array): Promise<void> {
    await this.serialize(rel, async (p) => {
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, bytes, { flag: "wx" });
    });
  }

  /** Validate directory path (rejecting case-insensitive directory aliases / symlinks out) and ensure it is a directory. */
  async ensureDir(rel: string): Promise<void> {
    await this.serialize(rel, async (p) => {
      await mkdir(p, { recursive: true });
      const st = await stat(p);
      if (!st.isDirectory()) throw new Error(`${rel} exists and is not a directory`);
    });
  }

  /** Remove `rel` only if its current on-disk bytes still hash to `expectedSha256`. */
  async removeIfHash(rel: string, expectedSha256: string): Promise<void> {
    await this.serialize(rel, async (p) => {
      const bytes = await readFile(p).catch(() => null);
      if (bytes && sha256(bytes) === expectedSha256) await rm(p, { force: true });
    });
  }

  /** Run `fn` serialized under `rel`'s canonical per-file save lock (prevents save/approve TOCTOU races). */
  withLock<T>(rel: string, fn: (abs: string) => Promise<T>): Promise<T> {
    return this.serialize(rel, fn);
  }

  /** Atomic CAS replacement on raw bytes: preserves existing bytes verbatim when `build` extends them. */
  private casReplace(
    rel: string,
    openSha256: string,
    build: (cur: Buffer) => Buffer | null,
  ): Promise<{ res: SaveResult; bytes: Buffer | null; sig: string | null; created: boolean }> {
    return this.serialize(rel, async (p) => {
      const diskBytes = await readFile(p).catch((e: NodeJS.ErrnoException) => {
        if (e?.code === "ENOENT") return null;
        throw e;
      });
      const diskSha = diskBytes ? sha256(diskBytes) : "";
      if (diskSha !== openSha256)
        return {
          res: { ok: false, conflict: { diskText: diskBytes?.toString("utf8") ?? "", diskSha256: diskSha } },
          bytes: null,
          sig: null,
          created: false,
        };
      const curBytes = diskBytes ?? Buffer.alloc(0);
      const nextBytes = build(curBytes);
      if (nextBytes === null) return { res: { ok: true, sha256: diskSha }, bytes: curBytes, sig: null, created: false };
      await mkdir(dirname(p), { recursive: true });
      const tmp = `${p}.elabox-${process.pid}-${randomUUID()}.tmp`;
      await writeFile(tmp, nextBytes);
      await rename(tmp, p);
      const sig = sigOf(await lstat(p, { bigint: true }));
      return { res: { ok: true, sha256: sha256(nextBytes) }, bytes: nextBytes, sig, created: diskBytes === null };
    });
  }

  /** Compare-and-swap save: writes only if the disk bytes still hash to what the buffer was opened from. */
  async save(rel: string, text: string, openSha256: string): Promise<SaveResult> {
    return (await this.casReplace(rel, openSha256, () => Buffer.from(text, "utf8"))).res;
  }

  /** Compare-and-swap save that also returns the written file's lstat signature captured under the save lock. */
  async saveWithSig(
    rel: string,
    text: string,
    openSha256: string,
  ): Promise<{ res: SaveResult; sig: string | null; created: boolean }> {
    const { res, sig, created } = await this.casReplace(rel, openSha256, () => Buffer.from(text, "utf8"));
    return { res, sig, created };
  }

  /** Compare-and-swap append: reads raw bytes, verifies openSha256, and appends atomically under the file lock. */
  async append(
    rel: string,
    appendText: string,
    openSha256: string,
  ): Promise<{ res: SaveResult; nextText: string; sig: string | null; created: boolean }> {
    const { res, bytes, sig, created } = await this.casReplace(rel, openSha256, (cur) => {
      if (appendText.length === 0) return null;
      const needNewline = cur.length > 0 && cur[cur.length - 1] !== 0x0a;
      return Buffer.concat([cur, ...(needNewline ? [Buffer.from("\n", "utf8")] : []), Buffer.from(appendText, "utf8")]);
    });
    return { res, nextText: bytes ? bytes.toString("utf8") : "", sig, created };
  }

  watch(onChange: (rel: string) => void): FSWatcher {
    return watch(this.root, { recursive: true }, (_e, name) => {
      if (!name) return;
      const rel = String(name).split(sep).join("/");
      if (hasHidden(String(name)) || rel.endsWith(".tmp")) return;
      onChange(rel);
    });
  }
}
