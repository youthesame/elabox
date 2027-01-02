import type { ElabCatalogEntry, ElabComment, ElabEntity, ElabStep, ElabUpload, EntityType } from "./elab.ts";
import type { Perms, Phase, StepPhase } from "./kernel.ts";

export type NoteStatus =
  | "unpublished"
  | "published"
  | "modified"
  | "conflict"
  | "needsReconciliation"
  | "publishing"
  | "blockedLocked"
  | "readFailed";

export interface NoteSummary {
  path: string;
  title: string;
  status: NoteStatus;
  entityType: EntityType;
  entityId: number | null;
  /** ISO time of the last change to the `.md` file. */
  modifiedAt: string;
  meta: NoteMeta;
  /** Folders directly under the research root whose files the note references, in order of appearance. */
  folders: string[];
  /** Entries the note links to (`items/3`): its frontmatter `links`, then those only its text names. */
  refs: string[];
}

/** eLabFTW base visibility levels (`canread_base` / `canwrite_base`) by name, narrowest first. */
export const VISIBILITY = { owner: 10, "owner+admin": 20, team: 30, account: 40, public: 50 } as const;
export type VisibilityLevel = keyof typeof VISIBILITY;

const PERM_TARGETS = ["teams", "users", "teamgroups"] as const;
const permJson = (o: Record<string, unknown>) =>
  JSON.stringify({ teams: o.teams ?? [], users: o.users ?? [], teamgroups: o.teamgroups ?? [] });

/** An entity's (or base snapshot's) permissions in the canonical form `parsePerms` produces. */
export function permsOf(e: Partial<Perms>): Perms {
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
      Object.keys(o).every((k) => k === "base" || (PERM_TARGETS as readonly string[]).includes(k)) &&
      PERM_TARGETS.every((k) => ids(o[k]));
    return ok ? [o.base as number, permJson(o)] : null;
  };
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const r = one(o.canread);
  const w = one(o.canwrite);
  if (!r || !w || !Object.keys(o).every((k) => k === "canread" || k === "canwrite")) return null;
  return { canread_base: r[0], canread: r[1], canwrite_base: w[0], canwrite: w[1] };
}

export const levelOf = (base: number | undefined): VisibilityLevel | undefined =>
  (Object.keys(VISIBILITY) as VisibilityLevel[]).find((k) => VISIBILITY[k] === base);

export function hasSharedTargets(...jsons: (string | null | undefined)[]): boolean {
  return jsons.some((j) => {
    if (!j) return false;
    try {
      const o = JSON.parse(j) as Record<string, unknown>;
      return !!o && typeof o === "object" && PERM_TARGETS.some((k) => Array.isArray(o[k]) && o[k].length > 0);
    } catch {
      return false;
    }
  });
}

/** Known fields of the leading YAML frontmatter; unknown keys are never touched. */
export interface NoteMeta {
  /** The eLabFTW entry this note belongs to, so a moved or copied-in file is never published twice. */
  id?: number;
  entity?: EntityType;
  title?: string;
  /** `YYYY-MM-DD` */
  date?: string;
  category?: string;
  status?: string;
  tags?: string[];
  links?: string[];
  read?: VisibilityLevel;
  write?: VisibilityLevel;
  /** Files uploaded with the entry but not shown in the body, relative to the note. */
  attachments?: string[];
}

export interface OpenedNote {
  path: string;
  text: string;
  sha256: string;
  meta: NoteMeta;
  summary: NoteSummary;
  assets: { relPath: string; sha256: string; size: number }[];
}

export type SaveResult =
  | { ok: true; sha256: string }
  | { ok: false; conflict: { diskText: string; diskSha256: string } };

export interface RemoteSummary {
  entityType: EntityType;
  id: number;
  title: string;
  date?: string | null;
  modifiedAt: string;
  locked: boolean;
  fullname: string;
  userid: number;
  /** Whether this account may edit the entry (unlocked, and its own or shared for writing). */
  canWrite: boolean;
  categoryTitle: string | null;
  statusTitle: string | null;
  tags: string[];
  /** Pinned for offline use: its snapshot and attachment files are kept locally. */
  pinned: boolean;
  /** Of a resource that can be booked: the longest time in minutes, `0` for any; otherwise `null`. */
  bookable?: { maxMinutes: number } | null;
}

/** A booking of a resource. Its times are the lab's wall clock to the minute (wall.ts). */
export interface Booking {
  id: number;
  itemId: number;
  itemTitle: string;
  title: string;
  start: string;
  end: string;
  userid: number;
  fullname: string;
  /** `null` also when an experiment is linked that this account may not read. */
  experiment: { id: number; title: string } | null;
}

