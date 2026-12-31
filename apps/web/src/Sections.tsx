import {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { entryRef } from "@elabox/notemd";
import {
  limiter,
  type AssetRef,
  type FilePeek,
  type ElabComment,
  type ElabEntity,
  type ElabUpload,
  type NoteSummary,
  type RemoteView,
  type RpcParams,
  type RpcResult,
  type ServerEvent,
  type StepView,
} from "@elabox/protocol";
import { NoteBookings } from "./Bookings.tsx";
import { useCards } from "./cards.ts";
import { copyText } from "./compat.ts";
import { CSV_RE, IMAGE_RE, RESEARCH, baseName, fmtSize, isResearch, kindOf, structureFormat } from "./files.ts";
import {
  backlinks,
  fileAt,
  itemIcon,
  matches,
  noteLinks,
  remoteKey,
  sameTarget,
  shortDate,
  targetKey,
  type FileTarget,
  type Item,
  type LinkRow,
  type RecordRef,
  type RemoteRef,
  type Target,
} from "./library.ts";
import type { IconName } from "./icons.ts";
import { lookup } from "./lookup.ts";
import { useNear } from "./near.ts";
import { dismissPeek, peekOn } from "./PeekCard.tsx";
import { AssetImage } from "./Previews.tsx";
import { StatusDot } from "./rows.tsx";
import { MAX_HOST_STRUCTURE_THUMB, MAX_THUMB, downloadAsset, onServerEvent, rpc } from "./rpc.ts";
import { Icon, IconButton, MenuItem, PopButton, isEnter, toast, useAccess, useRefresh } from "./ui.tsx";
import { tr, trError, trKind, trPeek, type Words } from "./i18n.ts";

const StructureThumb = lazy(() => import("./Molecule.tsx").then((m) => ({ default: m.StructureThumb })));

const CommentTimeline = ({ comments }: { comments: ElabComment[] }) => (
  <ol className="timeline">
    {comments.map((c) => (
      <li key={c.id}>
        <b>{c.fullname}</b> <time>{c.created_at}</time>
        <p>{c.comment}</p>
      </li>
    ))}
  </ol>
);

export function Section({
  className = "",
  title,
  count,
  action,
  children,
}: {
  className?: string;
  title: string;
  count?: ReactNode;
  /** At the end of the heading. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className={`sec ${className}`}>
      <h3>
        <span className="el">{title}</span>
        {count && <span className="num">{count}</span>}
        <span className="sp" />
        {action}
      </h3>
      {children}
    </section>
  );
}

export type RailView = "list" | "card";
/** How everything beside the text lists its files and links, and the records known by name. */
export const RailCtx = createContext<{
  view: RailView;
  setView: (v: RailView) => void;
  items: Item[];
  onShowBacklinks?: (entry: RemoteRef) => void;
}>({
  view: "list",
  setView: () => {},
  items: [],
});
const VIEWS: { view: RailView; icon: IconName; label: Words }[] = [
  { view: "list", icon: "bullets", label: ["一覧", "List"] },
  { view: "card", icon: "cards", label: ["カード", "Cards"] },
];

/** A section that also shows as cards; of several under each other the first one has the switch (styles.css). */
function RailSection({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const { view: now, setView } = useContext(RailCtx);
  return (
    <Section
      className="rail"
      title={title}
      action={
        <>
          <span
            className="segmented rail-view"
            role="group"
            aria-label={tr("添付とリンクの表示", "View of attachments and links")}
          >
            {VIEWS.map(({ view, icon, label }) => (
              <button
                key={view}
                type="button"
                className={view === now ? "on" : undefined}
                title={tr(...label)}
                aria-label={tr(...label)}
                aria-pressed={view === now}
                onClick={() => {
                  dismissPeek();
                  setView(view);
                }}
              >
                <Icon name={icon} />
              </button>
            ))}
          </span>
          {action}
        </>
      }
    >
      {children}
    </Section>
  );
}

/** Changes that can alter a note's upstream-backed data. */
const upstream = (path: string) => (ev: ServerEvent) =>
  (ev.type === "publish.changed" && ev.path === path) || ev.type === "remote.changed";

/** One field that sends its text on Enter and keeps it when that fails. */
function LineForm({
  className,
  placeholder,
  autoFocus,
  lead,
  submit,
  onSubmit,
}: {
  className: string;
  placeholder: string;
  autoFocus?: boolean;
  lead?: ReactNode;
  submit?: string;
  onSubmit: (text: string) => Promise<unknown>;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(text.trim());
      setText("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <form className={className} onSubmit={(e) => void send(e)}>
        {lead}
        <input
          value={text}
          autoFocus={autoFocus}
          placeholder={placeholder}
          aria-label={placeholder}
          autoComplete="off"
          onChange={(e) => setText(e.target.value)}
        />
        {submit && <button disabled={busy || !text.trim()}>{busy ? tr("送信中", "Sending") : submit}</button>}
      </form>
      {error && <p className="error">{trError(error)}</p>}
    </>
  );
}

export const StepRow = ({ body, done, onToggle }: { body: string; done: boolean; onToggle?: () => void }) => (
  <button type="button" className="step" role="checkbox" aria-checked={done} disabled={!onToggle} onClick={onToggle}>
    <span className="box">
      <Icon name="check" />
    </span>
    <span>{body}</span>
  </button>
);

/** Steps of a note; only shown when `readOnly` or on a device that may only read. `adding`: the user asked for the first one. */
export function Steps({
  path,
  readOnly = false,
  adding = false,
  onChange,
  onEmpty,
}: {
  path: string;
  readOnly?: boolean;
  adding?: boolean;
  /** A review pins the Steps it showed: any change here makes it stale at once. */
  onChange?: () => void;
  onEmpty?: (empty: boolean) => void;
}) {
  const canEdit = useAccess() !== "read" && !readOnly;
  const [steps, refresh, error] = useRefresh<StepView[]>(() => rpc("steps.list", { path }), [path], upstream(path));
  const [stuck, setStuck] = useState<string | null>(null);
  const empty = !steps?.length;
  useEffect(() => onEmpty?.(empty), [empty, onEmpty]);
  if (empty && !adding) return error && <p className="error">{trError(error)}</p>;
  const change = async (f: () => Promise<unknown>) => {
    onChange?.();
    setStuck(null);
    try {
      await f();
    } catch (e) {
      setStuck((e as Error).message);
    }
    refresh();
  };
  const toggle = (s: StepView) =>
    change(() => rpc("steps.set", { path, id: s.id, localIndex: s.localIndex, body: s.body, finished: !s.finished }));
  const done = (steps ?? []).filter((s) => s.finished).length;
  return (
    <Section title={tr("手順", "Steps")} count={!empty && `${done} / ${steps.length}`}>
      {(steps ?? []).map((s, i) => (
        <div key={`${s.id}-${s.localIndex}-${i}`} className="step-row">
          <StepRow
            body={s.body}
            done={s.finished}
            onToggle={
              !canEdit || s.pending || (s.id === null && s.localIndex === null) ? undefined : () => void toggle(s)
            }
          />
          {canEdit && s.id === null && s.localIndex !== null && (
            <IconButton
              icon="x"
              label={tr(`手順「${s.body}」を削除`, `Delete the step “${s.body}”`)}
              onClick={() =>
                void change(() => rpc("steps.removeLocal", { path, localIndex: s.localIndex!, body: s.body }))
              }
            />
          )}
        </div>
      ))}
      {canEdit && (
        <LineForm
          className="addin"
          placeholder={tr("手順を追加", "Add a step")}
          autoFocus={adding}
          lead={<Icon name="plus" />}
          onSubmit={async (body) => {
            onChange?.();
            await rpc("steps.addLocal", { path, body });
            refresh();
          }}
        />
      )}
      {(stuck ?? error) && <p className="error">{trError((stuck ?? error)!)}</p>}
    </Section>
  );
}

export const StepList = ({ steps }: { steps: { id: number; body: string; finished: 0 | 1 }[] }) =>
  steps.length > 0 && (
    <Section title={tr("手順", "Steps")} count={`${steps.filter((s) => s.finished).length} / ${steps.length}`}>
      {steps.map((s) => (
        <StepRow key={s.id} body={s.body} done={s.finished === 1} />
      ))}
    </Section>
  );

export const fileIcon = (name: string) =>
  IMAGE_RE.test(name) ? "image" : CSV_RE.test(name) ? "table" : structureFormat(name) ? "molecule" : "page";
const failed = (e: Error) => toast(e.message);
const copy = (path: string) =>
  void copyText(path).then((ok) =>
    toast(
      ok ? tr("ファイルのパスをコピーしました", "File path copied") : tr("コピーできませんでした", "Could not copy"),
    ),
  );

/** Copy where a file is on this computer (the host's own window only: nobody else learns its folders). */
export const copyPath = async (path: string) => {
  try {
    if (isResearch(path)) copy(`${(await rpc("ui.here", {})).researchRoot}/${path.slice(RESEARCH.length)}`);
    else copy(`${(await rpc("session.info", {})).notesDir}/${path}`);
  } catch (e) {
    failed(e as Error);
  }
};

interface FileProps {
  target: FileTarget;
  /** `null`: the file is gone; `undefined`: not known yet. */
  size: number | null | undefined;
  /** Which bytes it has, as soon as that is known. */
  version: string | undefined;
  onOpen: (t: Target) => void;
  onDetach?: () => void;
}
const sizeOf = (size: number | null | undefined) =>
  size === null ? tr("見つかりません", "Not found") : size !== undefined && fmtSize(size);

function FileActions({ target: { file, name }, onDetach }: FileProps) {
  const host = useAccess() === "host";
  return (
    <>
      {host && "path" in file && (
        <IconButton
          icon="copy"
          label={tr(`${name} のパスをコピー`, `Copy the path of ${name}`)}
          onClick={() => void copyPath(file.path)}
        />
      )}
      {host && "uploadId" in file && (
        <IconButton
          icon="copy"
          label={tr(`${name} を手元に保存してパスをコピー`, `Save ${name} here and copy its path`)}
          onClick={() => void rpc("remote.attachment", file).then((f) => copy(f.path), failed)}
        />
      )}
      {!host && (
        <IconButton
          icon="download"
          label={tr(`${name} をこの端末にダウンロード`, `Download ${name} to this device`)}
          onClick={() => void downloadAsset(file, name).catch(failed)}
        />
      )}
      {onDetach && (
        <IconButton
          icon="x"
          label={tr(`${name} を添付から外す`, `Remove ${name} from the attachments`)}
          onClick={onDetach}
        />
      )}
    </>
  );
}

/** What a click opens; in a list, resting on it says more of it. */
function Opener({
  target,
  title,
  onOpen,
  children,
}: {
  target: Target;
  title?: string;
  onOpen: (t: Target) => void;
  children: ReactNode;
}) {
  const { view } = useContext(RailCtx);
  const peek = view === "list" ? (e: ReactMouseEvent) => peekOn(e.nativeEvent, () => target) : undefined;
  return (
    <button
      type="button"
      className="nm el"
      title={title}
      onClick={() => onOpen(target)}
      onMouseOver={peek}
      onMouseOut={peek}
    >
      {children}
    </button>
  );
}

function FileLine(p: FileProps) {
  const { file, name } = p.target;
  return (
    <div className="line">
      <Icon name={fileIcon(name)} />
      <Opener target={p.target} title={"path" in file ? file.path : name} onOpen={p.onOpen}>
        {name}
      </Opener>
      <span className="m num">{sizeOf(p.size)}</span>
      <span className="sp" />
      <FileActions {...p} />
    </div>
  );
}

const inTurn = limiter(3);
interface Version {
  file: AssetRef;
  version: string;
}
const versionKey = (v: Version) => JSON.stringify([v.file, v.version]);
/** Whether a change in eLabFTW, or of what is kept of it, may be one of `file`. */
const touches = (e: ServerEvent, file: AssetRef) =>
  e.type === "remote.changed" &&
  "uploadId" in file &&
  (e.id === undefined || (e.id === file.id && e.entityType === file.entityType));
/** What is in the files listed as cards, a few at a time. */
const usePeeks = lookup<Version, FilePeek>({
  key: versionKey,
  most: 1,
  ask: async ([v], live) => [await inTurn(async () => (live() ? rpc("asset.peek", v!.file) : null))],
  stale: (e) =>
    e.type === "resync"
      ? (k, peek) => !peek?.here || "uploadId" in (JSON.parse(k) as [AssetRef])[0]
      : e.type === "remote.changed"
        ? (k) => touches(e, (JSON.parse(k) as [AssetRef])[0])
        : null,
});

function FileCard(p: FileProps) {
  const { file, name } = p.target;
  const ref = useRef<HTMLDivElement>(null);
  const near = useNear(ref);
  const of = near && p.version !== undefined ? [{ file, version: p.version }] : [];
  const known = usePeeks(of)({ file, version: p.version ?? "" });
  const peek = known && trPeek(known);
  // a file that only eLabFTW has stays there: its picture is no reason to fetch it
  const drawable = (max: number) => near && !!p.size && p.size <= max && ("path" in file || peek?.here === true);
  const image = IMAGE_RE.test(name) && drawable(MAX_THUMB);
  /** The version that could not be drawn: its text is shown instead, until a reconnect or a new copy tries again. */
  const [broken, setBroken] = useState<string>();
  useEffect(
    () =>
      onServerEvent((e) => {
        if (e.type === "resync" || touches(e, file)) setBroken(undefined);
      }),
    [versionKey({ file, version: "" })],
  );
  const maxStructure = useAccess() === "host" ? MAX_HOST_STRUCTURE_THUMB : MAX_THUMB;
  const structure =
    structureFormat(name) !== null && p.version !== broken && drawable(maxStructure) ? p.version : undefined;
  const icon = <Icon name={fileIcon(name)} />;
  const fact = peek?.facts[0]?.[1];
  return (
    <div className="rcard" ref={ref}>
      <div className={`rcard-box${image || structure !== undefined ? " white" : ""}`}>
        {image ? (
          <AssetImage of={file} max={MAX_THUMB} localOnly fallback={icon} />
        ) : structure !== undefined ? (
          <Suspense fallback={icon}>
            <StructureThumb
              of={file}
              name={name}
              version={structure}
              onOpen={() => p.onOpen(p.target)}
              onFail={() => setBroken(structure)}
            />
          </Suspense>
        ) : peek?.excerpt ? (
          <pre className="gist">{peek.excerpt}</pre>
        ) : (
          icon
        )}
      </div>
      <div className="h">
        <Opener target={p.target} title={"path" in file ? file.path : name} onOpen={p.onOpen}>
          {name}
        </Opener>
        <span className="sp" />
        <FileActions {...p} />
      </div>
      <p className="m num el">{[fact ?? trKind(kindOf(name)), sizeOf(p.size)].filter(Boolean).join(" · ")}</p>
    </div>
  );
}

/** Files under each other, or as tiles. */
const FileRows = ({ children }: { children: ReactNode }) =>
  useContext(RailCtx).view === "card" ? <div className="rcards">{children}</div> : children;
const FileRow = (p: FileProps) => (useContext(RailCtx).view === "card" ? <FileCard {...p} /> : <FileLine {...p} />);

const RemoteFile = ({
  entry: { entityType, id },
  upload,
  onOpen,
}: {
  entry: RemoteRef;
  upload: ElabUpload;
  onOpen: (t: Target) => void;
}) => (
  <FileRow
    target={{ file: { entityType, id, uploadId: upload.id }, name: upload.real_name }}
    size={upload.filesize}
    version={upload.hash ?? String(upload.id)}
    onOpen={onOpen}
  />
);

export const RemoteFiles = ({
  entry,
  uploads,
  onOpen,
}: {
  entry: RemoteRef;
  uploads: ElabUpload[];
  onOpen: (t: Target) => void;
}) =>
  uploads.length > 0 && (
    <RailSection title={tr("添付", "Attachments")}>
      <FileRows>
        {uploads.map((u) => (
          <RemoteFile key={u.id} entry={entry} upload={u} onOpen={onOpen} />
        ))}
      </FileRows>
    </RailSection>
  );

/** `explicit: false`: only the text says so, and only there can it be removed. */
type Linked = LinkRow & { explicit?: boolean };
interface LinksProps {
  links: Linked[];
  onOpen: (t: Target) => void;
  onRemove?: (l: LinkRow) => void;
}
const Unlink = ({ link, onRemove }: { link: Linked; onRemove?: (l: LinkRow) => void }) =>
  onRemove &&
  link.explicit && (
    <IconButton
      icon="x"
      label={tr(`${link.title} へのリンクを外す`, `Remove the link to ${link.title}`)}
      onClick={() => onRemove(link)}
    />
  );

const itemFor = (items: Item[], target: RecordRef) =>
  items.find((i) => sameTarget(i.target, target) || sameTarget(i.entity, target));

function LinkLines({ links, onOpen, onRemove }: LinksProps) {
  const { items } = useContext(RailCtx);
  return links.map((l) => {
    const item = itemFor(items, l.target);
    return (
      <div key={targetKey(l.target)} className="line">
        {item?.statusTitle ? <StatusDot item={item} /> : <Icon name={l.icon} />}
        <Opener target={l.target} onOpen={onOpen}>
          {l.title}
        </Opener>
        <span className="m num">
          {[
            l.aside,
            item?.entityType === "experiments" && shortDate(item.date),
            l.explicit === false && tr("本文中", "In the text"),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <span className="sp" />
        <Unlink link={l} onRemove={onRemove} />
      </div>
    );
  });
}

function LinkCards({ links, onOpen, onRemove }: LinksProps) {
  const { items } = useContext(RailCtx);
  const rows = links.map((link) => {
    const item = itemFor(items, link.target);
    // an entry with a local note is that note
    return { link, item, of: item?.target ?? link.target };
  });
  const cards = useCards(rows.map((r) => r.of));
  return rows.map(({ link, item, of }) => {
    const card = cards(of);
    const about = [
      link.aside,
      item?.category,
      item?.entityType === "experiments" && shortDate(item.date),
      link.explicit === false && tr("本文中", "In the text"),
    ].filter(Boolean);
    return (
      <div key={targetKey(link.target)} className="rcard">
        {card?.image && "path" in card.image && <AssetImage of={card.image} max={MAX_THUMB} fallback={null} />}
        <div className="h">
          {item?.statusTitle ? <StatusDot item={item} /> : <Icon name={link.icon} />}
          <Opener target={link.target} onOpen={onOpen}>
            {link.title}
          </Opener>
          <span className="sp" />
          <Unlink link={link} onRemove={onRemove} />
        </div>
        {about.length > 0 && <p className="m num">{about.join(" · ")}</p>}
        {card?.excerpt && <p className="gist">{card.excerpt}</p>}
      </div>
    );
  });
}

export function Links({
  title = tr("リンク", "Links"),
  action,
  ...p
}: LinksProps & { title?: string; action?: ReactNode }) {
  const { view } = useContext(RailCtx);
  if (!p.links.length) return null;
  return (
    <RailSection title={title} action={action}>
      {view === "card" ? (
        <div className="rcards links">
          <LinkCards {...p} />
        </div>
      ) : (
        <LinkLines {...p} />
      )}
    </RailSection>
  );
}

/** What links to an entry, newest first. */
export function Backlinks({
  entry,
  entity,
  notes,
  onOpen,
}: {
  entry: RemoteRef;
  entity?: ElabEntity;
  notes: NoteSummary[];
  onOpen: (t: Target) => void;
}) {
  const { items, onShowBacklinks } = useContext(RailCtx);
  const [v] = useRefresh<RemoteView | null>(
    () => (entity ? Promise.resolve(null) : rpc("remote.view", entry)),
    [remoteKey(entry), entity !== undefined],
    (ev) => !entity && ev.type === "remote.changed",
  );
  const order = new Map(items.flatMap((it, i) => [it.target, it.entity ?? it.target].map((t) => [targetKey(t), i])));
  const links = backlinks(entry, entity ?? v?.entity, notes).toSorted(
    (a, b) => (order.get(targetKey(a.target)) ?? Infinity) - (order.get(targetKey(b.target)) ?? Infinity),
  );
  return (
    <Links
      title={tr("参照元", "Linked from")}
      links={links}
      action={
        onShowBacklinks && (
          <IconButton
            icon="table"
            label={tr("参照元を一覧で開く", "Show linked entries in list")}
            onClick={() => onShowBacklinks(entry)}
          />
        )
      }
      onOpen={onOpen}
    />
  );
}

const PICKS = 8;

/** The panel that finds an entry to link to. */
export function EntryPicker({ entries, onPick }: { entries: Item[]; onPick: (ref: RemoteRef) => void }) {
  const [q, setQ] = useState("");
  const found = entries.filter((i) => matches(i, q.trim())).slice(0, PICKS);
  return (
    <>
      <input
        className="in"
        autoFocus
        value={q}
        placeholder={tr("実験・リソースを検索", "Search experiments and resources")}
        aria-label={tr("リンクする記録を検索", "Search for an entry to link")}
        spellCheck={false}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (isEnter(e) && found[0]) onPick(found[0].entity!);
        }}
      />
      {found.map((i) => (
        <MenuItem
          key={remoteKey(i.entity!)}
          icon={itemIcon(i)}
          aside={`#${i.entity!.id}`}
          onClick={() => onPick(i.entity!)}
        >
          {i.title || tr("無題", "Untitled")}
        </MenuItem>
      ))}
      {!found.length && <p className="m pad">{tr("見つかりません", "Not found")}</p>}
    </>
  );
}

/** What a note carries besides its text: its `attachments:`, and uploads that exist only in eLabFTW. */
export function Attachments({
  path,
  files,
  entity,
  onOpen,
  onAdd,
  onEmpty,
  onDetach,
}: {
  path: string;
  /** Logical paths of the note's `attachments:`. */
  files: string[];
  entity: RemoteRef | null;
  onOpen: (t: Target) => void;
  /** Without it the list is only read. */
  onAdd?: () => void;
  onEmpty?: (empty: boolean) => void;
  onDetach?: (file: string) => void;
}) {
  const filesKey = files.join("\0");
  const needAttachments = files.length > 0 || entity !== null;
  const [list] = useRefresh(
    () => (needAttachments ? rpc("attachments.list", { path }) : Promise.resolve({ local: [], remote: [] })),
    [path, filesKey, entity?.entityType, entity?.id],
    (ev) =>
      (needAttachments &&
        ((ev.type === "notes.changed" && (ev.path === path || !ev.path.endsWith(".md"))) ||
          (ev.type === "file.changed" && (ev.path === RESEARCH || files.includes(ev.path))))) ||
      upstream(path)(ev),
  );
  const local = new Map(list?.local.map((a) => [a.relPath, a]));
  const here = new Set(list?.local.flatMap((a) => [a.sha256, baseName(a.relPath)]));
  const remote = entity ? (list?.remote ?? []).filter((u) => !here.has(u.hash) && !here.has(u.real_name)) : [];
  const empty = !files.length && !remote.length;
  useEffect(() => onEmpty?.(empty), [empty, onEmpty]);
  if (empty) return null;
  return (
    <RailSection
      title={tr("添付", "Attachments")}
      action={onAdd && <IconButton icon="plus" label={tr("添付を追加", "Add attachment")} onClick={onAdd} />}
    >
      <FileRows>
        {files.map((f) => (
          <FileRow
            key={f}
            target={fileAt(f)}
            size={list ? (local.get(f)?.size ?? null) : undefined}
            version={local.get(f)?.sha256}
            onOpen={onOpen}
            onDetach={onDetach && (() => onDetach(f))}
          />
        ))}
        {remote.map((u) => (
          <RemoteFile key={u.id} entry={entity!} upload={u} onOpen={onOpen} />
        ))}
      </FileRows>
    </RailSection>
  );
}

/** The thread on an entry, with the field to answer. `quiet`: until asked, nothing is drawn for an empty thread. */
export function Comments({
  of,
  focus,
  readOnly = false,
  onEmpty,
}: {
  of: RpcParams<"comments.list">;
  focus?: boolean;
  readOnly?: boolean;
  onEmpty?: (empty: boolean) => void;
}) {
  const canEdit = useAccess() !== "read" && !readOnly;
  const key = JSON.stringify(of);
  const [list, refresh, error] = useRefresh<ElabComment[]>(
    () => rpc("comments.list", of),
    [key],
    (ev) => ev.type === "remote.changed" || ev.type === "publish.changed",
  );
  const empty = !list?.length;
  useEffect(() => onEmpty?.(empty), [empty, onEmpty]);
  if (empty && (onEmpty || !canEdit) && !focus) return null;
  return (
    <Section title={tr("コメント", "Comments")}>
      <CommentTimeline comments={list ?? []} />
      {canEdit && (
        <LineForm
          className="say"
          placeholder={tr("コメントを書く", "Write a comment")}
          autoFocus={focus}
          submit={tr("投稿", "Post")}
          onSubmit={async (comment) => {
            await rpc("comments.add", { ...of, comment });
            refresh();
          }}
        />
      )}
      {error && <p className="error">{trError(error)}</p>}
    </Section>
  );
}

/** Sections under a note: steps, attachments, links, bookings, backlinks, comments, and adders when editable. */
export function NoteSections({
  path,
  files,
  entity,
  explicitLinks,
  textRefs,
  entries,
  notes,
  date,
  session = null,
  readOnly = false,
  addStepRef,
  onOpen,
  onFiles,
  onDetach,
  onAddLink,
  onRemoveLink,
  onStepsChange,
}: {
  path: string;
  files: string[];
  entity: RemoteRef | null;
  explicitLinks: string[];
  textRefs: string[];
  entries: Item[];
  notes: NoteSummary[];
  /** Day for showing linked resource bookings; omit when bookings are not shown. */
  date?: string;
  session?: RpcResult<"session.info"> | null;
  readOnly?: boolean;
  /** Imperative trigger for the editor's `/step` command to open the Steps adder. */
  addStepRef?: RefObject<(() => void) | null>;
  onOpen: (t: Target) => void;
  onFiles?: () => void;
  onDetach?: (file: string) => void;
  onAddLink?: (ref: RemoteRef) => void;
  onRemoveLink?: (l: LinkRow) => void;
  onStepsChange?: () => void;
}) {
  const [asked, setAsked] = useState<{ steps?: boolean; comment?: boolean }>({});
  const [empty, setEmpty] = useState({ steps: true, files: true, comments: true });
  useEffect(() => {
    if (!addStepRef) return;
    addStepRef.current = () => setAsked((a) => ({ ...a, steps: true }));
    return () => {
      addStepRef.current = null;
    };
  }, [addStepRef]);
  const onEmptySteps = useCallback((steps: boolean) => setEmpty((p) => (p.steps === steps ? p : { ...p, steps })), []);
  const onEmptyFiles = useCallback((files: boolean) => setEmpty((p) => (p.files === files ? p : { ...p, files })), []);
  const onEmptyComments = useCallback(
    (comments: boolean) => setEmpty((p) => (p.comments === comments ? p : { ...p, comments })),
    [],
  );

  const links = noteLinks(
    explicitLinks,
    textRefs.filter((l) => !sameTarget(entryRef(l), entity)),
    entries,
  );
  const bookables = date
    ? links.flatMap(({ target }) => {
        const i = entries.find((e) => sameTarget(e.entity, target));
        return i?.bookable ? [{ id: i.entity!.id, title: i.title, ...i.bookable }] : [];
      })
    : [];
  const linkAdder = (className: string | undefined, label: string, face: ReactNode) => (
    <PopButton
      className={className}
      label={label}
      panel="pick"
      content={(close) => (
        <EntryPicker
          entries={entries.filter(
            (i) => !sameTarget(i.entity, entity) && !explicitLinks.some((l) => sameTarget(entryRef(l), i.entity)),
          )}
          onPick={(ref) => {
            close();
            onAddLink?.(ref);
          }}
        />
      )}
    >
      {face}
    </PopButton>
  );

  return (
    <div className="secs">
      <Steps
        path={path}
        readOnly={readOnly}
        adding={!readOnly && asked.steps === true}
        onChange={onStepsChange}
        onEmpty={readOnly ? undefined : onEmptySteps}
      />
      <Attachments
        onOpen={onOpen}
        path={path}
        files={files}
        entity={entity}
        onAdd={readOnly ? undefined : onFiles}
        onEmpty={readOnly ? undefined : onEmptyFiles}
        onDetach={readOnly ? undefined : onDetach}
      />
      <Links
        links={links}
        action={
          readOnly || !onAddLink ? undefined : linkAdder("ib", tr("リンクを追加", "Add link"), <Icon name="plus" />)
        }
        onOpen={onOpen}
        onRemove={readOnly ? undefined : onRemoveLink}
      />
      {date && bookables.length > 0 && (
        <NoteBookings
          items={bookables}
          date={date}
          experiment={entity?.entityType === "experiments" ? entity.id : null}
          session={session}
          onOpen={onOpen}
        />
      )}
      {entity && <Backlinks entry={entity} notes={notes} onOpen={onOpen} />}
      {entity && (
        <Comments
          of={{ path }}
          readOnly={readOnly}
          focus={!readOnly && asked.comment}
          onEmpty={readOnly ? undefined : onEmptyComments}
        />
      )}
      {!readOnly && (
        <div className="adders">
          {empty.steps && !asked.steps && (
            <button type="button" onClick={() => setAsked((a) => ({ ...a, steps: true }))}>
              <Icon name="plus" />
              {tr("手順", "Step")}
            </button>
          )}
          {empty.files && onFiles && (
            <button type="button" onClick={onFiles}>
              <Icon name="plus" />
              {tr("添付", "Attachment")}
            </button>
          )}
          {!links.length &&
            onAddLink &&
            linkAdder(
              undefined,
              tr("リンクを追加", "Add link"),
              <>
                <Icon name="plus" />
                {tr("リンク", "Link")}
              </>,
            )}
          {entity && empty.comments && !asked.comment && (
            <button type="button" onClick={() => setAsked((a) => ({ ...a, comment: true }))}>
              <Icon name="plus" />
              {tr("コメント", "Comment")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
