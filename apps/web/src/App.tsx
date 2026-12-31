import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Booking,
  CompanionStatus,
  EntityType,
  ExternalAppId,
  RemoteSummary,
  RemoteView,
  ServerEvent,
  UiReportParams,
  UiSelection,
} from "@elabox/protocol";
import { dayOf, inUse, useBookings, useNow, type Bookable } from "./bookings.ts";
import { BookmarksCtx } from "./Bookmark.tsx";
import { BookingHost, BookingView } from "./Bookings.tsx";
import type { Mention } from "./editor/extensions.ts";
import { randomUuid } from "./compat.ts";
import { EntryPane, NotePane } from "./EntryPane.tsx";
import { RESEARCH, baseName, dirName, joinPath } from "./files.ts";
import { FilesSheet } from "./FilesSheet.tsx";
import { FilePane, PreviewHost } from "./FileView.tsx";
import { HistoryPane } from "./HistoryPane.tsx";
import {
  backlinks,
  buildLibrary,
  itemIcon,
  matches,
  noteTitle,
  remoteKey,
  sameTarget,
  targetKey,
  type FileTarget,
  type Item,
  type Place,
  type RecordRef,
  type RemoteRef,
  type Target,
} from "./library.ts";
import { Navigator } from "./Navigator.tsx";
import { NoteEditor } from "./NoteEditor.tsx";
import { OpenWith } from "./OpenWith.tsx";
import { PeekHost, dismissPeek, isPeekShown } from "./PeekCard.tsx";
import { FigureCtx, closePreview } from "./Previews.tsx";
import { PublishSheet } from "./PublishSheet.tsx";
import { useReview, type EditorApi, type EditorState } from "./review.ts";
import { cachedCatalog, clearCatalogCache, onServerEvent, rpc } from "./rpc.ts";
import { RailCtx, type RailView } from "./Sections.tsx";
import { SettingsView, type SettingsTab } from "./SettingsView.tsx";
import {
  DialogHost,
  Icon,
  IconButton,
  MenuItem,
  PopButton,
  ThemeCtx,
  ToastHost,
  isIme,
  shortcut,
  toast,
  useAccess,
  useLocaleChoice,
  usePersisted,
  useRefresh,
  useThemeChoice,
} from "./ui.tsx";
import { tr } from "./i18n.ts";

/** Below this the navigator has no room beside the sheet and lies over it. */
const NARROW = 720;
/** As long as the reference sheet takes to slide away. */
const REF_CLOSE_MS = 300;
const MENTIONS = 8;
const RECENT_FOLDERS = 5;

const fail = (e: Error) => toast(e.message);
const itemTitle = (i: Item) => i.title || tr("無題", "Untitled");

/** Report what is on the host's screen (`ui.report` → `elabox here`), on every change and every 90 s. */
function useReport(host: boolean, viewId: string, note: UiReportParams["note"], remote: UiReportParams["remote"]) {
  const [win, setWin] = useState(() => ({
    visible: document.visibilityState !== "hidden",
    focused: document.hasFocus(),
  }));
  const payload = useMemo<Omit<UiReportParams, "seq">>(
    () => ({ viewId, visible: win.visible, focused: win.visible && win.focused, note, remote }),
    [viewId, win, note, remote],
  );
  const latest = useRef(payload);
  latest.current = payload;
  const last = useRef<string | null>(null);
  const seq = useRef(0);
  const send = useCallback(
    (p: Omit<UiReportParams, "seq">, opts?: { keepalive?: boolean }, key?: string) =>
      void rpc("ui.report", { ...p, seq: ++seq.current }, opts).catch(() => {
        if (key && last.current === key) last.current = null;
      }),
    [],
  );
  useEffect(() => {
    const key = JSON.stringify(payload);
    if (!host || key === last.current) return;
    last.current = key;
    send(payload, undefined, key);
  }, [host, payload, send]);
  useEffect(() => {
    if (!host) return;
    const sync = () => setWin({ visible: document.visibilityState !== "hidden", focused: document.hasFocus() });
    const focus = () => setWin({ visible: document.visibilityState !== "hidden", focused: true });
    const blur = () => setWin((w) => ({ ...w, focused: false }));
    const bye = () => send({ ...latest.current, visible: false, focused: false, closed: true }, { keepalive: true });
    const heartbeat = setInterval(() => send(latest.current), 90_000);
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pagehide", bye);
    return () => {
      clearInterval(heartbeat);
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pagehide", bye);
      bye();
    };
  }, [host, send]);
}