/** `local`: written in elabox, `external`: by another program, `published`: as it was approved, `elabftw`: a revision there. */
export type VersionKind = "local" | "external" | "published" | "elabftw";
export interface NoteVersion {
  kind: VersionKind;
  id: number;
  /** Wall clock, `YYYY-MM-DD HH:mm:ss`. */
  at: string;
  /** Who made a revision in eLabFTW. */
  by: string | null;
}

export interface RemoteView {
  entity: ElabEntity;
  html: string;
  /** `live`: read from eLabFTW just now; otherwise the local copy served (the pinned snapshot, or the index cache). */
  source: "live" | "pinned" | "cached";
  pinnedAt: string | null;
  /** Uploads whose bytes are kept with the pin. */
  savedUploadIds: number[];
}

export interface PinResult {
  pinned: true;
  pinnedAt: string;
  savedUploadIds: number[];
  /** Uploads over the automatic size limit (20 MiB): saved only when pinned explicitly by `uploadId`. */
  skippedUploads: { id: number; realName: string; size: number }[];
}

/** A remote attachment as a verified read-only (`0444`) local file named `attachment<original extension>`. */
export interface AttachmentFile {
  entityType: EntityType;
  id: number;
  uploadId: number;
  realName: string;
  mimeType: string;
  size: number;
  sha256: string;
  /** Absolute filesystem path. */
  path: string;
  pinned: boolean;
  /** The content, for files of at most 64 KiB of valid UTF-8 text. */
  textPreview?: string;
}

export interface SearchHit {
  kind: "remote" | "local";
  ref: string;
  title: string;
  snippet: string;
  entityType: EntityType;
  id: number | null;
}

export interface FieldDiff {
  field: string;
  local: string | null;
  base: string | null;
  remote: string | null;
  conflict: boolean;
}

export interface AttachmentPlanRow {
  slotId: number;
  relPath: string;
  realName: string;
  sha256: string;
  action: "reuse" | "upload" | "missing";
  uploadId: number | null;
}

export type PublishBlocker =
  | { kind: "invalidFrontmatter"; detail: string }
  | { kind: "unknownCategory"; name: string }
  | { kind: "unknownStatus"; name: string }
  | { kind: "disconnectedAttachment"; path: string }
  | { kind: "tooLargeAttachment"; path: string }
  | { kind: "missingAttachment"; path: string }
  | { kind: "unallocatedSlot"; token: string }
  | { kind: "invalidLink"; link: string }
  | { kind: "stepMissing"; body: string }
  | { kind: "stepEdited"; body: string; remoteBody: string }
  | { kind: "stepHasDeadline"; body: string }
  | { kind: "locked" }
  | { kind: "jobActive"; phase: Phase }
  | { kind: "remoteChanged" }
  | { kind: "invalidPermissions" };

export function blockerText(b: PublishBlocker): string {
  switch (b.kind) {
    case "invalidFrontmatter":
      return `frontmatter YAML is invalid: ${b.detail}`;
    case "unknownCategory":
      return `unknown category "${b.name}"`;
    case "unknownStatus":
      return `unknown status "${b.name}"`;
    case "disconnectedAttachment":
      return `disconnected attachment ${b.path}`;
    case "tooLargeAttachment":
      return `too large attachment ${b.path}`;
    case "missingAttachment":
      return `missing attachment ${b.path}`;
    case "unallocatedSlot":
      return `template has unallocated ${b.token}`;
    case "invalidLink":
      return `link "${b.link}" must look like items/12 or experiments/3`;
    case "stepMissing":
      return `step "${b.body}" no longer exists remotely`;
    case "stepEdited":
      return `step "${b.body}" was edited remotely to "${b.remoteBody}"`;
    case "stepHasDeadline":
      return `step "${b.body}" has a deadline that its finish toggle would clear — change it in eLabFTW`;
    case "locked":
      return "entity is locked (locked: 1) — eLabFTW would accept the write, elabox refuses it";
    case "jobActive":
      return `a publish job is already ${b.phase}`;
    case "remoteChanged":
      return "remote entry changed since last publish — inspect differences and adopt remote as base before publishing";
    case "invalidPermissions":
      return "permissions must declare both canread and canwrite as { base: 10|20|30|40|50, teams?: [id], users?: [id], teamgroups?: [id] }";
  }
}

