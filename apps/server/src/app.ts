import { EventEmitter } from "node:events";
import { extname, isAbsolute, join, posix } from "node:path";
import { existsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  compile,
  excerpt,
  IMAGE_RE,
  isResearch,
  paperId,
  parseFrontmatter,
  readMeta,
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
  levelOf,
  limiter,
  MAX_CARDS,
  MAX_PAPERS,
  newIdentity,
  parsePerms,
  rawPublic,
  SOCKET_METHODS,
  wallHere,
  type AssetRef,
  type Bytes,
  type Card,
  type CardRef,
  type CompanionApp,
  type CompanionStatus,
  type DeviceAccess,
  type ElabCatalogEntry,
  type ElabEntity,
  type ElabRevision,
  type ElabStep,
  type EntityType,
  type NoteMeta,
  type NoteStatus,
  type NoteSummary,
  type OpenedNote,
  type RemoteView,
  type RpcMethod,
  type RpcMethods,
  type SaveResult,
  type ServerEvent,
  type StepView,
  type VersionKind,
} from "@elabox/protocol";
import { createAssets } from "./assets.ts";
import { createBookings } from "./bookings.ts";
import { detectCompanionsAsync, launchCompanion, mcpAttachCommand } from "./companions.ts";
import { configFile, readUserConfig, writeUserConfig } from "./config.ts";
import { createDirect, nodeAccess } from "./direct.ts";
import { assertEntityType, assertId, ElabClient, HttpError, LostResponse } from "./elab.ts";
import { FigureWatch, FRESH_RE, freshFolders } from "./figures.ts";
import { step } from "./kernel.ts";
import { OfflineFiles } from "./offline.ts";
import { Outbox } from "./outbox.ts";
import { paperLookup } from "./paper.ts";
import { createRelay } from "./relay.ts";
import { asIs, createReview, entryMeta, type PinnedReviewAsset } from "./review.ts";
import { createSessions } from "./sessions.ts";
import { installSkills, listSkills } from "./skills.ts";
import { IndexStore, StateStore, type Account, type BindingRow } from "./store.ts";
import { tailscaleCli, type Ends, type TailscaleRunner } from "./tailscale.ts";
import type { Net } from "./transport.ts";
import {
  canWrite,
  claimLock,
  entityTags,
  fingerprint,
  LINK_RE,
  noteDirOf,
  proxiedHtml,
  renderedHtml,
  sha256,
  snapshot,
  titleOf,
  uploadRefs,
} from "./util.ts";
import { createViews } from "./views.ts";
import { checkRoots, DATA_DIR, filePath, visiblePath, Workspace } from "./workspace.ts";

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
const ROOT_CHECK_MS = 5_000;

const DEFAULT_WEB_DIR = fileURLToPath(new URL("../../web/dist", import.meta.url));
const PACKAGED_RELAY_WORKER = fileURLToPath(new URL("../../relay/worker.js", import.meta.url));
const RELAY_WORKER = existsSync(PACKAGED_RELAY_WORKER)
  ? PACKAGED_RELAY_WORKER
  : fileURLToPath(new URL("../../../packages/relay-worker/dist/worker.js", import.meta.url));

type Handlers = { [M in RpcMethod]: (p: RpcMethods[M]["params"]) => Promise<RpcMethods[M]["result"]> };