/** Local notes and eLabFTW entries. The server's copy of the entries is brought up to date on start and on reconnect. */
function useLibrary(canEdit: boolean) {
  useEffect(() => () => clearCatalogCache(), []);
  const rootMoved = (ev: ServerEvent) => ev.type === "file.changed" && ev.path === RESEARCH;
  const [session, , sessionError] = useRefresh(
    () => rpc("session.info", {}),
    [],
    (ev) => ev.type === "remote.changed" || ev.type === "publish.changed" || rootMoved(ev),
  );
  const [notes, , notesError] = useRefresh(
    () => rpc("notes.list", {}),
    [],
    (ev) => ev.type === "notes.changed" || ev.type === "publish.changed" || rootMoved(ev),
  );
  const [remote] = useRefresh<RemoteSummary[]>(
    async () =>
      (
        await Promise.all([
          rpc("remote.list", { entityType: "experiments" }),
          rpc("remote.list", { entityType: "items" }),
        ])
      ).flat(),
    [],
    (ev) => ev.type === "remote.changed" || ev.type === "publish.changed",
  );
  const online = session?.online;
  const wasOffline = useRef(false);
  useEffect(() => {
    if (online === false) wasOffline.current = true;
    if (!online || !canEdit) return;
    if (wasOffline.current) {
      wasOffline.current = false;
      clearCatalogCache();
    }
    void Promise.allSettled([
      rpc("remote.refresh", { entityType: "experiments" }),
      rpc("remote.refresh", { entityType: "items" }),
    ]);
  }, [online, canEdit]);
  const [statuses] = useRefresh(
    async () => {
      const of = (entityType: EntityType) => cachedCatalog(entityType).then((c) => c.statuses);
      const [experiments, items] = await Promise.all([of("experiments"), of("items")]);
      return { experiments, items };
    },
    [online === true],
    () => false, // colours change with the catalog, not with the notes
  );
  const items = useMemo(
    () =>
      buildLibrary(
        notes ?? [],
        remote ?? [],
        session?.userid ?? null,
        statuses ?? {},
        session?.user ?? null,
        session?.utcOffset,
      ),
    [notes, remote, session?.userid, session?.user, session?.utcOffset, statuses],
  );
  const indexes = useMemo(() => {
    const byTarget = new Map<string, Item>();
    for (const i of items) byTarget.set(targetKey(i.target), i);
    const noteByPath = new Map((notes ?? []).map((n) => [n.path, n]));
    const noteByEntity = new Map<string, NonNullable<typeof notes>[number]>();
    for (const n of notes ?? []) {
      if (n.entityId === null) continue;
      const k = `${n.entityType}:${n.entityId}`;
      if (!noteByEntity.has(k)) noteByEntity.set(k, n);
    }
    const remoteByKey = new Map((remote ?? []).map((r) => [remoteKey(r), r]));
    return { byTarget, noteByPath, noteByEntity, remoteByKey };
  }, [items, notes, remote]);
  return { session, notes, remote, items, indexes, error: notesError ?? sessionError };
}