export interface PublishReview {
  /** Content address of everything Approve would commit: unchanged inputs review to the same id in any process. */
  reviewId: string;
  path: string;
  /** SHA-256 of the `.md` bytes this review was computed from; Approve is refused once the file differs. */
  sourceSha256: string;
  dest: { entityType: EntityType; entityId: number | null };
  locked: boolean;
  fields: FieldDiff[];
  bodyHtml: { local: string; base: string | null; remote: string | null };
  attachments: AttachmentPlanRow[];
  csvNotice: string[];
  steps: { body: string; finished: boolean }[];
  tagsToAdd: string[];
  linksToAdd: string[];
  blockers: PublishBlocker[];
  /** The entry was edited in eLabFTW since this note last matched it: pull that version, or adopt it as the base. */
  remoteChanged: boolean;
  /** Base levels the entry will have; `null` leaves a new entry at the team defaults. */
  visibility: { read: number; write: number; custom?: boolean; shared?: boolean } | null;
}

export interface PublishStatus {
  phase: Phase | "idle";
  pending: string[];
  inflight: string | null;
  entityId: number | null;
  localChanged: boolean;
  /**
   * The approval this status speaks of: the one asked for, else the newest. `outcome` is `null` while it is being
   * sent, and `failed` while it waits for a decision (`phase` says which).
   */
  approval: { id: string; outcome: "published" | "cancelled" | "failed" | null } | null;
}

export interface StepView {
  id: number | null;
  localIndex: number | null;
  body: string;
  finished: boolean;
  pending: boolean;
  phase: StepPhase | "local" | "remote";
}

/**
 * A visible directory or file. `path` is `/`-separated: relative to the notes folder, or `research:<relpath>`
 * for one under the research root. Dotfiles and `node_modules` are never listed.
 */
export interface FileEntry {
  path: string;
  kind: "dir" | "file";
  size: number;
  modifiedAt: string;
}
export interface FileList {
  dir: string;
  entries: FileEntry[];
  /** There is more than `entries` holds: narrow it with `query`. */
  truncated: boolean;
}

/** `disconnected`: a research root is configured, but its drive is not there now. */
export type ResearchState = "none" | "connected" | "disconnected";

export interface UserConfig {
  notesDir: string | null;
  researchRoot: string | null;
  /** Whether the host may ask doi.org and arXiv about the papers that notes and entries link to, for any device. */
  paperLookup: boolean;
}

/** Where uploaded bytes landed: the name is suffixed on collision, and a file already holding them is reused. */
export interface UploadResult {
  ok: true;
  path: string;
  name: string;
  size: number;
}

/** What a paired device may do. */
export type DeviceAccess = "read" | "operate";

export interface RelayDeviceView {
  deviceId: string;
  name: string;
  access: DeviceAccess;
  pairedAt: string;
  lastSeenAt: string | null;
}
export interface RelayPendingView {
  attemptId: string;
  deviceId: string;
  name: string;
  sas: string;
}

/** The personal relay as the host workbench (`M`) sees it. Never contains the Cloudflare token. */
export interface RelayStatus {
  workerUrl: string | null;
  connected: boolean;
  error: string | null;
  /** `#<fingerprint>` of the host's ECDSA P-384 identity. */
  fingerprint: string;
  /** `https://<worker>/s/<url-key>/#<fingerprint>` (the QR payload); `null` until deployed. */
  pairingUrl: string | null;
  pairing: { open: boolean; expiresAt: number | null; pending: RelayPendingView[] };
  devices: RelayDeviceView[];
  spa: { hash: string | null; gen: number | null };
}

/** What the user's own Tailscale devices may do without pairing. */
export type TailscaleAccess = DeviceAccess | "off";
/** What one Tailscale device may do instead. */
export type NodeAccess = DeviceAccess | "blocked";

export interface TailscaleNodeView {
  nodeId: string;
  name: string;
  /** What holds for it now. */
  access: NodeAccess;
  /** Set for this device alone; otherwise the common setting applies. */
  own: boolean;
  connected: boolean;
}

/** Direct connections (Tailscale, LAN, VPN) as the host sees them. The pairing window and devices are in `RelayStatus`. */
export interface DirectStatus {
  enabled: boolean;
  port: number;
  /** Why the port is not open although it should be. */
  error: string | null;
  tailscale: {
    access: TailscaleAccess;
    /** `changed`: Tailscale is logged in to another account than when it was allowed; nobody gets in until it is allowed again. */
    state: "ready" | "missing" | "stopped" | "tagged" | "changed" | "unknown";
    /** What a phone opens; `null` unless `ready`. */
    link: string | null;
    nodes: TailscaleNodeView[];
  };
}

