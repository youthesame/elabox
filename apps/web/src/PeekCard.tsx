import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { entryRef, paperRef, type PaperRef } from "@elabox/notemd";
import {
  MAX_FILE,
  extraFields,
  type AssetRef,
  type Card,
  type FilePeek,
  type PaperInfo,
  type RemoteView,
} from "@elabox/protocol";
import { useCards } from "./cards.ts";
import { useNoteHtml } from "./EntryPane.tsx";
import { IMAGE_RE, fmtSize, isResearch } from "./files.ts";
import { FileView, canPreviewFile } from "./FileView.tsx";
import { HtmlBody, type OpenLink } from "./HtmlBody.tsx";
import {
  fileAt,
  idOf,
  sameTarget,
  shortDate,
  targetKey,
  type FileTarget,
  type Item,
  type RecordRef,
  type Target,
} from "./library.ts";
import { PAPER_KIND, copyCitation, openOutside, placeOf, usePapers } from "./papers.ts";
import { AssetImage, openPreview } from "./Previews.tsx";
import { MAX_THUMB, rpc, thumbReady } from "./rpc.ts";
import { Dot, Icon, IconButton, onSheetOpen, store, type Anchor } from "./ui.tsx";
import { tr, trPeek } from "./i18n.ts";

const SHOW_MS = 260;
/** On the way from one link to the next — or from the link onto the card — the card stays. */
const LEAVE_MS = 120;

export interface PaperTarget {
  paper: PaperRef;
}
/** A paper is no `Target`: it opens outside, never in a sheet. */
type Peeked = Target | PaperTarget;
const keyOf = (t: Peeked) => ("paper" in t ? t.paper.key : targetKey(t));

interface Shown {
  target: Peeked;
  at: Anchor;
  /** The text of the link. */
  said: string;
}
const peeked = store<Shown>();
let active: Shown | null = null;
let shown = false;
let inside = false;
let pinned = false;
let timer: ReturnType<typeof setTimeout> | undefined;

const show = (v: Shown | null) => {
  clearTimeout(timer);
  if (v && active && pinned && keyOf(active.target) === keyOf(v.target)) return;
  inside = false;
  pinned = false;
  active = v;
  shown = v !== null;
  peeked.set(v);
};
export const dismissPeek = () => show(null);
export const isPeekShown = () => shown;

const scheduleLeave = () => {
  clearTimeout(timer);
  if (shown)
    timer = setTimeout(() => {
      if (!inside) dismissPeek();
    }, LEAVE_MS);
};

/** The entry, note or file a link leads to, `null` for any other; `fileOf` finds a file by its link. */
export function linkTarget(href: string, fileOf: (href: string) => AssetRef | null): Target | null {
  const ref = entryRef(href);
  if (ref) return ref;
  const file = fileOf(href);
  if (!file) return null;
  if (!("path" in file)) return { file, name: "" };
  return file.path.endsWith(".md") && !isResearch(file.path) ? { path: file.path } : fileAt(file.path);
}

/** What resting on a link in a text shows: also a paper, which a click does not open here. */
export function peekTarget(href: string, target: Target | null): Peeked | null {
  const paper = target ? null : paperRef(href);
  return paper ? { paper } : target;
}

/**
 * `mouseover` and `mouseout` of a text or list: resting on a link says what it leads to. `targetOf` reads the link;
 * `frame` is the iframe the event comes from.
 */
export function peekOn(e: MouseEvent, targetOf: (link: Element) => Peeked | null, frame?: Element) {
  const link = (e.target as Element).closest?.("a[href], button");
  if (!link || (e.relatedTarget && link.contains(e.relatedTarget as Node))) return;
  clearTimeout(timer);
  if (e.type === "mouseout") {
    if (e.relatedTarget instanceof Element && e.relatedTarget.closest(".peek-card")) return;
    scheduleLeave();
    return;
  }
  const target = targetOf(link);
  if (!target || e.buttons || matchMedia("(hover: none)").matches) {
    scheduleLeave();
    return;
  }
  // a link broken over two lines is two boxes
  const box =
    [...link.getClientRects()].find((r) => e.clientY >= r.top && e.clientY <= r.bottom) ?? link.getBoundingClientRect();
  const { left: x, top: y } = frame?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const at = { left: box.left + x, right: box.right + x, top: box.top + y, bottom: box.bottom + y };
  const open = () => {
    if (!document.querySelector(".popv:not([hidden]), .modal:not([hidden])"))
      show({ target, at, said: link.textContent.trim() });
  };
  if (shown) open();
  else timer = setTimeout(open, SHOW_MS);
}