export function App() {
  const [theme, themeChoice, setThemeChoice] = useThemeChoice();
  const [locale, setLocale] = useLocaleChoice();
  const access = useAccess();
  const host = access === "host";
  const canEdit = access !== "read";
  const { session, notes, remote, items, indexes, error } = useLibrary(canEdit);
  const [path, setPath] = usePersisted<string | null>("elabox.note", null);
  /** An entry read in the main sheet, over the note. */
  const [entry, setEntry] = useState<RemoteRef | null>(null);
  /** The reference sheet: what was looked up, the current one last. */
  const [trail, setTrail] = useState<Target[]>([]);
  const ref = trail.at(-1) ?? null;
  /** The bookings of the lab's resources are on the main sheet, over the note. */
  const [agenda, setAgenda] = useState(false);
  const main: RecordRef | null = agenda ? null : (entry ?? (path === null ? null : { path }));
  const [side, setSide] = usePersisted("elabox.side", true);
  const [over, setOver] = useState(false);
  /** The overview is there instead of the main sheet. */
  const [wide, setWide] = useState(false);
  /** Filter the list to entries and notes linking to this target. */
  const [linkedTo, setLinkedTo] = useState<RemoteRef | null>(null);
  const [query, setQuery] = useState("");
  const [place, setPlace] = usePersisted<Place>("elabox.place", "own");
  const [sheet, setSheet] = useState<"files" | "publish" | "settings" | null>(null);
  /** The files sheet is open to choose the image of a figure: who waits for it. */
  const [picking, setPicking] = useState<{ done: (path: string | null) => void } | null>(null);
  useEffect(() => {
    if (sheet === "files") return;
    picking?.done(null);
    setPicking(null);
  }, [sheet]);
  const pickImage = () =>
    new Promise<string | null>((done) => {
      setPicking({ done });
      setSheet("files");
    });
  const [tab, setTab] = useState<SettingsTab>("general");
  const [dragging, setDragging] = useState(false);
  const [narrow, setNarrow] = useState(() => innerWidth < NARROW);
  useEffect(() => {
    const on = () => setNarrow(innerWidth < NARROW);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  /** The navigator stands beside the sheets; in a narrow window it only comes over them, and is there when they are empty. */
  const docked = side && !narrow;
  const overlaid = !docked && !wide && (over || (narrow && main === null && !agenda));
  /** The note being written is on screen. */
  const writing = path !== null && !entry && !wide && !agenda;

  const [edState, setEd] = useState<EditorState | null>(null);
  const ed = path === null ? null : edState;
  /** Text typed before the host took the permission back stays in its editor. */
  const writable = canEdit || ed?.dirty === true;
  useEffect(() => {
    if (!canEdit) setSheet((s) => (s === "files" || s === "publish" ? null : s));
  }, [canEdit]);
  const [selection, setSelection] = useState<UiSelection | null>(null);
  const api = useRef<EditorApi | null>(null);
  const rv = useReview(path, ed, api);
  const searchRef = useRef<HTMLInputElement>(null);
  const mainRef = useRef<HTMLElement>(null);

  const [companion, setCompanion] = useState<CompanionStatus | null>(null);
  useEffect(() => {
    if (host) rpc("companion.status", {}).then(setCompanion, () => {});
  }, [host]);
  const [railView, setRailView] = usePersisted<RailView>("elabox.railView", "list");
  const onShowBacklinks = useCallback((to: RemoteRef) => {
    setQuery("");
    setLinkedTo(to);
    setWide(true);
    setOver(false);
    setSheet(null);
  }, []);
  const rail = useMemo(
    () => ({ view: railView, setView: setRailView, items, onShowBacklinks }),
    [railView, setRailView, items, onShowBacklinks],
  );
  const [cardLinks, setCardLinks] = usePersisted("elabox.bookmarks", true);
  const [openApp, setOpenApp] = usePersisted<ExternalAppId>("elabox.openWith", "t3");
  const [recentFolders, setRecentFolders] = usePersisted<string[]>("elabox.folders", []);

  const viewId = useRef(randomUuid()).current;
  useReport(
    host,
    viewId,
    useMemo(() => (path !== null && ed !== null ? { path, ...ed, selection } : null), [path, ed, selection]),
    (!wide && entry) || (ref !== null && "entityType" in ref ? ref : null),
  );

  const flush = useCallback(async () => (await api.current?.flush()) ?? true, []);
  // The desktop shell calls this before quitting: `true` once the open note is on disk.
  useEffect(() => {
    (globalThis as { elaboxFlush?: () => Promise<boolean> }).elaboxFlush = flush;
  }, [flush]);

  const onState = useCallback(
    (n: EditorState | null) => setEd((p) => (JSON.stringify(p) === JSON.stringify(n) ? p : n)),
    [],
  );

  // ---------- bookings ----------

  const bookables = useMemo(
    () =>
      items.flatMap((i): Bookable[] =>
        i.bookable && i.entity ? [{ id: i.entity.id, title: itemTitle(i), ...i.bookable }] : [],
      ),
    [items, locale],
  );
  const now = useNow(session);
  const { got: today } = useBookings(bookables.length > 0 && now ? dayOf(now) : null);
  const busy = useMemo(() => inUse(today?.bookings ?? [], now ?? ""), [today, now, locale]);
  const here = path !== null ? indexes.byTarget.get(path) : undefined;

  // ---------- what the sheets show ----------

  // what the note once was is only read next to it
  useEffect(
    () => setTrail((r) => r.filter((t) => !("path" in t && t.history) || (canEdit && writing && t.path === path))),
    [path, canEdit, writing],
  );

  // a device that may only read is shown no file of the notes or the research folder it had open before
  useEffect(() => {
    if (canEdit) return;
    setTrail((r) => r.filter((t) => !("file" in t && "path" in t.file)));
    closePreview();
    dismissPeek();
  }, [canEdit]);

  /** An entry with a local note is that note. */
  const resolve = (t: RecordRef): RecordRef => {
    if ("path" in t) return t;
    const n = indexes.noteByEntity.get(remoteKey(t));
    return n ? { path: n.path } : t;
  };
  /** Switch the note being written. Its edits are saved first; a conflict or failed save keeps it open until resolved. */
  const openNote = async (p: string): Promise<boolean> => {
    if (p !== path) {
      if (api.current && !(await api.current.flush())) {
        toast(
          tr(
            "いまのノートを保存できないため、切り替えませんでした",
            "The current note cannot be saved, so it stays open",
          ),
        );
        return false;
      }
      setEd(null);
      setSelection(null);
      setPath(p);
    }
    setEntry(null);
    setAgenda(false);
    return true;
  };
  const openMain = async (to: RecordRef): Promise<boolean> => {
    const t = resolve(to);
    setSheet(null);
    setOver(false);
    if ("path" in t && !(await openNote(t.path))) return false;
    if (!("path" in t)) {
      setEntry(t);
      setAgenda(false);
    }
    setTrail((r) => r.filter((x) => !sameTarget(x, t)));
    setWide(false);
    return true;
  };
  /** Open what the right sheet shows on the left, alone. */
  const openWhole = async (t: RecordRef) => {
    if (await openMain(t)) setTrail([]);
  };
  const openBeside = (to: Target) => {
    const t = "file" in to ? to : resolve(to);
    setSheet(null);
    setOver(false);
    setTrail((r) => (sameTarget(r.at(-1) ?? null, t) ? r : [...r, t]));
  };

  const openRow = (t: RecordRef) => void (wide ? openWhole(t) : openMain(t));
  /** In the overview the first click on a row looks at it on the right, the second one opens it. */
  const pickRow = (to: RecordRef) => {
    const t = resolve(to);
    if (wide && !sameTarget(ref, t)) setTrail([t]);
    else openRow(t);
  };

  /** A new note has no name yet: the title gets the keyboard as soon as its sheet is there. */
  const fresh = useRef<string | null>(null);
  const newNote = async () => {
    try {
      const n = await rpc("notes.create", { title: "", entityType: place === "res" ? "items" : "experiments" });
      fresh.current = n.path;
      if (place === "team") setPlace("own");
      await openMain({ path: n.path });
    } catch (e) {
      fail(e as Error);
    }
  };
  /** A note on the day of a booking, linked to what was booked. */
  const newNoteFor = async (b: Booking) => {
    try {
      const n = await rpc("notes.create", { title: "", entityType: "experiments" });
      const saved = await rpc("notes.setMeta", {
        path: n.path,
        meta: { date: dayOf(b.start), links: [`items/${b.itemId}`] },
        openSha256: n.sha256,
      });
      if (!saved.ok) throw new Error("ノートが外部で変更されたため、中止しました");
      fresh.current = n.path;
      setPlace("own");
      await openMain({ path: n.path });
    } catch (e) {
      fail(e as Error);
    }
  };
  /** `elabox review <path> --open`: the note with the publish sheet over it, once its editor is there. */
  const [review, setReview] = useState<string | null>(null);
  useEffect(() => {
    if (ed === null || path === null) return;
    if (fresh.current === path) {
      fresh.current = null;
      mainRef.current?.querySelector<HTMLElement>("textarea.title")?.focus();
    }
    if (review === path) {
      setReview(null);
      setSheet("publish");
    }
  }, [ed, path, review]);
  const openReview = useRef(async (_p: string) => {});
  openReview.current = async (p) => {
    if (await openMain({ path: p })) setReview(p);
  };
  useEffect(
    () =>
      onServerEvent((ev) => {
        if (ev.type === "ui.openReview" && (ev.viewId ?? viewId) === viewId) void openReview.current(ev.path);
      }),
    [viewId],
  );

  /** The other program must find what is on screen. */
  const launch = async (dir: string) => {
    const app = companion?.apps.find((a) => a.id === openApp) ?? companion?.apps[0];
    if (!app) return;
    if (api.current && !(await api.current.flush()))
      return toast(tr("ノートを保存できないため、開きませんでした", "The note cannot be saved, so nothing was opened"));
    try {
      await rpc("companion.open", { id: app.id, dir });
      if (dir) setRecentFolders((r) => [dir, ...r.filter((x) => x !== dir)].slice(0, RECENT_FOLDERS));
    } catch (e) {
      fail(e as Error);
    }
  };

  const current = path === null ? undefined : indexes.noteByPath.get(path);
  const folders = (!entry && current?.folders) || [];
  const title = current ? noteTitle(current) : "";
  const mainTitle = main ? indexes.byTarget.get(targetKey(main))?.title : undefined;
  useEffect(() => {
    document.title = agenda
      ? tr("予約 — elabox", "Bookings — elabox")
      : main
        ? `${mainTitle || (path && !entry ? baseName(path) : tr("無題", "Untitled"))} — elabox`
        : "elabox";
  }, [main && targetKey(main), mainTitle, agenda, locale]);

  // ---------- keys ----------

  const toggleSide = () => (wide ? setWide(false) : narrow ? setOver(!over) : setSide(!side));
  const toggleWide = () => {
    setOver(false);
    setWide(!wide);
  };
  const keys = useRef((_e: KeyboardEvent) => {});
  keys.current = (e) => {
    if (isIme(e) || e.defaultPrevented) return;
    const mod = (e.metaKey || e.ctrlKey) && !e.altKey;
    const key = e.key.toLowerCase();
    const act = (f: () => unknown) => {
      e.preventDefault();
      void f();
    };
    if (mod && key === ",") act(() => setSheet(sheet === "settings" ? null : "settings"));
    else if (mod && (e.code === "Backslash" || key === "\\" || key === "|")) act(e.shiftKey ? toggleWide : toggleSide);
    else if (mod && key === "k")
      act(() => {
        setSheet(null);
        if (narrow) setOver(!wide);
        else setSide(true);
        requestAnimationFrame(() => {
          searchRef.current?.focus();
          searchRef.current?.select();
        });
      });
    else if (mod && key === "o" && !e.shiftKey && canEdit) act(() => setSheet(sheet === "files" ? null : "files"));
    else if (mod && key === "o" && e.shiftKey && writing && !sheet)
      // the button itself: one folder opens, none or several ask
      act(() => mainRef.current?.querySelector<HTMLElement>(".launch > button")?.click());
  };
  /** Escape goes to the innermost thing that is open; the text editor swallows the key, so it is read on the way down. */
  const escape = useRef((_e: KeyboardEvent) => {});
  escape.current = (e) => {
    if (
      e.defaultPrevented ||
      isPeekShown() ||
      e.key !== "Escape" ||
      isIme(e) ||
      document.querySelector(".popv:not([hidden]), .modal:not([hidden]), .update:focus-within .update-pop")
    )
      return;
    if (document.activeElement === searchRef.current && searchRef.current?.value) return; // the field is emptied first
    if (over) setOver(false);
    else if (trail.length) setTrail([]);
    else setWide(false);
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => keys.current(e);
    const esc = (e: KeyboardEvent) => escape.current(e);
    // a file dropped outside a drop target must not navigate the app away
    const stop = (e: DragEvent) => e.preventDefault();
    window.addEventListener("keydown", key);
    window.addEventListener("keydown", esc, true);
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("keydown", esc, true);
      window.removeEventListener("dragover", stop);
      window.removeEventListener("drop", stop);
    };
  }, []);

  // ---------- render ----------

  const entries = useMemo(
    () => [...new Map(items.filter((i) => i.entity).map((i) => [remoteKey(i.entity!), i])).values()],
    [items],
  );
  const mentions = (q: string): Mention[] =>
    entries
      .filter((i) => matches(i, q))
      .slice(0, MENTIONS)
      .map((i) => ({
        href: `${i.entity!.entityType}/${i.entity!.id}`,
        title: itemTitle(i),
        aside: (!i.own && i.author) || `#${i.entity!.id}`,
        icon: itemIcon(i),
      }));
  const knownTags = useMemo(() => [...new Set(items.flatMap((i) => i.tags))].sort(), [items]);
  const rowOf = (r: RemoteRef) => indexes.remoteByKey.get(remoteKey(r));
  const linkedKey = linkedTo ? remoteKey(linkedTo) : null;
  const [linkedView, , linkedError] = useRefresh<{ key: string; view: RemoteView } | null>(
    async () => (linkedTo ? { key: remoteKey(linkedTo), view: await rpc("remote.view", linkedTo) } : null),
    [linkedKey],
    (ev) => linkedTo !== null && ev.type === "remote.changed",
  );
  const linkedFrom = useMemo(() => {
    if (!linkedTo) return null;
    const ready = linkedView?.key === linkedKey;
    const entity = ready ? linkedView.view.entity : undefined;
    const rows = backlinks(linkedTo, entity, notes ?? []);
    const keys = new Set(
      rows.flatMap((r) => [targetKey(resolve(r.target)), ...("entityType" in r.target ? [remoteKey(r.target)] : [])]),
    );
    const name = items.find((i) => sameTarget(i.entity, linkedTo))?.title || entity?.title || rowOf(linkedTo)?.title;
    const label = name ? `${name} #${linkedTo.id}` : `#${linkedTo.id}`;
    return {
      label: tr(`参照元: ${label}`, `Linked from: ${label}`),
      has: (i: Item) => keys.has(targetKey(i.target)) || (i.entity !== null && keys.has(remoteKey(i.entity))),
      loading: !ready && !linkedError,
      onClear: () => setLinkedTo(null),
    };
  }, [linkedTo, linkedKey, linkedView, linkedError, notes, items, remote, locale]);

  const lead = !docked && (
    <IconButton
      icon="panelLeft"
      label={tr(`一覧を表示 (${shortcut("\\")})`, `Show list (${shortcut("\\")})`)}
      onClick={toggleSide}
    />
  );
  const pick = (close: () => void) => {
    const linked = (api.current?.links() ?? [])
      .map(resolve)
      .flatMap((t) => items.find((i) => sameTarget(i.target, t)) ?? []);
    const recent = items.filter((i) => !linked.includes(i) && !sameTarget(i.target, main));
    const group = (label: string, list: Item[]) =>
      list.length > 0 && (
        <>
          <h4>{label}</h4>
          {[...new Map(list.map((i) => [targetKey(i.target), i])).values()].slice(0, MENTIONS).map((i) => (
            <MenuItem
              key={targetKey(i.target)}
              icon={itemIcon(i)}
              aside={i.entity ? `#${i.entity.id}` : tr("下書き", "Draft")}
              onClick={() => {
                close();
                openBeside(i.target);
              }}
            >
              {itemTitle(i)}
            </MenuItem>
          ))}
        </>
      );
    return (
      <>
        {group(tr("このノートのリンク", "Links in this note"), linked)}
        {group(tr("最近の記録", "Recent entries"), recent)}
        {!linked.length && !recent.length && (
          <p className="m pad">{tr("並べる記録がありません", "No entries to show beside")}</p>
        )}
      </>
    );
  };
  const tools = (
    <>
      {ref ? (
        <IconButton icon="columns" label={tr("参照を閉じる", "Close reference")} active onClick={() => setTrail([])} />
      ) : (
        <PopButton className="ib" label={tr("横に並べる", "Show beside")} panel="pick" content={pick}>
          <Icon name="columns" />
        </PopButton>
      )}
      <OpenWith
        info={companion}
        preferred={openApp}
        folders={folders}
        recent={recentFolders}
        onSelect={setOpenApp}
        onOpen={(dir) => void launch(dir)}
        onBrowse={() => setSheet("files")}
      />
    </>
  );

  // the closing sheet keeps its content until it is gone
  const [held, setHeld] = useState<Target | null>(null);
  useEffect(() => {
    if (ref) return setHeld(ref);
    const t = setTimeout(() => setHeld(null), REF_CLOSE_MS);
    return () => clearTimeout(t);
  }, [ref]);
  const beside = ref ?? held;
  const besideItem = beside ? indexes.byTarget.get(targetKey(beside)) : undefined;
  const cite = beside && ("entityType" in beside ? beside : besideItem?.entity);
  const refLead = trail.length > 1 && (
    <IconButton
      icon="chevronLeft"
      label={tr("前の参照に戻る", "Back to the previous reference")}
      onClick={() => setTrail((r) => r.slice(0, -1))}
    />
  );
  const past = beside !== null && "path" in beside && beside.history === true;
  const refTail = beside && (
    <>
      {writing && canEdit && cite && (
        <IconButton
          icon="link"
          label={tr("書いているノートにリンクを挿入", "Insert a link into your note")}
          onClick={() => api.current?.cite(cite, besideItem ? itemTitle(besideItem) : `#${cite.id}`)}
        />
      )}
      {past || "file" in beside ? null : wide ? (
        <button type="button" className="ink" onClick={() => void openWhole(beside)}>
          {"path" in beside && canEdit ? tr("編集", "Edit") : tr("開く", "Open")}
        </button>
      ) : (
        <IconButton
          icon="expand"
          label={tr("ページ全体で開く", "Open as full page")}
          onClick={() => void openWhole(beside)}
        />
      )}
      <IconButton icon="x" label={tr("参照を閉じる", "Close reference")} onClick={() => setTrail([])} />
    </>
  );

  const noteSeq = useRef(0);
  const prevPath = useRef(path);
  if (prevPath.current !== path) {
    prevPath.current = path;
    noteSeq.current++;
  }
  const figure = useMemo(() => {
    if (!writing || !canEdit || ed === null || path === null) return null;
    const seq = noteSeq.current;
    return async (image: File, source: FileTarget) => {
      if (noteSeq.current !== seq) return;
      closePreview();
      await api.current?.insertFigure(image, source);
    };
  }, [writing, canEdit, ed, path]);

  const navActions = useRef({ pickRow, openRow, newNote, toggleSide, toggleWide });
  navActions.current = { pickRow, openRow, newNote, toggleSide, toggleWide };
  const onNavPick = useCallback((t: RecordRef) => navActions.current.pickRow(t), []);
  const onNavEnter = useCallback((t: RecordRef) => navActions.current.openRow(t), []);
  const onNavNew = useCallback(() => void navActions.current.newNote(), []);
  const onNavFiles = useCallback(() => setSheet("files"), []);
  const onNavBookings = useCallback(() => {
    setEntry(null);
    setOver(false);
    setWide(false);
    setAgenda(true);
  }, []);
  const onNavSettings = useCallback(() => setSheet("settings"), []);
  const onNavHide = useCallback(() => navActions.current.toggleSide(), []);
  const onNavWide = useCallback(() => navActions.current.toggleWide(), []);
  const mainKey = main ? targetKey(main) : null;
  const navShown = useMemo<(Target | null)[]>(() => (wide ? [ref] : [main, ref]), [wide, ref, mainKey]);
  const bookingNotes = useMemo(() => items.filter((i) => i.local && i.entityType === "experiments"), [items]);

  return (
    <ThemeCtx value={theme}>
      <BookmarksCtx value={cardLinks}>
        <RailCtx value={rail}>
          <div
            className={`frame${wide ? " wide" : docked ? "" : " off"}${ref ? " two-up" : ""}`}
            inert={sheet !== null && !dragging}
          >
            <Navigator
              items={items}
              loading={notes === null}
              error={error ?? (linkedTo ? linkedError : null)}
              shown={navShown}
              place={place}
              query={query}
              session={session}
              over={overlaid}
              wide={wide}
              linkedFrom={linkedFrom}
              inputRef={searchRef}
              onBeforeRestart={flush}
              onPlace={setPlace}
              onQuery={setQuery}
              onPick={onNavPick}
              onEnter={onNavEnter}
              onNew={canEdit ? onNavNew : null}
              onFiles={canEdit ? onNavFiles : null}
              inUse={busy}
              booking={agenda && !wide}
              onBookings={bookables.length > 0 ? onNavBookings : null}
              onSettings={onNavSettings}
              onHide={onNavHide}
              onWide={onNavWide}
            />
            <section
              ref={mainRef}
              className="pane main"
              aria-label={tr("ノート", "Note")}
              hidden={wide}
              onMouseDownCapture={() => over && setOver(false)}
            >
              {agenda && (
                <BookingView
                  bookables={bookables}
                  session={session}
                  lead={
                    <>
                      {lead}
                      {path !== null && (
                        <IconButton
                          icon="chevronLeft"
                          label={tr("書いていたノートに戻る", "Back to your note")}
                          onClick={() => setAgenda(false)}
                        />
                      )}
                    </>
                  }
                  onOpen={openBeside}
                />
              )}
              {path !== null && !writable && !entry && !agenda && (
                <NotePane
                  key={path}
                  path={path}
                  summary={current}
                  lead={lead}
                  tail={<span className="m">{tr("閲覧のみ", "Read only")}</span>}
                  notes={notes ?? []}
                  entries={entries}
                  onOpen={openBeside}
                />
              )}
              {path !== null && writable && (
                <NoteEditor
                  key={path}
                  path={path}
                  hidden={!writing}
                  session={session}
                  knownTags={knownTags}
                  notes={notes ?? []}
                  entries={entries}
                  date={here?.date}
                  lead={lead}
                  tools={tools}
                  mentions={mentions}
                  apiRef={api}
                  onState={onState}
                  onSelection={setSelection}
                  onOpen={openBeside}
                  onNote={(p) => void openMain({ path: p })}
                  onDeleted={() => {
                    setEd(null);
                    setSelection(null);
                    setPath(null);
                  }}
                  onFiles={() => setSheet("files")}
                  onPickImage={pickImage}
                  onHistory={() => setTrail([{ path, history: true }])}
                  onPublish={() => setSheet("publish")}
                  onStepsChange={rv.invalidate}
                />
              )}
              {entry && (
                <EntryPane
                  key={remoteKey(entry)}
                  entry={entry}
                  row={rowOf(entry)}
                  session={session}
                  lead={
                    <>
                      {lead}
                      {path !== null && (
                        <IconButton
                          icon="chevronLeft"
                          label={tr("書いていたノートに戻る", "Back to your note")}
                          onClick={() => setEntry(null)}
                        />
                      )}
                    </>
                  }
                  tail={null}
                  notes={notes ?? []}
                  onOpen={openBeside}
                  onBeside={
                    path === null
                      ? null
                      : () => {
                          setEntry(null);
                          openBeside(entry);
                        }
                  }
                  onNote={(p) => void openMain({ path: p })}
                />
              )}
              {main === null && !agenda && (
                <>
                  <div className="bar">{lead}</div>
                  <div className="start">
                    <span className="app-title">elabox</span>
                    {canEdit && (
                      <button type="button" className="tb" onClick={() => void newNote()}>
                        <Icon name="plus" />
                        {tr("新しいノート", "New note")}
                      </button>
                    )}
                  </div>
                </>
              )}
            </section>
            <section
              className={`pane ref${ref ? " open" : ""}`}
              aria-label={tr("参照", "Reference")}
              hidden={beside === null}
              onMouseDownCapture={() => over && setOver(false)}
            >
              {beside &&
                ("file" in beside ? (
                  <FigureCtx value={figure}>
                    <FilePane
                      key={targetKey(beside)}
                      target={beside}
                      lead={refLead}
                      tail={refTail}
                      onOpen={openBeside}
                    />
                  </FigureCtx>
                ) : "path" in beside && beside.history ? (
                  <HistoryPane
                    path={beside.path}
                    lead={refLead}
                    tail={refTail}
                    onOpen={openBeside}
                    onRestore={ed ? (body) => void api.current?.restoreBody(body) : null}
                  />
                ) : "path" in beside ? (
                  <NotePane
                    key={beside.path}
                    path={beside.path}
                    summary={notes?.find((n) => n.path === beside.path)}
                    lead={refLead}
                    tail={refTail}
                    notes={notes ?? []}
                    entries={entries}
                    onOpen={openBeside}
                  />
                ) : (
                  <EntryPane
                    key={remoteKey(beside)}
                    entry={beside}
                    row={rowOf(beside)}
                    session={session}
                    lead={refLead}
                    tail={refTail}
                    notes={notes ?? []}
                    preview={wide}
                    onOpen={openBeside}
                    onBeside={null}
                    onNote={(p) => void openMain({ path: p })}
                  />
                ))}
            </section>
          </div>
        </RailCtx>
        {sheet === "files" && (
          <FilesSheet
            note={writing && ed ? title : null}
            uploadDir={joinPath(path === null ? "" : dirName(path), "assets")}
            folders={folders}
            research={session?.research ?? "none"}
            dragging={dragging}
            onDragging={setDragging}
            replacing={picking !== null}
            onPlace={(p, how) => {
              setSheet(null);
              if (picking) picking.done(p);
              else api.current?.place([p], how);
            }}
            onLaunch={
              companion?.apps.length
                ? (dir) => {
                    setSheet(null);
                    void launch(dir);
                  }
                : null
            }
            onOpen={openBeside}
            onClose={() => setSheet(null)}
          />
        )}
        <FigureCtx value={figure}>
          <PreviewHost onOpen={openBeside} />
          <PeekHost items={items} onOpen={openBeside} />
        </FigureCtx>
        <BookingHost
          session={session}
          bookables={bookables}
          notes={bookingNotes}
          onNote={(t) => ("path" in resolve(t) ? void openMain(t) : openBeside(t))}
          onCreate={(b) => void newNoteFor(b)}
        />
        {sheet === "publish" && path !== null && (
          <PublishSheet
            path={path}
            title={title}
            session={session}
            booked={here && bookables.some((b) => here.refs.includes(`items/${b.id}`)) ? here : null}
            api={api}
            rv={rv}
            onCompare={openBeside}
            onClose={() => setSheet(null)}
          />
        )}
        {sheet === "settings" && (
          <SettingsView
            tab={tab}
            onTab={setTab}
            onClose={() => setSheet(null)}
            session={session}
            themeChoice={themeChoice}
            onTheme={setThemeChoice}
            locale={locale}
            onLocale={setLocale}
            bookmarks={cardLinks}
            onBookmarks={setCardLinks}
            companion={companion}
            onCompanionChange={setCompanion}
            openApp={openApp}
            onOpenApp={setOpenApp}
          />
        )}
        <DialogHost />
        <ToastHost />
      </BookmarksCtx>
    </ThemeCtx>
  );
}
