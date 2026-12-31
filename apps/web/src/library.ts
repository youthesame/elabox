import { entryRef } from "@elabox/notemd";
import {
  VISIBILITY,
  hasSharedTargets,
  levelOf,
  parsePerms,
  wallOn,
  type AssetRef,
  type ElabCatalogEntry,
  type ElabEntity,
  type EntityType,
  type NoteStatus,
  type NoteSummary,
  type RemoteSummary,
  type VisibilityLevel,
} from "@elabox/protocol";
import { baseName, stem } from "./files.ts";
import type { IconName } from "./icons.ts";
import { dayText, monthText, tr, type Words } from "./i18n.ts";

export interface RemoteRef {
  entityType: EntityType;
  id: number;
}
/** Experiments and resources number their entries independently: `experiments:12` is not `items:12`. */
export const remoteKey = (r: RemoteRef) => `${r.entityType}:${r.id}`;
export const KIND: Record<EntityType, Words> = { experiments: ["実験", "Experiment"], items: ["リソース", "Resource"] };

/** What an unpublished note is called. */
export const draftName = (t: EntityType | undefined) =>
  t === "items" ? tr("リソース下書き", "Resource draft") : tr("下書き", "Draft");

/** A record: a local note (or what it once was), or an entry that exists only in eLabFTW. */
export type RecordRef = { path: string; history?: true } | RemoteRef;
/** A file of the notes, the research folder or an entry. Its name says how it is shown. */
export interface FileTarget {
  file: AssetRef;
  name: string;
  /** Known to be an image (e.g. clicked from `<img>` in historical HTML without upload metadata). */
  image?: boolean;
}
/** Something a sheet can show. */
export type Target = RecordRef | FileTarget;
export const fileAt = (path: string): FileTarget => ({ file: { path }, name: baseName(path) });
export const targetKey = (t: Target) =>
  "file" in t ? `file:${JSON.stringify(t.file)}` : "path" in t ? (t.history ? "history:" : "") + t.path : remoteKey(t);
export function sameTarget(a: Target | null, b: Target | null): boolean {
  if (a === b) return a !== null;
  if (a === null || b === null) return false;
  if ("path" in a) return "path" in b && a.path === b.path && Boolean(a.history) === Boolean(b.history);
  if ("entityType" in a) return "entityType" in b && a.entityType === b.entityType && a.id === b.id;
  if (!("file" in b)) return false;
  const fa = a.file;
  const fb = b.file;
  if ("path" in fa) return "path" in fb && fa.path === fb.path;
  if ("reviewId" in fa) return "reviewId" in fb && fa.reviewId === fb.reviewId && fa.slotId === fb.slotId;
  return "uploadId" in fb && fa.entityType === fb.entityType && fa.id === fb.id && fa.uploadId === fb.uploadId;
}

export interface Item {
  entityType: EntityType;
  target: RecordRef;
  /** The eLabFTW entry; `null` while the note is an unpublished draft. */
  entity: RemoteRef | null;
  /** Empty for a note nobody has named yet. */
  title: string;
  author: string | null;
  /** Whether the signed-in account owns the entry (or the unpublished draft). */
  own: boolean;
  /** `YYYY-MM-DD` */
  date: string;
  /** Last change, local `YYYY-MM-DD hh:mm:ss` as eLabFTW writes it. */
  at: string;
  category: string | null;
  statusTitle: string | null;
  /** Its colour in eLabFTW's catalog. */
  statusColor: string | null;
  tags: string[];
  locked: boolean;
  /** Of a resource that can be booked: the longest time in minutes, `0` for any. */
  bookable: { maxMinutes: number } | null;
  /** The entries a local note links to, as `items/12`. */
  refs: string[];
  /** There is a local note; otherwise it is only in eLabFTW. */
  local: boolean;
  status: NoteStatus | null;
}

export const idOf = (item: Item) => (item.entity ? `#${item.entity.id}` : tr("下書き", "Draft"));

export type Place = "own" | "team" | "res";
/** One's own experiments and every local note; all that eLabFTW has, one's own included; the shared items. */
export const PLACES: { id: Place; icon: IconName; label: Words; has: (i: Item) => boolean }[] = [
  {
    id: "own",
    icon: "note",
    label: ["自分のノート", "My notes"],
    has: (i) => i.entityType === "experiments" && (i.own || i.local),
  },
  {
    id: "team",
    icon: "people",
    label: ["全員のノート", "All notes"],
    has: (i) => i.entityType === "experiments" && i.entity !== null,
  },
  { id: "res", icon: "flask", label: ["リソース", "Resources"], has: (i) => i.entityType === "items" },
];
export const itemIcon = (i: Item): IconName => (i.entityType === "items" ? "flask" : "note");

