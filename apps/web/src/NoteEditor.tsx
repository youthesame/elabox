/**
 * The sheet being written: a local `.md` file with its title and properties (frontmatter) on top, the rich
 * text, and its steps, attachments and comments below. The file on disk is the source of truth: the editor
 * only ever writes `front + serialize(doc)`, which equals the loaded bytes until the user changes something
 * (so viewing never dirties a note). Every edit goes to disk through the note's one save queue, 600 ms after
 * the last change; an edit another program makes to the open file is shown in place and can be taken back.
 */
import { useEditor, useEditorState, EditorContent, type JSONContent } from "@tiptap/react";
import { closeHistory } from "@tiptap/pm/history";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState as DocState, Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  entryRef,
  isLocalRef,
  joinPath as resolvePath,
  paperId,
  parseFrontmatter,
  readMeta,
  resolveRef,
  segment,
  setMeta,
  splitFrontmatter,
} from "@elabox/notemd";
import type { EntityType, NoteMeta, NoteSummary, RpcResult, UiSelection } from "@elabox/protocol";
import { BookmarksCtx, bookmarks } from "./Bookmark.tsx";
import { NoteBookings } from "./Bookings.tsx";
import { copyText } from "./compat.ts";
import { lcs } from "./diff.ts";
import {
  AgentEdit,
  changedRegions,
  regionsOf,
  showRegions,
  toggleRegions,
  type AgentAction,
} from "./editor/agentEdit.ts";
import { load, remember, serialize, type Loaded } from "./editor/convert.ts";
import { bookmarksKey, extensions, type FigureRequest, type MathRequest, type Mention } from "./editor/extensions.ts";
import { BubbleMenu, FigurePopover, LinkPopover, MathPopover, selectionAnchor } from "./editor/Popovers.tsx";
import { TableHandles } from "./editor/TableHandles.tsx";
import { openInElab } from "./EntryPane.tsx";
import {
  DRAG_PATH,
  IMAGE_RE,
  RESEARCH,
  baseName,
  dirName,
  droppedFiles,
  isResearch,
  joinPath,
  relPath,
  relRef,
} from "./files.ts";
import { FreshBar, type Known } from "./FreshBar.tsx";
import {
  attentionText,
  draftName,
  noteLinks,
  noteTitle,
  rawVisibility,
  sameTarget,
  type FileTarget,
  type Item,
  type LinkRow,
  type RemoteRef,
  type Target,
} from "./library.ts";
import { dismissPeek, linkTarget, peekOn, peekTarget } from "./PeekCard.tsx";
import { escapeHtml } from "./preview.ts";
import { openPreview } from "./Previews.tsx";
import type { EditorApi, EditorState } from "./review.ts";
import { assetSrc, importFile, onServerEvent, rpc, uploadAsset } from "./rpc.ts";
import { createSaveQueue, type SaveIo, type SaveState, type SaveStatus } from "./saveQueue.ts";
import { Attachments, Backlinks, Comments, EntryPicker, Links, Steps, copyPath } from "./Sections.tsx";
import { Meta, Title } from "./SheetHead.tsx";
import { Icon, MenuItem, PopButton, isIme, openForm, toast, useAccess, usePersisted, type Anchor } from "./ui.tsx";
import { plural, tr, trError, useLocale, type Words } from "./i18n.ts";

/** The in-memory document: the frontmatter bytes (rewritten only by a title/property edit) and the block map of the body. */
interface Base {
  front: string;
  loaded: Loaded | null;
}

/** A save that takes no longer than this is not worth a word. */
const SLOW_SAVE_MS = 1500;
/** The local save status, as far as it needs saying. It is about the `.md` file only — whether eLabFTW has it is what the button on the right says. */
const SAVE_LABEL: Record<SaveStatus, Words> = {
  saved: ["", ""],
  saving: ["保存中", "Saving"],
  conflict: ["外部でも変更あり", "Also changed outside"],
  error: ["保存できません。再試行", "Cannot save. Retry"],
};

type Pop =
  | { kind: "link"; anchor: Anchor; href: string }
  | { kind: "math"; anchor: Anchor; req: MathRequest }
  | { kind: "figure"; anchor: Anchor; req: FigureRequest };

/** The text before another program's edit that nobody has acknowledged yet. */
interface Before {
  blocks: Map<PMNode, string>;
  front: string;
  /** The file right after the edit: while it still reads so, a further edit is measured from the same start. */
  text: string;
}

/** What the links and figures in the text point to, in order. */
function hrefs(doc: PMNode): string[] {
  const out = new Set<string>();
  doc.descendants((n) => {
    if (n.type.name === "figure") out.add(String(n.attrs.src));
    for (const m of n.marks) if (m.type.name === "link") out.add(String(m.attrs.href));
  });
  return [...out];
}

/** Pasting nothing but the identifier of a paper links it; code and math keep it as it is. */
function pastePaper(state: DocState, text: string): Transaction | null {
  const paper = paperId(text);
  const { selection, schema, storedMarks, doc } = state;
  const { $from, from, to } = selection;
  const { link, code } = schema.marks;
  if (!paper || !(selection instanceof TextSelection) || $from.parent.type.spec.code) return null;
  const marks = storedMarks ?? $from.marks();
  if (code!.isInSet(marks) || doc.rangeHasMark(from, to, code!)) return null;
  const said = paper.kind === "arxiv" ? `arXiv:${paper.id}` : paper.id;
  const linked = schema.text(said, link!.create({ href: paper.url }).addToSet(marks));
  return closeHistory(state.tr).replaceSelectionWith(linked, false).scrollIntoView();
}

const hasFiles = (e: DragEvent | globalThis.DragEvent) =>
  !!e.dataTransfer && (e.dataTransfer.types.includes("Files") || e.dataTransfer.types.includes(DRAG_PATH));

const MAX_SEL_TEXT = 8 * 1024;
const MAX_SEL_BLOCK = 16 * 1024;
const SEL_DEBOUNCE_MS = 80;

function truncateUtf8(s: string, maxBytes: number): { value: string; truncated: boolean } {
  const enc = new TextEncoder();
  if (enc.encode(s).length <= maxBytes) return { value: s, truncated: false };
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (enc.encode(s.slice(0, mid)).length <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0 && s.charCodeAt(end - 1) >= 0xd800 && s.charCodeAt(end - 1) <= 0xdbff) end--;
  return { value: s.slice(0, end), truncated: true };
}

/** Clipboard images arrive as `image.png`; give them a name that says when they were pasted. */
function pastedName(f: File): File {
  if (!/^image\.\w+$/.test(f.name)) return f;
  const t = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  return new File([f], `pasted-${t.slice(0, 8)}-${t.slice(8)}${f.name.slice(f.name.lastIndexOf("."))}`, {
    type: f.type,
  });
}

/** Lines that differ between the file and the editor. */
function SourceDiff({ disk, mine }: { disk: string; mine: string }) {
  return (
    <pre className="source">
      {lcs(disk.split("\n"), mine.split("\n")).map(([k, line], i) =>
        k < 0 ? <del key={i}>{`${line}\n`}</del> : k > 0 ? <ins key={i}>{`${line}\n`}</ins> : null,
      )}
    </pre>
  );
}