const DISMISS = ["keydown", "mousedown", "compositionstart", "dragstart", "scroll", "wheel"] as const;
const fromPeek = (e: Event, doc: Document | Window) =>
  (e.target instanceof Element && Boolean(e.target.closest(".peek-card"))) ||
  ("defaultView" in doc && Boolean(doc.defaultView?.frameElement?.closest(".peek-card")));

/** Whatever happens outside the card takes it away; wheeling or clicking inside the card keeps it open. */
export function dismissOn(doc: Document | Window): () => void {
  const on = (e: Event) => {
    if (e.type === "keydown") {
      const k = e as KeyboardEvent;
      if (
        inside &&
        k.key !== "Escape" &&
        (/^(Meta|Control|Shift|Alt)$/.test(k.key) || ((k.metaKey || k.ctrlKey) && /^c$/i.test(k.key)))
      )
        return;
      if (k.key === "Escape" && shown) k.preventDefault();
      dismissPeek();
      return;
    }
    if ((e.type === "wheel" || e.type === "scroll" || e.type === "mousedown") && fromPeek(e, doc)) return;
    dismissPeek();
  };
  for (const t of DISMISS) doc.addEventListener(t, on, true);
  return () => {
    for (const t of DISMISS) doc.removeEventListener(t, on, true);
  };
}

export const Facts = ({ facts }: { facts: Card["facts"] }) => (
  <dl className="facts num">
    {facts.map(([label, value]) => (
      <div key={label}>
        <dt className="el">{label}</dt>
        <dd className="el">{value}</dd>
      </div>
    ))}
  </dl>
);

const PAD = 12;
const GAP = 5;
const MAX_HEIGHT = 440;
/** How tall a card is taken to be before it has been laid out. */
const USUAL_HEIGHT = 280;

/** A card at `anchor`, wholly in the window: under the link, or over it where there is more room. */
function PeekFrame({
  anchor,
  entered,
  minRoom = 0,
  onEnter,
  top,
  children,
}: {
  anchor: Anchor;
  entered: boolean;
  /** Room reserved before entering when the interactive view opens a full preview canvas. */
  minRoom?: number;
  onEnter: () => void;
  /** Stays while the rest scrolls. */
  top: ReactNode;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const over = useRef(false);
  const place = () => {
    const el = ref.current;
    if (!el) return;
    const below = innerHeight - anchor.bottom - GAP - PAD;
    const above = anchor.top - GAP - PAD;
    // all it has to show, also what is scrolled out of sight
    const tall = [...el.children].reduce((h, c) => h + c.scrollHeight, 0) || USUAL_HEIGHT;
    const need = Math.max(tall, minRoom);
    // under the pointer it no longer changes sides
    if (!entered) over.current = need > below && above > below;
    el.classList.toggle("over", over.current);
    const room = over.current ? above : below;
    const max = Math.max(60, Math.min(MAX_HEIGHT, room > 0 ? room : innerHeight - 2 * PAD, innerHeight - 2 * PAD));
    const height = Math.min(tall, max);
    const y = over.current ? anchor.top - GAP - height : anchor.bottom + GAP;
    el.style.maxHeight = `${max}px`;
    el.style.left = `${Math.max(PAD, Math.min(anchor.left, innerWidth - el.offsetWidth - PAD))}px`;
    el.style.top = `${Math.max(PAD, Math.min(y, innerHeight - PAD - height))}px`;
  };
  useLayoutEffect(place);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    watch?.observe(el);
    window.addEventListener("resize", place);
    return () => {
      watch?.disconnect();
      window.removeEventListener("resize", place);
    };
  });
  return createPortal(
    <div
      ref={ref}
      className={`floating peek-card${entered ? " interactive" : ""}`}
      onLoadCapture={place}
      onMouseEnter={() => {
        inside = true;
        pinned = true;
        clearTimeout(timer);
        onEnter();
      }}
      onMouseLeave={() => {
        inside = false;
        scheduleLeave();
      }}
    >
      <div className="peek-top">{top}</div>
      <div className="peek-body">{children}</div>
    </div>,
    document.body,
  );
}

/** Loading that is over sooner than this is not worth a word. */
const WORD_MS = 120;
function Pending() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), WORD_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    late && (
      <p className="faint" role="status">
        {tr("読み込み中…", "Loading…")}
      </p>
    )
  );
}
const Unknown = ({ children = tr("内容を取得できません", "Cannot load the content") }: { children?: ReactNode }) => (
  <p className="faint">{children}</p>
);

