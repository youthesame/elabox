import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  DIRECT_PORT,
  initState,
  type Approval,
  type Booking,
  type DeviceAccess,
  type ElabEntity,
  type ElabStep,
  type EntityType,
  type KState,
  type NodeAccess,
  type PaperInfo,
  type TailscaleAccess,
  type VersionKind,
} from "@elabox/protocol";

export interface LocalSlotSnap {
  relPath: string;
  realName: string;
  sha256: string;
}

export interface BindingRow {
  id: number;
  notePath: string;
  baseUrl: string;
  scope: string;
  entityType: EntityType;
  entityId: number | null;
  kernel: KState;
  baseSource: string | null;
  baseRemote: BaseSnapshot | null;
}

/** Last server-returned managed fields (body keeps the null vs "" distinction) and attachments. */
export interface BaseSnapshot {
  fp: string;
  body: string | null;
  body_html?: string | null;
  content_type: number;
  title: string;
  date?: string;
  category: number | null;
  status: number | null;
  metadata: string | null;
  canread_base?: number;
  canread?: string;
  canwrite_base?: number;
  canwrite?: string;
  tags: string[];
  links: string[];
  uploads: { id: number; real_name: string; long_name: string; storage: number; hash: string }[];
  localSlots?: LocalSlotSnap[];
}