/** Entries asked for at once, parallel page window, and the most that are read of one kind. */
const LIST_PAGE = 100;
const LIST_CONCURRENCY = 4;
const MAX_LISTED = 50_000;
const WATCH_DEBOUNCE_MS = 40;
/** The largest image a card shows. */
const CARD_IMAGE_MAX = 2 * 1024 * 1024;
const FRESH_MAX = 20;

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
const CAS = new Set<RpcMethod>(["notes.save", "notes.append", "notes.setMeta", "notes.delete", "notes.pull"]);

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
  const scoped = state.scoped(cfg.baseUrl, scope);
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
    ended: (sid) => assets.dropPuts(sid),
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
  const outbox = new Outbox(state, scoped, index, client, (b) => {
    emit({ type: "publish.changed", path: b.notePath });
  });
  const catalogs = new Map<EntityType, { categories: ElabCatalogEntry[]; statuses: ElabCatalogEntry[] }>();
  let cachedApps: CompanionApp[] | null = null;
  let nextStepReq = 0;
  let closed = false;
  const figures = new FigureWatch(
    (p) => ws.abs(p),
    (path) => closed || emit({ type: "file.changed", path }),
    (note) => closed || emit({ type: "files.fresh", note }),
  );
  let watching = false;
  let cachedNotePaths: Promise<string[]> | null = null;
  const lastIndexedSig = new Map<string, string>();
  /** File signatures written by this process (captured under the file lock), used solely to skip own fs.watch echoes. */
  const ownSaveSigs = new Map<string, string>();
  const getNotePaths = (): Promise<string[]> => {
    if (!watching) return ws.notes();
    if (!cachedNotePaths) {
      const p = ws.notes().catch((e) => {
        if (cachedNotePaths === p) cachedNotePaths = null;
        throw e;
      });
      cachedNotePaths = p;
    }
    return cachedNotePaths;
  };
  const dropNotePathsCache = () => {
    cachedNotePaths = null;
  };
  /** `note` is in use: the research files it shows are watched. */
  const useFigures = (note: string, slots: { relPath: string }[]) => {
    if (watching)
      figures.use(
        note,
        slots.map((s) => s.relPath).filter((p) => isResearch(p)),
      );
  };

  const companionStatus = async (): Promise<CompanionStatus> => ({
    apps: (cachedApps ??= await detectCompanionsAsync(cfg.notesDir)),
    mcpCommand: mcpAttachCommand(cfg.notesDir),
    skills: listSkills(),
  });

  /** Bindings are keyed by the canonical note path, so `./note.md` and `sub/../note.md` address `note.md`. */
  const binding = (path: string) => scoped.binding(visiblePath(path));

  interface BindingIndex {
    byPath: Map<string, BindingRow>;
    byEntity: Map<string, BindingRow>;
    withSteps: Set<number>;
  }

  /**
   * The binding a note has or, through its frontmatter `id`, claims. Read-only: a claim nobody recorded yet is
   * answered with an unsaved row (`id: 0`), so listing and opening notes never binds one.
   */
  function lookup(path: string, meta: NoteMeta, ctx?: BindingIndex): BindingRow | null {
    const own = ctx ? (ctx.byPath.get(visiblePath(path)) ?? null) : binding(path);
    if (meta.id === undefined || (own && (own.entityId !== null || own.kernel.job))) return own;
    const entityType = meta.entity ?? "experiments";
    const byEnt = ctx
      ? (ctx.byEntity.get(`${entityType}:${meta.id}`) ?? null)
      : scoped.bindingByEntity(entityType, meta.id);
    return (
      byEnt ?? {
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
      if (!own) return scoped.createBinding(path, type);
      if (own.entityType === type || own.entityId !== null || own.kernel.job) return own;
      state.retypeBinding(own.id, type);
      return state.bindingById(own.id);
    }
    if (own && own.entityId !== null) {
      if (own.entityId === m.id && own.entityType === type) return own;
      throw new Error(`${path} belongs to ${own.entityType}/${own.entityId}, but its frontmatter says ${type}/${m.id}`);
    }
    const other = scoped.bindingByEntity(type, m.id);
    if (other && (await ws.exists(other.notePath)))
      throw new Error(`${type}/${m.id} already belongs to ${other.notePath} — remove \`id\` to publish a new entry`);
    return state.tx(() => {
      if (blankBinding(path)) state.dropBinding(own!.id);
      if (!other) return scoped.createBinding(path, type, m.id);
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
        if (!b) scoped.createBinding(path, entityType);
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
    sig: string;
    readonly slots: CompiledSlots;
  }
  const noteInfo = ws.memo((bytes, path, mtime, sig): NoteInfo => {
    const text = bytes.toString("utf8");
    const meta = readMeta(text);
    return {
      text,
      title: titleOf(path, text, meta),
      meta,
      modifiedAt: mtime.toISOString(),
      sig,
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

  async function status(b: BindingRow, n: NoteInfo, ctx?: BindingIndex): Promise<NoteStatus> {
    const j = b.kernel.job;
    if (j) return j.phase === "running" ? "publishing" : j.phase;
    if (b.entityId === null) return "unpublished";
    const hasLocalSteps = ctx ? ctx.withSteps.has(b.id) : state.localSteps(b.id).length > 0;
    if (b.baseSource !== n.text || hasLocalSteps) return "modified";
    return (await slotsMatchBase(b, n.slots)) ? "published" : "modified";
  }

  const summary = async (path: string, n: NoteInfo, ctx?: BindingIndex): Promise<NoteSummary> => {
    const b = lookup(path, n.meta, ctx);
    return {
      path,
      title: n.title,
      status: b ? await status(b, n, ctx) : "unpublished",
      entityType: b?.entityType ?? n.meta.entity ?? "experiments",
      entityId: b?.entityId ?? null,
      modifiedAt: n.modifiedAt,
      meta: n.meta,
      folders: researchFolders(n.slots),
      refs: refsOf(path, n.text, n.meta),
    };
  };

  async function noteAssets(slots: NoteInfo["slots"]) {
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
    if (lastIndexedSig.get(path) !== info.sig) {
      index.putLocal(path, n.title, text, info.sig);
      lastIndexedSig.set(path, info.sig);
    }
    useFigures(path, n.slots);
    return {
      path,
      text,
      sha256: sha,
      meta,
      summary: await summary(path, n),
      assets: await noteAssets(n.slots),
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
      const [categories, statuses] = await Promise.all([get(cat), get(st)]);
      c = { categories, statuses };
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

  function proxied(t: EntityType, e: ElabEntity): string {
    return proxiedHtml(t, e.id, renderedHtml(e) ?? "", e.uploads ?? []) ?? "";
  }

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
        return index.steps(t, id) ?? scoped.pin(t, id)?.entity.steps ?? [];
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

  /** A successful save is searchable at once (the file watcher may lag or not run). */
  function saved(path: string, text: string, r: SaveResult, sig: string | null = null, created = false): SaveResult {
    if (!r.ok) return r;
    if (created) dropNotePathsCache();
    const b = binding(path);
    if (b?.kernel.job) void outbox.dispatch(b.id, { localEdit: { relPath: path, sha256: r.sha256 } });
    keepVersion(path, "local", text);
    index.putLocal(path, titleOf(path, text), text, sig);
    if (sig) {
      lastIndexedSig.set(path, sig);
      ownSaveSigs.set(path, sig);
    }
    useFigures(path, slotsOf(path, text));
    emit({ type: "notes.changed", path });
    return r;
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

  /** Create the note file exclusively, then record its binding; without the binding the file goes too. */
  async function installNote(path: string, text: string, bind: () => void) {
    const sig = await ws.create(path, text);
    dropNotePathsCache();
    try {
      bind();
      state.forgetNote(path); // of a note that had this name before
      keepVersion(path, "local", text);
      index.putLocal(path, titleOf(path, text), text, sig);
      lastIndexedSig.set(path, sig);
      ownSaveSigs.set(path, sig);
    } catch (e) {
      await ws.removeIfHash(path, sha256(text)).catch(() => {});
      throw e;
    }
    emit({ type: "notes.changed", path });
  }

  let getReviewAsset = (_reviewId: string, _slotId: number): PinnedReviewAsset | null => null;
  const assets = createAssets({
    ws,
    scoped,
    index,
    client,
    offline,
    fileHash,
    reviewAsset: (reviewId, slotId) => getReviewAsset(reviewId, slotId),
    noteRefs: async (raw) => {
      const path = notePath(raw);
      const { text } = await ws.read(path);
      const meta = readMeta(text);
      const b = lookup(path, meta);
      return [...(b?.entityId != null ? [`${b.entityType}/${b.entityId}`] : []), ...refsOf(path, text, meta)];
    },
    emit,
  });
  const review = createReview({
    baseUrl: cfg.baseUrl,
    scope,
    ws,
    state,
    outbox,
    ensureVerified,
    binding,
    lookupNote,
    bindNote,
    compiledOf,
    fileHash,
    keepVersion,
    live,
    catalog,
    download: assets.download,
    allocateExclusiveAsset: assets.allocateExclusiveAsset,
  });
  getReviewAsset = review.reviewAsset;
  const views = createViews({
    researchRoot: () => ws.researchRoot,
    noteFolders: (path) =>
      noteInfo(path).then(
        (n) => researchFolders(n.slots),
        () => [],
      ),
    onLastUiClient: () => void relay.handlers["relay.pairing"]({ open: false }).catch(() => {}),
  });
  const bookings = createBookings({
    client,
    index,
    userid: me.userid,
    ensureVerified,
    emit,
  });

  const handlers: Handlers = {
    ...relay.handlers,
    ...direct.handlers,
    ...views.handlers,
    ...assets.handlers,
    ...bookings.handlers,
    ...review.handlers,
    "companion.status": () => companionStatus(),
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
      return { written, skipped, status: await companionStatus() };
    },
    "ui.openReview": async ({ path: raw }) => {
      const clean = visiblePath(raw);
      if (!(await ws.notes()).includes(clean)) throw new Error(`no such note: ${raw}`);
      const res = await handlers["publish.review"]({ path: clean });
      const viewId = views.primaryViewId();
      emit({ type: "ui.openReview", path: clean, ...(viewId && { viewId }) });
      return { review: res, openedInGui: views.hasUiClients() };
    },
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
    "notes.list": async () => {
      const paths = await getNotePaths();
      const all = scoped.bindings();
      const byPath = new Map<string, BindingRow>();
      const byEntity = new Map<string, BindingRow>();
      for (const b of all) {
        byPath.set(b.notePath, b);
        if (b.entityId !== null) byEntity.set(`${b.entityType}:${b.entityId}`, b);
      }
      const ctx: BindingIndex = { byPath, byEntity, withSteps: scoped.bindingsWithLocalSteps() };
      return Promise.all(paths.map(async (p) => summary(p, await noteInfo(p), ctx)));
    },
    "notes.open": async ({ path }) => open(path),
    "notes.save": async ({ path: raw, text, openSha256 }) => {
      const path = notePath(raw);
      const { res, sig, created } = await ws.saveWithSig(path, text, openSha256);
      const r = saved(path, text, res, sig, created);
      if (r.ok) await recordClaim(path, readMeta(text));
      return r;
    },
    "notes.checkout": async ({ entityType, id, path: raw }) => {
      const t = assertEntityType(entityType);
      const bound = scoped.bindingByEntity(t, assertId(id));
      for (const p of bound ? [bound.notePath, ...(await ws.notes())] : await ws.notes()) {
        const n = await noteInfo(p).catch(() => null);
        const b = n && lookup(p, n.meta);
        if (b && b.entityId === id && b.entityType === t) return open(p);
      }
      if (bound?.kernel.job) throw new Error(`the last Publish of ${t}/${id} is still ${bound.kernel.job.phase}`);
      const e = await liveEntity(t, id);
      if (!canWrite(e, me)) throw new Error(`${t}/${id} is read-only for you — duplicate it instead`);
      const path = raw === undefined ? await freePath(entryStem(e.date ?? today(), e.title)) : notePath(raw);
      const kept = bound ? await review.keepLocal(path, bound, e, bound.baseSource ?? "") : asIs(e);
      const staged = await review.stageUploads(t, e, kept.html);
      if (await ws.exists(path)) throw new Error(`${path} already exists`);
      if (binding(path)?.id !== bound?.id) blankBinding(path);
      return review.importEntry(path, kept, staged, async (body) => {
        const text = `${setMeta("", entryMeta(t, e))}\n${body}`;
        const slots = await review.localSlots(path, text, kept.base);
        await installNote(path, text, () =>
          state.tx(() => {
            const at = binding(path);
            const own = scoped.bindingByEntity(t, id);
            if (at && at.id !== own?.id && blankBinding(path)) state.dropBinding(at.id);
            if (own) state.moveBinding(own.id, path);
            const b = own ?? scoped.createBinding(path, t, id);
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
        const kept = await review.keepLocal(path, b, e, note.text);
        const staged = await review.stageUploads(b.entityType, e, kept.html);
        return review.importEntry(path, kept, staged, async (body) => {
          const known = entryMeta(b.entityType, e);
          if (Object.hasOwn(rawMeta, "permissions")) known.read = known.write = undefined;
          const text = `${splitFrontmatter(setMeta(note.text, known)).front}\n${body}`;
          const { res, sig, created } = await ws.saveWithSig(path, text, note.sha256);
          const r = saved(path, text, res, sig, created);
          if (!r.ok) throw new Error(`${path} changed while the entry was downloaded — try again`);
          return { source: text, localSlots: await review.localSlots(path, text, kept.base) };
        });
      });
      return open(path);
    },
    "notes.append": async ({ path: raw, text: appendText, openSha256 }) => {
      const path = await existingNote(raw);
      const { res, nextText, sig, created } = await ws.append(path, appendText, openSha256);
      const out = saved(path, nextText, res, sig, created);
      return out.ok ? { ok: true, path, sha256: out.sha256 } : out;
    },
    "notes.create": async ({ path: raw, title, entityType, body }) => {
      // the title lives in the frontmatter only (the editor shows it as the page title, not as a body heading)
      const front = title ? `---\ntitle: ${JSON.stringify(title)}\n---\n\n` : "";
      const note = body ? `${front}${body}` : front;
      for (;;) {
        const path = raw === undefined ? await freePath(today()) : notePath(raw);
        try {
          await installNote(path, note, newNoteBinding(path, entityType));
        } catch (e) {
          if (raw !== undefined || !(await ws.exists(path))) throw e;
          continue; // another new note took the generated name first
        }
        if (body) await recordClaim(path, readMeta(note));
        return open(path);
      }
    },
    "notes.setMeta": async ({ path: raw, meta, openSha256 }) => {
      const path = notePath(raw);
      const own = binding(path);
      if (meta.entity !== undefined && own?.entityType !== meta.entity && (own?.entityId || own?.kernel.job))
        throw new Error("only a draft can change between experiment and resource");
      const text = setMeta((await ws.read(path)).text, meta);
      const { res, sig, created } = await ws.saveWithSig(path, text, openSha256);
      const r = saved(path, text, res, sig, created);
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
      lastIndexedSig.delete(path);
      ownSaveSigs.delete(path);
      dropNotePathsCache();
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
      const needsLocal = of.some((ref) => ref && typeof ref === "object" && !("entityType" in ref));
      const notes = needsLocal ? new Set(await ws.notes()) : null;
      const card = async (ref: CardRef): Promise<Card | null> => {
        if ("entityType" in ref) return entryCard(assertEntityType(ref.entityType), assertId(ref.id));
        const path = visiblePath(ref.path);
        return notes!.has(path) ? noteCard(path) : null;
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
      const pinned = new Set(scoped.pinIds(assertEntityType(entityType)));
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
      let done = false;
      const commitPage = (rows: ElabEntity[]) => {
        if (rows.length) index.tx(() => rows.forEach((r) => index.putEntity(entityType, r))); // one commit per page, never across `await`
        rows.forEach((r) => listed.add(r.id));
      };
      // Page 0 first so small workspaces never issue speculative extra requests; larger ones fetch in parallel waves.
      const first = await client.list(entityType, 0, LIST_PAGE);
      commitPage(first);
      if (first.length < LIST_PAGE) done = true;
      for (let offset = LIST_PAGE; !done && offset < MAX_LISTED; offset += LIST_PAGE * LIST_CONCURRENCY) {
        const offsets: number[] = [];
        for (let k = 0; k < LIST_CONCURRENCY && offset + k * LIST_PAGE < MAX_LISTED; k++)
          offsets.push(offset + k * LIST_PAGE);
        const pages = await Promise.all(offsets.map((o) => client.list(entityType, o, LIST_PAGE)));
        for (const rows of pages) {
          commitPage(rows);
          if (rows.length < LIST_PAGE) {
            done = true;
            break;
          }
        }
      }
      if (done) {
        // Verify candidates missing from the paged scan before pruning: an upstream delete mid-scan shifts offsets and can skip a live entry across a page boundary.
        const pinned = new Set(scoped.pinIds(entityType));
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
      }
      emit({ type: "remote.changed" });
      return { count: listed.size };
    },
    "remote.view": async ({ entityType, id, refresh }) => {
      const t = assertEntityType(entityType);
      const pin = scoped.pin(t, id);
      const view = (entity: ElabEntity, source: RemoteView["source"]): RemoteView => ({
        entity,
        html: proxied(t, entity),
        source,
        pinnedAt: pin?.pinnedAt ?? null,
        savedUploadIds: scoped.pinFiles(t, id).map((f) => f.uploadId),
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
        void assets.cacheUploads(t, e);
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
    "remote.duplicate": async ({ entityType: rawType, id: rawId, path: raw }) => {
      const entityType = assertEntityType(rawType);
      const id = assertId(rawId);
      const given = raw === undefined ? null : notePath(raw);
      if (given && (await ws.exists(given))) throw new Error(`${given} already exists`);
      const e = await client.entity(entityType, id);
      const path = given ?? (await freePath(entryStem(today(), e.title)));
      const bind = newNoteBinding(path, entityType);
      const staged = await review.stageUploads(entityType, e, renderedHtml(e) ?? "", true);
      if (await ws.exists(path)) throw new Error(`${path} already exists`);
      // `installNote` creates the file exclusively: a note saved at `path` during the download is never touched
      return review.importEntry(path, asIs(e), staged, async (body, attachments) => {
        const front = setMeta("", { title: `${e.title} (copy)`, tags: entityTags(e), attachments });
        await installNote(path, `${front}\n${body}`, bind);
        return open(path);
      });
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
      const local = await noteAssets((await noteInfo(path)).slots);
      const b = await lookupNote(path);
      if (!b || b.entityId === null) return { local, remote: [] };
      const cached = index.entity(b.entityType, b.entityId);
      const fallback = () => cached?.uploads ?? scoped.pin(b.entityType, b.entityId!)?.entity.uploads ?? [];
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
          const pin = scoped.pin(at.t, at.id);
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
    if ((method === "notes.save" || method === "notes.append") && typeof p.text !== "string")
      throw new Error("text must be a string");
    if (method === "notes.create" && p.body !== undefined && typeof p.body !== "string")
      throw new Error("body must be a string");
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
      if (method === "asset.put") return await assets.putChunk(sid, p as RpcMethods["asset.put"]["params"]);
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
            await assets.belongsTo(entityType, id, uploadId);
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
  const pins = scoped.pins();
  if (pins.length) {
    index.tx(() => {
      for (const p of pins) {
        const cur = index.entity(p.entityType, p.entity.id);
        if (
          !cur ||
          cur.modified_at < p.entity.modified_at ||
          (cur.modified_at === p.entity.modified_at && !cur.uploads)
        )
          index.putEntity(p.entityType, p.entity);
      }
    });
  }
  // local notes feed the same FTS5 index as the remote cache; unchanged notes skip re-reading and FTS5 re-indexing
  const existingLocal = index.localSigs();
  const notePaths = await ws.notes();
  const noteSet = new Set(notePaths);
  const staleLocal: string[] = [];
  for (const ref of existingLocal.keys()) if (!noteSet.has(ref)) staleLocal.push(ref);
  for (const [ref, sig] of existingLocal) if (sig && noteSet.has(ref)) lastIndexedSig.set(ref, sig);
  const toIndex = (
    await Promise.all(
      notePaths.map(async (p) => {
        const prevSig = existingLocal.get(p);
        if (prevSig) {
          const curSig = await ws.fileSig(p).catch(() => null);
          if (curSig === prevSig) return null;
        }
        const n = await noteInfo(p);
        return { p, title: n.title, text: n.text, sig: n.sig };
      }),
    )
  ).filter((x): x is { p: string; title: string; text: string; sig: string } => x !== null);
  if (staleLocal.length || toIndex.length) {
    index.tx(() => {
      for (const p of staleLocal) index.dropLocal(p);
      for (const n of toIndex) {
        index.putLocal(n.p, n.title, n.text, n.sig);
        lastIndexedSig.set(n.p, n.sig);
      }
    });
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
    upload: assets.upload,
    readVisibleAsset: (path: string, max?: number) => ws.readBytes(filePath(path), max),
    readAssetChunk: assets.readAsset,
    reviewAsset: review.reviewAsset,
    uploadFile: assets.uploadFile,
    localUpload: assets.localUpload,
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
    trackUiClient: views.trackUiClient,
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
      const watchTimers = new Map<string, ReturnType<typeof setTimeout>>();
      const clearGone = (rel?: string) => {
        if (rel !== undefined) {
          clearTimeout(goneTimers.get(rel));
          goneTimers.delete(rel);
          return;
        }
        for (const t of goneTimers.values()) clearTimeout(t);
        goneTimers.clear();
      };
      const clearWatch = () => {
        for (const t of watchTimers.values()) clearTimeout(t);
        watchTimers.clear();
      };
      const notes = ws.watch((rel) => {
        if (closed) return;
        if (rel.endsWith(".md")) {
          clearGone(rel);
          // Coalesce bursts within one fixed window rather than resetting the timer on every event,
          // so continuous external writes cannot starve indexing or change notifications.
          if (watchTimers.has(rel)) return;
          const t = setTimeout(() => {
            watchTimers.delete(rel);
            if (closed) return;
            void (async () => {
              const curSig = await ws.fileSig(rel).catch(() => null);
              // Own saves already dispatched localEdit, indexed, and emitted `notes.changed` with this exact file signature.
              if (curSig !== null && ownSaveSigs.get(rel) === curSig) return;
              ownSaveSigs.delete(rel);
              dropNotePathsCache();
              let b: BindingRow | null = null;
              try {
                b = binding(rel);
              } catch {
                /* a hidden path is never a note */
              }
              if (b?.kernel.job) void outbox.dispatch(b.id, { localEdit: { relPath: rel, sha256: "" } });
              // a read in flight when `close()` runs must not touch the closed SQLite index
              await readNote(rel)
                .then(() => noteInfo(rel))
                .then(
                  (n) => {
                    if (closed) return;
                    clearGone(rel);
                    index.putLocal(rel, n.title, n.text, n.sig);
                    lastIndexedSig.set(rel, n.sig);
                  },
                  () => {
                    if (closed) return;
                    index.dropLocal(rel);
                    lastIndexedSig.delete(rel);
                    ownSaveSigs.delete(rel);
                    dropNotePathsCache();
                    clearGone(rel);
                    const gt = setTimeout(() => {
                      goneTimers.delete(rel);
                      if (!closed && !existsSync(join(cfg.notesDir, rel))) state.detachNotePath(rel);
                    }, 250);
                    gt.unref();
                    goneTimers.set(rel, gt);
                  },
                );
              if (!closed) emit({ type: "notes.changed", path: rel });
            })();
          }, WATCH_DEBOUNCE_MS);
          t.unref();
          watchTimers.set(rel, t);
          return;
        }
        // Any non-.md event may be a renamed/moved folder (including dotted names like `v1.2`), so invalidate the note-path cache.
        dropNotePathsCache();
        // a path without an extension is most likely a folder, whose notes came or went with it
        emit({ type: !extname(rel) ? "notes.changed" : "file.changed", path: rel });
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
          dropNotePathsCache();
          clearGone();
          clearWatch();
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
      assets.close();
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
