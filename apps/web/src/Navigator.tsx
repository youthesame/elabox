import {
  memo,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import type { Card, RpcResult, SearchHit } from "@elabox/protocol";
import { useCards } from "./cards.ts";
import { Gallery } from "./Gallery.tsx";
import {
  DEFAULT_SORT,
  FACETS,
  PLACES,
  SORTS,
  activeCandidates,
  facetCounts,
  facetText,
  groupItems,
  hasFilter,
  idOf,
  matches,
  passes,
  remoteKey,
  shortDate,
  sortItems,
  stableOrder,
  targetKey,
  toggleFilter,
  unsynced,
  type Facet,
  type Filter,
  type Item,
  type Place,
  type SortId,
  type RecordRef,
  type Target,
} from "./library.ts";
import { Hit, RowTitle, Signs, StatusDot, attention, rowClass, type RowProps } from "./rows.tsx";
import { onServerEvent, rpc } from "./rpc.ts";
import {
  Dot,
  Icon,
  IconButton,
  MenuItem,
  PopButton,
  Segmented,
  isColor,
  isEnter,
  isIme,
  shortcut,
  usePersisted,
} from "./ui.tsx";
import { UpdatePill } from "./UpdatePill.tsx";
import { tr, trError, useLocale, type Words } from "./i18n.ts";

const SEARCH_DEBOUNCE_MS = 150;
/** Rows, or cards, drawn at first, and again each time the end of the list comes near. */
const PAGE = 200;
const CARD_PAGE = 60;
const ACTIVE: Words = ["進行中", "In progress"];
const MAX_ACTIVE = 5;
const NO_ITEMS: Item[] = [];
const NEAR_END_PX = 600;
const NO_FILTERS: Filter[] = [];

/** How far the steps are, in the colour of the status. */
const Ring = ({ item, steps: { done, total } }: { item: Item; steps: NonNullable<Card["steps"]> }) => {
  const label = [
    item.statusTitle && tr(`状態: ${item.statusTitle}`, `Status: ${item.statusTitle}`),
    tr(`手順 ${done} / ${total}`, `Steps ${done} / ${total}`),
  ]
    .filter(Boolean)
    .join(tr("、", ","));
  return (
    <svg className="ring" viewBox="0 0 12 12" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx="6" cy="6" r="4.75" />
      <circle
        cx="6"
        cy="6"
        r="4.75"
        pathLength={total}
        strokeDasharray={`${done} ${total}`}
        style={isColor(item.statusColor) ? { stroke: `#${item.statusColor.replace("#", "")}` } : undefined}
      />
    </svg>
  );
};

const Row = memo(function Row({
  byCategory,
  filters,
  steps,
  use,
  ...p
}: RowProps & {
  /** Of a resource somebody uses right now: until when, and who. */
  use?: string;
  /** In progress: how far it is, and what comes next. */
  steps?: Card["steps"];
  /** Its category is the heading already. */
  byCategory: boolean;
  filters: Filter[];
}) {
  useLocale();
  const { item, q, snippet, onPick } = p;
  // the colour alone says the status; without one its name does
  const dot = item.statusTitle !== null && isColor(item.statusColor);
  const next = steps &&
    steps.done < steps.total && [tr(`次: ${steps.next}`, `Next: ${steps.next}`), `${steps.done}/${steps.total}`];
  const facts: ReactNode[] =
    next ||
    [
      <Hit text={idOf(item)} q={q} />,
      use,
      attention(item),
      !dot && item.statusTitle,
      !item.own && item.author && <Hit text={item.author} q={q} />,
      item.entityType === "experiments" && shortDate(item.date),
      !byCategory && item.category,
      // tags are named only to say why the row is here
      ...item.tags
        .filter(
          (t) =>
            (q && `#${t}`.toLowerCase().includes(q.toLowerCase())) || hasFilter(filters, { facet: "tag", value: t }),
        )
        .map((t) => <Hit text={`#${t}`} q={q} />),
    ].filter(Boolean);
  return (
    <div className={rowClass(p)} onClick={() => onPick(item.target)}>
      <span className="h">
        {steps ? <Ring item={item} steps={steps} /> : dot && <StatusDot item={item} />}
        <RowTitle {...p} />
        <Signs item={item} />
      </span>
      <span className={`s num${next ? " next" : ""}`}>
        {facts.map((f, i) => (
          <span key={i} className="el">
            {f}
          </span>
        ))}
      </span>
      {snippet && (
        <span className="s el">
          <Hit text={snippet} q={q} />
        </span>
      )}
    </div>
  );
});

/** The columns of the overview, each with the order its heading gives and the one a second click gives. */
const COLUMNS: { id: string; label: Words; sorts?: [SortId, SortId] }[] = [
  { id: "status", label: ["状態", "Status"], sorts: ["status", "statusDesc"] },
  { id: "title", label: ["タイトル", "Title"], sorts: ["title", "titleDesc"] },
  { id: "category", label: ["カテゴリ", "Category"], sorts: ["category", "categoryDesc"] },
  { id: "author", label: ["著者", "Author"], sorts: ["author", "authorDesc"] },
  { id: "date", label: ["日付", "Date"], sorts: ["date", "dateAsc"] },
  { id: "tags", label: ["タグ", "Tags"] },
  { id: "signs", label: ["", ""] },
];

const WideRow = memo(function WideRow({
  onEnter,
  ...p
}: RowProps & {
  /** Enter on the row. */
  onEnter: (t: RecordRef) => void;
}) {
  useLocale();
  const { item, q, snippet, onPick } = p;
  return (
    <tr
      className={rowClass(p)}
      tabIndex={-1} // a click gives it the keyboard
      onClick={() => onPick(item.target)}
      onKeyDown={(e) => {
        if (!isEnter(e)) return;
        e.preventDefault();
        onEnter(item.target);
      }}
    >
      <td className="c-status">
        {item.statusTitle && (
          <>
            <StatusDot item={item} />
            <span className="nm">{item.statusTitle}</span>
          </>
        )}
      </td>
      <td className="c-title">
        <RowTitle {...p} />
        <span className="m num">
          <Hit text={idOf(item)} q={q} />
        </span>
        {snippet && (
          <span className="m">
            <Hit text={snippet} q={q} />
          </span>
        )}
      </td>
      <td className="c-category">{item.category}</td>
      <td className="c-author">{item.author && <Hit text={item.author} q={q} />}</td>
      <td className="c-date num">{shortDate(item.date)}</td>
      <td className="c-tags">
        <Hit text={item.tags.map((t) => `#${t}`).join(" ")} q={q} />
      </td>
      <td className="c-signs">
        {attention(item)}
        <Signs item={item} />
      </td>
    </tr>
  );
});

/** A filter as it is written in the menu and on its chip. */
const Face = ({ filter: { facet, value }, color }: { filter: Filter; color?: string | null }) => (
  <>
    {facet === "status" && <Dot color={color} />}
    {facet === "tag" && "#"}
    {facetText({ facet, value })}
  </>
);

/** Values listed per facet before “ほか”; with more in all there is a field to find one. */
const FEW = 8;

export interface LinkedFilter {
  label: string;
  has: (i: Item) => boolean;
  loading: boolean;
  onClear: () => void;
}

function FilterMenu({
  items,
  facets,
  filters,
  colors,
  canClear,
  onFilter,
  onClear,
}: Pick<ToolsProps, "items" | "filters" | "onFilter"> & {
  facets: Facet[];
  colors: Map<string | null, string | null>;
  canClear: boolean;
  onClear: () => void;
}) {
  const [query, setQuery] = useState("");
  const [unfolded, setUnfolded] = useState<Facet[]>([]);
  /** Those on when the menu opened come first; a click moves nothing under the pointer. */
  const [pinned] = useState(filters);
  const needle = query.trim().toLowerCase();
  const lists = facets.map((facet) => {
    const first = ([value]: [string, number]) => Number(hasFilter(pinned, { facet, value }));
    return { facet, values: facetCounts(items, filters, facet).toSorted((a, b) => first(b) - first(a)) };
  });
  return (
    <>
      {(needle || lists.some((l) => l.values.length > FEW)) && (
        <input
          className="in"
          autoFocus
          value={query}
          placeholder={tr("条件を探す", "Find a filter")}
          aria-label={tr("条件を探す", "Find a filter")}
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      <MenuItem icon="x" disabled={!canClear} onClick={onClear}>
        {tr("すべて解除", "Clear all")}
      </MenuItem>
      {lists.map(({ facet, values }) => {
        const on = (value: string) => hasFilter(filters, { facet, value });
        const found = values.filter(([v]) => on(v) || facetText({ facet, value: v }).toLowerCase().includes(needle));
        const shown = needle || unfolded.includes(facet) ? found : found.filter(([v], i) => i < FEW || on(v));
        return (
          found.length > 0 && (
            <section key={facet}>
              <h4>{tr(...FACETS[facet].label)}</h4>
              {shown.map(([value, count]) => (
                <MenuItem
                  key={value}
                  on={on(value)}
                  aside={String(count)}
                  onClick={() => onFilter(toggleFilter(filters, { facet, value }))}
                >
                  <Face filter={{ facet, value }} color={colors.get(value)} />
                </MenuItem>
              ))}
              {shown.length < found.length && (
                <MenuItem onClick={() => setUnfolded([...unfolded, facet])}>
                  <span className="m">
                    {tr(`ほか ${found.length - shown.length} 件`, `${found.length - shown.length} more`)}
                  </span>
                </MenuItem>
              )}
            </section>
          )
        );
      })}
    </>
  );
}

interface ToolsProps {
  /** What the place has for the search: these are counted and can be filtered. */
  items: Item[];
  place: Place;
  sort: SortId;
  filters: Filter[];
  linkedFrom?: LinkedFilter | null;
  onSort: (s: SortId) => void;
  onFilter: (f: Filter[]) => void;
  /** In front of them. */
  lead?: ReactNode;
}
/** Sort and filter of one place, with the filters that are on. */
function Tools({ items, place, sort, filters, linkedFrom, onSort, onFilter, lead }: ToolsProps) {
  const { colors, multipleAuthors } = useMemo(() => {
    const colors = new Map<string | null, string | null>();
    let firstAuthor: string | null = null;
    let multipleAuthors = false;
    for (const i of items) {
      if (i.statusTitle !== null) colors.set(i.statusTitle, i.statusColor);
      if (!multipleAuthors && i.author) {
        if (firstAuthor === null) firstAuthor = i.author;
        else if (firstAuthor !== i.author) multipleAuthors = true;
      }
    }
    return { colors, multipleAuthors };
  }, [items]);
  // one's own notes have one author unless a global search spans others too
  const offered = (id: string) => place !== "own" || multipleAuthors || !id.startsWith("author");
  const chipCount = filters.length + (linkedFrom ? 1 : 0);
  const clearAll = () => {
    onFilter([]);
    linkedFrom?.onClear();
  };
  return (
    <>
      <div className="tools">
        {lead}
        <span className="el">{tr(...SORTS[sort].label)}</span>
        <span className="sp" />
        <PopButton
          className="ib"
          label={tr("並び替え", "Sort")}
          content={(close) =>
            (Object.keys(SORTS) as SortId[])
              // the reverse of a name is for the headings of the overview
              .filter((id) => id === sort || (offered(id) && !id.endsWith("Desc")))
              .map((id) => (
                <MenuItem
                  key={id}
                  on={id === sort}
                  onClick={() => {
                    close();
                    onSort(id);
                  }}
                >
                  {tr(...SORTS[id].label)}
                </MenuItem>
              ))
          }
        >
          <Icon name="sort" />
        </PopButton>
        <PopButton
          className={`ib${chipCount ? " on" : ""}`}
          label={tr("絞り込み", "Filter")}
          panel="pick"
          content={() => (
            <FilterMenu
              items={items}
              facets={(Object.keys(FACETS) as Facet[]).filter(offered)}
              filters={filters}
              colors={colors}
              canClear={chipCount > 0}
              onFilter={onFilter}
              onClear={clearAll}
            />
          )}
        >
          <Icon name="filter" />
        </PopButton>
      </div>
      {chipCount > 0 && (
        <div className="chips">
          {linkedFrom && (
            <span className="chip">
              {linkedFrom.label}
              <button
                type="button"
                aria-label={tr(`${linkedFrom.label} の絞り込みを外す`, `Remove the filter ${linkedFrom.label}`)}
                onClick={linkedFrom.onClear}
              >
                <Icon name="x" />
              </button>
            </span>
          )}
          {filters.map((f) => (
            <span key={f.facet + f.value} className="chip">
              <Face filter={f} color={colors.get(f.value)} />
              <button
                type="button"
                aria-label={tr(`${facetText(f)} の絞り込みを外す`, `Remove the filter ${facetText(f)}`)}
                onClick={() => onFilter(toggleFilter(filters, f))}
              >
                <Icon name="x" />
              </button>
            </span>
          ))}
          {chipCount > 1 && (
            <button type="button" className="clear" onClick={clearAll}>
              {tr("すべて解除", "Clear all")}
            </button>
          )}
        </div>
      )}
    </>
  );
}

const SIDE_WIDTH = 264;
const clampWidth = (w: number) => Math.max(220, Math.min(440, w));

/** The right border of the docked list, dragged to make it wider. The list starts at the window's left edge. */
function Grip({ onDrag, onWidth }: { onDrag: (on: boolean) => void; onWidth: (w: number) => void }) {
  return (
    <div
      className="grip"
      role="separator"
      aria-orientation="vertical"
      aria-label={tr("一覧の幅", "List width")}
      title={tr("ドラッグで幅を変更、ダブルクリックで元の幅に戻す", "Drag to resize, double-click to reset")}
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        onDrag(true);
      }}
      onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && onWidth(clampWidth(e.clientX))}
      onLostPointerCapture={() => onDrag(false)}
      onDoubleClick={() => onWidth(SIDE_WIDTH)}
    />
  );
}