const STATE_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA cache_size = -16000;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 67108864;
CREATE TABLE IF NOT EXISTS binding (
  id INTEGER PRIMARY KEY,
  note_path TEXT NOT NULL,
  base_url TEXT NOT NULL,
  scope TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('experiments', 'items')),
  entity_id INTEGER,
  kernel TEXT NOT NULL,
  base_source TEXT,
  base_remote TEXT,
  UNIQUE (base_url, scope, note_path),
  UNIQUE (base_url, scope, entity_type, entity_id)
);
CREATE TABLE IF NOT EXISTS blob (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS approval (
  id INTEGER PRIMARY KEY,
  binding_id INTEGER NOT NULL REFERENCES binding(id),
  json TEXT NOT NULL,
  source TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  outcome TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS local_step (
  binding_id INTEGER NOT NULL REFERENCES binding(id),
  ordinal INTEGER NOT NULL,
  body TEXT NOT NULL,
  finished INTEGER NOT NULL DEFAULT 0,
  remote_step_id INTEGER,
  PRIMARY KEY (binding_id, ordinal)
);
CREATE TABLE IF NOT EXISTS relay (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  host_private BLOB NOT NULL,
  host_public BLOB NOT NULL,
  worker_url TEXT,
  url_key TEXT,
  spa_hash TEXT,
  spa_gen INTEGER
);
CREATE TABLE IF NOT EXISTS relay_device (
  device_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  public_key TEXT NOT NULL,
  access TEXT NOT NULL DEFAULT 'read',
  paired_at TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS direct (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  port INTEGER NOT NULL DEFAULT ${DIRECT_PORT},
  tailscale_access TEXT NOT NULL DEFAULT 'operate' CHECK (tailscale_access IN ('read', 'operate', 'off')),
  pin TEXT,
  suspended INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO direct (id) VALUES (1);
CREATE TABLE IF NOT EXISTS tailscale_node (
  node_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  access TEXT NOT NULL CHECK (access IN ('read', 'operate', 'blocked')),
  last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS direct_invite (
  hash TEXT PRIMARY KEY,
  access TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS account (
  base_url TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  userid INTEGER NOT NULL,
  team INTEGER NOT NULL,
  fullname TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  PRIMARY KEY (base_url, key_hash)
);
CREATE TABLE IF NOT EXISTS offline_pin (
  base_url TEXT NOT NULL,
  scope TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  entity_json TEXT NOT NULL,
  pinned_at TEXT NOT NULL,
  PRIMARY KEY (base_url, scope, entity_type, entity_id)
);
CREATE TABLE IF NOT EXISTS offline_pin_file (
  base_url TEXT NOT NULL,
  scope TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  upload_id INTEGER NOT NULL,
  real_name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  ext TEXT NOT NULL,
  PRIMARY KEY (base_url, scope, entity_type, entity_id, upload_id)
);
CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY, path TEXT UNIQUE, entity TEXT);
CREATE TABLE IF NOT EXISTS note_version (
  id INTEGER PRIMARY KEY,
  note_id INTEGER NOT NULL REFERENCES note(id),
  kind TEXT NOT NULL,
  since INTEGER NOT NULL,
  at INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS note_version_note ON note_version (note_id, id);`;

/** Saves by the same writer go on with one version for this long. */
const VERSION_MS = 10 * 60_000;
/** The oldest ones of a note go first. */
const MAX_VERSIONS = 100;
const BOOKINGS_KEPT = 60;
const PAPERS_KEPT = 2000;

const INDEX_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA cache_size = -32000;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 268435456;
CREATE TABLE IF NOT EXISTS entity (
  base_url TEXT NOT NULL, scope TEXT NOT NULL, entity_type TEXT NOT NULL, id INTEGER NOT NULL,
  title TEXT NOT NULL, modified_at TEXT NOT NULL, locked INTEGER NOT NULL, fullname TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (base_url, scope, entity_type, id)
);
CREATE TABLE IF NOT EXISTS entity_meta (
  base_url TEXT NOT NULL, scope TEXT NOT NULL, entity_type TEXT NOT NULL, id INTEGER NOT NULL,
  title TEXT NOT NULL, modified_at TEXT NOT NULL, locked INTEGER NOT NULL, fullname TEXT NOT NULL,
  detail_fresh INTEGER NOT NULL DEFAULT 0,
  is_bookable INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL,
  PRIMARY KEY (base_url, scope, entity_type, id)
);
CREATE INDEX IF NOT EXISTS entity_meta_list ON entity_meta (base_url, scope, entity_type, modified_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS entity_meta_bookable ON entity_meta (base_url, scope, entity_type, is_bookable, id);
CREATE TABLE IF NOT EXISTS search_doc (
  base_url TEXT NOT NULL, scope TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL,
  docid INTEGER NOT NULL,
  sig TEXT,
  PRIMARY KEY (base_url, scope, kind, ref)
);
CREATE TABLE IF NOT EXISTS upload_hash (
  base_url TEXT NOT NULL, scope TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL, upload_id INTEGER NOT NULL,
  sha256 TEXT NOT NULL, real_name TEXT NOT NULL,
  PRIMARY KEY (base_url, scope, entity_type, entity_id, upload_id)
);
CREATE INDEX IF NOT EXISTS upload_hash_sha ON upload_hash (sha256);
CREATE TABLE IF NOT EXISTS entity_steps (
  base_url TEXT NOT NULL, scope TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (base_url, scope, entity_type, entity_id)
);
CREATE TABLE IF NOT EXISTS bookings (
  base_url TEXT NOT NULL, scope TEXT NOT NULL, span TEXT NOT NULL, json TEXT NOT NULL,
  PRIMARY KEY (base_url, scope, span)
);
CREATE TABLE IF NOT EXISTS papers (key TEXT PRIMARY KEY, json TEXT, fetched_at INTEGER NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(base_url UNINDEXED, scope UNINDEXED, kind UNINDEXED, ref UNINDEXED, title, text, tokenize = 'trigram');`;

type Row = Record<string, unknown>;

/** A SQLite file with memoized prepared statements and nestable `BEGIN IMMEDIATE` transactions. */
class Sqlite {
  readonly db: DatabaseSync;
  private txDepth = 0;
  private stmts = new Map<string, StatementSync>();
  constructor(dataDir: string, file: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, file));
  }

  /** `db.prepare`, memoized per SQL text (a `StatementSync` is reusable). */
  protected sql(sql: string): StatementSync {
    let st = this.stmts.get(sql);
    if (!st) this.stmts.set(sql, (st = this.db.prepare(sql)));
    return st;
  }

  tx<T>(f: () => T): T {
    if (this.txDepth > 0) return f();
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const r = f();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.txDepth--;
    }
  }

  close() {
    this.db.close();
  }
}

const toBinding = (r: Row): BindingRow => ({
  id: r.id as number,
  notePath: r.note_path as string,
  baseUrl: r.base_url as string,
  scope: r.scope as string,
  entityType: r.entity_type as EntityType,
  entityId: (r.entity_id as number | null) ?? null,
  kernel: JSON.parse(r.kernel as string) as KState,
  baseSource: (r.base_source as string | null) ?? null,
  baseRemote: r.base_remote ? (JSON.parse(r.base_remote as string) as BaseSnapshot) : null,
});

export interface RelayRow {
  hostPrivate: Uint8Array;
  hostPublic: Uint8Array;
  workerUrl: string | null;
  urlKey: string | null;
  spaHash: string | null;
  spaGen: number | null;
}
export interface DeviceRow {
  deviceId: string;
  name: string;
  publicKey: string;
  access: DeviceAccess;
  pairedAt: string;
  lastSeenAt: string | null;
}

/** The Tailscale login of this computer that was allowed to let its own devices in. */
export interface TailscalePin {
  tailnetId: string;
  ownerId: number;
  hostNodeId: string;
}
export interface DirectRow {
  enabled: boolean;
  port: number;
  tailscaleAccess: TailscaleAccess;
  pin: TailscalePin | null;
  /** Another login than `pin` was seen since: nobody gets in by Tailscale until the user allows it again. */
  suspended: boolean;
}
export interface NodeRow {
  nodeId: string;
  name: string;
  access: NodeAccess;
}

/** One Approve. `key` is the caller's own id for it; `outcome` is set when its job ends. */
export interface ApprovalRow {
  id: number;
  bindingId: number;
  key: string;
  outcome: "published" | "cancelled" | null;
}
const APPROVAL = "SELECT id, binding_id AS bindingId, key, outcome FROM approval";

export interface Account {
  userid: number;
  team: number;
  fullname: string;
}
export interface PinRow {
  entityType: EntityType;
  entity: ElabEntity;
  pinnedAt: string;
}
export interface PinFileRow {
  uploadId: number;
  realName: string;
  sha256: string;
  size: number;
  ext: string;
}

const PIN_KEY = "base_url = ? AND scope = ? AND entity_type = ? AND entity_id = ?";
const toPin = (r: Row): PinRow => ({
  entityType: r.entity_type as EntityType,
  entity: JSON.parse(r.entity_json as string) as ElabEntity,
  pinnedAt: r.pinned_at as string,
});

export class StateStore extends Sqlite {
  private nextStepGen = 0;
  private stepGens = new Map<string, number>();
  private maxStepOrd = new Map<number, number>();
  constructor(dataDir: string) {
    super(dataDir, "state.sqlite");
    this.db.exec(STATE_SCHEMA);
    this.sweepBlobs(); // left by a crash, or by versions that kept them
  }

  binding(baseUrl: string, scope: string, notePath: string): BindingRow | null {
    const r = this.sql("SELECT * FROM binding WHERE base_url = ? AND scope = ? AND note_path = ?").get(
      baseUrl,
      scope,
      notePath,
    ) as Row | undefined;
    return r ? toBinding(r) : null;
  }

  bindingByEntity(baseUrl: string, scope: string, entityType: EntityType, entityId: number): BindingRow | null {
    const r = this.sql(
      "SELECT * FROM binding WHERE base_url = ? AND scope = ? AND entity_type = ? AND entity_id = ?",
    ).get(baseUrl, scope, entityType, entityId) as Row | undefined;
    return r ? toBinding(r) : null;
  }

  bindingById(id: number): BindingRow {
    return toBinding(this.sql("SELECT * FROM binding WHERE id = ?").get(id) as Row);
  }

  bindingIds(baseUrl: string, scope: string): number[] {
    return (
      this.sql("SELECT id FROM binding WHERE base_url = ? AND scope = ? ORDER BY note_path").all(baseUrl, scope) as {
        id: number;
      }[]
    ).map((r) => r.id);
  }

  bindings(baseUrl: string, scope: string): BindingRow[] {
    return (
      this.sql("SELECT * FROM binding WHERE base_url = ? AND scope = ? ORDER BY note_path").all(baseUrl, scope) as Row[]
    ).map(toBinding);
  }

  bindingsWithLocalSteps(baseUrl: string, scope: string): Set<number> {
    return new Set(
      (
        this.sql(
          "SELECT DISTINCT ls.binding_id AS id FROM local_step ls JOIN binding b ON b.id = ls.binding_id WHERE b.base_url = ? AND b.scope = ?",
        ).all(baseUrl, scope) as { id: number }[]
      ).map((r) => r.id),
    );
  }

  bindingsAtPath(notePath: string): BindingRow[] {
    return (this.sql("SELECT * FROM binding WHERE note_path = ?").all(notePath) as Row[]).map(toBinding);
  }

  createBinding(
    notePath: string,
    baseUrl: string,
    scope: string,
    entityType: EntityType,
    entityId: number | null = null,
  ): BindingRow {
    const k = { ...initState(), entityId };
    this.sql(
      "INSERT INTO binding (note_path, base_url, scope, entity_type, entity_id, kernel) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(notePath, baseUrl, scope, entityType, entityId, JSON.stringify(k));
    return this.binding(baseUrl, scope, notePath)!;
  }

  /** Turn the binding of a draft (never published, no job) to another entity type. */
  retypeBinding(id: number, entityType: EntityType) {
    this.sql("UPDATE binding SET entity_type = ? WHERE id = ? AND entity_id IS NULL").run(entityType, id);
  }

  /** The note file moved: its publish state follows it. */
  moveBinding(id: number, notePath: string) {
    this.sql("UPDATE binding SET note_path = ? WHERE id = ?").run(notePath, id);
  }

  /** Free the path of a blank (never published, no job, no draft Steps) binding. */
  dropBinding(id: number) {
    this.tx(() => {
      this.sql("DELETE FROM approval WHERE binding_id = ?").run(id);
      this.sql("DELETE FROM binding WHERE id = ? AND entity_id IS NULL").run(id);
    });
    this.maxStepOrd.delete(id);
  }

  /**
   * The key of a note's history: its file, or its entry when the file was moved there from a path that is `gone`.
   * A file that belongs to another entry than before starts a history of its own.
   */
  noteKey(path: string, entity: string | null, gone: (path: string) => boolean, text?: string): number {
    const here = this.sql("SELECT id, entity FROM note WHERE path = ?").get(path) as Row | undefined;
    if (here && (!entity || !here.entity || here.entity === entity)) {
      if (entity && !here.entity) this.sql("UPDATE note SET entity = ? WHERE id = ?").run(entity, here.id as number);
      return here.id as number;
    }
    const moved = entity
      ? (this.sql("SELECT id, path FROM note WHERE entity = ?").all(entity) as Row[]).find(
          (n) => n.path === null || gone(n.path as string),
        )
      : text
        ? (() => {
            const drafts = (
              this.sql(
                `SELECT n.id, n.path FROM note n
                 WHERE n.entity IS NULL
                   AND (SELECT v.text FROM note_version v WHERE v.note_id = n.id ORDER BY v.id DESC LIMIT 1) = ?`,
              ).all(text) as Row[]
            ).filter((n) => n.path === null || gone(n.path as string));
            return drafts.length === 1 ? drafts[0] : undefined;
          })()
        : undefined;
    return this.tx(() => {
      if (here) this.sql("UPDATE note SET path = NULL WHERE id = ?").run(here.id as number);
      if (moved) this.sql("UPDATE note SET path = ? WHERE id = ?").run(path, moved.id as number);
      return moved
        ? (moved.id as number)
        : Number(this.sql("INSERT INTO note (path, entity) VALUES (?, ?)").run(path, entity).lastInsertRowid);
    });
  }

  /** Detach a file path confirmed removed externally, so a new unrelated file of that name starts fresh while a moved draft can still claim its history. */
  detachNotePath(path: string) {
    this.sql("UPDATE note SET path = NULL WHERE path = ?").run(path);
  }

  /** The file at `path` is gone, or another note takes its place: a draft's history goes with it, an entry's waits for it. */
  forgetNote(path: string) {
    this.tx(() => {
      const draft = "SELECT id FROM note WHERE path = ? AND entity IS NULL";
      this.sql(`DELETE FROM note_version WHERE note_id IN (${draft})`).run(path);
      this.sql("DELETE FROM note WHERE path = ? AND entity IS NULL").run(path);
      this.sql("UPDATE note SET path = NULL WHERE path = ?").run(path);
    });
  }

  keepVersion(note: number, kind: Exclude<VersionKind, "elabftw">, text: string, now = Date.now()) {
    const last = this.sql(
      "SELECT id, kind, since, text FROM note_version WHERE note_id = ? ORDER BY id DESC LIMIT 1",
    ).get(note) as Row | undefined;
    if (last?.text === text && (kind !== "published" || last.kind === kind)) return;
    if (last?.kind === kind && now - (last.since as number) < VERSION_MS)
      this.sql("UPDATE note_version SET text = ?, at = ? WHERE id = ?").run(text, now, last.id as number);
    else {
      this.sql("INSERT INTO note_version (note_id, kind, since, at, text) VALUES (?, ?, ?, ?, ?)").run(
        note,
        kind,
        now,
        now,
        text,
      );
      this.sql(
        "DELETE FROM note_version WHERE note_id = ? AND id <= (SELECT id FROM note_version WHERE note_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)",
      ).run(note, note, MAX_VERSIONS);
    }
  }

  sealVersion(note: number) {
    this.sql(
      "UPDATE note_version SET since = 0 WHERE id = (SELECT id FROM note_version WHERE note_id = ? ORDER BY id DESC LIMIT 1)",
    ).run(note);
  }

  versions(note: number) {
    return this.sql("SELECT id, kind, at FROM note_version WHERE note_id = ? ORDER BY id DESC").all(
      note,
    ) as unknown as { id: number; kind: VersionKind; at: number }[];
  }

  versionText(note: number, id: number): string {
    const r = this.sql("SELECT text FROM note_version WHERE note_id = ? AND id = ?").get(note, id) as Row | undefined;
    if (!r) throw new Error("this version is not kept any more");
    return r.text as string;
  }

  /**
   * Durable checkpoint: kernel state (and, on completion or adoption, the 3-way base) in one transaction. A job
   * that ended here gets its outcome, and its pinned attachment bytes go.
   */
  saveKernel(
    id: number,
    k: KState,
    base?: {
      source?: string;
      remote: BaseSnapshot;
      completedSteps?: { ordinal: number; body: string; finished: boolean }[];
    },
    ended?: { approvalId: number; outcome: "published" | "cancelled" },
  ) {
    const apply = () => {
      this.sql("UPDATE binding SET kernel = ?, entity_id = ? WHERE id = ?").run(JSON.stringify(k), k.entityId, id);
      if (k.entityId !== null) {
        const b = this.sql("SELECT note_path, base_url, entity_type FROM binding WHERE id = ?").get(id) as
          | { note_path: string; base_url: string; entity_type: string }
          | undefined;
        if (b)
          this.sql("UPDATE note SET entity = ? WHERE path = ? AND entity IS NULL").run(
            `${b.base_url}/${b.entity_type}/${k.entityId}`,
            b.note_path,
          );
      }
      if (ended) {
        this.sql("UPDATE approval SET outcome = ? WHERE id = ?").run(ended.outcome, ended.approvalId);
        this.sweepBlobs();
      }
      if (base) {
        if (base.source !== undefined) {
          this.sql("UPDATE binding SET base_source = ?, base_remote = ? WHERE id = ?").run(
            base.source,
            JSON.stringify(base.remote),
            id,
          );
        } else {
          this.sql("UPDATE binding SET base_remote = ? WHERE id = ?").run(JSON.stringify(base.remote), id);
        }
        if (base.completedSteps?.length) {
          const del = this.sql(
            "DELETE FROM local_step WHERE binding_id = ? AND ordinal = ? AND body = ? AND finished = ?",
          );
          for (const st of base.completedSteps) del.run(id, st.ordinal, st.body, st.finished ? 1 : 0);
        }
      }
    };
    this.tx(apply);
  }

  putBlob(sha256: string, bytes: Uint8Array) {
    this.sql("INSERT OR IGNORE INTO blob (sha256, bytes) VALUES (?, ?)").run(sha256, bytes);
  }

  blob(sha256: string): Uint8Array {
    const r = this.sql("SELECT bytes FROM blob WHERE sha256 = ?").get(sha256) as { bytes: Uint8Array } | undefined;
    if (!r) throw new Error(`pinned blob ${sha256} missing`);
    return r.bytes;
  }

  /** Delete the attachment bytes no active job will send. */
  private sweepBlobs() {
    this.db.exec(`DELETE FROM blob WHERE sha256 NOT IN (
      SELECT json_extract(s.value, '$.sha256') FROM binding b,
        json_each(CASE WHEN json_valid(b.kernel) THEN b.kernel ELSE '{}' END, '$.job.approval.slots') s)`);
  }

  addApproval(bindingId: number, a: Omit<Approval, "approvalId">, source: string, key: string): Approval {
    const r = this.sql("INSERT INTO approval (binding_id, json, source, key) VALUES (?, ?, ?, ?)").run(
      bindingId,
      JSON.stringify(a),
      source,
      key,
    );
    return { approvalId: Number(r.lastInsertRowid), ...a };
  }

  approvalByKey(key: string): ApprovalRow | null {
    return (this.sql(`${APPROVAL} WHERE key = ?`).get(key) as unknown as ApprovalRow | undefined) ?? null;
  }

  approvalById(id: number): ApprovalRow {
    return this.sql(`${APPROVAL} WHERE id = ?`).get(id) as unknown as ApprovalRow;
  }

  latestApproval(bindingId: number): ApprovalRow | null {
    const r = this.sql(`${APPROVAL} WHERE binding_id = ? ORDER BY id DESC LIMIT 1`).get(bindingId);
    return (r as unknown as ApprovalRow | undefined) ?? null;
  }

  approvalSource(approvalId: number): string {
    return (this.sql("SELECT source FROM approval WHERE id = ?").get(approvalId) as { source: string }).source;
  }

  localSteps(bindingId: number): { ordinal: number; body: string; finished: boolean; remoteStepId: number | null }[] {
    return (
      this.sql(
        "SELECT ordinal, body, finished, remote_step_id FROM local_step WHERE binding_id = ? ORDER BY ordinal",
      ).all(bindingId) as Row[]
    ).map((r) => ({
      ordinal: r.ordinal as number,
      body: r.body as string,
      finished: r.finished === 1,
      remoteStepId: (r.remote_step_id as number | null) ?? null,
    }));
  }

  linkLocalStep(bindingId: number, ordinal: number, remoteStepId: number) {
    this.sql("UPDATE local_step SET remote_step_id = ? WHERE binding_id = ? AND ordinal = ?").run(
      remoteStepId,
      bindingId,
      ordinal,
    );
  }

  unlinkLocalStep(bindingId: number, ordinal: number) {
    this.sql("UPDATE local_step SET remote_step_id = NULL WHERE binding_id = ? AND ordinal = ?").run(
      bindingId,
      ordinal,
    );
  }

  stepGen(bindingId: number, ordinal: number): number {
    return this.stepGens.get(`${bindingId}:${ordinal}`) ?? 0;
  }

  addLocalStep(bindingId: number, body: string) {
    this.tx(() => {
      const dbMax = (
        this.sql("SELECT COALESCE(MAX(ordinal), 0) AS n FROM local_step WHERE binding_id = ?").get(bindingId) as {
          n: number;
        }
      ).n;
      const ord = Math.max(dbMax, this.maxStepOrd.get(bindingId) ?? 0) + 1;
      this.maxStepOrd.set(bindingId, ord);
      this.sql("INSERT INTO local_step (binding_id, ordinal, body) VALUES (?, ?, ?)").run(bindingId, ord, body);
      this.stepGens.set(`${bindingId}:${ord}`, ++this.nextStepGen);
    });
  }

  setLocalStep(bindingId: number, ordinal: number, finished: boolean) {
    this.sql("UPDATE local_step SET finished = ? WHERE binding_id = ? AND ordinal = ?").run(
      finished ? 1 : 0,
      bindingId,
      ordinal,
    );
  }

  removeLocalStep(bindingId: number, ordinal: number) {
    this.sql("DELETE FROM local_step WHERE binding_id = ? AND ordinal = ?").run(bindingId, ordinal);
  }

  clearLocalSteps(bindingId: number) {
    this.sql("DELETE FROM local_step WHERE binding_id = ?").run(bindingId);
    this.maxStepOrd.delete(bindingId);
  }

  relay(): RelayRow | null {
    const r = this.sql("SELECT * FROM relay WHERE id = 1").get() as Row | undefined;
    return r
      ? {
          hostPrivate: r.host_private as Uint8Array,
          hostPublic: r.host_public as Uint8Array,
          workerUrl: (r.worker_url as string | null) ?? null,
          urlKey: (r.url_key as string | null) ?? null,
          spaHash: (r.spa_hash as string | null) ?? null,
          spaGen: (r.spa_gen as number | null) ?? null,
        }
      : null;
  }

  createRelayIdentity(hostPrivate: Uint8Array, hostPublic: Uint8Array) {
    this.tx(() => {
      this.sql("INSERT OR REPLACE INTO relay (id, host_private, host_public) VALUES (1, ?, ?)").run(
        hostPrivate,
        hostPublic,
      );
      this.sql("DELETE FROM relay_device").run();
      this.sql("DELETE FROM direct_invite").run();
    });
  }

  /** A new endpoint (deploy) or none (disconnect): the SPA generation goes with the old one, the paired devices stay. */
  setRelayEndpoint(workerUrl: string | null, urlKey: string | null) {
    this.sql("UPDATE relay SET worker_url = ?, url_key = ?, spa_hash = NULL, spa_gen = NULL WHERE id = 1").run(
      workerUrl,
      urlKey,
    );
  }

  setRelaySpa(hash: string, gen: number) {
    this.sql("UPDATE relay SET spa_hash = ?, spa_gen = ? WHERE id = 1").run(hash, gen);
  }

  devices(): DeviceRow[] {
    return (this.sql("SELECT * FROM relay_device ORDER BY paired_at").all() as Row[]).map((r) => ({
      deviceId: r.device_id as string,
      name: r.name as string,
      publicKey: r.public_key as string,
      access: r.access as DeviceAccess,
      pairedAt: r.paired_at as string,
      lastSeenAt: (r.last_seen_at as string | null) ?? null,
    }));
  }

  addDevice(d: { deviceId: string; name: string; publicKey: string; access: DeviceAccess }) {
    this.sql(
      "INSERT OR REPLACE INTO relay_device (device_id, name, public_key, access, paired_at) VALUES (?, ?, ?, ?, ?)",
    ).run(d.deviceId, d.name, d.publicKey, d.access, new Date().toISOString());
  }

  /** `null` for a device that is not paired. */
  deviceAccess(deviceId: string): DeviceAccess | null {
    const r = this.sql("SELECT access FROM relay_device WHERE device_id = ?").get(deviceId) as Row | undefined;
    return (r?.access as DeviceAccess | undefined) ?? null;
  }

  setDeviceAccess(deviceId: string, access: DeviceAccess) {
    this.sql("UPDATE relay_device SET access = ? WHERE device_id = ?").run(access, deviceId);
  }

  removeDevice(deviceId: string) {
    this.sql("DELETE FROM relay_device WHERE device_id = ?").run(deviceId);
  }

  touchDevice(deviceId: string) {
    this.sql("UPDATE relay_device SET last_seen_at = ? WHERE device_id = ?").run(new Date().toISOString(), deviceId);
  }

  direct(): DirectRow {
    const r = this.sql("SELECT * FROM direct WHERE id = 1").get() as Row;
    return {
      enabled: r.enabled === 1,
      port: r.port as number,
      tailscaleAccess: r.tailscale_access as TailscaleAccess,
      pin: r.pin === null ? null : (JSON.parse(r.pin as string) as TailscalePin),
      suspended: r.suspended === 1,
    };
  }

  setDirect(patch: Partial<DirectRow>) {
    const d = { ...this.direct(), ...patch };
    this.sql("UPDATE direct SET enabled = ?, port = ?, tailscale_access = ?, pin = ?, suspended = ? WHERE id = 1").run(
      Number(d.enabled),
      d.port,
      d.tailscaleAccess,
      d.pin && JSON.stringify(d.pin),
      Number(d.suspended),
    );
  }

  tailscaleNodes(): NodeRow[] {
    return this.sql(
      "SELECT node_id AS nodeId, name, access FROM tailscale_node ORDER BY name",
    ).all() as unknown as NodeRow[];
  }

  nodeAccess(nodeId: string): NodeAccess | null {
    const r = this.sql("SELECT access FROM tailscale_node WHERE node_id = ?").get(nodeId) as Row | undefined;
    return (r?.access as NodeAccess | undefined) ?? null;
  }

  /** `null` forgets what was set for this device alone. */
  setNode(nodeId: string, name: string, access: NodeAccess | null) {
    if (access === null) this.sql("DELETE FROM tailscale_node WHERE node_id = ?").run(nodeId);
    else
      this.sql(
        "INSERT INTO tailscale_node (node_id, name, access) VALUES (?, ?, ?) ON CONFLICT (node_id) DO UPDATE SET access = excluded.access",
      ).run(nodeId, name, access);
  }

  touchNode(nodeId: string, name: string) {
    this.sql("UPDATE tailscale_node SET name = ?, last_seen_at = ? WHERE node_id = ?").run(
      name,
      new Date().toISOString(),
      nodeId,
    );
  }

  addInvite(hash: string, access: DeviceAccess, expiresAt: number, now: number) {
    this.sql("DELETE FROM direct_invite WHERE expires_at <= ?").run(now);
    this.sql("INSERT INTO direct_invite (hash, access, expires_at) VALUES (?, ?, ?)").run(hash, access, expiresAt);
  }

  /** Use an invite up: what it grants, or `null` when it is unknown, used or expired. */
  takeInvite(hash: string, now: number): DeviceAccess | null {
    const r = this.sql("DELETE FROM direct_invite WHERE hash = ? RETURNING access, expires_at").get(hash) as
      | Row
      | undefined;
    return r && (r.expires_at as number) > now ? (r.access as DeviceAccess) : null;
  }

  account(baseUrl: string, keyHash: string): Account | null {
    const r = this.sql("SELECT userid, team, fullname FROM account WHERE base_url = ? AND key_hash = ?").get(
      baseUrl,
      keyHash,
    ) as Row | undefined;
    return r ? { userid: r.userid as number, team: r.team as number, fullname: r.fullname as string } : null;
  }

  putAccount(baseUrl: string, keyHash: string, a: Account) {
    this.sql(
      "INSERT OR REPLACE INTO account (base_url, key_hash, userid, team, fullname, verified_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(baseUrl, keyHash, a.userid, a.team, a.fullname, new Date().toISOString());
  }

  pins(baseUrl: string, scope: string): PinRow[] {
    return (this.sql("SELECT * FROM offline_pin WHERE base_url = ? AND scope = ?").all(baseUrl, scope) as Row[]).map(
      toPin,
    );
  }

  pinIds(baseUrl: string, scope: string, t: EntityType): number[] {
    return (
      this.sql("SELECT entity_id FROM offline_pin WHERE base_url = ? AND scope = ? AND entity_type = ?").all(
        baseUrl,
        scope,
        t,
      ) as { entity_id: number }[]
    ).map((r) => r.entity_id);
  }

  pin(baseUrl: string, scope: string, t: EntityType, id: number): PinRow | null {
    const r = this.sql(`SELECT * FROM offline_pin WHERE ${PIN_KEY}`).get(baseUrl, scope, t, id) as Row | undefined;
    return r ? toPin(r) : null;
  }

  pinFiles(baseUrl: string, scope: string, t: EntityType, id: number): PinFileRow[] {
    return (
      this.sql(`SELECT * FROM offline_pin_file WHERE ${PIN_KEY} ORDER BY upload_id`).all(baseUrl, scope, t, id) as Row[]
    ).map((r) => ({
      uploadId: r.upload_id as number,
      realName: r.real_name as string,
      sha256: r.sha256 as string,
      size: r.size as number,
      ext: r.ext as string,
    }));
  }

  /** Replace the pin of `e` (snapshot and file rows) in one transaction. */
  putPin(baseUrl: string, scope: string, t: EntityType, e: ElabEntity, pinnedAt: string, files: PinFileRow[]) {
    this.tx(() => {
      this.deletePin(baseUrl, scope, t, e.id);
      this.sql(
        "INSERT INTO offline_pin (base_url, scope, entity_type, entity_id, entity_json, pinned_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(baseUrl, scope, t, e.id, JSON.stringify(e), pinnedAt);
      const put = this.sql(
        "INSERT INTO offline_pin_file (base_url, scope, entity_type, entity_id, upload_id, real_name, sha256, size, ext) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const f of files) put.run(baseUrl, scope, t, e.id, f.uploadId, f.realName, f.sha256, f.size, f.ext);
    });
  }

  deletePin(baseUrl: string, scope: string, t: EntityType, id: number) {
    this.tx(() => {
      this.sql(`DELETE FROM offline_pin WHERE ${PIN_KEY}`).run(baseUrl, scope, t, id);
      this.sql(`DELETE FROM offline_pin_file WHERE ${PIN_KEY}`).run(baseUrl, scope, t, id);
    });
  }

  /** Account-bound view over the `(baseUrl, scope)`-keyed tables. */
  scoped(baseUrl: string, scope: string) {
    return {
      binding: (notePath: string) => this.binding(baseUrl, scope, notePath),
      bindingByEntity: (entityType: EntityType, entityId: number) =>
        this.bindingByEntity(baseUrl, scope, entityType, entityId),
      bindingIds: () => this.bindingIds(baseUrl, scope),
      bindings: () => this.bindings(baseUrl, scope),
      bindingsWithLocalSteps: () => this.bindingsWithLocalSteps(baseUrl, scope),
      createBinding: (notePath: string, entityType: EntityType, entityId: number | null = null) =>
        this.createBinding(notePath, baseUrl, scope, entityType, entityId),
      pins: () => this.pins(baseUrl, scope),
      pinIds: (t: EntityType) => this.pinIds(baseUrl, scope, t),
      pin: (t: EntityType, id: number) => this.pin(baseUrl, scope, t, id),
      pinFiles: (t: EntityType, id: number) => this.pinFiles(baseUrl, scope, t, id),
      putPin: (t: EntityType, e: ElabEntity, pinnedAt: string, files: PinFileRow[]) =>
        this.putPin(baseUrl, scope, t, e, pinnedAt, files),
      deletePin: (t: EntityType, id: number) => this.deletePin(baseUrl, scope, t, id),
    };
  }
}

export type ScopedState = ReturnType<StateStore["scoped"]>;

type CachedEntity = ElabEntity & { _detailFresh?: boolean };

/** The FTS `text` column of a cached entity: its body with HTML tags blanked, tag names, `#id` and author. */
const searchText = (e: ElabEntity) =>
  `${(e.body ?? e.body_html ?? "").replace(/<[^>]+>/g, " ")} ${(e.tags_decoded ?? []).map((t) => t.tag).join(" ")} #${e.id} ${e.id} ${e.fullname ?? ""}`;
const metaJson = (e: ElabEntity) =>
  JSON.stringify([
    e.userid,
    e.canwrite_base,
    e.canwrite,
    e.category_title,
    e.status_title,
    e.tags_decoded,
    e.date,
    e.is_bookable,
    e.book_max_minutes,
  ]);
const detailFreshOf = (e: CachedEntity) =>
  e._detailFresh && e.uploads !== undefined && e.steps !== undefined && e.comments !== undefined ? 1 : 0;

/** Bump when `searchText` or derived index tables change: rebuilt once from the cached entities. */
const SEARCH_VERSION = 2;
/** An entry whose id is exactly the query (`4` or `#4`) comes before everything that merely contains it. */
const ID_FIRST = "(kind = 'remote' AND substr(ref, instr(ref, '/') + 1) = ltrim(?, '#')) DESC";

/** Hits are filtered further on the client, so the list is long. */
const MAX_HITS = 500;

type ListedEntity = {
  entityType: EntityType;
  id: number;
  title: string;
  date: string | null;
  modifiedAt: string;
  locked: 0 | 1;
  fullname: string;
  userid: ElabEntity["userid"];
  canwrite_base: ElabEntity["canwrite_base"];
  canwrite: ElabEntity["canwrite"];
  categoryTitle: ElabEntity["category_title"];
  statusTitle: ElabEntity["status_title"];
  tags: string[];
  bookable: { maxMinutes: number } | null;
};

export class IndexStore extends Sqlite {
  private baseUrl: string;
  private scope: string;
  private listCache = new Map<EntityType, ListedEntity[]>();
  constructor(dataDir: string, baseUrl: string, scope: string) {
    super(dataDir, "index.sqlite");
    this.baseUrl = baseUrl;
    this.scope = scope;
    this.db.exec(INDEX_SCHEMA);
    const { user_version } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (user_version !== SEARCH_VERSION) this.rebuildRemoteSearch();
  }

  /** What was last learnt of a paper (`null`: nothing is known of it), and when. */
  paper(key: string): { info: PaperInfo | null; at: number } | undefined {
    const r = this.sql("SELECT json, fetched_at FROM papers WHERE key = ?").get(key) as Row | undefined;
    return (
      r && { info: JSON.parse((r.json as string | null) ?? "null") as PaperInfo | null, at: r.fetched_at as number }
    );
  }
  putPaper(key: string, info: PaperInfo | null, at: number) {
    this.sql("INSERT OR REPLACE INTO papers (key, json, fetched_at) VALUES (?, ?, ?)").run(
      key,
      info && JSON.stringify(info),
      at,
    );
    this.sql("DELETE FROM papers WHERE rowid NOT IN (SELECT rowid FROM papers ORDER BY fetched_at DESC LIMIT ?)").run(
      PAPERS_KEPT,
    );
  }

  /** Every cached account's rows, from the cached JSON: nothing is fetched again and offline copies stay listed. */
  private rebuildRemoteSearch() {
    this.tx(() => {
      this.db.exec("DELETE FROM search WHERE kind = 'remote'");
      this.db.exec("DELETE FROM search_doc");
      this.db.exec("DELETE FROM entity_meta");
      // Backfill docid map for any local search rows from an older schema version.
      this.db.exec(
        "INSERT OR REPLACE INTO search_doc (base_url, scope, kind, ref, docid, sig) SELECT '', '', 'local', ref, rowid, NULL FROM search WHERE kind = 'local'",
      );
      const putSearch = this.sql(
        "INSERT INTO search (base_url, scope, kind, ref, title, text) VALUES (?, ?, 'remote', ?, ?, ?)",
      );
      const putDoc = this.sql(
        "INSERT OR REPLACE INTO search_doc (base_url, scope, kind, ref, docid, sig) VALUES (?, ?, 'remote', ?, ?, NULL)",
      );
      const putMeta = this.sql(
        "INSERT OR REPLACE INTO entity_meta (base_url, scope, entity_type, id, title, modified_at, locked, fullname, detail_fresh, is_bookable, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const r of this.sql("SELECT base_url, scope, entity_type, id, title, json FROM entity").all() as Row[]) {
        const e = JSON.parse(r.json as string) as CachedEntity;
        const ref = `${r.entity_type as string}/${r.id as number}`;
        const res = putSearch.run(r.base_url as string, r.scope as string, ref, r.title as string, searchText(e));
        putDoc.run(r.base_url as string, r.scope as string, ref, Number(res.lastInsertRowid));
        putMeta.run(
          r.base_url as string,
          r.scope as string,
          r.entity_type as string,
          r.id as number,
          e.title,
          e.modified_at,
          e.locked,
          e.fullname ?? "",
          detailFreshOf(e),
          e.is_bookable === 1 ? 1 : 0,
          metaJson(e),
        );
      }
      this.db.exec(`PRAGMA user_version = ${SEARCH_VERSION}`);
    });
    this.listCache.clear();
  }

  /** Delete an FTS5 row in O(1) via its `search_doc` rowid mapping. */
  private deleteSearchDoc(baseUrl: string, scope: string, kind: "remote" | "local", ref: string) {
    const doc = this.sql("SELECT docid FROM search_doc WHERE base_url = ? AND scope = ? AND kind = ? AND ref = ?").get(
      baseUrl,
      scope,
      kind,
      ref,
    ) as { docid: number } | undefined;
    if (doc) {
      this.sql("DELETE FROM search WHERE rowid = ?").run(doc.docid);
      this.sql("DELETE FROM search_doc WHERE base_url = ? AND scope = ? AND kind = ? AND ref = ?").run(
        baseUrl,
        scope,
        kind,
        ref,
      );
    }
  }

  /** Merge `e` into the cached entry; an unchanged merge writes nothing, an unchanged title/text keeps the FTS row. */
  putEntity(type: EntityType, e: ElabEntity) {
    const prevJson = this.entityJson(type, e.id);
    const prev = prevJson === undefined ? null : (JSON.parse(prevJson) as CachedEntity);
    const incomingHasDetail = e.uploads !== undefined && e.steps !== undefined && e.comments !== undefined;
    if (!incomingHasDetail && prev?.modified_at && e.modified_at && e.modified_at < prev.modified_at) return;
    const merged: CachedEntity = prev
      ? {
          ...prev,
          ...e,
          body_html: e.body_html !== undefined ? e.body_html : e.body === prev.body ? prev.body_html : null,
          uploads: e.uploads ?? prev.uploads,
          steps: e.steps ?? prev.steps,
          comments: e.comments ?? prev.comments,
          items_links: e.items_links ?? prev.items_links,
          experiments_links: e.experiments_links ?? prev.experiments_links,
          related_items_links: e.related_items_links ?? prev.related_items_links,
          related_experiments_links: e.related_experiments_links ?? prev.related_experiments_links,
          _detailFresh: incomingHasDetail,
        }
      : { ...e, _detailFresh: incomingHasDetail };
    const mergedJson = JSON.stringify(merged);
    if (e.steps !== undefined) this.putSteps(type, merged.id, e.steps);
    if (mergedJson === prevJson) return; // entity, search and upload_hash rows are all already exactly this
    this.listCache.delete(type);
    const ref = `${type}/${merged.id}`;
    this.tx(() => {
      this.sql(
        "INSERT OR REPLACE INTO entity (base_url, scope, entity_type, id, title, modified_at, locked, fullname, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        this.baseUrl,
        this.scope,
        type,
        merged.id,
        merged.title,
        merged.modified_at,
        merged.locked,
        merged.fullname ?? "",
        mergedJson,
      );
      this.sql(
        "INSERT OR REPLACE INTO entity_meta (base_url, scope, entity_type, id, title, modified_at, locked, fullname, detail_fresh, is_bookable, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        this.baseUrl,
        this.scope,
        type,
        merged.id,
        merged.title,
        merged.modified_at,
        merged.locked,
        merged.fullname ?? "",
        detailFreshOf(merged),
        merged.is_bookable === 1 ? 1 : 0,
        metaJson(merged),
      );
      const searchMaybeChanged =
        !prev ||
        prev.title !== merged.title ||
        prev.body !== merged.body ||
        prev.body_html !== merged.body_html ||
        prev.fullname !== merged.fullname ||
        JSON.stringify(prev.tags_decoded) !== JSON.stringify(merged.tags_decoded);
      if (searchMaybeChanged) {
        const text = searchText(merged);
        if (!prev || prev.title !== merged.title || searchText(prev) !== text) {
          if (prev) this.deleteSearchDoc(this.baseUrl, this.scope, "remote", ref);
          const res = this.sql(
            "INSERT INTO search (base_url, scope, kind, ref, title, text) VALUES (?, ?, 'remote', ?, ?, ?)",
          ).run(this.baseUrl, this.scope, ref, merged.title, text);
          this.sql(
            "INSERT OR REPLACE INTO search_doc (base_url, scope, kind, ref, docid, sig) VALUES (?, ?, 'remote', ?, ?, NULL)",
          ).run(this.baseUrl, this.scope, ref, Number(res.lastInsertRowid));
        }
      }
      if (prev && JSON.stringify(prev.uploads) === JSON.stringify(merged.uploads)) return;
      const put = this.sql(
        "INSERT OR REPLACE INTO upload_hash (base_url, scope, entity_type, entity_id, upload_id, sha256, real_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const u of merged.uploads ?? [])
        put.run(this.baseUrl, this.scope, type, merged.id, u.id, u.hash, u.real_name);
    });
  }

  ids(type: EntityType): number[] {
    return (
      this.sql("SELECT id FROM entity_meta WHERE base_url = ? AND scope = ? AND entity_type = ?").all(
        this.baseUrl,
        this.scope,
        type,
      ) as { id: number }[]
    ).map((r) => r.id);
  }

  /** Forget entries that eLabFTW no longer lists. */
  dropEntities(type: EntityType, ids: number[]) {
    if (!ids.length) return;
    this.listCache.delete(type);
    const list = JSON.stringify(ids);
    this.tx(() => {
      for (const [table, id] of [
        ["entity", "id"],
        ["entity_meta", "id"],
        ["entity_steps", "entity_id"],
        ["upload_hash", "entity_id"],
      ])
        this.sql(
          `DELETE FROM ${table} WHERE base_url = ? AND scope = ? AND entity_type = ? AND ${id} IN (SELECT value FROM json_each(?))`,
        ).run(this.baseUrl, this.scope, type, list);
      this.sql(
        "DELETE FROM search WHERE rowid IN (SELECT docid FROM search_doc WHERE base_url = ? AND scope = ? AND kind = 'remote' AND ref IN (SELECT ? || '/' || value FROM json_each(?)))",
      ).run(this.baseUrl, this.scope, type, list);
      this.sql(
        "DELETE FROM search_doc WHERE base_url = ? AND scope = ? AND kind = 'remote' AND ref IN (SELECT ? || '/' || value FROM json_each(?))",
      ).run(this.baseUrl, this.scope, type, list);
    });
  }

  private entityJson(type: EntityType, id: number): string | undefined {
    return (
      this.sql("SELECT json FROM entity WHERE base_url = ? AND scope = ? AND entity_type = ? AND id = ?").get(
        this.baseUrl,
        this.scope,
        type,
        id,
      ) as { json: string } | undefined
    )?.json;
  }

  /** A known upload of an entity (from its cached detail, or an on-demand download). */
  upload(type: EntityType, entityId: number, uploadId: number): { id: number; hash: string; real_name: string } | null {
    const r = this.sql(
      "SELECT sha256, real_name FROM upload_hash WHERE base_url = ? AND scope = ? AND entity_type = ? AND entity_id = ? AND upload_id = ?",
    ).get(this.baseUrl, this.scope, type, entityId, uploadId) as Row | undefined;
    return r ? { id: uploadId, hash: r.sha256 as string, real_name: r.real_name as string } : null;
  }

  putUpload(type: EntityType, entityId: number, u: { id: number; hash: string; real_name: string }) {
    this.sql(
      "INSERT OR REPLACE INTO upload_hash (base_url, scope, entity_type, entity_id, upload_id, sha256, real_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(this.baseUrl, this.scope, type, entityId, u.id, u.hash, u.real_name);
  }

  steps(type: EntityType, id: number): ElabStep[] | null {
    const r = this.sql(
      "SELECT json FROM entity_steps WHERE base_url = ? AND scope = ? AND entity_type = ? AND entity_id = ?",
    ).get(this.baseUrl, this.scope, type, id) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as ElabStep[]) : (this.entity(type, id)?.steps ?? null);
  }

  putSteps(type: EntityType, id: number, steps: ElabStep[]) {
    const json = JSON.stringify(steps);
    const prev = this.sql(
      "SELECT json FROM entity_steps WHERE base_url = ? AND scope = ? AND entity_type = ? AND entity_id = ?",
    ).get(this.baseUrl, this.scope, type, id) as { json: string } | undefined;
    if (prev?.json === json) return;
    this.sql(
      "INSERT OR REPLACE INTO entity_steps (base_url, scope, entity_type, entity_id, json) VALUES (?, ?, ?, ?, ?)",
    ).run(this.baseUrl, this.scope, type, id, json);
  }

  patchStep(type: EntityType, id: number, step: ElabStep) {
    const prev = this.steps(type, id);
    if (!prev) return;
    this.putSteps(
      type,
      id,
      prev.map((s) => (s.id === step.id ? step : s)),
    );
  }

  appendStep(type: EntityType, id: number, step: ElabStep) {
    const prev = this.steps(type, id) ?? [];
    if (!prev.some((s) => s.id === step.id)) this.putSteps(type, id, [...prev, step]);
  }

  hasFreshDetail(type: EntityType, id: number): boolean {
    const r = this.sql(
      "SELECT detail_fresh FROM entity_meta WHERE base_url = ? AND scope = ? AND entity_type = ? AND id = ?",
    ).get(this.baseUrl, this.scope, type, id) as { detail_fresh: number } | undefined;
    return r?.detail_fresh === 1;
  }

  entity(type: EntityType, id: number): ElabEntity | null {
    const json = this.entityJson(type, id);
    return json === undefined ? null : (JSON.parse(json) as ElabEntity);
  }

  list(type: EntityType): ListedEntity[] {
    const cached = this.listCache.get(type);
    if (cached) return cached;
    const rows = (
      this.sql(
        "SELECT id, title, modified_at, locked, fullname, meta_json FROM entity_meta WHERE base_url = ? AND scope = ? AND entity_type = ? ORDER BY modified_at DESC, id DESC",
      ).all(this.baseUrl, this.scope, type) as Row[]
    ).map((r) => {
      const [
        userid,
        canwrite_base,
        canwrite,
        category_title,
        status_title,
        tags_decoded,
        date,
        is_bookable,
        book_max_minutes,
      ] = JSON.parse(r.meta_json as string) as [
        ElabEntity["userid"],
        ElabEntity["canwrite_base"],
        ElabEntity["canwrite"],
        ElabEntity["category_title"],
        ElabEntity["status_title"],
        ElabEntity["tags_decoded"],
        ElabEntity["date"],
        ElabEntity["is_bookable"],
        ElabEntity["book_max_minutes"],
      ];
      return {
        entityType: type,
        id: r.id as number,
        title: r.title as string,
        date: date ?? null,
        modifiedAt: r.modified_at as string,
        locked: r.locked as 0 | 1,
        fullname: r.fullname as string,
        userid,
        canwrite_base,
        canwrite,
        categoryTitle: category_title,
        statusTitle: status_title,
        tags: (tags_decoded ?? []).map((t) => t.tag),
        bookable: type === "items" && is_bookable === 1 ? { maxMinutes: book_max_minutes ?? 0 } : null,
      };
    });
    this.listCache.set(type, rows);
    return rows;
  }

  bookableItems(): number[] {
    return (
      this.sql(
        "SELECT id FROM entity_meta WHERE base_url = ? AND scope = ? AND entity_type = 'items' AND is_bookable = 1 ORDER BY id",
      ).all(this.baseUrl, this.scope) as { id: number }[]
    ).map((r) => r.id);
  }

  /** The bookings last read for a span of time. */
  bookings(span: string): { at: string; bookings: Booking[] } | null {
    const r = this.sql("SELECT json FROM bookings WHERE base_url = ? AND scope = ? AND span = ?").get(
      this.baseUrl,
      this.scope,
      span,
    ) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as { at: string; bookings: Booking[] }) : null;
  }

  putBookings(span: string, read: { at: string; bookings: Booking[] }) {
    this.sql("INSERT OR REPLACE INTO bookings (base_url, scope, span, json) VALUES (?, ?, ?, ?)").run(
      this.baseUrl,
      this.scope,
      span,
      JSON.stringify(read),
    );
    this.sql(
      "DELETE FROM bookings WHERE rowid NOT IN (SELECT rowid FROM bookings ORDER BY rowid DESC LIMIT ?)", // a replaced row is a new one
    ).run(BOOKINGS_KEPT);
  }

  /** Map of indexed local note paths to their last-indexed file signature. */
  localSigs(): Map<string, string | null> {
    return new Map(
      (
        this.sql("SELECT ref, sig FROM search_doc WHERE base_url = '' AND scope = '' AND kind = 'local'").all() as {
          ref: string;
          sig: string | null;
        }[]
      ).map((r) => [r.ref, r.sig]),
    );
  }

  putLocal(path: string, title: string, text: string, sig: string | null = null) {
    this.tx(() => {
      this.deleteSearchDoc("", "", "local", path);
      const res = this.sql(
        "INSERT INTO search (base_url, scope, kind, ref, title, text) VALUES ('', '', 'local', ?, ?, ?)",
      ).run(path, title, text);
      this.sql(
        "INSERT OR REPLACE INTO search_doc (base_url, scope, kind, ref, docid, sig) VALUES ('', '', 'local', ?, ?, ?)",
      ).run(path, Number(res.lastInsertRowid), sig);
    });
  }

  dropLocal(path: string) {
    this.tx(() => this.deleteSearchDoc("", "", "local", path));
  }

  search(q: string) {
    const needle = q.trim();
    if (Array.from(needle).length < 3) {
      // trigram needs 3+ Unicode characters; short queries fall back to an escaped LIKE scan of the same table
      const escaped = needle.replace(/[\\%_]/g, "\\$&");
      return this.sql(
        `SELECT kind, ref, title, substr(text, 1, 120) AS snippet FROM search WHERE (kind = 'local' OR (base_url = ? AND scope = ?)) AND (title LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\') ORDER BY ${ID_FIRST} LIMIT ${MAX_HITS}`,
      ).all(this.baseUrl, this.scope, `%${escaped}%`, `%${escaped}%`, needle) as Row[];
    }
    const phrase = `"${needle.replace(/"/g, '""')}"`;
    return this.sql(
      `SELECT kind, ref, title, snippet(search, 5, '[', ']', '…', 12) AS snippet FROM search WHERE search MATCH ? AND (kind = 'local' OR (base_url = ? AND scope = ?)) ORDER BY ${ID_FIRST}, rank LIMIT ${MAX_HITS}`,
    ).all(phrase, this.baseUrl, this.scope, needle) as Row[];
  }
}