/** What `load` answers, once `on`: `undefined` until it does, `null` when it fails. */
function useAnswer<T>(load: () => Promise<T>, on = true): T | null | undefined {
  const [v, setV] = useState<T | null>();
  useEffect(() => {
    if (!on) return;
    let live = true;
    load().then(
      (got) => live && setV(() => got),
      () => live && setV(null),
    );
    return () => {
      live = false;
    };
  }, [on]);
  return v;
}

interface CardProps<T> {
  target: T;
  at: Anchor;
  /** The text of the link. */
  said: string;
  onOpen: OpenLink;
}

/** What is in a file: a local glance on hover, and its full scrollable preview once the pointer enters the card. */
function FileCard({ target: { file, name }, at, said, onOpen }: CardProps<FileTarget>) {
  const known = useAnswer<FilePeek>(() => rpc("asset.peek", file));
  const card = known && trPeek(known);
  const [entered, setEntered] = useState(false);
  const label = card?.name || name || said || tr("添付ファイル", "Attachment");
  const image = card?.here && IMAGE_RE.test(card.name) && card.size <= MAX_THUMB && thumbReady(file);
  const openRight = () => {
    onOpen({ file, name: label });
    dismissPeek();
  };
  const about = card && (
    <p className="m small num">
      {card.kind} · {fmtSize(card.size)}
    </p>
  );
  return (
    <PeekFrame
      anchor={at}
      entered={entered}
      minRoom={canPreviewFile(label) ? MAX_HEIGHT : 0}
      onEnter={() => setEntered(true)}
      top={
        entered ? (
          <>
            <div className="head">
              <button type="button" className="peek-open" onClick={openRight}>
                <b>{label}</b>
              </button>
              <span className="sp" />
              <IconButton
                icon="expand"
                label={tr("大きく表示", "Enlarge")}
                onClick={() => {
                  dismissPeek();
                  openPreview(file, label);
                }}
              />
              <IconButton icon="columns" label={tr("右に開く", "Open beside")} onClick={openRight} />
            </div>
            {about}
          </>
        ) : (
          <>
            <p className="head">
              <b>{label}</b>
            </p>
            {about}
          </>
        )
      }
    >
      {card === undefined && <Pending />}
      {card === null && <Unknown />}
      {card && (
        <>
          {card.facts.length > 0 && <Facts facts={card.facts} />}
          {entered && canPreviewFile(label) && card.size <= MAX_FILE ? (
            <FileView
              of={file}
              name={label}
              onOpen={(to) => {
                dismissPeek();
                onOpen(to);
              }}
            />
          ) : (
            <>
              {image && <AssetImage of={file} max={MAX_THUMB} />}
              {card.excerpt && <pre className={entered ? "excerpt full" : "excerpt"}>{card.excerpt}</pre>}
            </>
          )}
        </>
      )}
    </PeekFrame>
  );
}