export interface PreflightCheck {
  target: string;
  ok: boolean;
  detail: string;
}

/** A file the UI can read: on disk, attached to an eLabFTW entry, or frozen in a Publish review. */
export type AssetRef =
  | { path: string }
  | { entityType: EntityType; id: number; uploadId: number }
  | { reviewId: string; slotId: number };

/** One chunk of a file. `version` names the content: pass it back with the next offset, and a file that changed is refused. */
export interface AssetBytes {
  type: string;
  base64: string;
  size: number;
  version: string;
}
/** A worksheet as text: rows from the first on, cells from column A on. */
export interface OfficeSheet {
  name: string;
  rows: string[][];
  /** Rows or columns are left out. */
  more: boolean;
  /** Formulas no program has calculated yet: their cells hold the formula itself (`=SUM(A1:A3)`). */
  uncalculated: number;
}
/** An Office file as the host reads it: the cells of a workbook, the pages of the others as pictures. */
export type OfficeView =
  | { kind: "xlsx"; sheets: OfficeSheet[] }
  /** `ratio`: height over width of the first page; `version`: content hash to keep pages of one revision together. */
  | { kind: "pages"; unit: "slide" | "page"; count: number; ratio: number; version: string }
  | { kind: "page"; type: "image/png"; base64: string; width: number; height: number };

export type FileKindId =
  | "crystal"
  | "molecule"
  | "trajectory"
  | "orbital"
  | "docx"
  | "xlsx"
  | "pptx"
  | "pdf"
  | "image"
  | "log"
  | "table"
  | "text"
  | "file";

export type PeekFact =
  | { kind: "formula"; value: string }
  | { kind: "atoms"; count: number; asymmetric?: boolean }
  | { kind: "molecules"; count: number }
  | { kind: "frames"; count: number }
  | { kind: "cellLengths"; a: string; b: string; c: string }
  | { kind: "cellAngles"; alpha: string; beta: string; gamma: string }
  | { kind: "spaceGroup"; value: string }
  | { kind: "grid"; size: [number, number, number] }
  | { kind: "orbitals"; count: number }
  | { kind: "sheetRows"; sheet: string; rows: number }
  | { kind: "slides"; count: number };

/** A glance at a file, from what is on the host: nothing is fetched from eLabFTW for it. */
export interface FilePeek {
  name: string;
  size: number;
  kind: FileKindId;
  /** Its bytes are on the host; if not, no more than this is known. */
  here: boolean;
  facts: PeekFact[];
  /** Lines of the file itself: the last ones of a log, else the first. */
  excerpt: string;
}
/** What `cards` is asked about: a local note, or an entry known from eLabFTW. */
export type CardRef = { path: string } | { entityType: EntityType; id: number };
/** The gist of a note or an entry, for a glance at it. */
export interface Card {
  /** Plain text up to 200 characters, without frontmatter, headings, figures, tables and code blocks. */
  excerpt: string;
  /** The first image the body shows (up to 2 MiB). */
  image: AssetRef | null;
  /** Progress as far as it is known here; `null` without steps. */
  steps: { done: number; total: number; next: string | null } | null;
  /** The first 6 extra fields that are filled in: label and value. */
  facts: [string, string][];
}
/** Most that one `cards` call may ask about. */
export const MAX_CARDS = 60;

/** What Crossref, DataCite or arXiv says about a paper, as plain text; empty where nothing is known. */
export interface PaperInfo {
  title: string;
  authors: string;
  venue: string;
  year: string;
  abstract: string;
  /** Where a preprint was published. */
  doi: string;
}
/** Most that one `papers` call may ask about. */
export const MAX_PAPERS = 25;

/** Largest `asset.get` / `asset.put` chunk: far below the relay's 32 MiB frame. */
export const MAX_CHUNK = 1024 * 1024;
/** Files over this are neither attached nor read whole. */
export const MAX_FILE = 100 * 1024 * 1024;

/**
 * Pre-filled Cloudflare API token form with only the two permissions the deployer needs
 * (`account_settings` Read + `workers_scripts` Edit). Set the TTL to 24 h, or delete the token after deploying.
 */