/** Local `YYYY-MM-DD`. */
export const localDate = (d: Date) => d.toLocaleDateString("sv-SE");

/** Unnamed notes are called by their generated file name (`2026-12-27-2`): that is not a title. */
export const noteTitle = (n: NoteSummary) =>
  n.title === stem(n.path) && /^\d{4}-\d\d-\d\d(-\d+)?$/.test(n.title) ? "" : n.title;

/** Every note and entry once, newest first. A local note stands for its entry. */
const svDateFmt = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const cmpAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function buildLibrary(
  notes: NoteSummary[],
  remote: RemoteSummary[],
  userid: number | null,
  statuses: Partial<Record<EntityType, ElabCatalogEntry[]>> = {},
  user: string | null = null,
  utcOffset?: number,
): Item[] {
  const statusMap: Record<EntityType, Map<string, string | null>> = {
    experiments: new Map((statuses.experiments ?? []).map((s) => [s.title, s.color ?? null])),
    items: new Map((statuses.items ?? []).map((s) => [s.title, s.color ?? null])),
  };
  const status = (type: EntityType, title: string | null | undefined) => ({
    statusTitle: title ?? null,
    statusColor: title ? (statusMap[type].get(title) ?? null) : null,
  });
  const entries = new Map(remote.map((r) => [remoteKey(r), r]));
  const local = (n: NoteSummary): Item => {
    const entity = n.entityId === null ? null : { entityType: n.entityType, id: n.entityId };
    const r = entity && entries.get(remoteKey(entity));
    const ms = Date.parse(n.modifiedAt);
    const at =
      utcOffset !== undefined && !Number.isNaN(ms)
        ? wallOn({ utcOffset }, ms)
        : Number.isNaN(ms)
          ? n.modifiedAt
          : svDateFmt.format(ms);
    return {
      entityType: n.entityType,
      target: { path: n.path },
      entity,
      title: noteTitle(n),
      author: r ? r.fullname : user,
      own: !r || r.userid === userid,
      date: n.meta.date ?? (r?.date || at.slice(0, 10)),
      at,
      category: n.meta.category ?? r?.categoryTitle ?? null,
      ...status(n.entityType, n.meta.status ?? r?.statusTitle),
      tags: n.meta.tags ?? r?.tags ?? [],
      locked: r?.locked ?? false,
      bookable: r?.bookable ?? null,
      refs: n.refs,
      local: true,
      status: n.status,
    };
  };
  const items = notes.map(local);
  const bound = new Set<string>();
  for (const i of items) if (i.entity) bound.add(remoteKey(i.entity));
  for (const r of remote) {
    if (bound.has(remoteKey(r))) continue;
    items.push({
      entityType: r.entityType,
      target: { entityType: r.entityType, id: r.id },
      entity: { entityType: r.entityType, id: r.id },
      title: r.title,
      author: r.fullname,
      own: r.userid === userid,
      date: r.date || r.modifiedAt.slice(0, 10),
      at: r.modifiedAt,
      category: r.categoryTitle,
      ...status(r.entityType, r.statusTitle),
      tags: r.tags,
      locked: r.locked,
      bookable: r.bookable ?? null,
      refs: [],
      local: false,
      status: null,
    });
  }
  return items.sort((a, b) => cmpAscii(b.date, a.date) || cmpAscii(b.at, a.at));
}

/** A published note whose latest edits are not in eLabFTW yet. */
export const unsynced = (i: Item) => i.entity !== null && i.status !== null && i.status !== "published";

/** Deterministic tie-breaker independent of `modifiedAt`, so same-day autosaves never reorder rows. */
export const stableOrder = (a: Item, b: Item) =>
  cmpAscii(b.date, a.date) ||
  (a.entity && b.entity && a.entity.entityType === b.entity.entityType
    ? a.entity.id - b.entity.id
    : cmpAscii(targetKey(a.target), targetKey(b.target)));

const ACTIVE_DAYS = 14;
const CANDIDATES = 12;
/** One's own experiments touched in the last two weeks: whichever of them has something left to do is in progress. */
export function activeCandidates(items: Item[], now = new Date()): Item[] {
  const since = svDateFmt.format(now.getTime() - ACTIVE_DAYS * 86_400_000);
  return items
    .filter((i) => i.entityType === "experiments" && i.own && !i.locked && i.at >= since)
    .toSorted((a, b) => cmpAscii(b.at.slice(0, 10), a.at.slice(0, 10)) || stableOrder(a, b)) // by day + stable key: typing moves nothing
    .slice(0, CANDIDATES);
}

