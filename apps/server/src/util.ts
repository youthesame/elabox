import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { VISIBILITY, type ElabEntity, type NoteMeta, type Perms, type VisibilityLevel } from "@elabox/protocol";
import type { BaseSnapshot, LocalSlotSnap } from "./store.ts";

export const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/**
 * Atomically claim an exclusive lockfile (`flag: "wx"`), reclaiming a lock left by a dead PID (e.g. SIGKILL)
 * behind a serialized `.reap` lock so concurrent starters never unlink a newly claimed lock or socket.
 */
export function claimLock(lockPath: string, label = lockPath, verb = "already owns this workspace"): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = `${process.pid}:${randomUUID()}`;
  const isAlive = (pid: number) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      writeFileSync(lockPath, token, { flag: "wx", mode: 0o600 });
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        try {
          if (readFileSync(lockPath, "utf8") === token) unlinkSync(lockPath);
        } catch {}
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const cur = (() => {
        try {
          return readFileSync(lockPath, "utf8");
        } catch {
          return null;
        }
      })();
      if (cur === null) continue;
      const pid = Number(cur.split(":")[0]);
      const embryonic =
        cur === "" &&
        (() => {
          try {
            return Date.now() - statSync(lockPath).mtimeMs < 2000;
          } catch {
            return false;
          }
        })();
      if (embryonic || isAlive(pid)) {
        throw new Error(`another elabox ${verb} (${label})`);
      }
      const reap = `${lockPath}.reap`;
      try {
        writeFileSync(reap, token, { flag: "wx", mode: 0o600 });
        try {
          if (readFileSync(lockPath, "utf8") === cur) unlinkSync(lockPath);
        } catch {
        } finally {
          try {
            unlinkSync(reap);
          } catch {}
        }
      } catch {
        try {
          if (Date.now() - statSync(reap).mtimeMs > 2000) unlinkSync(reap);
        } catch {}
      }
    }
  }
  throw new Error(`another elabox ${verb} (${label})`);
}

export const entityLinks = (e: ElabEntity) =>
  [
    ...(e.items_links ?? []).map((l) => `items/${l.entityid}`),
    ...(e.experiments_links ?? []).map((l) => `experiments/${l.entityid}`),
  ].sort();

export const entityTags = (e: ElabEntity) => (e.tags_decoded ?? []).map((t) => t.tag).sort();

/** Fingerprint of the non-permission fields Publish overwrites (the `fingerprint` prefix). */
export const contentFp = (e: ElabEntity) =>
  sha256(JSON.stringify([e.body, e.content_type, e.title, e.category, e.status, e.metadata]));

/**
 * Fingerprint of the remote fields Publish overwrites (the 3-way expectation), `content:perms` so a
 * permission PATCH can prove it moved only the permission half. Tags and links are add-only set
 * operations in eLabFTW, so concurrent additions there are merged, not conflicts.
 */
export const fingerprint = (e: ElabEntity) =>
  `${contentFp(e)}:${sha256(JSON.stringify([e.canread_base, e.canread, e.canwrite_base, e.canwrite]))}`;

type PermFields = Partial<Pick<ElabEntity, "canread_base" | "canread" | "canwrite_base" | "canwrite">>;
/** Canonical 6.0.9 visibility JSON: exactly `{"teams":[…],"users":[…],"teamgroups":[…]}`. */
const permJson = (o: Record<string, unknown>) =>
  JSON.stringify({ teams: o.teams ?? [], users: o.users ?? [], teamgroups: o.teamgroups ?? [] });

/** An entity's (or base snapshot's) permissions in the canonical form `parsePerms` produces. */
export function permsOf(e: PermFields): Perms {
  const canon = (s: string | undefined) => {
    try {
      return permJson(JSON.parse(s ?? "") as Record<string, unknown>);
    } catch {
      return String(s);
    }
  };
  return {
    canread_base: e.canread_base!,
    canread: canon(e.canread),
    canwrite_base: e.canwrite_base!,
    canwrite: canon(e.canwrite),
  };
}

