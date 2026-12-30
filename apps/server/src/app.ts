/** Composition root: stores, workspace, eLabFTW client, Outbox, and the RPC method table. */
import { EventEmitter } from "node:events";
import { extname, isAbsolute, join, posix, sep } from "node:path";
import { existsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  compile,
  decodeAttr,
  excerpt,
  htmlToMarkdown,
  IMAGE_RE,
  isResearch,
  paperId,
  parseFrontmatter,
  readMeta,
  relPath,
  relRef,
  RESEARCH,
  researchFolders,
  setMeta,
  splitFrontmatter,
  type CompileResult,
} from "@elabox/notemd";
import {
  allowedRemotely,
  extraFields,
  fingerprint as keyFingerprint,
  initState as initKernel,
  isAssetRead,
  limiter,
  MAX_CARDS,
  MAX_PAPERS,
  MAX_CHUNK,
  MAX_FILE,
  newIdentity,
  rawPublic,
  SOCKET_METHODS,
  wallHere,
  wallMinute,
  type Approval,
  type AssetBytes,
  type AssetRef,
  type AttachmentPlanRow,
  type Booking,
  type Bytes,
  type Card,
  type CardRef,
  type CompanionApp,
  type CompanionStatus,
  type DeviceAccess,
  type DraftStep,
  type ElabCatalogEntry,
  type ElabEntity,
  type ElabRevision,
  type ElabStep,
  type EntityType,
  type FieldDiff,
  type FilePeek,
  type NoteMeta,
  type NoteStatus,
  type NoteSummary,
  type OpenedNote,
  type Perms,
  type PinResult,
  type PublishFields,
  type PublishReview,
  type PublishStatus,
  type RemoteView,
  type RpcMethod,
  type RpcMethods,
  type SaveResult,
  type ServerEvent,
  type StepGoal,
  type StepView,
  type UiHere,
  type UiReportParams,
  type UploadResult,
  type VersionKind,
} from "@elabox/protocol";
import { detectCompanions, launchCompanion, mcpAttachCommand } from "./companions.ts";
import { configFile, readUserConfig, writeUserConfig } from "./config.ts";
import { assertEntityType, assertId, ElabClient, HttpError, LostResponse } from "./elab.ts";
import { FigureWatch, FRESH_RE, freshFolders } from "./figures.ts";
import { step } from "./kernel.ts";
import { createDirect, nodeAccess } from "./direct.ts";
import { office } from "./office.ts";
import { officePages } from "./officePages.ts";
import { attachmentExt, OfflineFiles } from "./offline.ts";
import { Outbox } from "./outbox.ts";
import { paperLookup } from "./paper.ts";
import { MAX_PEEK, peekFile } from "./peek.ts";
import { createRelay } from "./relay.ts";
import { createSessions } from "./sessions.ts";
import { installSkills, listSkills } from "./skills.ts";
import { IndexStore, StateStore, type Account, type BindingRow, type LocalSlotSnap, type PinFileRow } from "./store.ts";
import { tailscaleCli, type Ends, type TailscaleRunner } from "./tailscale.ts";
import type { Net } from "./transport.ts";
import {
  canWrite,
  claimLock,
  entityLinks,
  entityTags,
  fingerprint,
  levelOf,
  parsePerms,
  permsOf,
  sha256,
  snapshot,
  visibilityPerms,
} from "./util.ts";
import { checkRoots, DATA_DIR, Disconnected, TooLarge, Workspace } from "./workspace.ts";

export interface AppConfig extends Net {
  notesDir: string;
  researchRoot?: string | null;
  /** Where `config.set` writes (default: this user's own `config.json`). */
  configFile?: string;
  baseUrl: string;
  apiKey: string;
  /** The built SPA the relay serves to remote devices (default: `apps/web/dist`, the same from `src/` and from any bundle). */
  webDir?: string;
  /** The relay Worker that `relay.deploy` uploads (default: the one built in this repository). */
  relayWorkerPath?: string;
  /** How Tailscale is asked (default: its CLI on this computer). */
  tailscale?: TailscaleRunner;
  /** The addresses of a direct connection (default: what its socket says). */
  ends?: (s: Socket) => Ends;
}

const SOCKET = new Set<string>(SOCKET_METHODS);
const VIEW_TTL_MS = 5 * 60_000;
/** An upload whose next chunk does not come is dropped. */
const PUT_TTL_MS = 10 * 60_000;
const ROOT_CHECK_MS = 5_000;

const DEFAULT_WEB_DIR = fileURLToPath(new URL("../../web/dist", import.meta.url));
const PACKAGED_RELAY_WORKER = fileURLToPath(new URL("../../relay/worker.js", import.meta.url));
const RELAY_WORKER = existsSync(PACKAGED_RELAY_WORKER)
  ? PACKAGED_RELAY_WORKER
  : fileURLToPath(new URL("../../../packages/relay-worker/dist/worker.js", import.meta.url));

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

type Handlers = { [M in RpcMethod]: (p: RpcMethods[M]["params"]) => Promise<RpcMethods[M]["result"]> };

interface PinnedReviewAsset {
  bytes: Uint8Array;
  realName: string;
}
interface PendingReview {
  bindingId: number;
  entityType: EntityType;
  baseFp: string | null;
  approval: Omit<Approval, "approvalId">;
  blobs: Map<string, Uint8Array>;
  slotAssets: Map<number, PinnedReviewAsset>;
  source: string;
  blockers: string[];
  /** What the reviewer saw, re-checked at Approve: the note file and its draft Steps. */
  path: string;
  sourceSha256: string;
  localSteps: string;
}

const LINK_RE = /^(items|experiments)\/\d+$/;

/** Uploads `remote.pin` saves without being asked for them by id. */
/** Entries asked for at once, and the most that are read of one kind. */
const LIST_PAGE = 100;
const MAX_LISTED = 50_000;
const AUTO_PIN_MAX_BYTES = 20 * 1024 * 1024;
/** The largest image a card shows. */
const CARD_IMAGE_MAX = 2 * 1024 * 1024;
const FRESH_MAX = 20;
const MAX_PIN_BYTES = 512 * 1024 * 1024;
const TEXT_PREVIEW_MAX = 64 * 1024;
/** How long an upload stays in memory after the last part read of it: a PDF is read as its pages are. */
const READING_IDLE_MS = 60_000;
const OFFLINE_ATTACHMENT = "offline: attachment is not saved locally (pin the entry while online first)";