/** Publish states that wait for the user, as they are named next to a note. */
const ATTENTION: Partial<Record<NoteStatus, Words>> = {
  conflict: ["Web でも編集あり", "Also edited on the Web"],
  needsReconciliation: ["送信結果を確認", "Check the result"],
  blockedLocked: ["ロック中", "Locked"],
  readFailed: ["読み込み失敗", "Could not load"],
};
export const attentionText = (s: NoteStatus) => {
  const words = ATTENTION[s];
  return words && tr(...words);
};

// ---------- order and filters of the list ----------

export type SortId =
  | "date"
  | "dateAsc"
  | "modified"
  | "modifiedAsc"
  | "status"
  | "statusDesc"
  | "category"
  | "categoryDesc"
  | "id"
  | "idAsc"
  | "title"
  | "titleDesc"
  | "author"
  | "authorDesc";
interface Sort {
  label: Words;
  /** What is compared; rows without it come last. */
  by: (i: Item) => string | number | null | undefined;
  desc?: boolean;
  /** ISO date/timestamp strings sort identically under ASCII code-point order without ICU overhead. */
  ascii?: true;
  /** Heading of a row: by what it is sorted, or by the day of that. Without it the list is one. */
  group?: "name" | "day";
}
export const SORTS: Record<SortId, Sort> = {
  date: { label: ["日付が新しい順", "Newest first"], by: (i) => i.date, desc: true, ascii: true, group: "day" },
  dateAsc: { label: ["日付が古い順", "Oldest first"], by: (i) => i.date, ascii: true, group: "day" },
  modified: { label: ["更新が新しい順", "Last updated first"], by: (i) => i.at, desc: true, ascii: true, group: "day" },
  modifiedAsc: { label: ["更新が古い順", "Last updated last"], by: (i) => i.at, ascii: true, group: "day" },
  status: { label: ["ステータス順", "By status"], by: (i) => i.statusTitle, group: "name" },
  statusDesc: {
    label: ["ステータスの逆順", "By status, reversed"],
    by: (i) => i.statusTitle,
    desc: true,
    group: "name",
  },
  category: { label: ["カテゴリ順", "By category"], by: (i) => i.category, group: "name" },
  categoryDesc: {
    label: ["カテゴリの逆順", "By category, reversed"],
    by: (i) => i.category,
    desc: true,
    group: "name",
  },
  id: { label: ["ID が大きい順", "Highest ID first"], by: (i) => i.entity?.id, desc: true },
  idAsc: { label: ["ID が小さい順", "Lowest ID first"], by: (i) => i.entity?.id },
  title: { label: ["タイトル順", "By title"], by: (i) => i.title || null },
  titleDesc: { label: ["タイトルの逆順", "By title, reversed"], by: (i) => i.title || null, desc: true },
  author: { label: ["著者順", "By author"], by: (i) => i.author, group: "name" },
  authorDesc: { label: ["著者の逆順", "By author, reversed"], by: (i) => i.author, desc: true, group: "name" },
};
/** Resources are looked up by what they are, notes by when they were written. */
export const DEFAULT_SORT: Record<Place, SortId> = { own: "date", team: "date", res: "category" };

const ja = new Intl.Collator("ja");
/** Rows in the order of `sort`; equal ones stay newest first. */
export function sortItems(items: Item[], sort: SortId): Item[] {
  const { by, desc, ascii } = SORTS[sort];
  return items.toSorted((a, b) => {
    const [x, y] = [by(a) ?? null, by(b) ?? null];
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    if (x === y) return 0;
    const d = typeof x === "number" ? x - Number(y) : ascii ? cmpAscii(x, String(y)) : ja.compare(x, String(y));
    return desc ? -d : d;
  });
}

/** The same under their headings; `""`: no heading. */
export function groupItems(items: Item[], sort: SortId, now = new Date()): [string, Item[]][] {
  const { by, group } = SORTS[sort];
  const today = localDate(now);
  const monday = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7)));
  const day = (d: string) => {
    if (d >= today) return d === today ? tr("今日", "Today") : tr("これから", "Upcoming");
    if (d >= monday) return tr("今週", "This week");
    const [y, m] = d.split("-");
    return monthText(Number(m), y === today.slice(0, 4) ? undefined : Number(y));
  };
  const groups = new Map<string, Item[]>();
  for (const i of sortItems(items, sort)) {
    const value = String(by(i) ?? tr("その他", "Other"));
    const label = group === "day" ? day(value.slice(0, 10)) : group === "name" ? value : "";
    const rows = groups.get(label);
    if (rows) rows.push(i);
    else groups.set(label, [i]);
  }
  return [...groups];
}