/**
 * Strictly validate note frontmatter `permissions: { canread: P, canwrite: P }`, each `P` an object (or
 * its JSON string) `{ base: 10|20|30|40|50, teams?: [id], users?: [id], teamgroups?: [id] }`.
 * Anything else (missing half, unknown key, bad base or id) is `null`, never a silent default.
 */
export function parsePerms(v: unknown): Perms | null {
  const ids = (a: unknown = []) => Array.isArray(a) && a.every((n) => Number.isSafeInteger(n) && n > 0);
  const one = (x: unknown): [number, string] | null => {
    try {
      if (typeof x === "string") x = JSON.parse(x);
    } catch {
      return null;
    }
    if (!x || typeof x !== "object" || Array.isArray(x)) return null;
    const o = x as Record<string, unknown>;
    const ok =
      [10, 20, 30, 40, 50].includes(o.base as number) &&
      Object.keys(o).every((k) => ["base", "teams", "users", "teamgroups"].includes(k)) &&
      ids(o.teams) &&
      ids(o.users) &&
      ids(o.teamgroups);
    return ok ? [o.base as number, permJson(o)] : null;
  };
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const r = one(o.canread);
  const w = one(o.canwrite);
  if (!r || !w || !Object.keys(o).every((k) => k === "canread" || k === "canwrite")) return null;
  return { canread_base: r[0], canread: r[1], canwrite_base: w[0], canwrite: w[1] };
}

/** Whether `me` may edit an entry. Locked entries are never written, whoever owns them. */
export function canWrite(
  e: Pick<ElabEntity, "locked" | "userid" | "canwrite_base" | "canwrite">,
  me: { userid: number; team: number },
): boolean {
  if (e.locked === 1) return false;
  if (e.userid === me.userid || e.canwrite_base >= VISIBILITY.team) return true;
  const { users, teams } = JSON.parse(permsOf(e).canwrite) as { users: unknown[]; teams: unknown[] };
  return users.map(Number).includes(me.userid) || teams.map(Number).includes(me.team);
}

/**
 * Frontmatter `read` / `write` as the PATCH fields: they move only the base levels, so the people, teams and
 * groups the entry is shared with (`cur`) stay. `null` when nothing would change. A new entry starts from
 * eLabFTW's own defaults (readable by the team, writable by the owner and admins).
 */
export function visibilityPerms(meta: NoteMeta, cur: PermFields | null): Perms | null {
  if (meta.read === undefined && meta.write === undefined) return null;
  const from = permsOf(
    cur ?? { canread_base: VISIBILITY.team, canread: "{}", canwrite_base: VISIBILITY["owner+admin"], canwrite: "{}" },
  );
  const next: Perms = {
    ...from,
    ...(meta.read && { canread_base: VISIBILITY[meta.read] }),
    ...(meta.write && { canwrite_base: VISIBILITY[meta.write] }),
  };
  return cur && JSON.stringify(next) === JSON.stringify(from) ? null : next;
}

export const levelOf = (base: number | undefined): VisibilityLevel | undefined =>
  (Object.keys(VISIBILITY) as VisibilityLevel[]).find((k) => VISIBILITY[k] === base);

export function snapshot(e: ElabEntity, localSlots: LocalSlotSnap[] = []): BaseSnapshot {
  return {
    fp: fingerprint(e),
    body: e.body,
    body_html: e.body_html,
    content_type: e.content_type,
    title: e.title,
    date: e.date,
    category: e.category,
    status: e.status,
    metadata: e.metadata,
    canread_base: e.canread_base,
    canread: e.canread,
    canwrite_base: e.canwrite_base,
    canwrite: e.canwrite,
    tags: entityTags(e),
    links: entityLinks(e),
    uploads: (e.uploads ?? []).map((u) => ({
      id: u.id,
      real_name: u.real_name,
      long_name: u.long_name,
      storage: u.storage,
      hash: u.hash,
    })),
    localSlots,
  };
}
