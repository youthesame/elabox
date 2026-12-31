import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { chmod, lstat, readFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import type { EntityType } from "@elabox/protocol";
import { sha256 } from "./util.ts";

export type OfflineKind = "pins" | "cache";

/** `real_name`'s lower-case extension when it is plain (`.pdf`, `.xlsx`, `.cif`, …), else `""`. */
export function attachmentExt(realName: string): string {
  const ext = posix.extname(realName.replace(/\\/g, "/")).toLowerCase();
  return /^\.[a-z0-9]{1,16}$/.test(ext) ? ext : "";
}

/** Remove a tree whose files and directories may be read-only (Windows refuses to delete those). */
function forceRemove(p: string) {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return;
  }
  if (st.isDirectory()) {
    chmodSync(p, 0o700);
    for (const n of readdirSync(p)) forceRemove(join(p, n));
  } else if (!st.isSymbolicLink()) chmodSync(p, 0o600);
  rmSync(p, { recursive: true, force: true });
}

export class OfflineFiles {
  readonly root: string;
  constructor(dataDir: string, baseUrl: string, scope: string) {
    this.root = join(dataDir, "offline", sha256(`${baseUrl}\0${scope}`).slice(0, 16));
  }

  private dir(kind: OfflineKind, t: EntityType, id: number, uploadId?: number) {
    return join(this.root, kind, t, String(id), uploadId === undefined ? "" : String(uploadId));
  }

  path(kind: OfflineKind, t: EntityType, id: number, uploadId: number, ext: string): string {
    return join(this.dir(kind, t, id, uploadId), `attachment${ext}`);
  }

  /** The file, if present and its bytes still hash to `sha` (restoring `0444` if loosened). */
  read(kind: OfflineKind, t: EntityType, id: number, uploadId: number, ext: string, sha: string) {
    const path = this.path(kind, t, id, uploadId, ext);
    try {
      const st = lstatSync(path);
      if (!st.isFile()) return null;
      const bytes = readFileSync(path);
      if (sha256(bytes) !== sha) return null;
      if ((st.mode & 0o777) !== 0o444) chmodSync(path, 0o444);
      return { bytes, path };
    } catch {
      return null;
    }
  }

  /** Async counterpart of `read()` so large offline attachments never block Electron's main thread. */
  async readAsync(kind: OfflineKind, t: EntityType, id: number, uploadId: number, ext: string, sha: string) {
    const path = this.path(kind, t, id, uploadId, ext);
    try {
      const st = await lstat(path);
      if (!st.isFile()) return null;
      const bytes = await readFile(path);
      if (sha256(bytes) !== sha) return null;
      if ((st.mode & 0o777) !== 0o444) await chmod(path, 0o444);
      return { bytes, path };
    } catch {
      return null;
    }
  }

  write(kind: OfflineKind, t: EntityType, id: number, uploadId: number, ext: string, bytes: Uint8Array): string {
    const target = this.path(kind, t, id, uploadId, ext);
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.${randomUUID()}.tmp`;
    writeFileSync(tmp, bytes, { mode: 0o444 });
    chmodSync(tmp, 0o444);
    if (existsSync(target)) chmodSync(target, 0o600);
    renameSync(tmp, target);
    return target;
  }

  /** Drop one upload's file, or (no `uploadId`) every file of the entity. */
  remove(kind: OfflineKind, t: EntityType, id: number, uploadId?: number) {
    forceRemove(this.dir(kind, t, id, uploadId));
  }
}