/** Valid UTF-8 text without NUL bytes, else `null`. */
function utf8(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Methods about an existing note, named by `path`. */
const ON_NOTE = new Set<RpcMethod>([
  "notes.open",
  "notes.save",
  "notes.setMeta",
  "notes.duplicate",
  "notes.delete",
  "notes.pull",
  "publish.review",
  "publish.status",
  "publish.resolve",
  "ui.openReview",
  "steps.list",
  "steps.addLocal",
  "steps.removeLocal",
  "steps.set",
  "attachments.list",
  "comments.list",
  "comments.add",
  "remote.pinNoteLinks",
  "files.fresh",
  "history.list",
  "history.get",
  "history.seal",
]);
const ENTRY_OR_NOTE = new Set<RpcMethod>(["comments.list", "comments.add"]);
const CAS = new Set<RpcMethod>(["notes.save", "notes.setMeta", "notes.delete", "notes.pull"]);

/** The key every other device knows this host by, made once. */
export async function hostIdentity(state: StateStore) {
  if (!state.relay()) {
    const id = await newIdentity(true);
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", id.privateKey));
    state.createRelayIdentity(pkcs8, await rawPublic(id.publicKey));
  }
  const row = state.relay()!;
  return {
    privateKey: await crypto.subtle.importKey("pkcs8", new Uint8Array(row.hostPrivate), { name: "Ed25519" }, false, [
      "sign",
    ]),
    publicKey: new Uint8Array(row.hostPublic) as Bytes,
  };
}

export async function createApp(cfg: AppConfig) {
  const ws = new Workspace(cfg.notesDir, cfg.researchRoot);
  const dataDir = join(cfg.notesDir, DATA_DIR);
  const userConfig = cfg.configFile ?? configFile();
  const releaseOwner = claimLock(join(dataDir, "owner.lock"), cfg.notesDir);
  const events = new EventEmitter();
  let broadcast = (_e: ServerEvent) => {};
  /** Local subscribers (SSE) and every authorized remote device session. */
  const emit = (e: ServerEvent) => {
    events.emit("event", e);
    broadcast(e);
  };
  /** Whether eLabFTW answered the last request; a change refreshes every view. */
  let online = false;
  const setOnline = (v: boolean) => {
    if (online === v) return;
    online = v;
    emit({ type: "remote.changed" });
  };
  let booted = false;
  let verified = false;
  let verifying: Promise<void> | null = null;
  const client = new ElabClient(
    cfg.baseUrl,
    cfg.apiKey,
    async (url, init) => {
      try {
        const res = await cfg.transport(url, init);
        setOnline(true);
        return res;
      } catch (e) {
        setOnline(false);
        throw e;
      }
    },
    () => (booted && !verified ? ensureVerified() : Promise.resolve()),
  );
  const keyHash = sha256(cfg.apiKey);
  let initState: StateStore | undefined;
  let initIndex: IndexStore | undefined;
  let me: Account;
  try {
    initState = new StateStore(dataDir);
    try {
      me = await client.me();
      verified = true;
    } catch (e) {
      // only an unreachable server may boot from the last verified identity; a 401/403 must never
      const cached = e instanceof LostResponse ? initState.account(cfg.baseUrl, keyHash) : null;
      if (!cached) throw e;
      me = cached;
    }
    if (verified) initState.putAccount(cfg.baseUrl, keyHash, me);
    initIndex = new IndexStore(dataDir, cfg.baseUrl, `${me.userid}@${me.team}`);
  } catch (e) {
    initState?.close();
    initIndex?.close();
    releaseOwner();
    throw e;
  }
  const state = initState;
  const index = initIndex;
  const scope = `${me.userid}@${me.team}`;
  const offline = new OfflineFiles(dataDir, cfg.baseUrl, scope);
  const mayAskPapers = () => readUserConfig(userConfig).paperLookup;
  // asked before every request, so that one still in the queue does not leave either
  const paper = paperLookup(async (url, init) => {
    if (!mayAskPapers()) throw new Error("paper lookup is off");
    return cfg.transport(url, init);
  }, index);
  booted = true;

  /** Before any live request after an offline boot: confirm `users/me` still resolves to this `scope`. */
  function ensureVerified(): Promise<void> {
    if (verified) return Promise.resolve();
    verifying ??= (async () => {
      const live = await client.me();
      const s = `${live.userid}@${live.team}`;
      if (s !== scope)
        throw new Error(
          `refusing cross-account access: the API key now belongs to ${s}, not ${scope} — restart elabox`,
        );
      state.putAccount(cfg.baseUrl, keyHash, live);
      me = live;
      verified = true;
    })().finally(() => {
      verifying = null;
    });
    return verifying;
  }
  const host = await hostIdentity(state);
  const changed = () => emit({ type: "relay.changed" });
  const webDir = cfg.webDir ?? DEFAULT_WEB_DIR;
  let checkNodeAccess = (id: string) => nodeAccess(state, id);
  const sessions = createSessions({
    state,
    host,
    call: (m, p, access, sid) => remoteCall(m, p, access, sid),
    ended: (sid) => dropPuts(sid),
    changed,
    nodeAccess: (id) => checkNodeAccess(id),
    canReadAsset: (p) =>
      shownInNote(p).then(
        () => true,
        () => false,
      ),
  });
  const relay = await createRelay({
    state,
    host,
    sessions,
    net: cfg,
    webDir,
    workerScript: cfg.relayWorkerPath ?? RELAY_WORKER,
    changed,
  });
  const direct = createDirect({
    state,
    sessions,
    hostFp: await keyFingerprint(host.publicKey),
    webDir,
    run: cfg.tailscale ?? tailscaleCli(),
    ends: cfg.ends,
    changed,
  });
  checkNodeAccess = direct.nodeAccess;
  broadcast = (e) => void sessions.broadcast(e).catch(() => {});
  const outbox = new Outbox(state, index, client, cfg.baseUrl, scope, (b) => {
    emit({ type: "publish.changed", path: b.notePath });
  });
  const reviews = new Map<string, PendingReview>();
  const reviewAssets = new Map<string, Map<number, PinnedReviewAsset>>();
  const catalogs = new Map<EntityType, { categories: ElabCatalogEntry[]; statuses: ElabCatalogEntry[] }>();
  const views = new Map<
    string,
    { seenAt: number; focusedAt: number; seq: number; closed: boolean; report: UiReportParams }
  >();
  let uiClients = 0;
  let cachedApps: CompanionApp[] | null = null;
  let nextStepReq = 0;
  let closed = false;
  const figures = new FigureWatch(
    (p) => ws.abs(p),
    (path) => closed || emit({ type: "file.changed", path }),
    (note) => closed || emit({ type: "files.fresh", note }),
  );
  let watching = false;
  /** `note` is in use: the research files it shows are watched. */
  const useFigures = (note: string, slots: { relPath: string }[]) => {
    if (watching)
      figures.use(
        note,
        slots.map((s) => s.relPath).filter((p) => isResearch(p)),
      );
  };

  const pruneViews = (now: number) => {
    for (const [id, v] of views) if (now - v.seenAt > VIEW_TTL_MS) views.delete(id);
  };
  const liveViews = (now: number) => {
    pruneViews(now);
    return [...views.values()].filter((v) => !v.closed);
  };
  const pickPrimaryView = (now: number) => {
    const live = liveViews(now);
    if (live.length === 0) return { best: null, live };
    live.sort(
      (a, b) =>
        Number(b.report.focused) - Number(a.report.focused) ||
        Number(b.report.visible) - Number(a.report.visible) ||
        b.focusedAt - a.focusedAt ||
        b.seenAt - a.seenAt,
    );
    return { best: live[0]!, live };
  };
  const companionStatus = (): CompanionStatus => ({
    apps: (cachedApps ??= detectCompanions(cfg.notesDir)),
    mcpCommand: mcpAttachCommand(cfg.notesDir),
    skills: listSkills(),
  });

  /** Bindings are keyed by the canonical note path, so `./note.md` and `sub/../note.md` address `note.md`. */
  const binding = (path: string) => state.binding(cfg.baseUrl, scope, visiblePath(path));

  /**
   * The binding a note has or, through its frontmatter `id`, claims. Read-only: a claim nobody recorded yet is
   * answered with an unsaved row (`id: 0`), so listing and opening notes never binds one.
   */
  function lookup(path: string, meta: NoteMeta): BindingRow | null {
    const own = binding(path);
    if (meta.id === undefined || (own && (own.entityId !== null || own.kernel.job))) return own;
    const entityType = meta.entity ?? "experiments";
    return (
      state.bindingByEntity(cfg.baseUrl, scope, entityType, meta.id) ?? {
        id: 0,
        notePath: path,
        baseUrl: cfg.baseUrl,
        scope,
        entityType,
        entityId: meta.id,
        kernel: { ...initKernel(), entityId: meta.id },
        baseSource: null,
        baseRemote: null,
      }
    );
  }
  /** The note's saved frontmatter (`{}` before the file exists). */
  const metaOf = (path: string): Promise<NoteMeta> =>
    noteInfo(visiblePath(path)).then(
      (n) => n.meta,
      () => ({}),
    );
  const lookupNote = async (path: string) => lookup(path, await metaOf(path));

  /**
   * The recorded binding of a note, for a change or a review. A draft is what its frontmatter `entity` says, when it
   * says so. A frontmatter `id` binds the note to that entry:
   * the row of a moved file follows it, and an entry without one gets a row with no base, which the review
   * reports as changed upstream instead of creating a second entry.
   */
  async function bindNote(raw: string, meta?: NoteMeta): Promise<BindingRow> {
    const path = visiblePath(raw);
    const m = meta ?? (await metaOf(path));
    const own = binding(path);
    const type = m.entity ?? own?.entityType ?? "experiments";
    if (m.id === undefined) {
      if (!own) return state.createBinding(path, cfg.baseUrl, scope, type);
      if (own.entityType === type || own.entityId !== null || own.kernel.job) return own;
      state.retypeBinding(own.id, type);
      return state.bindingById(own.id);
    }
    if (own && own.entityId !== null) {
      if (own.entityId === m.id && own.entityType === type) return own;
      throw new Error(`${path} belongs to ${own.entityType}/${own.entityId}, but its frontmatter says ${type}/${m.id}`);
    }
    const other = state.bindingByEntity(cfg.baseUrl, scope, type, m.id);
    if (other && (await ws.exists(other.notePath)))
      throw new Error(`${type}/${m.id} already belongs to ${other.notePath} — remove \`id\` to publish a new entry`);
    return state.tx(() => {
      if (blankBinding(path)) state.dropBinding(own!.id);
      if (!other) return state.createBinding(path, cfg.baseUrl, scope, type, m.id);
      state.moveBinding(other.id, path);
      return state.bindingById(other.id);
    });
  }

  /**
   * After a save: record the entry an `id` names, or what kind of draft it is. A claim that cannot hold is the next
   * review's message, not a failed save.
   */
  const recordClaim = async (path: string, meta: NoteMeta) => {
    if (meta.id !== undefined || meta.entity !== undefined) await bindNote(path, meta).catch(() => {});
  };

  /** The unused binding at `path`, if any. Throws when a removed/moved note left publish state there. */
  function blankBinding(path: string): BindingRow | null {
    const b = binding(path);
    if (b && (b.entityId !== null || b.kernel.job !== null || state.localSteps(b.id).length > 0)) {
      throw new Error(
        `${path} still carries the publish state of a removed note (${b.entityType}/${b.entityId ?? "unpublished"}) — restore that note or choose another path`,
      );
    }
    return b;
  }

  /**
   * A new note must never inherit the publish state a removed/moved note left at `path` (it would
   * overwrite that entity). Throws on such state; returns the binder to run once the file exists.
   */
  function newNoteBinding(path: string, entityType: EntityType): () => void {
    blankBinding(path); // fail fast, before any download
    // re-checked when installing: state may have landed at `path` while the caller awaited the network
    return () =>
      state.tx(() => {
        const b = blankBinding(path);
        if (!b) state.createBinding(path, cfg.baseUrl, scope, entityType);
        else if (b.entityType !== entityType) state.retypeBinding(b.id, entityType);
      });
  }

  /** `<stem>.md`, or the first of `<stem>-2.md`, `<stem>-3.md`… that no file or earlier note occupies. */
  async function freePath(stem: string): Promise<string> {
    for (let n = 1; ; n++) {
      const path = `${stem}${n === 1 ? "" : `-${n}`}.md`;
      if (!(await ws.exists(path)) && !binding(path)) return path;
    }
  }
  const today = () => new Date().toLocaleDateString("sv-SE"); // local `YYYY-MM-DD`
  /** File name for a note made from an entry: `<date>_<title>`. */
  const entryStem = (date: string, title: string) => {
    const name = title
      .replace(/[\\/:*?"<>|#%\s]+/g, "_")
      .replace(/^[._]+|[._]+$/g, "")
      .slice(0, 60);
    return name ? `${date}_${name}` : date;
  };

  /** A canonical `.md` note path. */
  const notePath = (path: string) => {
    const p = visiblePath(path);
    if (!p.endsWith(".md")) throw new Error("note path must end with .md");
    return p;
  };

  const titleOf = (path: string, text: string, meta = readMeta(text)) =>
    meta.title ?? /^#\s+(.+)$/m.exec(splitFrontmatter(text).body)?.[1]?.trim() ?? posix.basename(path, ".md");

  const noteDirOf = (path: string) => (posix.dirname(path) === "." ? "" : posix.dirname(path));

  type CompiledSlots = CompileResult["slots"];
  const compiledNotes = new Map<string, { text: string; compiled: CompileResult }>();
  const compiledOf = (path: string, text: string): CompileResult => {
    const hit = compiledNotes.get(path);
    if (hit?.text === text) return hit.compiled;
    const compiled = compile(splitFrontmatter(text).body, noteDirOf(path), readMeta(text).attachments);
    compiledNotes.set(path, { text, compiled });
    return compiled;
  };
  const slotsOf = (path: string, text: string): CompiledSlots => compiledOf(path, text).slots;
  /** The entries a note links to, in its frontmatter or its text. */
  const refsOf = (path: string, text: string, meta: NoteMeta) => [
    ...new Set([...(meta.links ?? []).filter((l) => LINK_RE.test(l)), ...compiledOf(path, text).refs]),
  ];
  // lstat-validated content caches: an unchanged file is neither re-read nor re-hashed.
  // Never authorization or CAS — `open` and `remoteCall` read note bytes fresh from disk.
  const fileHash = ws.memo((bytes) => ({ sha256: sha256(bytes), size: bytes.length }));
  interface NoteInfo {
    text: string;
    title: string;
    meta: NoteMeta;
    modifiedAt: string;
    readonly slots: CompiledSlots;
  }
  const noteInfo = ws.memo((bytes, path, mtime): NoteInfo => {
    const text = bytes.toString("utf8");
    const meta = readMeta(text);
    return {
      text,
      title: titleOf(path, text, meta),
      meta,
      modifiedAt: mtime.toISOString(),
      get slots() {
        return slotsOf(path, text);
      },
    };
  });

  async function slotsMatchBase(b: BindingRow, slots: NoteInfo["slots"]): Promise<boolean> {
    const baseSlots = b.baseRemote?.localSlots;
    if (!baseSlots) return true;
    if (slots.length !== baseSlots.length) return false;
    for (let i = 0; i < slots.length; i++) {
      const cur = slots[i]!;
      const prev = baseSlots[i]!;
      if (cur.relPath !== prev.relPath) return false;
      if (ws.unavailable(cur.relPath)) continue; // an unmounted drive is not an edit
      const h = await fileHash(cur.relPath).catch(() => null);
      if (!h || h.sha256 !== prev.sha256) return false;
    }
    return true;
  }

  async function status(b: BindingRow, n: NoteInfo): Promise<NoteStatus> {
    const j = b.kernel.job;
    if (j) return j.phase === "running" ? "publishing" : j.phase;
    if (b.entityId === null) return "unpublished";
    if (b.baseSource !== n.text || state.localSteps(b.id).length > 0) return "modified";
    return (await slotsMatchBase(b, n.slots)) ? "published" : "modified";
  }

  const summary = async (path: string, n: NoteInfo): Promise<NoteSummary> => {
    const b = lookup(path, n.meta);
    return {
      path,
      title: n.title,
      status: b ? await status(b, n) : "unpublished",
      entityType: b?.entityType ?? n.meta.entity ?? "experiments",
      entityId: b?.entityId ?? null,
      modifiedAt: n.modifiedAt,
      meta: n.meta,
      folders: researchFolders(n.slots),
      refs: refsOf(path, n.text, n.meta),
    };
  };

  async function assets(slots: NoteInfo["slots"]) {
    const out: OpenedNote["assets"] = [];
    for (const s of slots) {
      const h = await fileHash(s.relPath).catch(() => null);
      if (h) out.push({ relPath: s.relPath, ...h });
    }
    return out;
  }

  /** The key of a note's history. Unlike a binding it says nothing about eLabFTW, so that reading a note may make one. */
  const historyOf = (path: string, text: string) => {
    const b = lookup(path, readMeta(text));
    const entity = b && b.entityId !== null ? `${cfg.baseUrl}/${b.entityType}/${b.entityId}` : null;
    return state.noteKey(path, entity, (p) => !existsSync(join(cfg.notesDir, p)), text);
  };
  const keepVersion = (path: string, kind: Exclude<VersionKind, "elabftw">, text: string) =>
    state.keepVersion(historyOf(path, text), kind, text);
  /**
   * The note fresh from disk. A text its history does not end with was written by another program. Read under the save
   * lock: a save is recorded before the next reader looks.
   */
  const readNote = (path: string) =>
    ws.withLock(path, async () => {
      const note = await ws.read(path);
      if (!closed) keepVersion(path, "external", note.text);
      return note;
    });

  async function open(raw: string): Promise<OpenedNote> {
    const path = notePath(raw);
    const { text, sha256: sha } = await readNote(path); // the caller's compare-and-swap base
    const meta = readMeta(text);
    const info = await noteInfo(path);
    const n: NoteInfo = { ...info, text, meta, title: titleOf(path, text, meta), slots: slotsOf(path, text) };
    index.putLocal(path, n.title, text);
    useFigures(path, n.slots);
    return {
      path,
      text,
      sha256: sha,
      meta,
      summary: await summary(path, n),
      assets: await assets(n.slots),
    };
  }

  async function catalog(rawType: EntityType) {
    const t = assertEntityType(rawType);
    let c = catalogs.get(t);
    if (!c) {
      const [cat, st] =
        t === "experiments"
          ? ["experiments_categories", "experiments_status"]
          : ["resources_categories", "items_status"];
      const get = async (sub: string) =>
        ((await client.request("GET", `teams/${me.team}/${sub}`)).json as ElabCatalogEntry[]).map(
          ({ id, title, color }) => ({ id, title, color }),
        );
      c = { categories: await get(cat), statuses: await get(st) };
      catalogs.set(t, c);
    }
    return c;
  }

  async function liveEntity(t: EntityType, id: number): Promise<ElabEntity> {
    const e = await client.entity(t, id);
    index.putEntity(t, e);
    return e;
  }
  const live = async (b: BindingRow) => (b.entityId === null ? null : liveEntity(b.entityType, b.entityId));

  /** The entry a call names directly or through a note; `null` while that note is unpublished. */
  async function entryOf(
    p: { path?: string } | { entityType: EntityType; id: number },
  ): Promise<{ t: EntityType; id: number } | null> {
    if ("entityType" in p) return { t: assertEntityType(p.entityType), id: assertId(p.id) };
    const clean = visiblePath(p.path!);
    if (!(await ws.notes()).includes(clean)) throw new Error(`no such note: ${p.path}`);
    const b = await lookupNote(clean);
    return b && b.entityId !== null ? { t: b.entityType, id: b.entityId } : null;
  }

  /** `approvalId`: the approval to report on instead of the newest; `null` in the answer when it never arrived. */
  function publishStatus(b: BindingRow | null, approvalId?: string): PublishStatus {
    if (!b) return { phase: "idle", pending: [], inflight: null, entityId: null, localChanged: false, approval: null };
    const j = b.kernel.job;
    const a = approvalId === undefined ? state.latestApproval(b.id) : state.approvalByKey(approvalId);
    const halted = j !== null && j.approval.approvalId === a?.id && j.phase !== "running";
    const opName = (o: unknown) => (typeof o === "string" ? o : Object.keys(o as object)[0]!);
    return {
      phase: j?.phase ?? "idle",
      pending: j?.pending.map(opName) ?? [],
      inflight: j?.inflight ? opName(j.inflight) : null,
      entityId: b.entityId,
      localChanged: b.kernel.localChanged,
      approval: a && { id: a.key, outcome: a.outcome ?? (halted ? "failed" : null) },
    };
  }
  /** Refuses a decision about another job than the one on the note now. */
  const sameJob = (approvalId: string | null) => (b: BindingRow) => {
    const id = b.kernel.job?.approval.approvalId;
    if ((id === undefined ? null : state.approvalById(id).key) !== approvalId)
      throw new Error("the publish job on this note has changed — check it again");
  };

  /** Rewrite `app/download.php?f=…` URLs of a stored/remote body to the server's authenticated proxy. */
  function proxiedHtml(
    t: EntityType,
    entityId: number,
    html: string | null,
    uploads: { id: number; long_name: string }[],
  ): string | null {
    if (html === null) return null;
    return html.replace(/(src|href)="(?:[^"]*\/)?app\/download\.php\?([^"]*)"/g, (all, attr: string, q: string) => {
      const f = new URLSearchParams(q.replace(/&amp;/g, "&")).get("f");
      const u = uploads.find((x) => x.long_name === f);
      return u ? `${attr}="/remote-upload/${t}/${entityId}/${u.id}"` : all;
    });
  }

  const renderedHtml = (e: { content_type: number; body: string | null; body_html?: string | null }): string | null =>
    e.content_type === 1 ? e.body : (e.body_html ?? e.body);

  function proxied(t: EntityType, e: ElabEntity): string {
    return proxiedHtml(t, e.id, renderedHtml(e) ?? "", e.uploads ?? []) ?? "";
  }

  /** The entity's live Steps (embedded in a detail GET on 6.0.9; fetched when absent). */
  const remoteSteps = async (t: EntityType, e: ElabEntity): Promise<ElabStep[]> =>
    Array.isArray(e.steps) ? e.steps : ((await client.request("GET", `${t}/${e.id}/steps`)).json as ElabStep[]);

  /** eLabFTW 6.0.9 stores a POSTed Step body with line breaks as spaces, trimmed, `Untitled` if empty. */
  const stepBody = (body: string) => body.replace(/\r\n|\r|\n/g, " ").trim() || "Untitled";

  async function loadRemoteSteps(b: BindingRow): Promise<ElabStep[]> {
    if (b.entityId === null) return [];
    const t = b.entityType;
    const id = b.entityId;
    return client.request("GET", `${t}/${id}/steps`).then(
      (r) => {
        const list = r.json as ElabStep[];
        index.putSteps(t, id, list);
        return list;
      },
      (e) => {
        if (!(e instanceof LostResponse)) throw e; // an HTTP denial (401/403/404) must surface
        return index.steps(t, id) ?? state.pin(cfg.baseUrl, scope, t, id)?.entity.steps ?? [];
      },
    );
  }

  function viewSteps(b: BindingRow, remote: ElabStep[]): StepView[] {
    const locals = state.localSteps(b.id);
    if (b.entityId === null) {
      return locals.map((s) => ({
        id: null,
        localIndex: s.ordinal,
        body: s.body,
        finished: s.finished,
        pending: false,
        phase: "local",
      }));
    }
    const localByRemote = new Map(locals.filter((l) => l.remoteStepId !== null).map((l) => [l.remoteStepId!, l]));
    const synced: StepView[] = remote.map((s) => {
      const ov = localByRemote.get(s.id);
      if (ov) {
        return {
          id: null,
          localIndex: ov.ordinal,
          body: ov.body,
          finished: ov.finished,
          pending: false,
          phase: "local",
        };
      }
      const rawK = b.kernel.steps.find((x) => x.stepId === s.id);
      const k = rawK && (rawK.body === s.body || rawK.phase === "needsReconciliation") ? rawK : undefined;
      const pending = !!k && ["checking", "toggling", "verifying"].includes(k.phase);
      return {
        id: s.id,
        localIndex: null,
        body: s.body,
        finished: pending ? k!.desired : s.finished === 1,
        pending,
        phase: k?.phase ?? "remote",
      };
    });
    const unlinked: StepView[] = locals
      .filter((l) => l.remoteStepId === null || !remote.some((r) => r.id === l.remoteStepId))
      .map((s) => ({
        id: null,
        localIndex: s.ordinal,
        body: s.body,
        finished: s.finished,
        pending: false,
        phase: "local",
      }));
    const creating: StepView[] = b.kernel.stepCreates
      .filter((c) => c.phase !== "confirmed")
      .map((c) => ({
        id: null,
        localIndex: null,
        body: c.body,
        finished: false,
        pending: c.phase === "checking" || c.phase === "creating",
        phase: c.phase,
      }));
    return [...synced, ...unlinked, ...creating];
  }

  async function steps(path: string): Promise<StepView[]> {
    const b = await lookupNote(path);
    return b ? viewSteps(b, await loadRemoteSteps(b)) : [];
  }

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

  /** A user-visible path in the notes folder: normalized, and never a hidden segment. */
  function visiblePath(path: string): string {
    const p = posix.normalize(path.split(sep).join("/")).replace(/\/+$/, ""); // POSIX keeps a literal `\` in names
    if (p === "" || p.startsWith("/") || isResearch(p) || p.split("/").some((seg) => seg.startsWith(".")))
      throw new Error(`hidden or outside path: ${path}`);
    return p;
  }
  /** `visiblePath`, or `research:` and such a path under the research root. */
  const filePath = (path: string) =>
    isResearch(path) ? RESEARCH + visiblePath(path.slice(RESEARCH.length)) : visiblePath(path);

  /** Upload into the notes folder. Never overwrites: another file of that name gives it a `-2`, `-3`… suffix. */
  async function upload(dir: string, name: string, bytes: Uint8Array): Promise<UploadResult> {
    const target = dir.trim() === "" || dir === "." ? "" : visiblePath(dir);
    const clean = posix.basename(name.replace(/\\/g, "/")).replace(/^\.+/, "");
    const { path } = await allocateExclusiveAsset(target, clean, Date.now(), bytes);
    emit({ type: "file.changed", path });
    return { ok: true, path, name: posix.basename(path), size: bytes.length };
  }

  const MAX_OWNER_PUTS = 4;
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
      const held = localOnly ? heldUpload(entityType, id, uploadId) : null;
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
      const a = reviewAssets.get(p.reviewId)?.get(p.slotId);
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
    const sources = index.hasFreshDetail(t, id) ? [cached] : [cached, state.pin(cfg.baseUrl, scope, t, id)?.entity];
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
    const held = size <= MAX_PEEK ? heldUpload(p.entityType, p.id, p.uploadId)?.bytes : null;
    return peekFile(
      name,
      size,
      held ? async (offset, length) => Buffer.from(held.subarray(offset, offset + length)) : null,
    );
  }

  /** A successful save is searchable at once (the file watcher may lag or not run). */
  function saved(path: string, text: string, r: SaveResult): SaveResult {
    if (!r.ok) return r;
    keepVersion(path, "local", text);
    index.putLocal(path, titleOf(path, text), text);
    useFigures(path, slotsOf(path, text));
    emit({ type: "notes.changed", path });
    return r;
  }

  async function download(t: EntityType, id: number, u: { id: number; hash: string }): Promise<Uint8Array> {
    const bytes = await client.binary(t, id, u.id);
    if (sha256(bytes) !== u.hash) throw new Error(`upload #${u.id} of ${t}/${id} does not match its SHA-256`);
    return bytes;
  }

  const pinFile = (t: EntityType, id: number, uploadId: number) =>
    state.pinFiles(cfg.baseUrl, scope, t, id).find((f) => f.uploadId === uploadId);

  interface LocalUpload {
    bytes: Uint8Array;
    realName: string;
    sha256: string;
    path: string;
    pinned: boolean;
  }

  /** An upload from `pins/` or `cache/`, if it is there. */
  function heldUpload(t: EntityType, id: number, uploadId: number): LocalUpload | null {
    const pf = pinFile(t, id, uploadId);
    const pinned = pf && offline.read("pins", t, id, uploadId, pf.ext, pf.sha256);
    if (pf && pinned) return { ...pinned, realName: pf.realName, sha256: pf.sha256, pinned: true };
    const known = index.upload(t, id, uploadId);
    const cached = known && offline.read("cache", t, id, uploadId, attachmentExt(known.real_name), known.hash);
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
    const held = heldUpload(t, id, uploadId);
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
    const prev = new Map(state.pinFiles(cfg.baseUrl, scope, t, id).map((f) => [f.uploadId, f]));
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
    state.putPin(cfg.baseUrl, scope, t, e, pinnedAt, files);
    for (const old of prev.keys()) if (!files.some((f) => f.uploadId === old)) offline.remove("pins", t, id, old);
    return { pinned: true, pinnedAt, savedUploadIds: files.map((f) => f.uploadId), skippedUploads };
  }

  /** Keep a viewed entry's attachments for offline reading. Best effort: a failed download is fetched when asked for. */
  async function cacheUploads(t: EntityType, e: ElabEntity) {
    let added = false;
    for (const u of e.uploads ?? []) {
      if (closed) return;
      if (u.filesize > AUTO_PIN_MAX_BYTES || heldUpload(t, e.id, u.id)) continue;
      await uploadFile(t, e.id, u.id, true).then(
        () => (added = true),
        () => {},
      );
    }
    if (added && !closed) emit({ type: "remote.changed", entityType: t, id: e.id });
  }

  const progress = (steps: { body: string; finished: boolean | 0 | 1 }[]): Card["steps"] =>
    steps.length
      ? {
          done: steps.filter((s) => s.finished).length,
          total: steps.length,
          next: steps.find((s) => !s.finished)?.body ?? null,
        }
      : null;
  const bodyHtml = (e: ElabEntity) => renderedHtml(e) ?? "";
  const facts = (e: ElabEntity | null) => extraFields(e?.metadata).slice(0, 6);

  /** A local note on a card. Nothing is asked of eLabFTW. */
  async function noteCard(path: string): Promise<Card> {
    const n = await noteInfo(path);
    const { template, slots } = compiledOf(path, n.text);
    let image: AssetRef | null = null;
    for (const [, slot] of template.matchAll(/<img [^>]*?src="elabox-slot:(\d+)"/g)) {
      const { relPath } = slots[Number(slot) - 1]!;
      if (
        !IMAGE_RE.test(relPath) ||
        !(await ws.size(relPath).then(
          (s) => s <= CARD_IMAGE_MAX,
          () => false,
        ))
      )
        continue;
      image = { path: relPath };
      break;
    }
    const b = lookup(path, n.meta);
    const known = b !== null && b.entityId !== null;
    return {
      excerpt: excerpt(template),
      image,
      steps: progress(b ? viewSteps(b, known ? (index.steps(b.entityType, b.entityId!) ?? []) : []) : []),
      facts: facts(known ? index.entity(b.entityType, b.entityId!) : null),
    };
  }

  const detail = limiter(4);
  /** Office files are unpacked one at a time: each may take many times its size in memory. */
  const oneOffice = limiter(1);
  const pages = officePages();
  /** An entry on a card, from the index. Its detail is only fetched for an image the listing does not name. */
  async function entryCard(t: EntityType, id: number): Promise<Card | null> {
    let e = index.entity(t, id);
    if (!e) return null;
    const shown = (x: ElabEntity) => {
      const names = [...bodyHtml(x).matchAll(/<img\b[^>]*>/gi)].flatMap((m) => [...uploadRefs(m[0])]);
      return names.map((f) => x.uploads?.find((u) => u.long_name === f));
    };
    if (online && shown(e).includes(undefined) && !index.hasFreshDetail(t, id)) {
      try {
        e = await detail(() => liveEntity(t, id));
      } catch (err) {
        if (!(err instanceof LostResponse)) return null;
      }
    }
    const image = shown(e).find((u) => u && IMAGE_RE.test(u.real_name) && u.filesize <= CARD_IMAGE_MAX);
    return {
      excerpt: excerpt(bodyHtml(e)),
      image: image ? { entityType: t, id, uploadId: image.id } : null,
      steps: progress(index.steps(t, id) ?? []),
      facts: facts(e),
    };
  }

  type Staged = { longName: string; realName: string; id: number; sha: string; bytes: Uint8Array }[];
  const uploadRefs = (html: string) =>
    new Set(
      [...html.matchAll(/app\/download\.php\?([^"'\s>]*)/g)].map((m) =>
        new URLSearchParams(decodeAttr(m[1]!)).get("f"),
      ),
    );
  /** The entry's uploads (or only those `html` shows) in memory, before the visible workspace is touched. */
  async function stageUploads(t: EntityType, e: ElabEntity, html: string, all = false): Promise<Staged> {
    const used = uploadRefs(html);
    const out: Staged = [];
    for (const u of e.uploads ?? [])
      if (all || used.has(u.long_name))
        out.push({
          longName: u.long_name,
          realName: u.real_name,
          id: u.id,
          sha: u.hash,
          bytes: await download(t, e.id, u),
        });
    return out;
  }

  /** An entry's body in which the uploads that came from this machine name their local files again. */
  interface Kept {
    html: string;
    /** The `f=` of a rewritten URL → the reference to write in the note. */
    refs: Map<string, string>;
    /** Local file → SHA-256 of the upload it stands for. */
    base: Map<string, string>;
  }
  const asIs = (e: ElabEntity): Kept => ({ html: renderedHtml(e) ?? "", refs: new Map(), base: new Map() });

  /**
   * Which uploads in the entry's body are files the note at `path` already refers to: the ones last published from
   * it (even if redrawn since) or now holding the same bytes. When several files have the same bytes, the n-th
   * appearance in the entry is the n-th in the note; if their numbers differ, nobody can tell, and it is downloaded.
   */
  async function keepLocal(path: string, b: BindingRow, e: ElabEntity, text: string): Promise<Kept> {
    const kept = asIs(e);
    const published = new Map((b.baseRemote?.localSlots ?? []).map((s) => [s.relPath, s.sha256]));
    const shaOf = new Map((e.uploads ?? []).map((u) => [u.long_name, u.hash]));
    const remote = new Set(shaOf.values());
    const files = new Map<string, string[]>();
    for (const file of new Set([...published.keys(), ...slotsOf(path, text).map((s) => s.relPath)])) {
      const now = (await fileHash(file).catch(() => null))?.sha256;
      if (now === undefined && !ws.unavailable(file)) continue;
      const pub = published.get(file);
      const sha = pub !== undefined && remote.has(pub) ? pub : now !== undefined && remote.has(now) ? now : undefined;
      if (sha) files.set(sha, [...(files.get(sha) ?? []), file]);
    }
    const order = (source: string) => {
      const { template, slots } = compile(splitFrontmatter(source).body, noteDirOf(path));
      return [...template.matchAll(/elabox-slot:(\d+)/g)].map((m) => slots[Number(m[1]) - 1]!.relPath);
    };
    const local = order(b.baseSource ?? text);
    const DOWNLOAD = /app\/download\.php\?([^"'\s>]*)/g;
    const shaAt = (query: string) => shaOf.get(new URLSearchParams(decodeAttr(query)).get("f") ?? "");
    const shown = [...kept.html.matchAll(DOWNLOAD)].map((m) => shaAt(m[1]!));
    const queues = new Map<string, string[]>();
    for (const [sha, same] of files) {
      const n = shown.filter((s) => s === sha).length;
      const mine = same.length === 1 ? Array<string>(n).fill(same[0]!) : local.filter((f) => same.includes(f));
      if (mine.length === n) queues.set(sha, mine);
    }
    kept.html = kept.html.replace(DOWNLOAD, (url, query: string) => {
      const sha = shaAt(query);
      const file = sha === undefined ? undefined : queues.get(sha)?.shift();
      if (file === undefined) return url;
      const f = `local${kept.refs.size}`;
      kept.refs.set(f, relRef(noteDirOf(path), file));
      kept.base.set(file, sha!);
      return `app/download.php?f=${f}`;
    });
    return kept;
  }

  /**
   * Write an entry as the note at `path`: staged uploads land in `<stem>.assets/`, the body becomes Markdown, and
   * `install` writes the text. A failure removes what was added.
   */
  async function importEntry<T>(
    path: string,
    { html, refs }: Kept,
    staged: Staged,
    install: (body: string, unshown: string[]) => Promise<T>,
  ): Promise<T> {
    const dir = noteDirOf(path);
    const created: { path: string; sha: string }[] = [];
    try {
      const files = new Map(refs);
      const unshown: string[] = [];
      for (const u of staged) {
        const assetDir = posix.join(dir, `${posix.basename(path, ".md")}.assets`);
        const file = await allocateExclusiveAsset(assetDir, u.realName, u.id, u.bytes);
        if (file.created) created.push({ path: file.path, sha: u.sha });
        files.set(u.longName, relRef(dir, file.path));
        if (!uploadRefs(html).has(u.longName)) unshown.push(relPath(dir, file.path));
      }
      return await install(htmlToMarkdown(html, { files }), unshown);
    } catch (err) {
      for (const a of created.reverse()) await ws.removeIfHash(a.path, a.sha).catch(() => {});
      throw err;
    }
  }

  /** The files a note refers to, as the 3-way base records them: one redrawn since counts as what was published. */
  const localSlots = (path: string, text: string, base: Kept["base"]): Promise<LocalSlotSnap[]> =>
    Promise.all(
      slotsOf(path, text).map(async ({ relPath, realName }) => ({
        relPath,
        realName,
        sha256: base.get(relPath) ?? (await fileHash(relPath).catch(() => null))?.sha256 ?? "",
      })),
    );

  /** What the frontmatter of a note bound to `e` says about it (`""` clears a key). */
  const entryMeta = (t: EntityType, e: ElabEntity): NoteMeta => ({
    id: e.id,
    ...(t === "items" && { entity: t }),
    title: e.title,
    date: e.date,
    category: e.category_title ?? "",
    status: e.status_title ?? "",
    tags: entityTags(e),
    links: entityLinks(e),
    read: levelOf(e.canread_base),
    write: levelOf(e.canwrite_base),
  });

  /** Create the note file exclusively, then record its binding; without the binding the file goes too. */
  async function installNote(path: string, text: string, bind: () => void) {
    await ws.create(path, text);
    try {
      bind();
      state.forgetNote(path); // of a note that had this name before
      keepVersion(path, "local", text);
    } catch (e) {
      await ws.removeIfHash(path, sha256(text)).catch(() => {});
      throw e;
    }
    emit({ type: "notes.changed", path });
  }

  /** Everybody's bookings of the resources that can be booked, between two times. */
  async function bookings(from: string, to: string): Promise<Booking[]> {
    const rows = await client.events(index.bookableItems(), from, to);
    return rows
      .map((e) => ({
        id: e.id,
        itemId: e.items_id,
        itemTitle: e.item_title,
        title: e.title_only,
        start: wallMinute(e.start),
        end: wallMinute(e.end),
        userid: e.userid,
        fullname: e.fullname,
        experiment: e.experiment ? { id: e.experiment, title: e.experiment_title ?? "" } : null,
      }))
      .filter((b) => b.start < to && b.end > from) // eLabFTW also lists what only touches the span
      .sort((a, b) => a.start.localeCompare(b.start) || a.id - b.id);
  }
  const bookedTime = (from: string, to: string) => {
    const time = { start: wallMinute(from), end: wallMinute(to) };
    if (time.end <= time.start) throw new Error("a booking must end after it starts");
    return time;
  };
  /** Send a change of a booking once. When the answer is lost, what eLabFTW has now says whether it arrived. */
  async function changeBooking(send: () => Promise<unknown>, arrived: () => Promise<boolean>): Promise<{ ok: true }> {
    await ensureVerified();
    try {
      await send();
    } catch (e) {
      if (e instanceof HttpError) throw new Error(e.reason, { cause: e });
      if (!(e instanceof LostResponse)) throw e;
      if (!(await arrived().catch(() => false)))
        throw new Error("eLabFTW から応答がなく、反映を確かめられません。一覧を見てからやり直してください", {
          cause: e,
        });
    } finally {
      emit({ type: "remote.changed" });
    }
    return { ok: true };
  }

  /** Approvals being committed, by the caller's id: the same one sent twice waits for the first. */
  const approving = new Map<string, Promise<PublishStatus>>();
  async function approve(reviewId: string, approvalId: string): Promise<PublishStatus> {
    const r = reviews.get(reviewId);
    if (!r) throw new Error("review expired — open the review again");
    if (r.blockers.length) throw new Error(`cannot publish: ${r.blockers.join("; ")}`);
    await ensureVerified();
    reviews.delete(reviewId);
    // Binding queue first, note save lock second (matching `notes.pull`), with Step snapshot checked inside the approval transaction.
    await outbox.approve(
      r.bindingId,
      (cur) => {
        if (cur.entityType !== r.entityType) throw new Error("review is stale — entity type changed");
        if ((cur.baseRemote?.fp ?? null) !== r.baseFp) {
          throw new Error("review is stale — base changed since review opened");
        }
        const currentLocals = state.localSteps(cur.id);
        if (JSON.stringify(currentLocals) !== r.localSteps) {
          throw new Error("Note or attachments changed after review — please re-review");
        }
        for (const st of r.approval.steps) {
          const hit = currentLocals.find((l) => l.ordinal === st.ordinal);
          if (!hit || hit.remoteStepId !== null || hit.body !== st.body) {
            throw new Error("review is stale — draft step was already published or changed");
          }
        }
        for (const g of r.approval.stepGoals) {
          const hit = currentLocals.find((l) => l.ordinal === g.ordinal);
          if (!hit || hit.remoteStepId !== g.stepId) {
            throw new Error("review is stale — step state was already synced");
          }
        }
        for (const [h, bytes] of r.blobs) state.putBlob(h, bytes);
        keepVersion(r.path, "published", r.source);
        return state.addApproval(r.bindingId, r.approval, r.source, approvalId);
      },
      (commit) =>
        ws.withLock(r.path, async () => {
          const curSha = await ws.read(r.path).then(
            (n) => n.sha256,
            () => "",
          );
          if (curSha !== r.sourceSha256) {
            throw new Error("Note or attachments changed after review — please re-review");
          }
          for (const s of r.approval.slots) {
            const ok = await ws.readBytes(s.relPath).then(
              (b) => sha256(b) === s.sha256,
              () => false,
            );
            if (!ok) throw new Error("Note or attachments changed after review — please re-review");
          }
          return commit();
        }),
    );
    return publishStatus(state.bindingById(r.bindingId), approvalId);
  }

  const handlers: Handlers = {
    ...relay.handlers,
    ...direct.handlers,
    "companion.status": async () => companionStatus(),
    "companion.open": async ({ id, dir }) => {
      // the bare research root is refused: it can hold millions of files
      const abs = dir === "" ? cfg.notesDir : ws.abs(filePath(dir));
      if (!statSync(abs).isDirectory()) throw new Error(`not a folder: ${dir}`);
      await launchCompanion(id, abs);
      return { ok: true };
    },
    "config.get": async () => ({ ...readUserConfig(userConfig), path: userConfig }),
    "config.set": async (p) => {
      const next = { ...readUserConfig(userConfig) };
      for (const k of ["notesDir", "researchRoot"] as const) {
        const v = p[k];
        if (v === undefined) continue;
        if (v !== null && !isAbsolute(v)) throw new Error(`${k} must be an absolute path`);
        if (v !== null && k === "researchRoot" && !statSync(v, { throwIfNoEntry: false })?.isDirectory())
          throw new Error(`no such folder: ${v}`);
        next[k] = v;
      }
      if (p.paperLookup !== undefined && typeof p.paperLookup !== "boolean")
        throw new Error("paperLookup must be a boolean");
      const papersChange = p.paperLookup !== undefined && p.paperLookup !== next.paperLookup;
      next.paperLookup = p.paperLookup ?? next.paperLookup;
      if (next.notesDir !== null) checkRoots(next.notesDir, next.researchRoot);
      if (p.researchRoot !== undefined) {
        ws.researchRoot = p.researchRoot;
        figures.reset();
        emit({ type: "file.changed", path: RESEARCH });
      }
      const written = writeUserConfig(userConfig, next);
      if (papersChange) {
        emit({ type: "resync" });
        emit({ type: "remote.changed" }); // devices hear no `resync` of the host
      }
      return { ...written, path: userConfig };
    },
    "companion.installSkill": async ({ replace }) => {
      const { written, skipped } = installSkills({ replace: replace === true });
      return { written, skipped, status: companionStatus() };
    },
    "ui.report": async (p) => {
      if (!p || typeof p.viewId !== "string" || !p.viewId) throw new Error("viewId is required");
      const now = Date.now();
      pruneViews(now);
      const prev = views.get(p.viewId);
      const seq = typeof p.seq === "number" && Number.isFinite(p.seq) ? p.seq : (prev?.seq ?? 0) + 1;
      if (prev && typeof p.seq === "number" && seq <= prev.seq) return { ok: true };
      views.set(p.viewId, {
        seenAt: now,
        focusedAt: p.focused && !p.closed ? now : (prev?.focusedAt ?? 0),
        seq,
        closed: p.closed === true,
        report: p,
      });
      return { ok: true };
    },
    "ui.here": async (): Promise<UiHere> => {
      const { best, live } = pickPrimaryView(Date.now());
      const researchRoot = ws.researchRoot;
      if (!best)
        return {
          available: false,
          focused: false,
          observedAt: null,
          note: null,
          remote: null,
          folders: [],
          researchRoot,
        };
      const note = best.report.note ? { ...best.report.note } : null;
      if (note) {
        for (const other of live) {
          if (other === best || other.report.note?.path !== note.path) continue;
          if (other.report.note.dirty || other.report.note.status === "conflict") note.dirty = true;
          if (other.report.note.status === "conflict") note.status = "conflict";
        }
      }
      return {
        available: true,
        focused: best.report.focused,
        observedAt: new Date(best.seenAt).toISOString(),
        note,
        remote: best.report.remote,
        folders: note
          ? await noteInfo(note.path).then(
              (n) => researchFolders(n.slots),
              () => [],
            )
          : [],
        researchRoot,
      };
    },
    "ui.openReview": async ({ path: raw }) => {
      const clean = visiblePath(raw);
      if (!(await ws.notes()).includes(clean)) throw new Error(`no such note: ${raw}`);
      const review = await handlers["publish.review"]({ path: clean });
      const { best } = pickPrimaryView(Date.now());
      emit({ type: "ui.openReview", path: clean, ...(best && { viewId: best.report.viewId }) });
      return { review, openedInGui: uiClients > 0 };
    },
    "asset.get": async ({ offset = 0, length = MAX_CHUNK, version, localOnly, ...p }): Promise<AssetBytes> => {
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
    "asset.office": async ({ page, version, ...p }) => {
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
    "asset.peek": (p) => peek(p),
    "asset.put": async (p) => putChunk("local", p),
    "session.info": async () => ({
      baseUrl: cfg.baseUrl,
      notesDir: cfg.notesDir,
      research: ws.researchState,
      user: me.fullname,
      userid: me.userid,
      team: me.team,
      online,
      utcOffset: -new Date().getTimezoneOffset(),
    }),
    "notes.list": async () => Promise.all((await ws.notes()).map(async (p) => summary(p, await noteInfo(p)))),
    "notes.open": async ({ path }) => open(path),
    "notes.save": async ({ path: raw, text, openSha256 }) => {
      const path = notePath(raw);
      const r = saved(path, text, await ws.save(path, text, openSha256));
      if (r.ok) await recordClaim(path, readMeta(text));
      return r;
    },
    "notes.checkout": async ({ entityType, id, path: raw }) => {
      const t = assertEntityType(entityType);
      const bound = state.bindingByEntity(cfg.baseUrl, scope, t, assertId(id));
      for (const p of bound ? [bound.notePath, ...(await ws.notes())] : await ws.notes()) {
        const n = await noteInfo(p).catch(() => null);
        const b = n && lookup(p, n.meta);
        if (b && b.entityId === id && b.entityType === t) return open(p);
      }
      if (bound?.kernel.job) throw new Error(`the last Publish of ${t}/${id} is still ${bound.kernel.job.phase}`);
      const e = await liveEntity(t, id);
      if (!canWrite(e, me)) throw new Error(`${t}/${id} is read-only for you — duplicate it instead`);
      const path = raw === undefined ? await freePath(entryStem(e.date ?? today(), e.title)) : notePath(raw);
      const kept = bound ? await keepLocal(path, bound, e, bound.baseSource ?? "") : asIs(e);
      const staged = await stageUploads(t, e, kept.html);
      if (await ws.exists(path)) throw new Error(`${path} already exists`);
      if (binding(path)?.id !== bound?.id) blankBinding(path);
      return importEntry(path, kept, staged, async (body) => {
        const text = `${setMeta("", entryMeta(t, e))}\n${body}`;
        const slots = await localSlots(path, text, kept.base);
        await installNote(path, text, () =>
          state.tx(() => {
            const at = binding(path);
            const own = state.bindingByEntity(cfg.baseUrl, scope, t, id);
            if (at && at.id !== own?.id && blankBinding(path)) state.dropBinding(at.id);
            if (own) state.moveBinding(own.id, path);
            const b = own ?? state.createBinding(path, cfg.baseUrl, scope, t, id);
            const [k] = step(b.kernel, { adopt: { entityId: id, fp: fingerprint(e) } });
            state.saveKernel(b.id, k, { source: text, remote: snapshot(e, slots) });
          }),
        );
        return open(path);
      });
    },
    "notes.pull": async ({ path: raw, openSha256 }) => {
      const path = notePath(raw);
      const note = await ws.read(path);
      if (note.sha256 !== openSha256) throw new Error(`${path} was changed meanwhile — look at it and try again`);
      const { raw: rawMeta, meta, error } = parseFrontmatter(note.text);
      if (error !== null) throw new Error(`frontmatter YAML is invalid: ${error}`);
      const b = await bindNote(path, meta);
      await outbox.adopt(b.id, async (e) => {
        const kept = await keepLocal(path, b, e, note.text);
        const staged = await stageUploads(b.entityType, e, kept.html);
        return importEntry(path, kept, staged, async (body) => {
          const known = entryMeta(b.entityType, e);
          if (Object.hasOwn(rawMeta, "permissions")) known.read = known.write = undefined;
          const text = `${splitFrontmatter(setMeta(note.text, known)).front}\n${body}`;
          const r = saved(path, text, await ws.save(path, text, note.sha256));
          if (!r.ok) throw new Error(`${path} changed while the entry was downloaded — try again`);
          return { source: text, localSlots: await localSlots(path, text, kept.base) };
        });
      });
      return open(path);
    },
    "notes.append": async ({ path: raw, text: appendText, openSha256 }) => {
      if (typeof raw !== "string") throw new Error("path must be a string");
      if (typeof appendText !== "string") throw new Error("text must be a string");
      if (typeof openSha256 !== "string") throw new Error("openSha256 must be a string");
      if (!/^[0-9a-f]{64}$/.test(openSha256)) throw new Error("openSha256 must be a 64-char hex sha256");
      const clean = visiblePath(raw);
      ws.abs(clean);
      if (!(await ws.notes()).includes(clean)) throw new Error(`not a visible .md note: ${raw}`);
      const { res, nextText } = await ws.append(clean, appendText, openSha256);
      const out = saved(clean, nextText, res);
      return out.ok ? { ok: true, path: clean, sha256: out.sha256 } : out;
    },
    "notes.create": async ({ path: raw, title, entityType }) => {
      // the title lives in the frontmatter only (the editor shows it as the page title, not as a body heading)
      const note = title ? `---\ntitle: ${JSON.stringify(title)}\n---\n\n` : "";
      for (;;) {
        const path = raw === undefined ? await freePath(today()) : notePath(raw);
        try {
          await installNote(path, note, newNoteBinding(path, entityType));
        } catch (e) {
          if (raw !== undefined || !(await ws.exists(path))) throw e;
          continue; // another new note took the generated name first
        }
        return open(path);
      }
    },
    "notes.setMeta": async ({ path: raw, meta, openSha256 }) => {
      const path = notePath(raw);
      const own = binding(path);
      if (meta.entity !== undefined && own?.entityType !== meta.entity && (own?.entityId || own?.kernel.job))
        throw new Error("only a draft can change between experiment and resource");
      const text = setMeta((await ws.read(path)).text, meta);
      const r = saved(path, text, await ws.save(path, text, openSha256));
      // `entity: experiments` is not written, being the default: the draft still has to become one
      if (r.ok) await recordClaim(path, { ...readMeta(text), ...(meta.entity && { entity: meta.entity }) });
      return r;
    },
    "notes.duplicate": async ({ path: raw, suffix = " のコピー" }) => {
      const from = notePath(raw);
      const { text } = await ws.read(from);
      const { raw: rawMeta, meta, error } = parseFrontmatter(text);
      if (error !== null) throw new Error(`frontmatter YAML is invalid: ${error}`);
      const { category, status, tags, links, attachments, read, write } = meta;
      const declared = Object.hasOwn(rawMeta, "permissions");
      const perms = declared ? parsePerms(rawMeta.permissions) : null;
      if (declared && !perms)
        throw new Error(
          "permissions must declare both canread and canwrite as { base: 10|20|30|40|50, teams?: [id], users?: [id], teamgroups?: [id] }",
        );
      const entity = lookup(from, meta)?.entityType ?? meta.entity ?? "experiments";
      const title = titleOf(from, text, meta);
      const front = setMeta("", {
        entity,
        title: `${title}${suffix}`,
        category,
        status,
        tags,
        links,
        attachments,
        // named teams and users stay behind, but a private note never becomes a team-wide one
        read: perms ? levelOf(perms.canread_base) : read,
        write: perms ? levelOf(perms.canwrite_base) : write,
      });
      // in the same folder: the text refers to its files relative to the note
      const path = await freePath(posix.join(noteDirOf(from), entryStem(today(), title)));
      await installNote(path, `${front}${splitFrontmatter(text).body}`, newNoteBinding(path, entity));
      return open(path);
    },
    "notes.delete": async ({ path: raw, openSha256 }) => {
      const path = notePath(raw);
      // under the save lock: an approval of this note either comes first and is seen here, or finds no file
      await ws.withLock(path, async (abs) => {
        const note = await ws.read(path);
        if (note.sha256 !== openSha256) throw new Error(`${path} was changed meanwhile — look at it and try again`);
        const { meta, error } = parseFrontmatter(note.text);
        if (error !== null) throw new Error(`frontmatter YAML is invalid: ${error}`);
        const b = lookup(path, meta);
        const all = state.bindingsAtPath(path);
        if (
          meta.id !== undefined ||
          (b && (b.entityId !== null || b.kernel.job)) ||
          all.some((x) => x.entityId !== null || x.kernel.job !== null)
        )
          throw new Error("only a draft that was never sent can be deleted");
        await rm(abs);
        state.forgetNote(path);
        if (!all.length) return;
        state.tx(() => {
          for (const x of all) {
            state.clearLocalSteps(x.id);
            state.dropBinding(x.id);
          }
        });
      });
      index.dropLocal(path);
      compiledNotes.delete(path);
      useFigures(path, []);
      emit({ type: "notes.changed", path });
      return { ok: true };
    },
    "history.list": async ({ path: raw }) => {
      const path = notePath(raw);
      const { text } = await readNote(path);
      const b = lookup(path, readMeta(text));
      const kept = state
        .versions(historyOf(path, text))
        .map(({ id, kind, at }) => ({ kind, id, at: wallHere(new Date(at)), by: null }));
      const revisions =
        b && b.entityId !== null && online
          ? await client.request("GET", `${b.entityType}/${b.entityId}/revisions`).then(
              (r) => r.json as ElabRevision[],
              () => [], // what is kept here is worth showing alone
            )
          : [];
      return [
        ...kept,
        ...revisions.map((v) => ({ kind: "elabftw" as const, id: v.id, at: v.created_at, by: v.fullname })),
      ].sort((x, y) => y.at.localeCompare(x.at));
    },
    "history.get": async ({ path: raw, kind, id }) => {
      const path = notePath(raw);
      const { text } = await readNote(path);
      assertId(id);
      if (kind !== "elabftw") return { text: state.versionText(historyOf(path, text), id) };
      const b = lookup(path, readMeta(text));
      if (!b || b.entityId === null) throw new Error("this note is not in eLabFTW");
      const v = (await client.request("GET", `${b.entityType}/${b.entityId}/revisions/${id}`)).json as ElabRevision;
      const body = renderedHtml({ body: null, ...v });
      const uploads = index.entity(b.entityType, b.entityId)?.uploads ?? [];
      return { html: proxiedHtml(b.entityType, b.entityId, body, uploads) ?? "" };
    },
    "history.seal": async ({ path: raw }) => {
      const path = notePath(raw);
      state.sealVersion(historyOf(path, (await readNote(path)).text));
      return { ok: true };
    },
    "files.list": async ({ dir, query }) =>
      ws.list(dir === "" || dir === RESEARCH ? dir : filePath(dir), typeof query === "string" ? query : ""),
    "files.fresh": async ({ path: raw, since }) => {
      const after = Date.parse(since);
      if (Number.isNaN(after)) throw new Error("since must be an ISO time");
      const files = (await noteInfo(notePath(raw))).slots.map((s) => s.relPath).filter((p) => isResearch(p));
      const have = new Set(files.map((p) => p.normalize("NFC")));
      const found = await Promise.all(freshFolders(files).map((d) => ws.newer(d, after, FRESH_RE).catch(() => [])));
      return found
        .flat()
        .filter((f) => !have.has(f.path.normalize("NFC")))
        .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
        .slice(0, FRESH_MAX);
    },
    // names what it is asked about itself: `checked` only knows a `path` of the call
    cards: async ({ of }) => {
      if (!Array.isArray(of) || of.length > MAX_CARDS)
        throw new Error(`of must list at most ${MAX_CARDS} notes or entries`);
      const notes = new Set(await ws.notes());
      const card = async (ref: CardRef): Promise<Card | null> => {
        if ("entityType" in ref) return entryCard(assertEntityType(ref.entityType), assertId(ref.id));
        const path = visiblePath(ref.path);
        return notes.has(path) ? noteCard(path) : null;
      };
      return Promise.all(of.map((ref) => card(ref).catch(() => null)));
    },
    papers: async ({ keys }) => {
      if (!Array.isArray(keys) || keys.length > MAX_PAPERS)
        throw new Error(`keys must list at most ${MAX_PAPERS} papers`);
      const refs = keys.map((k) => {
        const ref = typeof k === "string" ? paperId(k) : null;
        if (ref?.key !== k) throw new Error("not the key of a paper");
        return ref;
      });
      if (!mayAskPapers()) return { papers: Object.fromEntries(refs.map((r) => [r.key, null])) };
      return { papers: Object.fromEntries(await Promise.all(refs.map(async (r) => [r.key, await paper(r)]))) };
    },
    "files.ref": async ({ path }) => {
      if (typeof path !== "string" || !isAbsolute(path)) throw new Error("path must be absolute");
      if (!statSync(path).isFile()) throw new Error(`not a file: ${path}`);
      return { path: ws.logical(path) };
    },
    "files.mkdir": async ({ path }) => {
      const dir = visiblePath(path);
      await ws.ensureDir(dir);
      emit({ type: "notes.changed", path: dir });
      return { path: dir };
    },
    "remote.list": async ({ entityType }) => {
      const pinned = new Set(state.pinIds(cfg.baseUrl, scope, assertEntityType(entityType)));
      return index.list(entityType).map(({ canwrite_base, canwrite, ...r }) => ({
        ...r,
        locked: r.locked === 1,
        canWrite: canWrite({ ...r, canwrite_base, canwrite }, me),
        pinned: pinned.has(r.id),
      }));
    },
    "remote.refresh": async ({ entityType: rawType }) => {
      const entityType = assertEntityType(rawType);
      const known = index.ids(entityType);
      const listed = new Set<number>();
      for (let offset = 0; offset < MAX_LISTED; offset += LIST_PAGE) {
        const rows = await client.list(entityType, offset, LIST_PAGE);
        index.tx(() => rows.forEach((r) => index.putEntity(entityType, r))); // one commit per page, never across `await`
        rows.forEach((r) => listed.add(r.id));
        if (rows.length < LIST_PAGE) {
          // Verify candidates missing from the paged scan before pruning: an upstream delete mid-scan shifts offsets and can skip a live entry across a page boundary.
          const pinned = new Set(state.pinIds(cfg.baseUrl, scope, entityType));
          const candidates = known.filter((id) => !listed.has(id) && !pinned.has(id));
          const gone: number[] = [];
          for (const id of candidates) {
            try {
              const live = await client.entity(entityType, id);
              index.putEntity(entityType, live);
              listed.add(id);
            } catch (e) {
              if (e instanceof HttpError && (e.status === 404 || e.status === 403 || e.status === 410)) gone.push(id);
            }
          }
          index.dropEntities(entityType, gone);
          break;
        }
      }
      emit({ type: "remote.changed" });
      return { count: listed.size };
    },
    "remote.view": async ({ entityType, id, refresh }) => {
      const t = assertEntityType(entityType);
      const pin = state.pin(cfg.baseUrl, scope, t, id);
      const view = (entity: ElabEntity, source: RemoteView["source"]): RemoteView => ({
        entity,
        html: proxied(t, entity),
        source,
        pinnedAt: pin?.pinnedAt ?? null,
        savedUploadIds: state.pinFiles(cfg.baseUrl, scope, t, id).map((f) => f.uploadId),
      });
      const cached = !refresh ? index.entity(t, id) : null;
      if (online && cached && index.hasFreshDetail(t, id)) {
        const sameAsPin = Boolean(
          pin && isDeepStrictEqual({ ...cached, _detailFresh: undefined }, { ...pin.entity, _detailFresh: undefined }),
        );
        return view(cached, sameAsPin ? "pinned" : "cached");
      }
      try {
        const e = await liveEntity(t, id);
        void cacheUploads(t, e);
        return view(e, "live");
      } catch (err) {
        // only an unreachable server falls back to the local copy: an HTTP denial (401/403/404) must surface
        if (!refresh && err instanceof LostResponse) {
          if (pin) return view(pin.entity, "pinned");
          if (cached && (cached.body !== undefined || cached.body_html !== undefined)) return view(cached, "cached");
        }
        throw err;
      }
    },
    "remote.pin": async ({ entityType, id, uploadId }) => {
      const r = await pinEntity(entityType, id, uploadId);
      emit({ type: "remote.changed" });
      return r;
    },
    "remote.unpin": async ({ entityType, id }) => {
      const t = assertEntityType(entityType);
      state.deletePin(cfg.baseUrl, scope, t, assertId(id));
      offline.remove("pins", t, id);
      emit({ type: "remote.changed" });
      return { pinned: false };
    },
    "remote.pinNoteLinks": async ({ path: raw }) => {
      const path = notePath(raw);
      const { text } = await ws.read(path);
      const meta = readMeta(text);
      const b = lookup(path, meta);
      const refs = [...(b?.entityId != null ? [`${b.entityType}/${b.entityId}`] : []), ...refsOf(path, text, meta)];
      const targets = [...new Set(refs)].map((r) => {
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
    "remote.attachment": async ({ entityType, id, uploadId }) => {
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
    "remote.duplicate": async ({ entityType: rawType, id: rawId, path: raw }) => {
      const entityType = assertEntityType(rawType);
      const id = assertId(rawId);
      const given = raw === undefined ? null : notePath(raw);
      if (given && (await ws.exists(given))) throw new Error(`${given} already exists`);
      const e = await client.entity(entityType, id);
      const path = given ?? (await freePath(entryStem(today(), e.title)));
      const bind = newNoteBinding(path, entityType);
      const staged = await stageUploads(entityType, e, renderedHtml(e) ?? "", true);
      if (await ws.exists(path)) throw new Error(`${path} already exists`);
      // `installNote` creates the file exclusively: a note saved at `path` during the download is never touched
      return importEntry(path, asIs(e), staged, async (body, attachments) => {
        const front = setMeta("", { title: `${e.title} (copy)`, tags: entityTags(e), attachments });
        await installNote(path, `${front}\n${body}`, bind);
        return open(path);
      });
    },
    "bookings.list": async ({ from, to, live: requireLive, checkId }) => {
      const span = [wallMinute(from), wallMinute(to)] as const;
      try {
        const read = { at: wallHere(), bookings: await bookings(...span) };
        index.putBookings(span.join("/"), read);
        if (checkId === undefined) return read;
        const present = await client.request("GET", `event/${assertId(checkId, "checkId")}`).then(
          () => true,
          (e) => {
            if (e instanceof HttpError && e.status === 404) return false;
            throw e;
          },
        );
        return { ...read, present };
      } catch (e) {
        const kept =
          !requireLive && checkId === undefined && e instanceof LostResponse && index.bookings(span.join("/"));
        if (!kept) throw e;
        return kept;
      }
    },
    "bookings.create": async ({ itemId, title, start: from, end: to }) => {
      const id = assertId(itemId, "itemId");
      const name = String(title);
      const { start, end } = bookedTime(from, to);
      const had = await bookings(start, end).then(
        (l) => new Set(l.map((b) => b.id)),
        () => null,
      );
      return changeBooking(
        () => client.request("POST", `events/${id}`, { title: name, start, end }),
        async () =>
          had !== null &&
          (await bookings(start, end)).some(
            (b) =>
              !had.has(b.id) &&
              b.itemId === id &&
              b.userid === me.userid &&
              b.start === start &&
              b.end === end &&
              b.title === name,
          ),
      );
    },
    "bookings.update": async ({ id, ...p }) => {
      const event = `event/${assertId(id)}`;
      const change: Record<string, unknown> =
        p.target === "datetime"
          ? { ...bookedTime(p.start, p.end), ...(p.title !== undefined && { title: p.title }) }
          : p.target === "title"
            ? { title: p.title }
            : { id: p.entityId === null ? null : assertId(p.entityId, "entityId") };
      return changeBooking(
        () => client.request("PATCH", event, { target: p.target, ...change }),
        async () => {
          const now = (await client.request("GET", event)).json;
          const same = { ...now, start: wallMinute(now.start), end: wallMinute(now.end), id: now[p.target] };
          return Object.entries(change).every(([k, v]) => same[k] === v);
        },
      );
    },
    "bookings.delete": async ({ id }) => {
      const event = `event/${assertId(id)}`;
      return changeBooking(
        () => client.request("DELETE", event),
        () =>
          client.request("GET", event).then(
            () => false,
            (e) => e instanceof HttpError && e.status === 404,
          ),
      );
    },
    search: async ({ q }) =>
      index.search(q).map((r) => {
        const ref = r.ref as string;
        const [t, id] = ref.split("/");
        const remote = r.kind === "remote";
        return {
          kind: r.kind as "remote" | "local",
          ref,
          title: r.title as string,
          snippet: r.snippet as string,
          entityType: (remote ? t : "experiments") as EntityType,
          id: remote ? Number(id) : null,
        };
      }),
    catalog: async ({ entityType }) => catalog(entityType),
    "publish.review": async ({ path: raw }) => {
      const path = visiblePath(raw);
      const { text, sha256: sourceSha256 } = await ws.read(path);
      const { raw: rawMeta, meta, error: metaErr } = parseFrontmatter(text);
      const b = await bindNote(path, meta);
      const compiled = compiledOf(path, text);
      const remote = await live(b);
      const cat = await catalog(b.entityType);
      const blockers: string[] = [];
      if (metaErr !== null) blockers.push(`frontmatter YAML is invalid: ${metaErr}`);
      const pick = (list: ElabCatalogEntry[], name: string | undefined, what: string) => {
        if (name === undefined) return undefined;
        const hit = list.find((c) => c.title === name);
        if (!hit) blockers.push(`unknown ${what} "${name}"`);
        return hit?.id;
      };
      const title = titleOf(path, text, meta);
      const category = pick(cat.categories, meta.category, "category");
      const statusId = pick(cat.statuses, meta.status, "status");
      const fields: PublishFields = { title, category: category ?? null, status: statusId ?? null };
      const blobs = new Map<string, Uint8Array>();
      const slotAssets = new Map<number, PinnedReviewAsset>();
      const slots: Approval["slots"] = [];
      const attachments: AttachmentPlanRow[] = [];
      for (const s of compiled.slots) {
        const bytes = await ws.readBytes(s.relPath).catch((e: Error) => e);
        if (bytes instanceof Error) {
          if (bytes instanceof Disconnected) blockers.push(`disconnected attachment ${s.relPath}`);
          else if (bytes instanceof TooLarge) blockers.push(`too large attachment ${s.relPath}`);
          else blockers.push(`missing attachment ${s.relPath}`);
          attachments.push({ ...s, sha256: "", action: "missing", uploadId: null });
          continue;
        }
        const h = sha256(bytes);
        blobs.set(h, bytes);
        slotAssets.set(s.slotId, { bytes, realName: s.realName });
        slots.push({ ...s, sha256: h });
        const reuse = remote?.uploads?.find((u) => u.hash === h);
        attachments.push({ ...s, sha256: h, action: reuse ? "reuse" : "upload", uploadId: reuse?.id ?? null });
      }
      for (const [tok, n] of compiled.template.matchAll(/elabox-slot:(\d+)/g))
        if (!compiled.slots.some((s) => s.slotId === Number(n))) blockers.push(`template has unallocated ${tok}`);
      const remoteTags = remote ? entityTags(remote) : [];
      const remoteLinks = remote ? entityLinks(remote) : [];
      for (const l of meta.links ?? [])
        if (!LINK_RE.test(l)) blockers.push(`link "${l}" must look like items/12 or experiments/3`);
      const tagsToAdd = (meta.tags ?? []).filter((t) => !remoteTags.includes(t));
      const links = [...new Set([...(meta.links ?? []), ...compiled.refs])].filter(
        (l) => l !== `${b.entityType}/${b.entityId}`,
      );
      const linksToAdd = links.filter((l) => LINK_RE.test(l) && !remoteLinks.includes(l));
      const allLocalSteps = state.localSteps(b.id);
      const draftSteps: DraftStep[] = allLocalSteps
        .filter((s) => b.entityId === null || s.remoteStepId === null)
        .map(({ ordinal, body, finished }) => ({ ordinal, body, finished }));
      const stepGoals: StepGoal[] =
        b.entityId === null
          ? []
          : allLocalSteps
              .filter((s): s is typeof s & { remoteStepId: number } => s.remoteStepId !== null)
              .map((s) => ({ ordinal: s.ordinal, stepId: s.remoteStepId, body: s.body, finished: s.finished }));
      // a linked Step is only toggled when it is still the Step the reviewer sees (id AND body)
      const liveSteps = remote && stepGoals.length ? await remoteSteps(b.entityType, remote) : [];
      for (const g of stepGoals) {
        const st = liveSteps.find((x) => x.id === g.stepId);
        if (!st) blockers.push(`step "${g.body}" no longer exists remotely`);
        else if (st.body !== g.body) blockers.push(`step "${g.body}" was edited remotely to "${st.body}"`);
        // the job would halt at this goal after its earlier writes: refuse before any effect instead
        else if ((st.finished === 1) !== g.finished && st.deadline !== null && st.deadline !== "")
          blockers.push(`step "${g.body}" has a deadline that its finish toggle would clear — change it in eLabFTW`);
      }
      if (remote?.locked === 1)
        blockers.push("entity is locked (locked: 1) — eLabFTW would accept the write, elabox refuses it");
      if (b.kernel.job) blockers.push(`a publish job is already ${b.kernel.job.phase}`);
      const base = b.baseRemote;
      const remoteFp = remote ? fingerprint(remote) : null;
      const remoteChanged = !!(b.entityId !== null && (base === null || (remoteFp !== null && base.fp !== remoteFp)));
      if (remoteChanged) {
        blockers.push(
          "remote entry changed since last publish — inspect differences and adopt remote as base before publishing",
        );
      }
      // a present `permissions` key (even `null` or empty) must parse: only an absent one means team defaults
      const declared = Object.hasOwn(rawMeta, "permissions");
      const perms = declared ? parsePerms(rawMeta.permissions) : visibilityPerms(meta, remote);
      if (declared && !perms) {
        blockers.push(
          "permissions must declare both canread and canwrite as { base: 10|20|30|40|50, teams?: [id], users?: [id], teamgroups?: [id] }",
        );
      }
      const conflictish = (l: string | null, bs: string | null, r: string | null) =>
        remote !== null && base !== null && r !== bs && l !== bs && l !== r;
      const row = (field: string, l: string | null, bs: string | null, r: string | null): FieldDiff => ({
        field,
        local: l,
        base: bs,
        remote: r,
        conflict: conflictish(l, bs, r),
      });
      const catName = (id: number | null | undefined) =>
        id == null ? null : (cat.categories.find((c) => c.id === id)?.title ?? String(id));
      const stName = (id: number | null | undefined) =>
        id == null ? null : (cat.statuses.find((c) => c.id === id)?.title ?? String(id));
      const fieldRows: FieldDiff[] = [
        row("title", title, base?.title ?? null, remote?.title ?? null),
        row("category", meta.category ?? catName(remote?.category), catName(base?.category), catName(remote?.category)),
        row("status", meta.status ?? stName(remote?.status), stName(base?.status), stName(remote?.status)),
        row(
          "tags",
          [...new Set([...remoteTags, ...(meta.tags ?? [])])].sort().join(", "),
          base?.tags.join(", ") ?? null,
          remote ? remoteTags.join(", ") : null,
        ),
        row(
          "links",
          [...new Set([...remoteLinks, ...links])].sort().join(", "),
          base?.links.join(", ") ?? null,
          remote ? remoteLinks.join(", ") : null,
        ),
      ];
      if (perms) {
        const view = (p: Perms | null, k: "canread" | "canwrite") => p && `${p[`${k}_base`]} ${p[k]}`;
        const [bp, rp] = [base && permsOf(base), remote && permsOf(remote)];
        fieldRows.push(
          row("canread", view(perms, "canread"), view(bp, "canread"), view(rp, "canread")),
          row("canwrite", view(perms, "canwrite"), view(bp, "canwrite"), view(rp, "canwrite")),
        );
      }
      if (meta.date !== undefined) fieldRows.push(row("date", meta.date, base?.date ?? null, remote?.date ?? null));
      fieldRows.push({
        field: "remote changed since last publish",
        local: null,
        base: base?.fp ?? null,
        remote: remoteFp,
        conflict: remoteChanged,
      });
      const approval: PendingReview["approval"] = {
        template: compiled.template,
        slots,
        dest: b.entityId === null ? "createNew" : { existing: { entityId: b.entityId } },
        fields,
        tags: tagsToAdd,
        links: linksToAdd,
        steps: draftSteps,
        stepGoals,
        perms,
        remoteFp,
      };
      const localSteps = JSON.stringify(allLocalSteps);
      // Content-addressed: the same unchanged note reviews to the same id in any process (CLI `review` → `publish --approve`).
      const reviewId = sha256(
        JSON.stringify({
          baseUrl: cfg.baseUrl,
          scope,
          entityType: b.entityType,
          path,
          sourceSha256,
          bindingId: b.id,
          baseFp: base?.fp ?? null,
          localSteps,
          approval,
          blockers,
        }),
      );
      const preview = compiled.template.replace(
        /elabox-slot:(\d+)/g,
        (_t, n: string) => `/review-asset/${reviewId}/${n}`,
      );
      const effectivePerms = perms ?? (remote ? permsOf(remote) : null);
      const sharedPerms = effectivePerms
        ? [effectivePerms.canread, effectivePerms.canwrite].some((j) => {
            const o = JSON.parse(j) as { teams?: unknown[]; users?: unknown[]; teamgroups?: unknown[] };
            return Boolean(o.teams?.length || o.users?.length || o.teamgroups?.length);
          })
        : false;
      const review: PublishReview = {
        reviewId,
        path,
        sourceSha256,
        dest: { entityType: b.entityType, entityId: b.entityId },
        locked: remote?.locked === 1,
        fields: fieldRows,
        bodyHtml: {
          local: preview,
          base:
            base && b.entityId !== null
              ? proxiedHtml(b.entityType, b.entityId, renderedHtml(base), base.uploads ?? [])
              : base
                ? renderedHtml(base)
                : null,
          remote: remote ? proxiedHtml(b.entityType, remote.id, renderedHtml(remote), remote.uploads ?? []) : null,
        },
        attachments,
        csvNotice: compiled.csv.map(
          (p) =>
            `${p} is shown as a read-only local preview only; attach a PNG (or similar) for figures that must be part of the record.`,
        ),
        steps: [
          ...draftSteps.map(({ body, finished }) => ({ body, finished })),
          ...stepGoals.map(({ body, finished }) => ({ body, finished })),
        ],
        tagsToAdd,
        linksToAdd,
        blockers,
        remoteChanged,
        visibility: effectivePerms
          ? {
              read: effectivePerms.canread_base,
              write: effectivePerms.canwrite_base,
              ...(declared && { custom: true }),
              ...(sharedPerms && { shared: true }),
            }
          : declared
            ? { read: 0, write: 0, custom: true }
            : null,
      };
      reviews.delete(reviewId); // a re-review of unchanged inputs becomes the newest entry again
      reviewAssets.delete(reviewId);
      if (reviews.size >= 32) {
        const oldest = reviews.keys().next().value;
        if (oldest) reviews.delete(oldest);
      }
      if (reviewAssets.size >= 32) {
        const oldest = reviewAssets.keys().next().value;
        if (oldest) reviewAssets.delete(oldest);
      }
      reviewAssets.set(reviewId, slotAssets);
      reviews.set(reviewId, {
        bindingId: b.id,
        entityType: b.entityType,
        baseFp: base?.fp ?? null,
        source: text,
        blobs,
        slotAssets,
        blockers,
        path,
        sourceSha256,
        localSteps,
        approval,
      });
      return review;
    },
    "publish.approve": async ({ reviewId, approvalId }) => {
      if (typeof approvalId !== "string" || !/^[0-9a-f-]{36}$/.test(approvalId))
        throw new Error("approvalId must be a UUID");
      const running = approving.get(approvalId); // no await before `set`: two at once must not both miss it
      if (running) return running;
      const prior = state.approvalByKey(approvalId);
      if (prior) return publishStatus(state.bindingById(prior.bindingId), approvalId);
      const first = approve(reviewId, approvalId).finally(() => approving.delete(approvalId));
      approving.set(approvalId, first);
      return first;
    },
    "publish.status": async ({ path, approvalId }) => publishStatus(await lookupNote(path), approvalId),
    "publish.resolve": async ({ path, action, approvalId }) => {
      const b = binding(path) ?? (await bindNote(path));
      const check = sameJob(approvalId);
      if (action !== "cancel") await ensureVerified();
      if (action === "cancel") await outbox.dispatch(b.id, "cancel", check);
      else if (action === "retry") await outbox.dispatch(b.id, "retry", check);
      else if (action === "adoptRemote") await outbox.adopt(b.id, undefined, check);
      else throw new Error("unknown action");
      return publishStatus(state.bindingById(b.id));
    },
    "steps.list": async ({ path }) => steps(path),
    "steps.set": async ({ path: raw, id, localIndex, body, finished }) => {
      const path = visiblePath(raw);
      const b = binding(path) ?? (await bindNote(path));
      if (id !== null) {
        assertId(id, "step id");
        if (typeof body !== "string" || typeof finished !== "boolean")
          throw new Error("remote step toggle requires displayed body");
        await ensureVerified();
        await outbox.dispatch(b.id, { stepDesire: { stepId: id, body, finished } });
        return steps(path);
      }
      if (localIndex !== null) {
        if (typeof finished !== "boolean") throw new Error("finished must be a boolean");
        if (typeof localIndex !== "number" || !Number.isInteger(localIndex) || localIndex < 1)
          throw new Error("localIndex must be a positive integer");
        const before = state.localSteps(b.id).find((l) => l.ordinal === localIndex);
        const gen = state.stepGen(b.id, localIndex);
        const remote = await loadRemoteSteps(b);
        if (!before) throw new Error(`no local draft Step ${localIndex}`);
        const cur = state.localSteps(b.id).find((l) => l.ordinal === localIndex);
        if (!cur || state.stepGen(b.id, localIndex) !== gen || cur.remoteStepId !== before.remoteStepId)
          throw new Error("draft step changed or was published — refresh and try again");
        state.setLocalStep(b.id, localIndex, finished);
        emit({ type: "publish.changed", path });
        return viewSteps(state.bindingById(b.id), remote);
      }
      return steps(path);
    },
    "steps.addLocal": async ({ path: raw, body: rawBody, draft }) => {
      const path = visiblePath(raw);
      const b = binding(path) ?? (await bindNote(path));
      const body = stepBody(rawBody);
      if (b.entityId !== null && !draft) {
        await ensureVerified();
        nextStepReq = Math.max(nextStepReq, ...b.kernel.stepCreates.map((c) => c.reqId)) + 1;
        await outbox.dispatch(b.id, { stepAdd: { reqId: nextStepReq, body } });
        return steps(path);
      }
      const remote = await loadRemoteSteps(b);
      state.addLocalStep(b.id, body);
      emit({ type: "publish.changed", path });
      return viewSteps(state.bindingById(b.id), remote);
    },
    "steps.removeLocal": async ({ path: raw, localIndex, body }) => {
      if (typeof localIndex !== "number" || !Number.isInteger(localIndex) || localIndex < 1)
        throw new Error("localIndex must be a positive integer");
      const path = visiblePath(raw);
      const b = binding(path);
      const draft = b && state.localSteps(b.id).find((l) => l.ordinal === localIndex);
      if (!draft) throw new Error(`no local draft Step ${localIndex}`);
      if (body !== undefined && draft.body !== body)
        throw new Error("the Step was changed meanwhile — refresh and try again");
      if (draft.remoteStepId !== null || b.kernel.job) throw new Error("the Step is already being sent to eLabFTW");
      state.removeLocalStep(b.id, localIndex);
      emit({ type: "publish.changed", path });
      return steps(path);
    },
    "attachments.list": async ({ path: raw }) => {
      const path = visiblePath(raw);
      const local = await assets((await noteInfo(path)).slots);
      const b = await lookupNote(path);
      if (!b || b.entityId === null) return { local, remote: [] };
      const cached = index.entity(b.entityType, b.entityId);
      const fallback = () =>
        cached?.uploads ?? state.pin(cfg.baseUrl, scope, b.entityType, b.entityId!)?.entity.uploads ?? [];
      // any upstream failure falls back to the cache: local attachments must stay visible
      if (online && index.hasFreshDetail(b.entityType, b.entityId)) return { local, remote: fallback() };
      return { local, remote: await live(b).then((e) => e?.uploads ?? [], fallback) };
    },
    "comments.list": async (p) => {
      // comments never advance `modified_at`, so a "fresh" cache (e.g. written by Publish) can still miss them
      const at = await entryOf(p);
      if (!at) return [];
      return liveEntity(at.t, at.id).then(
        (e) => e.comments ?? [],
        (err) => {
          if (!(err instanceof LostResponse)) throw err; // an HTTP denial (401/403/404) must surface
          const cached = index.entity(at.t, at.id);
          const pin = state.pin(cfg.baseUrl, scope, at.t, at.id);
          if (!cached && !pin) throw err;
          return cached?.comments ?? pin?.entity.comments ?? [];
        },
      );
    },
    "comments.add": async ({ comment, ...p }) => {
      const text = typeof comment === "string" ? comment.trim() : "";
      if (!text) throw new Error("comment is empty");
      const at = await entryOf(p);
      if (!at) throw new Error("publish the note before commenting on it");
      await ensureVerified();
      await client.request("POST", `${at.t}/${at.id}/comments`, { comment: text });
      const e = await liveEntity(at.t, at.id);
      emit({ type: "remote.changed" });
      return e.comments ?? [];
    },
  };

  const existingNote = async (raw: unknown): Promise<string> => {
    if (typeof raw !== "string") throw new Error("path must be a string");
    const clean = visiblePath(raw);
    ws.abs(clean);
    if (!(await ws.notes()).includes(clean)) throw new Error(`no such note: ${raw}`);
    return clean;
  };
  /** The params of a caller outside the host's own window: its notes exist and its hashes and texts are ones. */
  async function checked(method: RpcMethod, raw: unknown): Promise<Record<string, unknown>> {
    const p = { ...(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) } as Record<string, unknown>;
    if (ON_NOTE.has(method) && !(ENTRY_OR_NOTE.has(method) && "entityType" in p)) p.path = await existingNote(p.path);
    if (method === "notes.save" && typeof p.text !== "string") throw new Error("text must be a string");
    if (method === "notes.setMeta" && (!p.meta || typeof p.meta !== "object" || Array.isArray(p.meta)))
      throw new Error("meta must be an object");
    if (
      method === "notes.duplicate" &&
      p.suffix !== undefined &&
      (typeof p.suffix !== "string" || p.suffix.length > 64)
    )
      throw new Error("suffix must be a short string");
    if (CAS.has(method) && (typeof p.openSha256 !== "string" || !/^[0-9a-f]{64}$/.test(p.openSha256)))
      throw new Error("openSha256 must be a 64-char hex sha256");
    return p;
  }
  const run = <M extends RpcMethod>(method: M, p: unknown) =>
    (handlers[method] as (arg: unknown) => Promise<RpcMethods[M]["result"]>)(p);

  /** What a device that may only read can see of the disk: files a note shows. */
  async function shownInNote(path: string) {
    const clean = filePath(path);
    const notes = await ws.notes();
    const likely = (p: string) => compiledNotes.get(p)?.compiled.slots.some((s) => s.relPath === clean);
    for (const note of [...notes.filter(likely), ...notes.filter((p) => !likely(p))]) {
      const bytes = await ws.readBytes(note).catch(() => null);
      if (bytes && slotsOf(note, bytes.toString("utf8")).some((s) => s.relPath === clean)) return;
    }
    throw new Error(`asset is not attached to a visible note: ${path}`);
  }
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
        if (err instanceof LostResponse && (has(state.pin(cfg.baseUrl, scope, entityType, id)?.entity) || has(cached)))
          return true;
        throw err;
      },
    );
    if (!belongs) throw new Error(`upload #${uploadId} does not belong to ${entityType}/${id}`);
  }

  /** A call from another device, whatever carried it: the one gate of `REMOTE_ACCESS`. No answer names a path of this machine. */
  async function remoteCall(method: RpcMethod, raw: unknown, access: DeviceAccess, sid: string): Promise<unknown> {
    if (!allowedRemotely(method, access))
      throw new Error(
        access === "read"
          ? `${String(method)}: this device may only read`
          : `${String(method)} is only available on the host itself`,
      );
    try {
      const p = await checked(method, raw);
      if (method === "asset.put") return await putChunk(sid, p as RpcMethods["asset.put"]["params"]);
      if (method === "session.info") return { ...(await handlers["session.info"]({})), notesDir: null };
      if (method === "search") {
        if (typeof p.q !== "string") throw new Error("invalid search query");
        const notes = new Set(await ws.notes());
        return (await handlers["search"]({ q: p.q.slice(0, 200) })).filter(
          (h) => h.kind === "remote" || notes.has(h.ref),
        );
      }
      if (isAssetRead(method)) {
        if ("path" in p) {
          if (typeof p.path !== "string") throw new Error("invalid asset path");
          if (access === "read") await shownInNote(p.path);
        } else if ("reviewId" in p) {
          if (access === "read") throw new Error(`${method}: this device may only read`);
          if (typeof p.reviewId !== "string") throw new Error("invalid reviewId");
          assertId(p.slotId, "slotId");
        } else {
          const entityType = assertEntityType(p.entityType);
          const id = assertId(p.id);
          const uploadId = assertId(p.uploadId, "uploadId");
          // what is only read from this computer is only looked up here, too
          if (method !== "asset.peek" && !(method === "asset.get" && p.localOnly === true))
            await belongsTo(entityType, id, uploadId);
        }
      }
      return await run(method, p);
    } catch (e) {
      const { code, path } = e as NodeJS.ErrnoException;
      if (path !== undefined || (typeof code === "string" && code.startsWith("E")))
        throw new Error(code === "ENOENT" ? "no such file" : `the file cannot be read (${code})`, { cause: e });
      throw e;
    }
  }

  // pins are durable: a deleted (disposable) index gets their entities and search rows back
  for (const p of state.pins(cfg.baseUrl, scope)) {
    const cur = index.entity(p.entityType, p.entity.id);
    if (!cur || cur.modified_at < p.entity.modified_at || (cur.modified_at === p.entity.modified_at && !cur.uploads))
      index.putEntity(p.entityType, p.entity);
  }
  // local notes feed the same FTS5 index as the remote cache
  for (const p of await ws.notes()) {
    const n = await noteInfo(p);
    index.putLocal(p, n.title, n.text);
  }

  return {
    cfg,
    state,
    index,
    ws,
    client,
    outbox,
    events,
    handlers,
    me,
    scope,
    binding,
    upload,
    readVisibleAsset: (path: string, max?: number) => ws.readBytes(filePath(path), max),
    reviewAsset(reviewId: string, slotId: number): PinnedReviewAsset | null {
      return reviewAssets.get(reviewId)?.get(slotId) ?? null;
    },
    uploadFile,
    localUpload(entityType: EntityType, id: number, uploadId: number) {
      listedUpload(entityType, id, uploadId);
      return heldUpload(entityType, id, uploadId);
    },
    verify: ensureVerified,
    /**
     * Outbox crash recovery once the account is verified live; offline it waits for the next call (resume,
     * Reconnect). Never throws: a denied or foreign key surfaces on the user's next upstream write instead.
     */
    async recover() {
      try {
        await ensureVerified();
      } catch (e) {
        if (!(e instanceof LostResponse)) console.error(`elabox: Outbox recovery postponed: ${(e as Error).message}`);
        return;
      }
      await outbox.recover();
    },
    /** Let other devices in as configured: the outbound relay connection and the direct port (long-running owners only). */
    startRemote() {
      relay.start();
      return direct.start();
    },
    revalidateDirect: () => direct.revalidate(),
    reconnectRelay: () => relay.reconnect(),
    trackUiClient() {
      uiClients++;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        if (--uiClients === 0) void handlers["relay.pairing"]({ open: false }).catch(() => {});
      };
    },
    async call<M extends RpcMethod>(method: M, params: RpcMethods[M]["params"]): Promise<RpcMethods[M]["result"]> {
      if (typeof method !== "string" || !Object.hasOwn(handlers, method))
        throw new Error(`unknown method ${String(method)}`);
      const h = handlers[method] as (p: unknown) => Promise<RpcMethods[M]["result"]>;
      return h(params);
    },
    /** Restricted boundary for `.elabox/rpc.sock` / Named Pipe clients (external CLI and MCP): zero upstream mutations. */
    async socketCall<M extends RpcMethod>(
      method: M,
      params: RpcMethods[M]["params"],
    ): Promise<RpcMethods[M]["result"]> {
      if (typeof method !== "string" || !SOCKET.has(method)) {
        if (method === "publish.approve" || method === "publish.resolve")
          throw new Error(
            `${method} is not allowed over the local socket — approve Publish in the elabox GUI (try \`elabox review <path> --open\`)`,
          );
        throw new Error(`${String(method)} is not allowed over the local socket`);
      }
      const p = await checked(method, params);
      if (method === "steps.addLocal" && p.draft !== true)
        throw new Error("steps.addLocal over the local socket requires draft: true");
      if (method === "steps.set") {
        if (p.id !== null && p.id !== undefined)
          throw new Error(
            "remote step toggles are not allowed over the local socket — toggle published Steps in the elabox GUI",
          );
        if (typeof p.finished !== "boolean") throw new Error("finished must be a boolean");
        if (typeof p.localIndex !== "number" || !Number.isInteger(p.localIndex) || p.localIndex < 1)
          throw new Error("localIndex must be a positive integer");
        p.id = null;
      }
      return run(method, p);
    },
    /**
     * Watch the notes folder (re-index notes, tell an active job that its source changed after approval), the
     * research files that notes in use refer to, and whether the research root is there.
     */
    watch() {
      const goneTimers = new Map<string, ReturnType<typeof setTimeout>>();
      const clearGone = (rel?: string) => {
        if (rel !== undefined) {
          clearTimeout(goneTimers.get(rel));
          goneTimers.delete(rel);
          return;
        }
        for (const t of goneTimers.values()) clearTimeout(t);
        goneTimers.clear();
      };
      const notes = ws.watch((rel) => {
        if (closed) return;
        if (rel.endsWith(".md")) {
          clearGone(rel);
          let b: BindingRow | null = null;
          try {
            b = binding(rel);
          } catch {
            /* a hidden path is never a note */
          }
          if (b?.kernel.job) void outbox.dispatch(b.id, { localEdit: { relPath: rel, sha256: "" } });
          // a read in flight when `close()` runs must not touch the closed SQLite index
          void readNote(rel)
            .then(() => noteInfo(rel))
            .then(
              (n) => {
                if (closed) return;
                clearGone(rel);
                index.putLocal(rel, n.title, n.text);
              },
              () => {
                if (closed) return;
                index.dropLocal(rel);
                clearGone(rel);
                const t = setTimeout(() => {
                  goneTimers.delete(rel);
                  if (!closed && !existsSync(join(cfg.notesDir, rel))) state.detachNotePath(rel);
                }, 250);
                t.unref();
                goneTimers.set(rel, t);
              },
            );
        }
        // a path without an extension is most likely a folder, whose notes came or went with it
        emit({ type: rel.endsWith(".md") || !extname(rel) ? "notes.changed" : "file.changed", path: rel });
      });
      watching = true;
      let there = ws.researchState;
      const rootCheck = setInterval(() => {
        const now = ws.researchState;
        if (now === there) return;
        there = now;
        figures.reset();
        emit({ type: "file.changed", path: RESEARCH });
      }, ROOT_CHECK_MS);
      rootCheck.unref();
      return {
        close() {
          watching = false;
          clearGone();
          clearInterval(rootCheck);
          notes.close();
          figures.close();
        },
      };
    },
    /** The folders outside the notes folder being watched, as logical paths. */
    watchedFolders: () => figures.watched,
    close() {
      closed = true;
      clearTimeout(putSweepTimer);
      dropReading();
      puts.clear();
      pages.close();
      figures.close();
      relay.stop();
      direct.stop();
      sessions.stop();
      state.close();
      index.close();
      releaseOwner();
    },
  };
}

export type App = Awaited<ReturnType<typeof createApp>>;