export type Facet = "saved" | "status" | "category" | "tag" | "author";
export interface Filter {
  facet: Facet;
  value: string;
}
/** How a row is saved. A filter keeps the Japanese words, whatever language shows them. */
const SAVED = {
  local: ["手元のノート", "Local notes"],
  web: ["Webのみ", "Web only"],
  unsynced: ["未反映あり", "Not in eLabFTW yet"],
} satisfies Record<string, Words>;
/** A value as it is shown: all but how a row is saved are the user's own words. */
export const facetText = ({ facet, value }: Filter) => {
  const words = facet === "saved" && Object.values(SAVED).find(([ja]) => ja === value);
  return words ? tr(words[0]!, words[1]!) : value;
};
/** What a row can be filtered by, and the values it has. */
export const FACETS: Record<Facet, { label: Words; of: (i: Item) => (string | null)[] }> = {
  saved: {
    label: ["保存状態", "Saved"],
    of: (i) => [SAVED[i.local ? "local" : "web"][0]!, i.local && i.status !== "published" ? SAVED.unsynced[0]! : null],
  },
  status: { label: ["ステータス", "Status"], of: (i) => [i.statusTitle] },
  category: { label: ["カテゴリ", "Category"], of: (i) => [i.category] },
  tag: { label: ["タグ", "Tags"], of: (i) => i.tags },
  author: { label: ["著者", "Author"], of: (i) => [i.author] },
};
const sameFilter = (a: Filter) => (b: Filter) => a.facet === b.facet && a.value === b.value;
export const hasFilter = (filters: Filter[], f: Filter) => filters.some(sameFilter(f));
/** `f` switched on or off. A row is saved in one way at a time, so that facet has one value. */
export const toggleFilter = (filters: Filter[], f: Filter): Filter[] =>
  hasFilter(filters, f)
    ? filters.filter((x) => !sameFilter(f)(x))
    : [...filters.filter((x) => f.facet !== "saved" || x.facet !== "saved"), f];
/** Every facet filtered by must have one of the chosen values. */
export function passes(i: Item, filters: Filter[]): boolean {
  if (filters.length === 0) return true;
  return filters.every(({ facet }) =>
    FACETS[facet].of(i).some((v) => v !== null && hasFilter(filters, { facet, value: v })),
  );
}