export const Navigator = memo(function Navigator({
  items,
  loading,
  error,
  shown,
  place,
  query,
  session,
  over,
  wide,
  linkedFrom,
  inputRef,
  onPlace,
  onQuery,
  onPick,
  onEnter,
  onNew,
  onFiles,
  inUse,
  booking,
  onBookings,
  onSettings,
  onHide,
  onWide,
  onBeforeRestart,
}: {
  items: Item[];
  loading: boolean;
  error: string | null;
  /** What the sheets show now. */
  shown: (Target | null)[];
  place: Place;
  query: string;
  session: RpcResult<"session.info"> | null;
  /** Lying over the sheets instead of beside them. */
  over: boolean;
  /** The overview: a table, or cards, in place of the note being written. */
  wide: boolean;
  /** Entries and notes that link to a chosen target. */
  linkedFrom?: LinkedFilter | null;
  inputRef: RefObject<HTMLInputElement | null>;
  onPlace: (p: Place) => void;
  onQuery: (q: string) => void;
  /** A click on a row. */
  onPick: (t: RecordRef) => void;
  /** Enter on a row. */
  onEnter: (t: RecordRef) => void;
  /** `null` on a device that may only read. */
  onNew: (() => void) | null;
  onFiles: (() => void) | null;
  /** Who uses which resource now, by its id. */
  inUse: Map<number, string>;
  /** The bookings are on the sheet. */
  booking: boolean;
  /** Show the bookings; `null` when nothing can be booked. */
  onBookings: (() => void) | null;
  onSettings: () => void;
  onHide: () => void;
  onWide: () => void;
  /** Write the open note to disk; `false` when it could not be. */
  onBeforeRestart: () => Promise<boolean>;
}) {
  const locale = useLocale();
  const [cur, setCur] = useState(-1);
  const [view, setView] = usePersisted<"table" | "cards">("elabox.wideView", "table");
  const gallery = wide && view === "cards";
  const page = gallery ? CARD_PAGE : PAGE;
  const [pages, setPages] = useState(1);
  const limit = pages * page;
  const [hits, setHits] = useState<{ q: string; rows: SearchHit[] }>({ q: "", rows: [] });
  const [sorts, setSorts] = usePersisted<Partial<Record<Place, SortId>>>("elabox.sort", {});
  const sort = sorts[place] ?? DEFAULT_SORT[place];
  const setSort = (s: SortId) => setSorts({ ...sorts, [place]: s });
  const [allFilters, setAllFilters] = useState<Partial<Record<Place, Filter[]>>>({});
  const filters = allFilters[place] ?? NO_FILTERS;
  const [width, setWidth] = usePersisted("elabox.sideWidth", SIDE_WIDTH);
  const [dragging, setDragging] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const deferredQuery = useDeferredValue(query);
  const q = deferredQuery.trim();
  const [searchRev, setSearchRev] = useState(0);
  useEffect(() => {
    if (!q) return;
    return onServerEvent((ev) => {
      if (
        ev.type === "notes.changed" ||
        ev.type === "publish.changed" ||
        ev.type === "remote.changed" ||
        ev.type === "resync"
      )
        setSearchRev((n) => n + 1);
    });
  }, [q]);
  // titles, authors and tags answer at once; words inside the text follow from the server's index
  useEffect(() => {
    if (!q) return;
    let live = true;
    const t = setTimeout(() => {
      rpc("search", { q }).then(
        (rows) => live && setHits({ q, rows }),
        () => {},
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, searchRev]);
  useEffect(() => {
    setCur(-1);
    setPages(1);
    list.current!.scrollTop = 0;
  }, [q, place, sort, filters, wide, view, linkedFrom?.label]);

  /** What the search finds, with the words around it when only the text has them. */
  const found = useMemo(() => {
    const out = new Map<Item, string | undefined>();
    for (const i of items) if (!q || matches(i, q)) out.set(i, undefined);
    if (!q || hits.q !== q) return out;
    const at = new Map(items.flatMap((i) => [i.target, i.entity ?? i.target].map((t) => [targetKey(t), i])));
    for (const h of hits.rows) {
      const i = at.get(h.kind === "local" ? h.ref : remoteKey({ entityType: h.entityType, id: h.id! }));
      if (i && !out.has(i)) out.set(i, h.snippet.replace(/<[^>]*>|[[\]]/g, "").replace(/\s+/g, " "));
    }
    return out;
  }, [items, q, hits]);
  const pool = useMemo(() => (linkedFrom ? [...found.keys()].filter(linkedFrom.has) : null), [found, linkedFrom]);
  const { has } = PLACES.find((p) => p.id === place)!;
  const here = useMemo(() => pool ?? [...found.keys()].filter(has), [pool, found, has]);
  const filterPool = useMemo(() => pool ?? (q ? [...found.keys()] : here), [pool, q, found, here]);
  const focus = place === "own" && !wide && !q && !filters.length && !linkedFrom && sort === "date";
  const candidates = useMemo(() => (focus ? activeCandidates(items) : NO_ITEMS), [focus, items]);
  const card = useCards(candidates.map((i) => i.target));
  const stepsOf = (i: Item) => card(i.target)?.steps ?? null;
  const open = (i: Item) => {
    const steps = stepsOf(i);
    return unsynced(i) || i.entity === null || (steps !== null && steps.done < steps.total);
  };
  // the most recent ones, in stable experiment-date order so autosaving never reorders rows
  const active = candidates.filter(open).slice(0, MAX_ACTIVE).toSorted(stableOrder);
  const activeKeys = active.map((i) => targetKey(i.target)).join("\n");
  /** A search goes on beyond the place it starts in; the filters hold everywhere. */
  const groups = useMemo((): [string, Item[]][] => {
    if (!q) {
      const rows = here.filter((i) => passes(i, filters));
      if (wide && !gallery) return [["", sortItems(rows, sort)]];
      if (!active.length) return groupItems(rows, sort);
      return [
        [tr(...ACTIVE), active],
        ...groupItems(
          rows.filter((i) => !active.includes(i)),
          sort,
        ),
      ];
    }
    const left = new Set((pool ?? [...found.keys()]).filter((i) => passes(i, filters)));
    const take = (label: string, of: (i: Item) => boolean): [string, Item[]] => {
      const rows = [...left].filter(of);
      for (const i of rows) left.delete(i);
      return [label, sortItems(rows, sort)];
    };
    return [
      ...PLACES.toSorted((a, b) => Number(b.id === place) - Number(a.id === place)).map((p) =>
        take(tr(...p.label), (i) => found.get(i) === undefined && p.has(i)),
      ),
      take(tr("本文に含む", "In the text"), () => true),
    ].filter(([, rows]) => rows.length > 0);
  }, [q, here, pool, found, filters, sort, wide, gallery, place, activeKeys, locale]);
  const rows = useMemo(() => groups.flatMap(([, g]) => g), [groups]);
  useEffect(() => {
    list.current?.querySelector(".cur")?.scrollIntoView?.({ block: "nearest" });
  }, [cur]);
  const shownKeys = useMemo(() => {
    const s = new Set<string>();
    for (const t of shown) if (t !== null) s.add(targetKey(t));
    return s;
  }, [shown]);
  let n = 0;
  const drawn = groups.map(([label, g]) => {
    const from = n;
    n += g.length;
    return {
      label,
      rows: g.slice(0, Math.max(0, limit - from)).map((item, i) => {
        const key = targetKey(item.target);
        return {
          key,
          item,
          q,
          snippet: found.get(item),
          current: from + i === cur,
          selected: shownKeys.has(key),
          onPick,
        };
      }),
    };
  });
  return (
    <aside
      className={`side${over ? " over" : ""}${dragging ? " drag" : ""}`}
      style={{ "--side-width": `${clampWidth(width)}px` } as CSSProperties}
      aria-label={tr("一覧", "List")}
    >
      {!over && !wide && <Grip onDrag={setDragging} onWidth={setWidth} />}
      <div className="stop">
        <UpdatePill onBeforeRestart={onBeforeRestart} />
        <IconButton
          icon="table"
          label={`${wide ? tr("一覧を狭める", "Narrow list") : tr("一覧を広げる", "Widen list")} (${shortcut("Shift+\\")})`}
          active={wide}
          onClick={onWide}
        />
        {!wide && (
          <IconButton
            icon="panelLeft"
            label={tr(`一覧を隠す (${shortcut("\\")})`, `Hide list (${shortcut("\\")})`)}
            onClick={onHide}
          />
        )}
      </div>
      <div className="find">
        <label>
          <Icon name="search" />
          <input
            ref={inputRef}
            value={query}
            placeholder={tr("検索", "Search")}
            aria-label={tr("題名・#ID・著者・タグ・試薬で検索", "Search titles, #IDs, authors, tags and reagents")}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => onQuery(e.target.value)}
            onKeyDown={(e) => {
              if (isIme(e)) return;
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const next = Math.max(0, Math.min(rows.length - 1, cur + (e.key === "ArrowDown" ? 1 : -1)));
                setCur(next);
                setPages(Math.max(pages, Math.ceil((next + page / 2) / page)));
              } else if (e.key === "Enter") {
                const item = rows[Math.max(0, cur)];
                if (item) onEnter(item.target);
              } else if (e.key === "Escape" && query) {
                e.preventDefault();
                onQuery("");
              }
            }}
          />
          {!query && <kbd>{shortcut("K")}</kbd>}
        </label>
        {onNew && <IconButton icon="plus" label={tr("新しいノート", "New note")} onClick={onNew} />}
      </div>
      <nav className="places">
        {PLACES.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-current={p.id === place}
            onClick={() => {
              onQuery("");
              linkedFrom?.onClear();
              onPlace(p.id);
            }}
          >
            <Icon name={p.icon} />
            {tr(...p.label)}
          </button>
        ))}
        {onBookings && (
          <button type="button" aria-current={booking} onClick={onBookings}>
            <Icon name="calendar" />
            {tr("予約", "Bookings")}
          </button>
        )}
        {onFiles && (
          <button type="button" onClick={onFiles}>
            <Icon name="folder" />
            {tr("研究フォルダ", "Research folder")}
            <span className="sp" />
            <kbd>{shortcut("O")}</kbd>
          </button>
        )}
      </nav>
      <Tools
        items={filterPool}
        place={place}
        sort={sort}
        filters={filters}
        linkedFrom={linkedFrom}
        onSort={setSort}
        onFilter={(f) => setAllFilters({ ...allFilters, [place]: f })}
        lead={
          wide && (
            <Segmented
              label={tr("表示", "View")}
              value={view}
              options={[
                { value: "table", label: tr("表", "Table") },
                { value: "cards", label: tr("カード", "Cards") },
              ]}
              onChange={setView}
            />
          )
        }
      />
      <div
        className="list"
        ref={list}
        onScroll={({ currentTarget: e }) => {
          if (limit < rows.length && e.scrollHeight - e.scrollTop - e.clientHeight < NEAR_END_PX) setPages(pages + 1);
        }}
      >
        {error && <p className="error none">{trError(error)}</p>}
        {gallery ? (
          <Gallery groups={drawn} scroller={list} onEnter={onEnter} />
        ) : wide ? (
          <table>
            <thead>
              <tr>
                {COLUMNS.map(({ id, label, sorts }) => (
                  <th
                    key={id}
                    className={`c-${id}`}
                    scope="col"
                    aria-sort={sorts?.includes(sort) ? (SORTS[sort].desc ? "descending" : "ascending") : undefined}
                  >
                    {sorts ? (
                      <button type="button" onClick={() => setSort(sorts[sort === sorts[0] ? 1 : 0])}>
                        {tr(...label)}
                        {sorts.includes(sort) && <Icon name="chevronDown" />}
                      </button>
                    ) : (
                      tr(...label)
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            {drawn.map(({ label, rows }) => (
              <tbody key={label}>
                {label && rows.length > 0 && (
                  <tr>
                    <th colSpan={COLUMNS.length} scope="rowgroup">
                      {label}
                    </th>
                  </tr>
                )}
                {rows.map(({ key, ...p }) => (
                  <WideRow key={key} {...p} onEnter={onEnter} />
                ))}
              </tbody>
            ))}
          </table>
        ) : (
          drawn.map(
            ({ label, rows }) =>
              rows.length > 0 && (
                <section key={label}>
                  {label && <h3>{label}</h3>}
                  {rows.map(({ key, ...p }) => (
                    <Row
                      key={key}
                      {...p}
                      byCategory={!q && sort.startsWith("category")}
                      filters={filters}
                      steps={label === tr(...ACTIVE) ? stepsOf(p.item) : null}
                      use={p.item.bookable ? inUse.get(p.item.entity!.id) : undefined}
                    />
                  ))}
                </section>
              ),
          )
        )}
        {!rows.length && !error && (
          <p className="m none">
            {loading || linkedFrom?.loading
              ? tr("読み込んでいます", "Loading")
              : filters.length
                ? tr("条件に合うものはありません", "Nothing matches the filters")
                : q
                  ? tr(`「${q}」に一致するものはありません`, `Nothing matches “${q}”`)
                  : linkedFrom
                    ? tr("条件に合うものはありません", "Nothing matches the filters")
                    : place === "own" && onNew
                      ? tr("＋ で最初のノートを書きはじめます", "Start your first note with +")
                      : tr("まだありません", "Nothing here yet")}
          </p>
        )}
      </div>
      <div className="foot">
        {session?.online === false && (
          <span className="st" role="status" title={session.baseUrl}>
            <i className="dot no" />
            <span className="el">{tr("eLabFTW に接続できません", "Cannot reach eLabFTW")}</span>
          </span>
        )}
        <span className="sp" />
        <IconButton
          icon="settings"
          label={tr(`設定 (${shortcut(",")})`, `Settings (${shortcut(",")})`)}
          onClick={onSettings}
        />
      </div>
    </aside>
  );
});