function RecordCard({ target, at, said, items, onOpen }: CardProps<RecordRef> & { items: Item[] }) {
  const item = items.find((i) => sameTarget(i.target, target) || sameTarget(i.entity, target));
  // an entry with a local note is that note
  const of = item?.target ?? target;
  const card = useCards([of])(of);
  const [entered, setEntered] = useState(false);
  const whole = useAnswer<{ note: string } | { entry: RemoteView }>(
    async () =>
      "path" in of
        ? { note: (await rpc("notes.open", { path: of.path })).text }
        : { entry: await rpc("remote.view", of) },
    entered,
  );
  const note = whole && "note" in whole ? whole.note : null;
  const remote = whole && "entry" in whole ? whole.entry : null;
  const { html: noteHtml } = useNoteHtml(note, "path" in of ? of.path : "");
  const type = item?.entityType ?? ("path" in target ? "experiments" : target.entityType);
  const { image, steps, facts, excerpt } = card ?? { image: null, steps: null, facts: [], excerpt: "" };
  const about = [
    type === "experiments" && item && shortDate(item.date),
    type === "items" && item?.category,
    item?.author,
    steps && `${steps.done} / ${steps.total}`,
  ].filter(Boolean);
  const title = item ? item.title || tr("無題", "Untitled") : remote?.entity.title || said;
  const badge = item ? idOf(item) : "path" in target ? "" : `#${target.id}`;
  const openRight = () => {
    onOpen(of);
    dismissPeek();
  };
  const follow: OpenLink = (to) => {
    onOpen(to);
    dismissPeek();
  };
  const fullFacts = remote ? extraFields(remote.entity.metadata) : type === "items" ? facts : [];
  const html = note === null ? remote?.html : noteHtml;
  const name = (
    <>
      {item?.statusTitle && <Dot color={item.statusColor} />}
      <b>{title}</b>
      {badge && <span className="m num">{badge}</span>}
    </>
  );
  const glance = (
    <>
      {image && thumbReady(image) && <AssetImage of={image} max={MAX_THUMB} />}
      {excerpt && <p className={entered ? "excerpt full" : "excerpt"}>{excerpt}</p>}
    </>
  );
  return (
    <PeekFrame
      anchor={at}
      entered={entered}
      onEnter={() => setEntered(true)}
      top={
        <>
          {entered ? (
            <div className="head">
              <button type="button" className="peek-open" onClick={openRight}>
                {name}
              </button>
              <span className="sp" />
              <IconButton icon="columns" label={tr("右に開く", "Open beside")} onClick={openRight} />
            </div>
          ) : (
            <p className="head">{name}</p>
          )}
          {about.length > 0 && <p className="m small num">{about.join(" · ")}</p>}
        </>
      }
    >
      {fullFacts.length > 0 && <Facts facts={fullFacts} />}
      {html === undefined ? (
        <>
          {glance}
          {card === undefined || (entered && whole === undefined && !excerpt) ? (
            <Pending />
          ) : (
            (whole === null || (card === null && !entered)) && <Unknown />
          )}
        </>
      ) : html.trim() ? (
        <HtmlBody html={html} title={title} uploads={remote?.entity.uploads} onOpen={follow} />
      ) : (
        <Unknown>{tr("本文はありません", "No text")}</Unknown>
      )}
    </PeekFrame>
  );
}

/** `引用をコピー`, which says for a moment that it did. */
function CopyCitation({ paper, info }: { paper: PaperRef; info: PaperInfo }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button type="button" className="tb" onClick={() => void copyCitation(paper, info).then(setCopied)}>
      <Icon name={copied ? "check" : "copy"} />
      {copied ? tr("コピーしました", "Copied") : tr("引用をコピー", "Copy citation")}
    </button>
  );
}

function PaperCard({ target: { paper }, at, said }: Omit<CardProps<PaperTarget>, "onOpen">) {
  const info = usePapers([paper.key])(paper.key);
  const [entered, setEntered] = useState(false);
  const place = info && placeOf(info);
  const title = info?.title || said || paper.id;
  return (
    <PeekFrame
      anchor={at}
      entered={entered}
      onEnter={() => setEntered(true)}
      top={
        <>
          <p className="head">
            <b title={title}>{title}</b>
          </p>
          <div className="paper-acts">
            {info && <CopyCitation paper={paper} info={info} />}
            <button type="button" className="tb" onClick={() => openOutside(paper.url)}>
              <Icon name="external" />
              {tr("外部で開く", "Open in browser")}
            </button>
          </div>
        </>
      }
    >
      <div>
        {info?.authors && <p className="m small">{info.authors}</p>}
        {place && <p className="m small num">{place}</p>}
        <p className="m small num paper-id">
          {PAPER_KIND[paper.kind]} {paper.id}
          {info?.doi && ` · DOI ${info.doi}`}
        </p>
      </div>
      {info === undefined && <Pending />}
      {info === null && <Unknown>{tr("書誌情報を取得できません", "No details found for this paper")}</Unknown>}
      {info?.abstract && <p className="excerpt full">{info.abstract}</p>}
    </PeekFrame>
  );
}

/** Shows what the link under the pointer leads to, and lets the user scroll and read it when moving onto the card. */
export function PeekHost({ items, onOpen }: { items: Item[]; onOpen: OpenLink }) {
  // keeps what is known between one glance and the next
  useCards([]);
  usePapers([]);
  useEffect(() => {
    const off = dismissOn(window);
    const offSheet = onSheetOpen(dismissPeek);
    return () => {
      off();
      offSheet();
      dismissPeek();
    };
  }, []);
  const now = peeked.use();
  if (!now) return null;
  const { target, ...rest } = now;
  const key = keyOf(target);
  if ("paper" in target) return <PaperCard key={key} target={target} {...rest} />;
  return "file" in target ? (
    <FileCard key={key} target={target} {...rest} onOpen={onOpen} />
  ) : (
    <RecordCard key={key} target={target} {...rest} items={items} onOpen={onOpen} />
  );
}