export const CF_TOKEN_URL = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(
  JSON.stringify([
    { key: "account_settings", type: "read" },
    { key: "workers_scripts", type: "edit" },
  ]),
)}&name=elabox-relay&accountId=*&zoneId=all`;

export type AppendResult =
  | { ok: true; path: string; sha256: string }
  | { ok: false; conflict: { diskText: string; diskSha256: string } };

export type ExternalAppId = "t3" | "codex" | "antigravity" | "claude" | "cursor" | "vscode" | "zed" | "files";

export interface CompanionApp {
  id: ExternalAppId;
  label: string;
}

export interface SkillInstallTarget {
  dir: string;
  path: string;
  installed: boolean;
  managed: boolean;
}

export interface CompanionStatus {
  apps: CompanionApp[];
  mcpCommand: string;
  skills: SkillInstallTarget[];
}

export interface UiSelection {
  text: string;
  truncated: boolean;
  /** Rich mode: Markdown of top-level block(s) overlapping the selection (bounded to 16 KiB). */
  blockMarkdown?: string;
  blockTruncated?: boolean;
  /** Raw mode: 1-based inclusive line numbers of the selection. */
  fromLine?: number;
  toLine?: number;
}

export interface UiNoteState {
  path: string;
  sha256: string;
  dirty: boolean;
  status: "saved" | "saving" | "conflict" | "error";
  mode: "rich" | "raw";
  selection: UiSelection | null;
}

export interface UiRemoteState {
  entityType: EntityType;
  id: number;
}

export interface UiReportParams {
  viewId: string;
  seq: number;
  visible: boolean;
  focused: boolean;
  closed?: boolean;
  note: UiNoteState | null;
  remote: UiRemoteState | null;
}

export interface UiHere {
  available: boolean;
  focused: boolean;
  observedAt: string | null;
  note: UiNoteState | null;
  remote: UiRemoteState | null;
  /** Folders under `researchRoot` the open note references. */
  folders: string[];
  /** Absolute path of the research root. */
  researchRoot: string | null;
}

export interface UiOpenReviewResult {
  review: PublishReview;
  openedInGui: boolean;
}

export interface RpcMethods {
  "session.info": {
    params: Record<string, never>;
    /** `online`: whether eLabFTW answered the last request (the account may come from the offline cache until then). */
    result: {
      baseUrl: string;
      /** Absolute path of the notes folder; `null` on a paired device, which never learns host paths. */
      notesDir: string | null;
      research: ResearchState;
      user: string;
      userid: number;
      team: number;
      online: boolean;
      /** Minutes the clock of the host is ahead of UTC: bookings are in its time, wherever the device is. */
      utcOffset: number;
    };
  };
  "config.get": { params: Record<string, never>; result: UserConfig & { path: string } };
  /** A new research root and `paperLookup` apply at once; a new notes folder at the next start. */
  "config.set": { params: Partial<UserConfig>; result: UserConfig & { path: string } };
  "ui.report": { params: UiReportParams; result: { ok: true } };
  "ui.here": { params: Record<string, never>; result: UiHere };
  "ui.openReview": { params: { path: string }; result: UiOpenReviewResult };
  "notes.list": { params: Record<string, never>; result: NoteSummary[] };
  "notes.open": { params: { path: string }; result: OpenedNote };
  "notes.save": { params: { path: string; text: string; openSha256: string }; result: SaveResult };
  "notes.append": { params: { path: string; text: string; openSha256: string }; result: AppendResult };
  /** Without `path`, the note is `YYYY-MM-DD.md` (then `-2`, `-3`…) in the notes folder. */
  "notes.create": {
    params: { path?: string; title: string; entityType: EntityType; body?: string };
    result: OpenedNote;
  };
  /** An eLabFTW entry as an editable local note bound to it; an entry that already has a note opens that note. */
  "notes.checkout": { params: { entityType: EntityType; id: number; path?: string }; result: OpenedNote };
  /** Replace a bound note's body and known metadata with the entry's current version, which becomes its base. */
  "notes.pull": { params: { path: string; openSha256: string }; result: OpenedNote };
  "notes.setMeta": { params: { path: string; meta: NoteMeta; openSha256: string }; result: SaveResult };
  /** The note's text and properties as a new draft in the same folder, bound to nothing. */
  "notes.duplicate": { params: { path: string; suffix?: string }; result: OpenedNote };
  /** Delete a draft that was never published; its figures and attachments stay. */
  "notes.delete": { params: { path: string; openSha256: string }; result: { ok: true } };
  /** What the note once was, newest first; the revisions in eLabFTW only while it answers. */
  "history.list": { params: { path: string }; result: NoteVersion[] };
  /** The Markdown of a version kept here, or the HTML of a revision. */
  "history.get": {
    params: { path: string; kind: VersionKind; id: number };
    result: { text: string } | { html: string };
  };
  /** The next save starts a new version instead of going on with the last one. */
  "history.seal": { params: { path: string }; result: { ok: true } };
  /** One folder, never deeper: `""` is the notes folder, `research:` the research root. Folders first, then newest first. */
  "files.list": { params: { dir: string; query?: string }; result: FileList };
  /** The reference to an absolute host path; `null` for a file outside both folders. */
  "files.ref": { params: { path: string }; result: { path: string | null } };
  "files.mkdir": { params: { path: string }; result: { path: string } };
  /** Figures and data written after `since` next to the research files the note refers to, without those; newest first. */
  "files.fresh": { params: { path: string; since: string }; result: FileEntry[] };
  /** Answers in the order asked; `null` for what is not there or may not be seen. */
  cards: { params: { of: CardRef[] }; result: (Card | null)[] };
  /** Papers by the `key` of their DOI or arXiv id; `null` for one that cannot be looked up, and for all while `paperLookup` is off. */
  papers: { params: { keys: string[] }; result: { papers: Record<string, PaperInfo | null> } };
  "remote.list": { params: { entityType: EntityType }; result: RemoteSummary[] };
  "remote.refresh": { params: { entityType: EntityType }; result: { count: number } };
  "remote.view": { params: { entityType: EntityType; id: number; refresh?: boolean }; result: RemoteView };
  /** Without `path`, the copy is `<today>_<title>.md` in the notes folder. */
  "remote.duplicate": { params: { entityType: EntityType; id: number; path?: string }; result: OpenedNote };
  /** Take an entry offline (read-only snapshot + uploads up to 20 MiB, or exactly `uploadId` as well). */
  "remote.pin": { params: { entityType: EntityType; id: number; uploadId?: number }; result: PinResult };
  "remote.unpin": { params: { entityType: EntityType; id: number }; result: { pinned: false } };
  /** Pin the note's own entry and the entries its frontmatter `links` name. */
  "remote.pinNoteLinks": {
    params: { path: string };
    result: { targets: { entityType: EntityType; id: number }[]; savedFiles: number; skippedFiles: number };
  };
  /** A remote attachment as a local file: the pinned copy, the cache, or downloaded into the cache. */
  "remote.attachment": { params: { entityType: EntityType; id: number; uploadId: number }; result: AttachmentFile };
  /** Everybody's bookings that touch the time from `from` to `to`; `at` is when eLabFTW said so. */
  "bookings.list": {
    params: { from: string; to: string; live?: boolean; checkId?: number };
    result: { at: string; bookings: Booking[]; present?: boolean };
  };
  "bookings.create": { params: { itemId: number; title: string; start: string; end: string }; result: { ok: true } };
  "bookings.update": {
    params: { id: number } & (
      | { target: "datetime"; start: string; end: string; title?: string }
      | { target: "title"; title: string }
      | { target: "experiment" | "item_link"; entityId: number | null }
    );
    result: { ok: true };
  };
  "bookings.delete": { params: { id: number }; result: { ok: true } };
  search: { params: { q: string }; result: SearchHit[] };
  catalog: {
    params: { entityType: EntityType };
    result: { categories: ElabCatalogEntry[]; statuses: ElabCatalogEntry[] };
  };
  "publish.review": { params: { path: string }; result: PublishReview };
  /** `approvalId` is the caller's own UUID: sent again (a lost answer), it reports the approval it already made. */
  "publish.approve": { params: { reviewId: string; approvalId: string }; result: PublishStatus };
  "publish.status": { params: { path: string; approvalId?: string }; result: PublishStatus };
  /** Refused unless `approvalId` is still the job on the note (`null`: there is none). */
  "publish.resolve": {
    params: { path: string; action: "cancel" | "adoptRemote" | "retry"; approvalId: string | null };
    result: PublishStatus;
  };
  "steps.list": { params: { path: string }; result: StepView[] };
  /** For a published Step (`id !== null`), `body` is what the caller displayed so an upstream edit is never toggled. */
  "steps.set": {
    params: { path: string; id: number | null; localIndex: number | null; body?: string; finished: boolean };
    result: StepView[];
  };
  /** On a published note the Step is created upstream at once, unless `draft` keeps it local until the next approved Publish. */
  "steps.addLocal": { params: { path: string; body: string; draft?: boolean }; result: StepView[] };
  /** Drop a draft Step that is not in eLabFTW yet. */
  "steps.removeLocal": { params: { path: string; localIndex: number; body?: string }; result: StepView[] };
  "attachments.list": { params: { path: string }; result: { local: OpenedNote["assets"]; remote: ElabUpload[] } };
  "comments.list": { params: { path: string } | { entityType: EntityType; id: number }; result: ElabComment[] };
  /** Posts to eLabFTW at once. */
  "comments.add": {
    params: ({ path: string } | { entityType: EntityType; id: number }) & { comment: string };
    result: ElabComment[];
  };
  /** Up to `MAX_CHUNK` bytes from `offset`. `localOnly`: an attachment that is neither pinned nor cached is refused, not fetched. */
  "asset.get": {
    params: AssetRef & { offset?: number; length?: number; version?: string; localOnly?: boolean };
    result: AssetBytes;
  };
  /** With `page`, from 1 on, the picture of that slide or Word page; `version` refuses a file that changed mid-read. */
  "asset.office": { params: AssetRef & { page?: number; version?: string }; result: OfficeView };
  "asset.peek": { params: AssetRef; result: FilePeek };
  /** Chunks of one upload, in order; the `done` one writes the file into `dir` of the notes folder. */
  "asset.put": {
    params: { uploadId: string; dir: string; name: string; offset: number; base64: string; done: boolean };
    result: UploadResult | null;
  };
  "relay.status": { params: Record<string, never>; result: RelayStatus };
  "relay.preflight": { params: { probeUrl?: string }; result: PreflightCheck[] };
  /** Deploy the relay Worker with a one-time Cloudflare token (used once, never stored or returned). */
  "relay.deploy": {
    params: { cfToken: string; slug?: string; accountId?: string };
    /** `accounts`: the token reaches several; nothing was deployed until one is chosen. */
    result: { status: RelayStatus; workersPaid: boolean | null } | { accounts: { id: string; name: string }[] };
  };
  "relay.pairing": { params: { open: boolean }; result: RelayStatus };
  "relay.decide": {
    params: { deviceId: string; attemptId: string; decision: DeviceAccess | "reject" };
    result: RelayStatus;
  };
  /** Takes effect at the device's next frame; its pairing and session stay. */
  "relay.setAccess": { params: { deviceId: string; access: DeviceAccess }; result: RelayStatus };
  "relay.revoke": { params: { deviceId: string }; result: RelayStatus };
  /** Reconnect and re-upload the SPA generation. */
  "relay.sync": { params: Record<string, never>; result: RelayStatus };
  /** Forget the relay (URL key); paired devices and the Worker in the Cloudflare account stay. */
  "relay.disconnect": { params: Record<string, never>; result: RelayStatus };
  "direct.status": { params: Record<string, never>; result: DirectStatus };
  /** Turning it on, or choosing what Tailscale devices may do, also accepts the Tailscale account logged in now. */
  "direct.set": {
    params: { enabled?: boolean; port?: number; tailscaleAccess?: TailscaleAccess };
    result: DirectStatus;
  };
  /** `null`: back to the common setting. Live sessions follow at once. */
  "direct.setNode": { params: { nodeId: string; access: NodeAccess | null }; result: DirectStatus };
  /** A code that registers one device within 24 hours, with nobody at the host. */
  "direct.invite": { params: { access: DeviceAccess }; result: { code: string; expiresAt: number } };
  "companion.status": { params: Record<string, never>; result: CompanionStatus };
  /** Open a folder (`""`: the notes folder) in another program. */
  "companion.open": { params: { id: ExternalAppId; dir: string }; result: { ok: true } };
  "companion.installSkill": {
    params: { replace?: boolean };
    result: { written: string[]; skipped: string[]; status: CompanionStatus };
  };
}

/**
 * The only methods callable over `.elabox/rpc.sock` / Named Pipe (external CLI and MCP clients).
 * Everything that mutates eLabFTW upstream (`publish.approve`, `publish.resolve`, remote Steps), administers
 * the relay, launches host apps, or spoofs GUI state (`ui.report`) is refused at the socket boundary.
 */
export const SOCKET_METHODS = [
  "session.info",
  "ui.here",
  "ui.openReview",
  "notes.list",
  "notes.open",
  "notes.save",
  "notes.append",
  "notes.create",
  "notes.setMeta",
  "files.list",
  "files.ref",
  "files.mkdir",
  "asset.put",
  "remote.list",
  "remote.refresh",
  "remote.view",
  "remote.duplicate",
  "remote.pin",
  "remote.unpin",
  "remote.pinNoteLinks",
  "remote.attachment",
  "search",
  "catalog",
  "publish.review",
  "publish.status",
  "steps.list",
  "steps.addLocal",
  "steps.removeLocal",
  "steps.set",
  "attachments.list",
  "comments.list",
] as const satisfies readonly RpcMethod[];

/**
 * Who may call a method from another device, whatever the transport. `read`: every device let in. `operate`: one the
 * host lets write. `host`: nobody remote. Checked on every frame against what the device may do at that moment.
 */
export const REMOTE_ACCESS = {
  "session.info": "read",
  "notes.list": "read",
  "notes.open": "read",
  "remote.list": "read",
  "remote.view": "read",
  search: "read",
  catalog: "read",
  "publish.status": "read",
  "steps.list": "read",
  "attachments.list": "read",
  "comments.list": "read",
  "asset.get": "read",
  "asset.office": "read",
  "asset.peek": "read",
  cards: "read",
  papers: "read",
  "bookings.list": "read",
  "bookings.create": "operate",
  "bookings.update": "operate",
  "bookings.delete": "operate",
  "history.list": "operate",
  "history.get": "operate",
  "history.seal": "operate",
  "notes.save": "operate",
  "notes.append": "operate",
  "notes.create": "operate",
  "notes.checkout": "operate",
  "notes.pull": "operate",
  "notes.setMeta": "operate",
  "notes.duplicate": "operate",
  "notes.delete": "operate",
  "files.list": "operate",
  "files.fresh": "operate",
  "remote.refresh": "operate",
  "remote.duplicate": "operate",
  "remote.pin": "operate",
  "remote.unpin": "operate",
  "remote.pinNoteLinks": "operate",
  "publish.review": "operate",
  "publish.approve": "operate",
  "publish.resolve": "operate",
  "steps.set": "operate",
  "steps.addLocal": "operate",
  "steps.removeLocal": "operate",
  "comments.add": "operate",
  "asset.put": "operate",
  "config.get": "host",
  "config.set": "host",
  "ui.report": "host",
  "ui.here": "host",
  "ui.openReview": "host",
  "files.ref": "host",
  "files.mkdir": "host",
  "remote.attachment": "host",
  "relay.status": "host",
  "relay.preflight": "host",
  "relay.deploy": "host",
  "relay.pairing": "host",
  "relay.decide": "host",
  "relay.setAccess": "host",
  "relay.revoke": "host",
  "relay.sync": "host",
  "relay.disconnect": "host",
  "direct.status": "host",
  "direct.set": "host",
  "direct.setNode": "host",
  "direct.invite": "host",
  "companion.status": "host",
  "companion.open": "host",
  "companion.installSkill": "host",
} as const satisfies Record<RpcMethod, DeviceAccess | "host">;

/** The methods that read one file, named by an `AssetRef`: what a device may see is decided file by file, alike for all. */
export const isAssetRead = (method: string): method is "asset.get" | "asset.office" | "asset.peek" =>
  method === "asset.get" || method === "asset.office" || method === "asset.peek";

export const allowedRemotely = (method: unknown, access: DeviceAccess): method is RpcMethod => {
  if (typeof method !== "string") return false;
  const need = Object.hasOwn(REMOTE_ACCESS, method) ? REMOTE_ACCESS[method as RpcMethod] : "host";
  return need === "read" || need === access;
};

export type RpcMethod = keyof RpcMethods;
export type RpcParams<M extends RpcMethod> = RpcMethods[M]["params"];
export type RpcResult<M extends RpcMethod> = RpcMethods[M]["result"];
export type RpcResponse<M extends RpcMethod> = { ok: true; result: RpcResult<M> } | { ok: false; error: string };

export type ServerEvent =
  | { type: "notes.changed"; path: string }
  /** A file that is not a note was written; `research:` itself: the research root came or went. */
  | { type: "file.changed"; path: string }
  | { type: "publish.changed"; path: string }
  /** With `entityType` and `id`: only that attachments of this entry are on the host now. */
  | { type: "remote.changed"; entityType?: EntityType; id?: number }
  /** A figure or data file may have come next to those of `note`. Host-local only: `files.fresh` says which. */
  | { type: "files.fresh"; note: string }
  /** Devices, pairing or the ways to connect changed. Host-local only: never forwarded to device sessions. */
  | { type: "relay.changed" }
  /** Host-local only: opens Publish Review in the local GUI. */
  | { type: "ui.openReview"; path: string; viewId?: string }
  /** Raised by the client itself when the connection is back, and by the host for its own window: anything may have changed. */
  | { type: "resync" };

/** The only server events forwarded to paired E2EE devices. */
export const RELAY_EVENTS = [
  "notes.changed",
  "file.changed",
  "remote.changed",
  "publish.changed",
] as const satisfies readonly ServerEvent["type"][];

export type { ElabStep };