/** The values of `facet` and how many of `items` each would show, next to the filters on the other facets; most first. */
export function facetCounts(items: Item[], filters: Filter[], facet: Facet): [string, number][] {
  const others = filters.filter((f) => f.facet !== facet);
  // a value that is filtered by stays, so that it can be taken away
  const counts = new Map(filters.filter((f) => f.facet === facet).map((f) => [f.value, 0]));
  const ofFacet = FACETS[facet].of;
  const checkOthers = others.length > 0;
  for (const i of items) {
    if (checkOthers && !passes(i, others)) continue;
    const vals = ofFacet(i);
    if (vals.length === 1) {
      const v = vals[0];
      if (v !== null && v !== undefined) counts.set(v, (counts.get(v) ?? 0) + 1);
    } else if (vals.length > 1) {
      for (const v of new Set(vals)) if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
  }
  return [...counts].sort(([a, n], [b, m]) => m - n || ja.compare(a, b));
}

// ---------- links ----------

/** A row of リンク or 参照元. */
export interface LinkRow {
  target: RecordRef;
  icon: IconName;
  title: string;
  aside: string;
}
const entryRow = (target: RemoteRef, title: string | undefined): LinkRow => ({
  target,
  icon: target.entityType === "items" ? "flask" : "page",
  title: title || `#${target.id}`,
  aside: title ? `#${target.id}` : "",
});
const relatedRows = (type: EntityType, links: { entityid: number; title: string }[] = []) =>
  links.map((l) => entryRow({ entityType: type, id: l.entityid }, l.title));

/** The entries a record links to outside its text, as eLabFTW lists them. */
export const entryLinks = (e: ElabEntity | undefined): LinkRow[] => [
  ...relatedRows("experiments", e?.experiments_links),
  ...relatedRows("items", e?.items_links),
];

/** The entries a note links to: `explicit` ones of its frontmatter, then those only its text names. */
export function noteLinks(explicit: string[], inText: string[], entries: Item[]) {
  const rows = new Map<string, LinkRow & { explicit: boolean }>();
  for (const [i, link] of [...explicit, ...inText].entries()) {
    const ref = entryRef(link);
    if (!ref || rows.has(remoteKey(ref))) continue;
    const row = entryRow(ref, entries.find((e) => sameTarget(e.entity, ref))?.title);
    rows.set(remoteKey(ref), { ...row, explicit: i < explicit.length });
  }
  return [...rows.values()];
}

/** What links to `entry`: the entries eLabFTW knows of, and the local notes it does not know about yet. */
export function backlinks(entry: RemoteRef, e: ElabEntity | undefined, notes: NoteSummary[]): LinkRow[] {
  const remote = [
    ...relatedRows("experiments", e?.related_experiments_links),
    ...relatedRows("items", e?.related_items_links),
  ];
  const known = new Set([entry, ...remote.map((r) => r.target)].map(targetKey));
  const local = notes.flatMap((n): LinkRow[] => {
    if (!n.refs.includes(`${entry.entityType}/${entry.id}`)) return [];
    if (n.entityId !== null && known.has(remoteKey({ entityType: n.entityType, id: n.entityId }))) return [];
    const aside = n.entityId === null ? tr("下書き", "Draft") : `#${n.entityId}`;
    return [{ target: { path: n.path }, icon: "note", title: noteTitle(n) || tr("無題", "Untitled"), aside }];
  });
  return [...remote, ...local];
}

const searchHaystack = new WeakMap<Item, string>();
function haystackOf(i: Item): string {
  let s = searchHaystack.get(i);
  if (s === undefined) {
    const parts = [i.title, i.entity ? `#${i.entity.id}` : "", i.author ?? "", i.category ?? ""];
    for (let k = 0; k < i.tags.length; k++) parts.push(`#${i.tags[k]!}`);
    s = parts.join("\0").toLowerCase();
    searchHaystack.set(i, s);
  }
  return s;
}

export function matches(i: Item, q: string): boolean {
  const needle = q.toLowerCase();
  if (!needle) return true;
  if (!needle.includes("\0")) return haystackOf(i).includes(needle);
  return [i.title, i.entity && `#${i.entity.id}`, i.author, i.category, ...i.tags.map((t) => `#${t}`)].some((x) =>
    x?.toLowerCase().includes(needle),
  );
}

// ---------- how values read ----------

let cachedYear = 0;
let cachedYearAt = 0;
function currentYear(): number {
  const now = Date.now();
  if (now - cachedYearAt > 60_000) {
    cachedYear = new Date(now).getFullYear();
    cachedYearAt = now;
  }
  return cachedYear;
}

export const shortDate = (d: string, now?: Date) => {
  const [y, m, day] = d.split("-");
  const year = now ? now.getFullYear() : currentYear();
  return dayText(Number(day), Number(m), Number(y) === year ? undefined : Number(y));
};

export const WHO: Record<VisibilityLevel, Words> = {
  owner: ["自分", "Only I"],
  "owner+admin": ["自分と管理者", "Admins and I"],
  team: ["チーム", "Team"],
  account: ["全ユーザー", "All users"],
  public: ["誰でも", "Anyone"],
};
export const LEVELS = Object.keys(VISIBILITY) as VisibilityLevel[];
export const levelName = (base: number): VisibilityLevel => levelOf(base) ?? "owner";
export const visibilityText = (read: VisibilityLevel, write: VisibilityLevel, shared = false) => {
  const base =
    read === "owner"
      ? tr("自分のみ", "Only me")
      : read === "team" && write === "team"
        ? tr("チーム共同編集", "Team can edit")
        : tr(`${WHO[read][0]}閲覧・${WHO[write][0]}編集`, `${WHO[read][1]} can view · ${WHO[write][1]} can edit`);
  return shared ? tr(`${base}・個別共有あり`, `${base} · Shared individually`) : base;
};

export type RawVisibility = { read: VisibilityLevel; write: VisibilityLevel; shared: boolean } | "invalid";

/** Effective visibility declared via raw frontmatter `permissions:`, or `null` when `permissions` is absent. */
export function rawVisibility(raw: Record<string, unknown>): RawVisibility | null {
  if (!Object.hasOwn(raw, "permissions")) return null;
  const p = parsePerms(raw.permissions);
  if (!p) return "invalid";
  return {
    read: levelName(p.canread_base),
    write: levelName(p.canwrite_base),
    shared: hasSharedTargets(p.canread, p.canwrite),
  };
}