export function NoteEditor({
  path,
  hidden,
  session,
  knownTags,
  notes,
  entries,
  date,
  lead,
  tools,
  mentions,
  apiRef,
  onState,
  onSelection,
  onOpen,
  onNote,
  onDeleted,
  onFiles,
  onPickImage,
  onHistory,
  onPublish,
  onStepsChange,
}: {
  path: string;
  /** Another sheet covers the note; it stays mounted with its cursor, undo history and unsaved text. */
  hidden: boolean;
  session: RpcResult<"session.info"> | null;
  knownTags: string[];
  /** All local notes, for what links here. */
  notes: NoteSummary[];
  /** Every entry known by name. */
  entries: Item[];
  /** The day of the note, also when its properties do not say one. */
  date: string | undefined;
  /** In front of the bar: the sidebar toggle. */
  lead: ReactNode;
  /** In the bar, before the publish button. */
  tools: ReactNode;
  /** Entries `@` can link to. */
  mentions: (query: string) => Mention[];
  apiRef: RefObject<EditorApi | null>;
  onState: (s: EditorState | null) => void;
  onSelection: (sel: UiSelection | null) => void;
  /** Follow a link to an entry or another note. */
  onOpen: (t: Target) => void;
  /** Go on in another note. */
  onNote: (path: string) => void;
  /** The file is gone. */
  onDeleted: () => void;
  /** Open the files sheet. */
  onFiles: () => void;
  /** Have an image chosen in the files sheet; `null` when it is closed without one. */
  onPickImage: () => Promise<string | null>;
  /** Show what the note once was, on the right. */
  onHistory: () => void;
  onPublish: () => void;
  onStepsChange: () => void;
}) {
  const noteDir = dirName(path);
  const access = useAccess();
  const host = access === "host";
  const readOnly = access === "read";
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  // the editor is created once per note; its callbacks reach the latest closures through this ref
  const io = useRef({
    math: (_r: MathRequest) => {},
    figure: (_r: FigureRequest) => {},
    replace: (_at: Pick<FigureRequest, "pos" | "src">, _image: File) => {},
    link: () => {},
    paths: (_p: string[], _pos?: number) => {},
    files: (_f: File[], _pos?: number) => {},
    step: () => {},
    browse: () => {},
    mentions: (_q: string): Mention[] => [],
    follow: (_href: string, _e: MouseEvent): boolean => false,
    agent: (_a: AgentAction) => {},
  });
  const fileOf = (href: string) => (isLocalRef(href) ? resolveRef(noteDir, href) : null);
  const targetOf = (href: string) =>
    linkTarget(href, (h) => {
      const file = fileOf(h);
      return file === null ? null : { path: file };
    });
  const peek = (e: MouseEvent) =>
    peekOn(e, (a) => {
      const href = a.getAttribute("href") ?? "";
      return peekTarget(href, targetOf(href));
    });
  const [cards] = useState(bookmarks);
  const cardLinks = useContext(BookmarksCtx);
  const cardLinksRef = useRef(cardLinks);
  cardLinksRef.current = cardLinks;
  const editor = useEditor(
    {
      extensions: [
        ...extensions({
          asset: (src) => assetSrc({ path: resolveRef(noteDir, src) }),
          watch: (src, f) => {
            const file = resolveRef(noteDir, src);
            return onServerEvent((e) => {
              const written = e.type === "file.changed" && e.path === file;
              const back = e.type === "file.changed" && e.path === RESEARCH && isResearch(file);
              if (written || back || e.type === "resync") f(written);
            });
          },
          math: (r) => io.current.math(r),
          figure: (r) => io.current.figure(r),
          replace: (at, image) => io.current.replace(at, image),
          files: () => io.current.browse(),
          step: () => io.current.step(),
          mentions: (q) => io.current.mentions(q),
          bookmark: { ...cards, on: () => cardLinksRef.current },
        }),
        AgentEdit.configure({ act: (a) => io.current.agent(a) }),
      ],
      immediatelyRender: true,
      editable: false,
      editorProps: {
        attributes: () => ({
          class: "doc",
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": tr("本文", "Text"),
        }),
        handleDOMEvents: {
          mouseover: (_view, event) => peek(event),
          mouseout: (_view, event) => peek(event),
          click: (view, event) => {
            const href = (event.target as Element).closest?.("a[href]")?.getAttribute("href");
            // the end of a drag that selected link text is not a click on the link
            const { selection } = view.state;
            const dragged = selection instanceof TextSelection && !selection.empty;
            if (!href || dragged || !io.current.follow(href, event)) return false;
            event.preventDefault();
            return true;
          },
        },
        handleDrop: (view, event) => {
          const dt = event.dataTransfer;
          const dragged = dt?.getData(DRAG_PATH);
          if (!dt || (!dragged && dt.files.length === 0)) return false;
          event.preventDefault();
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
          if (dragged) io.current.paths([dragged], pos);
          else io.current.files(droppedFiles(dt), pos);
          return true;
        },
        handlePaste: (view, event) => {
          const cd = event.clipboardData;
          const linked = cd && pastePaper(view.state, cd.getData("text/plain"));
          if (linked) {
            view.dispatch(linked);
            return true;
          }
          // rich text sources (spreadsheets, documents) also put a rendered image on the clipboard: keep their text
          if (!cd || cd.files.length === 0 || (cd.types.includes("text/html") && cd.types.includes("text/plain")))
            return false;
          event.preventDefault();
          io.current.files([...cd.files].map(pastedName));
          return true;
        },
        handleKeyDown: (view, event) => {
          if (!(event.metaKey || event.ctrlKey) || event.key !== "k" || view.state.selection.empty) return false;
          io.current.link();
          return true;
        },
      },
    },
    [path],
  );
  const locale = useLocale();
  // an empty step: what is drawn over the text asks again, and neither the text nor its history changes
  useEffect(() => editor.view.dispatch(editor.state.tr.setMeta(bookmarksKey, cardLinks)), [editor, cardLinks, locale]);
  const inText = useEditorState({ editor, selector: ({ editor }) => hrefs(editor.state.doc) });
  /** What is known of the results next to each note, from when it was first opened here. */
  const [fresh, setFresh] = usePersisted<Record<string, Known>>("elabox.fresh", {});
  const base = useRef<Base>({ front: "", loaded: null });
  const [mode, setMode] = useState<"rich" | "raw">("rich");
  const [raw, setRaw] = useState("");
  const [front, setFront] = useState("");
  const [summary, setSummary] = useState<NoteSummary | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  busyRef.current = busy;
  const [fallback, setFallback] = useState<string | null>(null);
  const [pop, setPop] = useState<Pop | null>(null);
  const [over, setOver] = useState(false);
  const [diff, setDiff] = useState(false);
  /** Why the note could not be opened (deleted, renamed…): nothing is editable, so nothing can be written by accident. */
  const [missing, setMissing] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const readyRef = useRef(false);
  readyRef.current = ready && missing === null;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const rawRef = useRef(raw);
  rawRef.current = raw;
  const rawEl = useRef<HTMLTextAreaElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const before = useRef<Before | null>(null);
  /** The disk is about to change on the user's own request: load it without calling it an outside edit. */
  const quiet = useRef(false);
  const [asked, setAsked] = useState<{ steps?: boolean; comment?: boolean }>({});
  const [empty, setEmpty] = useState({ steps: true, files: true, comments: true });
  const pendingRawRestore = useRef<{ scrollTop: number; start: number; end: number } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const onSelRef = useRef(onSelection);
  onSelRef.current = onSelection;
  const source = mode === "raw" ? raw : front;
  const parsed = useMemo(() => parseFrontmatter(source), [source]);
  const meta = parsed.meta;
  const rawPerms = useMemo(() => rawVisibility(parsed.raw), [parsed.raw]);
  // one save queue per open note (the component is keyed by path); it reaches the latest closures through `saveIo`
  const saveIo = useRef({} as SaveIo).current;
  const [q] = useState(() => createSaveQueue(saveIo));
  const [save, setSave] = useState<SaveState>(q.state);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (save.status !== "saving") return;
    const t = setTimeout(() => setSlow(true), SLOW_SAVE_MS);
    return () => clearTimeout(t);
  }, [save.status]);

  const hiddenRef = useRef(Boolean(hidden));
  hiddenRef.current = Boolean(hidden);
  const docEpoch = useRef(0);
  const docs = useRef<{ doc: PMNode; loaded: Loaded }[]>([]).current;
  const rememberDoc = useCallback(
    (doc: PMNode, loaded: Loaded) => {
      const idx = docs.findIndex((d) => d.doc.eq(doc));
      if (idx >= 0) docs.splice(idx, 1);
      docs.push({ doc, loaded });
      if (docs.length > 8) docs.shift();
    },
    [docs],
  );
  /** The exact text a save would write now. */
  const current = useCallback(() => {
    const b = base.current;
    const loaded = docs.find((d) => d.doc.eq(editor.state.doc))?.loaded ?? b.loaded;
    if (modeRef.current === "raw" || !loaded) return rawRef.current;
    const body = serialize(loaded, editor.state.doc);
    return b.front && body && !b.front.endsWith("\n") ? `${b.front}\n${body}` : b.front + body;
  }, [docs, editor]);

  const replaceFront = useCallback(
    (next: string) => {
      base.current = { ...base.current, front: next };
      setFront(next);
      q.touch();
    },
    [q],
  );

  /** Load text into the rich editor (or stay raw when its HTML cannot be isolated safely). */
  const loadRich = useCallback(
    (text: string, resetHistory = true): boolean => {
      const { front, body } = splitFrontmatter(text);
      const why = segment(body).rawFallback;
      setFallback(why);
      if (why) return false;
      const loaded = load(body, editor.schema);
      editor.commands.setContent(loaded.doc, { emitUpdate: false });
      if (resetHistory) {
        // a fresh state has an empty history: ⌘Z never goes back past what was loaded
        const { doc, plugins } = editor.state;
        editor.view.updateState(DocState.create({ doc, plugins }));
      }
      remember(loaded, editor.state.doc);
      rememberDoc(editor.state.doc, loaded);
      docEpoch.current++;
      base.current = { front, loaded };
      setFront(front);
      return true;
    },
    [editor, rememberDoc],
  );

  /** Show disk text (first open, silent reload of a clean editor, "discard mine"). */
  const loadDisk = useCallback(
    (text: string) => {
      if (editor.isDestroyed) return;
      const wasReload = readyRef.current;
      const wasRaw = modeRef.current === "raw";
      const prevCanvasScroll = canvasRef.current?.scrollTop ?? 0;
      const prevAnchor = editor.state.selection.anchor;
      const prevHead = editor.state.selection.head;
      const prevRawScroll = rawEl.current?.scrollTop ?? 0;
      const prevRawStart = rawEl.current?.selectionStart ?? 0;
      const prevRawEnd = rawEl.current?.selectionEnd ?? 0;
      const last = wasReload && !wasRaw && !quiet.current ? base.current : null;
      let was: Before | null = null;
      if (last?.loaded) {
        const now = current();
        const blocks = new Map<PMNode, string>();
        editor.state.doc.forEach((n) => {
          const source = last.loaded!.pieceCache.get(n)?.text;
          if (source) blocks.set(n, source);
        });
        was =
          before.current?.text === now && regionsOf(editor.state).length
            ? { ...before.current, text }
            : { blocks, front: last.front, text };
      }

      base.current = { front: "", loaded: null };
      setRaw(text);
      rawRef.current = text;
      const rich = loadRich(text);
      const nextMode = !rich ? "raw" : wasReload && wasRaw ? "raw" : "rich";
      setMode(nextMode);
      modeRef.current = nextMode;

      if (!wasReload) return;
      if (nextMode === "rich" && rich) {
        const max = editor.state.doc.content.size;
        const clampPos = (n: number) => Math.max(0, Math.min(max, n));
        try {
          const $anchor = editor.state.doc.resolve(clampPos(prevAnchor));
          const $head = editor.state.doc.resolve(clampPos(prevHead));
          const sel = TextSelection.between($anchor, $head) ?? Selection.near($head);
          editor.view.dispatch(editor.state.tr.setSelection(sel));
        } catch {
          /* non-selectable doc */
        }
        before.current = was;
        const now = base.current.loaded!.pieceCache;
        const regions = was ? changedRegions([...was.blocks], editor.state.doc, (n) => now.get(n)?.text ?? "") : [];
        editor.view.dispatch(showRegions(editor.state.tr, regions));
        if (was && !regions.length && was.front !== base.current.front) {
          const back = was.front;
          toast(tr("外部で項目が更新されました", "Properties changed outside"), {
            label: tr("元に戻す", "Undo"),
            run: () => replaceFront(back),
          });
        }
        if (canvasRef.current) canvasRef.current.scrollTop = prevCanvasScroll;
        requestAnimationFrame(() => {
          if (canvasRef.current) canvasRef.current.scrollTop = prevCanvasScroll;
        });
      } else if (nextMode === "raw") {
        const len = text.length;
        pendingRawRestore.current = {
          scrollTop: prevRawScroll,
          start: Math.max(0, Math.min(len, prevRawStart)),
          end: Math.max(0, Math.min(len, prevRawEnd)),
        };
      }
    },
    [editor, loadRich, current, replaceFront],
  );

  useLayoutEffect(() => {
    const p = pendingRawRestore.current;
    if (!p || mode !== "raw" || !rawEl.current) return;
    pendingRawRestore.current = null;
    rawEl.current.setSelectionRange(p.start, p.end);
    rawEl.current.scrollTop = p.scrollTop;
  }, [raw, mode]);

  Object.assign(saveIo, {
    live: current,
    write: (text, openSha256) => rpc("notes.save", { path, text, openSha256 }),
    read: async () => {
      const n = await rpc("notes.open", { path }, { fresh: true });
      setSummary(n.summary);
      return n;
    },
    load: loadDisk,
    onChange: setSave,
  } satisfies SaveIo);

  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    setReady(false);
    setMissing(null);
    editor.setEditable(false);
    rpc("notes.open", { path }).then(
      (n) => {
        if (!live) return;
        q.adopt(n);
        setSummary(n.summary);
        setFresh((all) => (all[path] ? all : { ...all, [path]: { since: n.summary.modifiedAt, seen: {} } }));
        editor.setEditable(!readOnlyRef.current);
        setReady(true);
      },
      (e: Error) => live && setMissing(e.message),
    );
    editor.on("update", q.touch);
    return () => {
      live = false;
      editor.off("update", q.touch);
      q.stop();
    };
  }, [editor, path, q, tries]);

  const computeSelection = useCallback((): UiSelection | null => {
    if (!readyRef.current) return null;
    if (modeRef.current === "raw") {
      const el = rawEl.current;
      if (!el) return null;
      const from = Math.min(el.selectionStart ?? 0, el.selectionEnd ?? 0);
      const to = Math.max(el.selectionStart ?? 0, el.selectionEnd ?? 0);
      if (from === to) return null;
      const full = el.value;
      const t = truncateUtf8(full.slice(from, to), MAX_SEL_TEXT);
      const fromLine = full.slice(0, from).split("\n").length;
      const toLine = full.slice(0, Math.max(from, to - 1)).split("\n").length;
      return { text: t.value, truncated: t.truncated, fromLine, toLine };
    }
    if (editor.isDestroyed) return null;
    const { from, to, empty } = editor.state.selection;
    if (empty) return null;
    const t = truncateUtf8(editor.state.doc.textBetween(from, to, "\n\n"), MAX_SEL_TEXT);
    const overlapping: PMNode[] = [];
    editor.state.doc.forEach((child, offset) => {
      const start = offset;
      const end = offset + child.nodeSize;
      if (end > from && start < to) overlapping.push(child);
    });
    let blockMarkdown: string | undefined;
    let blockTruncated: boolean | undefined;
    if (overlapping.length > 0 && base.current.loaded) {
      const subDoc = editor.schema.node("doc", null, overlapping);
      const md = serialize(base.current.loaded, subDoc).replace(/^\n+|\n+$/g, "");
      const b = truncateUtf8(md, MAX_SEL_BLOCK);
      blockMarkdown = b.value;
      blockTruncated = b.truncated;
    }
    return {
      text: t.value,
      truncated: t.truncated,
      ...(blockMarkdown !== undefined && { blockMarkdown, blockTruncated }),
    };
  }, [editor]);

  const selTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scheduleSelection = useCallback(() => {
    clearTimeout(selTimer.current);
    selTimer.current = setTimeout(() => {
      onSelRef.current?.(computeSelection());
    }, SEL_DEBOUNCE_MS);
  }, [computeSelection]);

  useEffect(() => {
    editor.on("selectionUpdate", scheduleSelection);
    editor.on("update", scheduleSelection);
    const onDocSel = () => {
      if (modeRef.current === "raw") scheduleSelection();
    };
    document.addEventListener("selectionchange", onDocSel);
    return () => {
      clearTimeout(selTimer.current);
      editor.off("selectionUpdate", scheduleSelection);
      editor.off("update", scheduleSelection);
      document.removeEventListener("selectionchange", onDocSel);
      onSelRef.current?.(null);
    };
  }, [editor, scheduleSelection]);

  useEffect(() => {
    scheduleSelection();
  }, [mode, ready, missing, scheduleSelection]);

  useEffect(() => {
    onState(ready && missing === null ? { sha256: save.sha256, dirty: save.dirty, status: save.status, mode } : null);
  }, [ready, missing, save, mode, onState]);

  // the file (or its publish state) changed: our own save echo is ignored, a clean editor reloads, a dirty one stops in conflict
  useEffect(
    () =>
      onServerEvent((e) => {
        if (e.type === "resync") {
          if (readyRef.current) void q.resume();
          else setTries((n) => n + 1);
        } else if ("path" in e && e.path === path) void q.disk();
      }),
    [path, q],
  );

  useEffect(() => {
    if (!hidden) return;
    setPop(null);
    dismissPeek();
    if (!editor.isDestroyed && editor.view.hasFocus()) editor.commands.blur();
  }, [editor, hidden]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (!readOnlyRef.current && (e.metaKey || e.ctrlKey) && e.key === "s" && !isIme(e)) {
        e.preventDefault();
        void q.flush();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [q]);

  useEffect(() => {
    q.pause(readOnly);
    if (readOnly) setPop(null);
    if (ready) editor.setEditable(!readOnly);
  }, [editor, q, ready, readOnly]);

  /** Switch between the rich text and its Markdown source; `false` when the rich editor cannot hold the note. */
  const toggleMode = (): boolean => {
    setPop(null);
    docEpoch.current++;
    if (mode === "rich") {
      const text = current();
      setRaw(text);
      rawRef.current = text;
      setMode("raw");
      modeRef.current = "raw";
    } else {
      // re-anchor byte preservation on the raw text; when it did not change, the document and its undo history stay
      const { front, loaded } = base.current;
      const same = loaded && front + serialize(loaded, editor.state.doc) === rawRef.current;
      if (!same && !loadRich(rawRef.current)) return false;
      setMode("rich");
      modeRef.current = "rich";
    }
    return true;
  };

  /** Put a whole earlier text back, as an edit. */
  const restore = (text: string) => {
    if (editor.isDestroyed) return;
    if (modeRef.current === "raw" || !loadRich(text, false)) {
      setRaw(text);
      rawRef.current = text;
      setMode("raw");
      modeRef.current = "raw";
    }
    q.touch();
  };

  /** Put the body of an earlier version back as one edit; the properties stay as they are. */
  const restoreBody = async (body: string) => {
    if (busyRef.current !== null || !(await q.flush()))
      return toast(tr("ノートを保存できないため、中止しました", "Stopped, because the note cannot be saved"));
    try {
      await rpc("history.seal", { path }); // what is there now stays a version of its own
    } catch (e) {
      return toast((e as Error).message);
    }
    if (editor.isDestroyed || readOnlyRef.current) return;
    const was = current();
    const { front: curFront } = splitFrontmatter(was);
    const safeFront = curFront && body && !curFront.endsWith("\n") ? `${curFront}\n` : curFront;
    const { loaded } = base.current;
    const rich = modeRef.current === "rich" && loaded !== null && !segment(body).rawFallback;
    if (rich) {
      rememberDoc(editor.state.doc, loaded);
      const next = load(body, editor.schema);
      const doc = editor.schema.nodeFromJSON(next.doc);
      alone(() => editor.view.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, doc.content)));
      remember(next, editor.state.doc);
      rememberDoc(editor.state.doc, next);
      base.current = { ...base.current, loaded: next };
    } else restore(safeFront + body);
    const now = current();
    toast(tr("本文を戻しました", "Text restored"), {
      label: tr("元に戻す", "Undo"),
      run: () => {
        if (editor.isDestroyed || readOnlyRef.current) return;
        if (current() !== now)
          toast(tr("戻したあとに編集されたため、元に戻せません", "Edited since then, so there is no undo"));
        else if (rich) editor.commands.undo();
        else restore(was);
      },
    });
  };

  const latestMeta = () => readMeta(modeRef.current === "raw" ? rawRef.current : base.current.front);

  /**
   * A title/property edit rewrites only the frontmatter held in memory and is saved by the same queue as
   * the body, so the two can never race. Body-only edits leave the frontmatter bytes untouched.
   */
  const patchMeta = (patch: NoteMeta) => {
    if (modeRef.current === "raw") {
      rawRef.current = setMeta(rawRef.current, patch);
      setRaw(rawRef.current);
      return q.touch();
    }
    const next = setMeta(base.current.front, patch);
    if (next !== base.current.front) replaceFront(next);
  };

  // ---------- the note as a whole ----------

  const flushed = async () => {
    if (!(await q.flush())) throw new Error("ノートを保存できないため、中止しました");
    return q.state().sha256;
  };
  const failed = (e: Error) => toast(e.message);
  /** The server rewrites the file on the user's request: load the result without calling it an outside edit. */
  const rewrite = async (f: (openSha256: string) => Promise<unknown>) => {
    const sha = await flushed();
    quiet.current = true;
    try {
      await f(sha);
      await q.disk();
    } finally {
      quiet.current = false;
    }
  };
  const pull = async () => {
    if (readOnlyRef.current) return;
    setBusy(tr("取り込んでいます", "Importing"));
    try {
      const text = current();
      await rewrite((openSha256) => rpc("notes.pull", { path, openSha256 }));
      const pulled = current();
      toast(tr("Web の最新の内容を取り込みました", "Loaded the latest from the Web"), {
        label: tr("元に戻す", "Undo"),
        run: () => {
          if (!mountedRef.current || editor.isDestroyed || readOnlyRef.current) return;
          if (current() !== pulled) {
            toast(tr("取り込み後に編集されたため、元に戻せません", "Edited since then, so there is no undo"));
            return;
          }
          restore(text);
        },
      });
    } finally {
      setBusy(null);
    }
  };
  const retype = (entity: EntityType) =>
    rewrite(async (openSha256) => {
      const r = await rpc("notes.setMeta", { path, meta: { entity }, openSha256 });
      if (!r.ok) throw new Error("ノートが外部で変更されたため、中止しました");
    });
  const duplicate = async () => {
    await flushed();
    const copy = await rpc("notes.duplicate", { path, suffix: tr(" のコピー", " copy") });
    onNote(copy.path);
  };
  const remove = async () => {
    const openSha256 = await flushed();
    const name = meta.title || tr("無題", "Untitled");
    openForm({
      title: tr("下書きを削除", "Delete draft"),
      submit: tr("削除", "Delete"),
      fields: [],
      hint: () => tr(`「${name}」を削除します。元に戻せません。`, `“${name}” will be deleted. There is no undo.`),
      run: async () => {
        await rpc("notes.delete", { path, openSha256 });
        onDeleted();
      },
    });
  };

  // ---------- inserting (panels, drop, paste, the research folder) ----------

  const nodeAnchor = (pos: number): Anchor =>
    (editor.view.nodeDOM(pos) as HTMLElement | null)?.getBoundingClientRect() ?? selectionAnchor(editor);

  /** Insert block nodes at a block boundary: in place of an empty paragraph, else after the block at `pos`. */
  const insertBlocks = (nodes: JSONContent[], pos = editor.state.selection.from) => {
    const $p = editor.state.doc.resolve(Math.min(pos, editor.state.doc.content.size));
    if ($p.depth === 0) return editor.chain().focus().insertContentAt($p.pos, nodes).run();
    const top = $p.node(1);
    const blank = top.type.name === "paragraph" && top.childCount === 0;
    return editor
      .chain()
      .focus()
      .insertContentAt(blank ? { from: $p.before(1), to: $p.after(1) } : $p.after(1), nodes)
      .run();
  };

  const insertPaths = (paths: string[], pos?: number) => {
    if (modeRef.current !== "rich" && !toggleMode())
      return toast(
        tr("この Markdown には表示のまま挿入できません", "Nothing inserted: this note can only be edited as Markdown"),
      );
    const link = (p: string): JSONContent => ({
      type: "text",
      text: baseName(p),
      marks: [{ type: "link", attrs: { href: relRef(noteDir, p) } }],
    });
    const at = Math.min(pos ?? editor.state.selection.from, editor.state.doc.content.size);
    const parent = editor.state.doc.resolve(at).parent;
    if (paths.every((p) => !IMAGE_RE.test(p)) && parent.isTextblock && !parent.type.spec.code) {
      editor
        .chain()
        .focus()
        .insertContentAt(
          at,
          paths.flatMap((p, i) => (i ? [{ type: "text", text: " " }, link(p)] : [link(p)])),
        )
        .run();
      return;
    }
    insertBlocks(
      paths.map((p) =>
        IMAGE_RE.test(p)
          ? { type: "figure", attrs: { src: relRef(noteDir, p), width: null, caption: "" } }
          : { type: "paragraph", content: [link(p)] },
      ),
      at,
    );
  };

  /** Reference workspace files where they are: images in the text, everything else under 添付, unless said otherwise. */
  const place = (paths: string[], how?: "body" | "attach", pos?: number) => {
    if (!readyRef.current) return;
    const body = paths.filter((p) => (how ? how === "body" : IMAGE_RE.test(p)));
    if (body.length) insertPaths(body, pos);
    const had = latestMeta().attachments ?? [];
    const added = paths
      .filter((p) => !body.includes(p))
      .map((p) => relPath(noteDir, p))
      .filter((p) => !had.includes(p));
    if (!added.length) return;
    patchMeta({ attachments: [...had, ...added] });
    toast(
      added.length === 1
        ? tr(`${baseName(added[0]!)} を添付しました`, `Attached ${baseName(added[0]!)}`)
        : tr(`${added.length} 件を添付しました`, `Attached ${plural(added.length, "file")}`),
    );
  };

  const addFiles = async (files: File[], pos?: number) => {
    if (!files.length || !readyRef.current) return;
    setBusy(tr("取り込んでいます", "Importing"));
    try {
      const paths: string[] = [];
      for (const f of files) paths.push(await importFile(joinPath(noteDir, "assets"), f));
      place(paths, undefined, pos);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  /** Make `change` one step of the undo history, whatever is typed right before and after it. */
  const alone = (change: () => void) => {
    editor.view.dispatch(closeHistory(editor.state.tr));
    change();
    editor.view.dispatch(closeHistory(editor.state.tr));
  };

  /** Show another image in a figure, with its caption and width. The text may change until the image is there. */
  const replaceFigure = async ({ pos, src }: Pick<FigureRequest, "pos" | "src">, image: Promise<string | null>) => {
    let at = pos;
    let gone = false;
    const follow = ({ transaction }: { transaction: Transaction }) => {
      const m = transaction.mapping.mapResult(at, 1);
      if (m.deleted) gone = true;
      at = m.pos;
    };
    editor.on("transaction", follow);
    try {
      const path = await image;
      if (path === null || editor.isDestroyed) return;
      const figure = !gone && at >= 0 && at < editor.state.doc.content.size ? editor.state.doc.nodeAt(at) : null;
      if (
        readOnlyRef.current ||
        modeRef.current !== "rich" ||
        figure?.type.name !== "figure" ||
        figure.attrs.src !== src
      )
        return toast(
          tr("図が変わっていたため、置き換えませんでした", "The figure has changed, so it was not replaced"),
        );
      alone(() => editor.view.dispatch(editor.state.tr.setNodeAttribute(at, "src", relRef(noteDir, path))));
    } catch (e) {
      toast((e as Error).message);
    } finally {
      editor.off("transaction", follow);
    }
  };
  const uploadFigure = async (at: Pick<FigureRequest, "pos" | "src">, image: File) => {
    setBusy(tr("取り込んでいます", "Importing"));
    try {
      await replaceFigure(at, importFile(joinPath(noteDir, "assets"), image));
    } finally {
      setBusy(null);
    }
  };

  /** Put a new result where it belongs: a figure after the last one from its folder, or at the end. */
  const placeFresh = (file: string) => {
    let at = editor.state.doc.content.size;
    editor.state.doc.forEach((n, offset) => {
      if (n.type.name === "figure" && dirName(resolveRef(noteDir, String(n.attrs.src))) === dirName(file))
        at = offset + n.nodeSize;
    });
    alone(() => place([file], undefined, at));
  };

  const insertFigure = async (image: File, { file, name }: FileTarget) => {
    const held = () => editor.isDestroyed || readOnlyRef.current || !readyRef.current || hiddenRef.current;
    if (held()) return;
    if (modeRef.current !== "rich" && !toggleMode())
      return toast(
        tr("この Markdown には表示のまま挿入できません", "Nothing inserted: this note can only be edited as Markdown"),
      );
    const epoch = docEpoch.current;
    let at = editor.state.selection.to;
    const follow = ({ transaction }: { transaction: Transaction }) => {
      at = transaction.mapping.map(at, 1);
    };
    editor.on("transaction", follow);
    setBusy(tr("取り込んでいます", "Importing"));
    try {
      const { path: png } = await uploadAsset(joinPath(noteDir, "assets"), image, image.name);
      if (held() || modeRef.current !== "rich" || docEpoch.current !== epoch)
        return toast(
          tr(
            "ノートの状態が変わったため、図を挿入しませんでした",
            "The note has changed, so the figure was not inserted",
          ),
        );
      const from = "path" in file ? relRef(noteDir, file.path) : "id" in file ? `${file.entityType}/${file.id}` : "";
      const caption = `<a href="${escapeHtml(from)}">${escapeHtml(name)}</a>`;
      alone(() => insertBlocks([{ type: "figure", attrs: { src: relRef(noteDir, png), width: null, caption } }], at));
      toast(tr("図をノートに挿入しました", "Figure inserted into the note"));
    } finally {
      editor.off("transaction", follow);
      setBusy(null);
    }
  };

  const openLink = () =>
    setPop({
      kind: "link",
      anchor: selectionAnchor(editor),
      href: (editor.getAttributes("link").href as string | undefined) ?? "",
    });
  const applyLink = (href: string) => {
    const c = editor.chain().focus().extendMarkRange("link");
    (href ? c.setLink({ href }) : c.unsetLink()).run();
    setPop(null);
  };
  const applyMath = (req: MathRequest, tex: string) => {
    const type = req.block ? "mathBlock" : "mathInline";
    if (req.pos !== null) {
      const c = editor.chain().setNodeSelection(req.pos);
      (tex ? c.updateAttributes(type, { tex }) : c.deleteSelection()).focus().run();
    } else if (tex) {
      if (req.block) insertBlocks([{ type, attrs: { tex } }]);
      else editor.chain().focus().insertContent({ type, attrs: { tex } }).run();
    } else editor.commands.focus();
    setPop(null);
  };
  const applyFigure = (req: FigureRequest, attrs: { width: string | null; caption: string }) =>
    editor.chain().setNodeSelection(req.pos).updateAttributes("figure", attrs).run();

  /** Links in the text lead to entries, notes and files on a click, and out of the app only with ⌘/Ctrl held. */
  const follow = (href: string, e: MouseEvent): boolean => {
    const target = targetOf(href);
    if (target) onOpen(target);
    else if (e.metaKey || e.ctrlKey) window.open(href, "_blank", "noreferrer");
    else return false;
    return true;
  };

  const agent = (action: AgentAction) => {
    const { state, view } = editor;
    if (action === "toggle") return view.dispatch(toggleRegions(state));
    const was = before.current;
    before.current = null;
    const tr = state.tr;
    if (action === "undo" && was) {
      const pieces = base.current.loaded!.pieceCache;
      for (const r of [...regionsOf(state)].reverse()) {
        const old = r.old.map((n) => {
          const copy = n.type.create({ ...n.attrs, orig: null }, n.content, n.marks);
          pieces.set(copy, { text: was.blocks.get(n)!, orig: null }); // its own source, byte for byte
          return copy;
        });
        const all = r.from === 0 && r.to === state.doc.content.size;
        tr.replaceWith(r.from, r.to, old.length || !all ? old : [editor.schema.nodes.paragraph!.create()]);
      }
      if (splitFrontmatter(was.text).front === base.current.front) replaceFront(was.front);
    }
    view.dispatch(showRegions(tr, []));
  };

  const entity: RemoteRef | null =
    summary && summary.entityId !== null ? { entityType: summary.entityType, id: summary.entityId } : null;
  const own = entity && `${entity.entityType}/${entity.id}`;
  const draft = summary?.status === "unpublished" && !entity;
  io.current = {
    math: (req) => {
      if (!readOnly)
        setPop({ kind: "math", req, anchor: req.pos !== null ? nodeAnchor(req.pos) : selectionAnchor(editor) });
    },
    figure: (req) => {
      if (readOnly) openPreview(resolveRef(noteDir, req.src));
      else setPop({ kind: "figure", req, anchor: nodeAnchor(req.pos) });
    },
    replace: (at, image) => {
      if (!readOnly) void uploadFigure(at, image);
    },
    link: () => {
      if (!readOnly) openLink();
    },
    paths: (p, pos) => {
      if (!readOnly) place(p, undefined, pos);
    },
    files: (f, pos) => {
      if (!readOnly) void addFiles(f, pos);
    },
    step: () => {
      if (!readOnly) setAsked((a) => ({ ...a, steps: true }));
    },
    browse: onFiles,
    mentions: (q) => mentions(q).filter((m) => m.href !== own),
    follow,
    agent,
  };
  useEffect(() => {
    if (!ready || missing !== null) {
      apiRef.current = null;
      return;
    }
    apiRef.current = {
      flush: async () => (busyRef.current !== null ? false : q.flush()),
      place: (p, how) => {
        if (!readOnlyRef.current) place(p, how);
      },
      insertFigure,
      cite: (ref, title) => {
        if (readOnlyRef.current || (modeRef.current !== "rich" && !toggleMode())) return;
        const href = `${ref.entityType}/${ref.id}`;
        editor
          .chain()
          .focus()
          .insertContent([
            { type: "text", text: title, marks: [{ type: "link", attrs: { href } }] },
            { type: "text", text: " " },
          ])
          .run();
      },
      links: () => [...(meta.links ?? []), ...inText].map(entryRef).filter((r) => r !== null),
      patchMeta: (patch) => {
        if (!readOnlyRef.current) patchMeta(patch);
      },
      pull,
      restoreBody,
      focus: () =>
        modeRef.current === "rich"
          ? editor.commands.focus(null, { scrollIntoView: false })
          : rawEl.current?.focus({ preventScroll: true }),
    };
    return () => {
      apiRef.current = null;
    };
  });

  /** A click in the blank space under the document continues writing there (an empty last line costs no bytes). */
  const writeAtEnd = () => {
    if (readOnly) return;
    const last = editor.state.doc.lastChild;
    const c = editor.chain();
    if (!last || last.type.name !== "paragraph" || last.childCount > 0)
      c.insertContentAt(editor.state.doc.content.size, { type: "paragraph" });
    c.focus("end").run();
  };

  /** Drops that miss the text (title, margins, the space below) land at the end of the note. */
  const dropOnCanvas = (e: DragEvent) => {
    setOver(false);
    if (e.defaultPrevented || !hasFiles(e)) return; // the editor took it
    e.preventDefault();
    const end = editor.state.doc.content.size;
    const dragged = e.dataTransfer.getData(DRAG_PATH);
    if (dragged) place([dragged], undefined, end);
    else void addFiles(droppedFiles(e.dataTransfer), end);
  };

  const id = summary?.entityId ?? meta.id;
  const locked = entity && entries.find((i) => sameTarget(i.entity, entity))?.locked;
  const bar = (state: ReactNode, end?: ReactNode) => (
    <div className="bar">
      {lead}
      <span className="id num" title={path}>
        <b>{id ? `#${id}` : draftName(summary?.entityType)}</b>
        {locked && (
          <span className="badge locked">
            <Icon name="lock" />
            {tr("ロック中", "Locked")}
          </span>
        )}
        {state}
      </span>
      <span className="sp" />
      {end}
    </div>
  );
  if (missing !== null || !ready)
    return (
      <div className="note-editor" hidden={hidden}>
        {bar(
          <span className="el">
            {missing === null ? tr("読み込んでいます", "Loading") : tr("開けません", "Cannot open")}
          </span>,
        )}
        {missing !== null && (
          <p className="none m">
            {tr(`${path} を開けません。`, `Cannot open ${path}.`)}
            <br />
            {trError(missing)}
          </p>
        )}
      </div>
    );

  const attention = summary && attentionText(summary.status);
  const synced = summary?.status === "published" && !save.dirty && save.status === "saved";
  const files = (meta.attachments ?? []).map((a) => resolvePath(noteDir, a));
  const mine = new Set([...files, ...inText.flatMap((l) => fileOf(l) ?? [])].map((f) => f.normalize("NFC")));
  const explicit = meta.links ?? [];
  const links = noteLinks(
    explicit,
    inText.filter((l) => !sameTarget(entryRef(l), entity)),
    entries,
  );
  const day = meta.date ?? date;
  const bookables = links.flatMap(({ target }) => {
    const i = entries.find((e) => sameTarget(e.entity, target));
    return i?.bookable ? [{ id: i.entity!.id, title: i.title, ...i.bookable }] : [];
  });
  const unlink = ({ target, title }: LinkRow) => {
    const removed = explicit.filter((l) => sameTarget(entryRef(l), target));
    patchMeta({ links: explicit.filter((l) => !sameTarget(entryRef(l), target)) });
    toast(tr(`${title} へのリンクを外しました`, `Removed the link to ${title}`), {
      label: tr("元に戻す", "Undo"),
      run: () => {
        const cur = latestMeta().links ?? [];
        const add = removed.filter((r) => !cur.some((l) => sameTarget(entryRef(l), entryRef(r))));
        if (add.length) patchMeta({ links: [...cur, ...add] });
      },
    });
  };
  const linkAdder = (className: string | undefined, label: string, face: ReactNode) => (
    <PopButton
      className={className}
      label={label}
      panel="pick"
      content={(close) => (
        <EntryPicker
          entries={entries.filter(
            (i) => !sameTarget(i.entity, entity) && !explicit.some((l) => sameTarget(entryRef(l), i.entity)),
          )}
          onPick={(ref) => {
            close();
            patchMeta({ links: [...explicit, `${ref.entityType}/${ref.id}`] });
          }}
        />
      )}
    >
      {face}
    </PopButton>
  );
  const pinLinks = async () => {
    if (!(await q.flush()))
      return toast(tr("ノートを保存できないため、中止しました", "Stopped, because the note cannot be saved"));
    toast(tr("関連資料を保存しています", "Saving linked entries"));
    rpc("remote.pinNoteLinks", { path }).then(
      (r) =>
        toast(
          tr(
            `${r.targets.length} 件をオフライン用に保存しました${r.skippedFiles ? `。大きなファイル ${r.skippedFiles} 件は除きました` : ""}`,
            `Saved ${plural(r.targets.length, "entry", "entries")} for offline use${r.skippedFiles ? `, without ${plural(r.skippedFiles, "large file")}` : ""}`,
          ),
        ),
      (e: Error) => toast(e.message),
    );
  };
  return (
    <div
      className={`note-editor${over ? " drop" : ""}`}
      hidden={hidden}
      onCompositionStart={() => q.compose(true)}
      onCompositionEnd={() => q.compose(false)}
    >
      {bar(
        busy ? (
          <span className="el">{busy}</span>
        ) : save.status === "error" ? (
          <button
            type="button"
            className="error"
            title={save.error === null ? undefined : trError(save.error)}
            onClick={() => void q.flush()}
          >
            {tr(...SAVE_LABEL.error)}
          </button>
        ) : (
          <span className="el save" role="status">
            {save.status === "saving" && !slow ? "" : tr(...SAVE_LABEL[save.status])}
          </span>
        ),
        <>
          {tools}
          <PopButton
            className="ib"
            label={tr("その他", "More")}
            content={(close) => {
              const item = (f: () => unknown) => () => {
                close();
                void f();
              };
              return (
                <>
                  <MenuItem icon="code" on={mode === "raw"} disabled={fallback !== null} onClick={item(toggleMode)}>
                    {tr("Markdown のまま編集", "Edit as Markdown")}
                  </MenuItem>
                  {host && (
                    <MenuItem icon="copy" onClick={item(() => copyPath(path))}>
                      {tr("ファイルのパスをコピー", "Copy file path")}
                    </MenuItem>
                  )}
                  {entity && session && (
                    <MenuItem icon="external" onClick={item(() => openInElab(session.baseUrl, entity))}>
                      {tr("eLabFTW で開く", "Open in eLabFTW")}
                    </MenuItem>
                  )}
                  <MenuItem icon="pin" onClick={item(pinLinks)}>
                    {tr("関連資料をオフライン用に保存", "Save linked entries for offline use")}
                  </MenuItem>
                  {access !== "read" && (
                    <>
                      <hr />
                      <MenuItem icon="history" onClick={item(onHistory)}>
                        {tr("履歴", "History")}
                      </MenuItem>
                      <MenuItem icon="copy" onClick={item(() => duplicate().catch(failed))}>
                        {tr("複製して新しい下書きを作成", "Duplicate as a new draft")}
                      </MenuItem>
                      {entity && (
                        <MenuItem icon="download" onClick={item(() => pull().catch(failed))}>
                          {tr("Web の最新を取り込む", "Load the latest from the Web")}
                        </MenuItem>
                      )}
                      {draft && (
                        <>
                          {summary.entityType === "items" ? (
                            <MenuItem icon="note" onClick={item(() => retype("experiments").catch(failed))}>
                              {tr("実験の下書きに変更", "Change to an experiment draft")}
                            </MenuItem>
                          ) : (
                            <MenuItem icon="flask" onClick={item(() => retype("items").catch(failed))}>
                              {tr("リソースの下書きに変更", "Change to a resource draft")}
                            </MenuItem>
                          )}
                          <MenuItem icon="trash" onClick={item(() => remove().catch(failed))}>
                            {tr("下書きを削除", "Delete draft")}
                          </MenuItem>
                        </>
                      )}
                    </>
                  )}
                </>
              );
            }}
          >
            <Icon name="more" />
          </PopButton>
          {readOnly ? (
            <span className="m">{tr("閲覧のみ", "Read only")}</span>
          ) : synced ? (
            <button
              type="button"
              className="tb"
              title={tr("eLabFTW で開く", "Open in eLabFTW")}
              onClick={() => session && entity && openInElab(session.baseUrl, entity)}
            >
              <Icon name="check" />
              {tr("反映済み", "Up to date")}
            </button>
          ) : (
            <button type="button" className="ink" disabled={save.status === "conflict"} onClick={onPublish}>
              {summary?.status === "publishing"
                ? tr("送信中", "Sending")
                : (attention ?? tr("eLabFTW に反映", "Publish to eLabFTW"))}
            </button>
          )}
        </>,
      )}
      {readOnly && (
        <div className="banner" role="alert">
          <span className="sp">
            {tr(
              "閲覧のみに変更されました。未保存の内容は残っています。",
              "Now read only. Your unsaved text is still here.",
            )}
          </span>
          <button
            type="button"
            className="tb"
            onClick={() =>
              void copyText(current()).then((ok) =>
                toast(ok ? tr("本文をコピーしました", "Text copied") : tr("コピーできませんでした", "Could not copy")),
              )
            }
          >
            {tr("本文をコピー", "Copy text")}
          </button>
        </div>
      )}
      {save.conflict && (
        <div className="banner" role="alert">
          <span className="sp">
            {tr("外部でも変更されたため、自動保存を止めています。", "Also changed outside, so autosave is paused.")}
          </span>
          <button type="button" className="tb" aria-expanded={diff} onClick={() => setDiff(!diff)}>
            {diff ? tr("差分を閉じる", "Hide changes") : tr("差分を見る", "Show changes")}
          </button>
          <button type="button" className="tb" onClick={() => q.discard()}>
            {tr("外部の内容を読み込む", "Load the outside version")}
          </button>
          <button type="button" className="tb" onClick={() => void q.overwrite()}>
            {tr("こちらの内容で上書き", "Overwrite with this version")}
          </button>
          {diff && <SourceDiff disk={save.conflict.text} mine={current()} />}
        </div>
      )}
      {fallback && (
        <div className="banner">
          {tr("Markdown のまま編集します。", "Editing as Markdown. ")}
          {fallback}
        </div>
      )}
      <div
        ref={canvasRef}
        className="scroll"
        hidden={mode !== "rich"}
        onDragOver={(e) => {
          if (!readOnly && hasFiles(e)) {
            e.preventDefault();
            setOver(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
        }}
        onDrop={(e) => !readOnly && dropOnCanvas(e)}
      >
        <article className="sheet">
          <div className="paper" onClick={(e) => !readOnly && e.target === e.currentTarget && writeAtEnd()}>
            <Title
              title={meta.title ?? (summary ? noteTitle(summary) : "")}
              readOnly={readOnly}
              onChange={(title) => patchMeta({ title })}
              onLeave={() => editor.commands.focus("start")}
            />
            <Meta
              meta={meta}
              entityType={summary?.entityType ?? "experiments"}
              rawPermissions={rawPerms}
              knownTags={knownTags}
              onPatch={readOnly ? undefined : patchMeta}
            />
            <div className="editor-surface">
              <EditorContent editor={editor} />
              <cards.Cards />
              {mode === "rich" && !readOnly && <TableHandles editor={editor} />}
            </div>
            <div className="tail" onClick={writeAtEnd} />
            {mode === "rich" && !readOnly && !hidden && fresh[path] && (
              <FreshBar
                path={path}
                known={fresh[path]}
                taken={(file) => mine.has(file.normalize("NFC"))}
                onKnown={(k) => setFresh((all) => ({ ...all, [path]: k }))}
                onPlace={placeFresh}
                onFiles={onFiles}
              />
            )}
          </div>
          <div className="secs">
            <Steps
              path={path}
              adding={asked.steps === true}
              onChange={onStepsChange}
              onEmpty={(steps) => setEmpty((p) => (p.steps === steps ? p : { ...p, steps }))}
            />
            <Attachments
              onOpen={onOpen}
              path={path}
              sha256={save.sha256}
              files={files}
              entity={entity}
              onAdd={readOnly ? undefined : onFiles}
              onEmpty={(files) => setEmpty((p) => (p.files === files ? p : { ...p, files }))}
              onDetach={
                readOnly
                  ? undefined
                  : (file) => {
                      const had = meta.attachments ?? [];
                      const removed = had.filter((a) => resolvePath(noteDir, a) === file);
                      patchMeta({ attachments: had.filter((a) => resolvePath(noteDir, a) !== file) });
                      toast(
                        tr(`${baseName(file)} を添付から外しました`, `Removed ${baseName(file)} from the attachments`),
                        {
                          label: tr("元に戻す", "Undo"),
                          run: () => {
                            const cur = latestMeta().attachments ?? [];
                            const add = removed.filter(() => !cur.some((a) => resolvePath(noteDir, a) === file));
                            if (add.length) patchMeta({ attachments: [...cur, ...add] });
                          },
                        },
                      );
                    }
              }
            />
            <Links
              links={links}
              action={readOnly ? undefined : linkAdder("ib", tr("リンクを追加", "Add link"), <Icon name="plus" />)}
              onOpen={onOpen}
              onRemove={readOnly ? undefined : unlink}
            />
            {day && bookables.length > 0 && (
              <NoteBookings
                items={bookables}
                date={day}
                experiment={entity?.entityType === "experiments" ? entity.id : null}
                session={session}
                onOpen={onOpen}
              />
            )}
            {entity && <Backlinks entry={entity} notes={notes} onOpen={onOpen} />}
            {entity && (
              <Comments
                of={{ path }}
                focus={asked.comment}
                onEmpty={(comments) => setEmpty((p) => (p.comments === comments ? p : { ...p, comments }))}
              />
            )}
            {!readOnly && (
              <div className="adders">
                {empty.steps && !asked.steps && (
                  <button type="button" onClick={() => setAsked({ ...asked, steps: true })}>
                    <Icon name="plus" />
                    {tr("手順", "Step")}
                  </button>
                )}
                {empty.files && (
                  <button type="button" onClick={onFiles}>
                    <Icon name="plus" />
                    {tr("添付", "Attachment")}
                  </button>
                )}
                {!links.length &&
                  linkAdder(
                    undefined,
                    tr("リンクを追加", "Add link"),
                    <>
                      <Icon name="plus" />
                      {tr("リンク", "Link")}
                    </>,
                  )}
                {entity && empty.comments && !asked.comment && (
                  <button type="button" onClick={() => setAsked({ ...asked, comment: true })}>
                    <Icon name="plus" />
                    {tr("コメント", "Comment")}
                  </button>
                )}
              </div>
            )}
          </div>
        </article>
      </div>
      {mode === "raw" && (
        <textarea
          ref={rawEl}
          className="raw"
          readOnly={readOnly}
          spellCheck={false}
          value={raw}
          aria-label="Markdown"
          onSelect={scheduleSelection}
          onChange={(e) => {
            if (readOnly) return;
            setRaw(e.target.value);
            rawRef.current = e.target.value;
            q.touch();
          }}
        />
      )}
      {mode === "rich" && !readOnly && (
        <BubbleMenu
          editor={editor}
          onLink={openLink}
          onMath={() =>
            setPop({
              kind: "math",
              anchor: selectionAnchor(editor),
              req: {
                block: false,
                pos: null,
                tex: editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to, " "),
              },
            })
          }
        />
      )}
      {!readOnly && pop?.kind === "link" && (
        <LinkPopover anchor={pop.anchor} href={pop.href} onApply={applyLink} onClose={() => setPop(null)} />
      )}
      {!readOnly && pop?.kind === "math" && (
        <MathPopover
          anchor={pop.anchor}
          req={pop.req}
          onApply={(tex) => applyMath(pop.req, tex)}
          onClose={() => setPop(null)}
        />
      )}
      {!readOnly && pop?.kind === "figure" && (
        <FigurePopover
          anchor={pop.anchor}
          req={pop.req}
          path={resolveRef(noteDir, pop.req.src)}
          onChange={(a) => applyFigure(pop.req, a)}
          onReplace={() => {
            setPop(null);
            void replaceFigure(pop.req, onPickImage());
          }}
          onRemove={() => {
            editor.chain().setNodeSelection(pop.req.pos).deleteSelection().run();
            setPop(null);
          }}
          onClose={() => setPop(null)}
        />
      )}
    </div>
  );
}
