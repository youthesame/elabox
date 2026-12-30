import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  extraFields,
  hasSharedTargets,
  type NoteSummary,
  type RemoteSummary,
  type RemoteView,
  type RpcResult,
} from "@elabox/protocol";
import { compile, joinPath, parseFrontmatter, splitFrontmatter } from "@elabox/notemd";
import { ItemBookings } from "./Bookings.tsx";
import { dirName } from "./files.ts";
import {
  KIND,
  backlinks,
  draftName,
  entryLinks,
  levelName,
  noteLinks,
  noteTitle,
  rawVisibility,
  remoteKey,
  type Item,
  type RemoteRef,
} from "./library.ts";
import { HtmlBody, type OpenLink } from "./HtmlBody.tsx";
import { escapeHtml } from "./preview.ts";
import { MAX_IMAGE, onServerEvent, rpc, urlOfRef } from "./rpc.ts";
import { Attachments, Backlinks, Comments, Links, RemoteFiles, StepList, Steps } from "./Sections.tsx";
import { Meta } from "./SheetHead.tsx";
import { Icon, IconButton, MenuItem, PopButton, toast, useAccess, useRefresh } from "./ui.tsx";
import { dot, tr, trError } from "./i18n.ts";

interface PaneProps {
  /** In front of the bar: the sidebar toggle, the way back. */
  lead: ReactNode;
  /** At the end of the bar when the sheet is the reference beside a note. */
  tail: ReactNode;
  /** All local notes, for what links here. */
  notes: NoteSummary[];
  onOpen: OpenLink;
}

export function EntryPane({
  entry,
  row,
  session,
  lead,
  tail,
  notes,
  preview,
  onOpen,
  onBeside,
  onNote,
}: PaneProps & {
  entry: RemoteRef;
  /** The entry as listed; `undefined` when the list does not have it. */
  row: RemoteSummary | undefined;
  session: RpcResult<"session.info"> | null;
  preview?: boolean;
  /** Put the note being written next to it; `null` when there is none, or it is beside already. */
  onBeside: (() => void) | null;
  /** Open the local note made from it. */
  onNote: (path: string) => void;
}) {
  const { entityType, id } = entry;
  const canEdit = useAccess() !== "read";
  const [refresh, setRefresh] = useState(false);
  const [v, reload, error] = useRefresh<RemoteView>(
    () => rpc("remote.view", { entityType, id, ...(refresh && { refresh: true }) }),
    [entityType, id, refresh],
    (ev) => ev.type === "remote.changed",
  );
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (what: string, f: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await f();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const make = (what: string, method: "notes.checkout" | "remote.duplicate") =>
    run(what, async () => onNote((await rpc(method, { entityType, id })).path));
  const e = v?.entity;
  const own = session !== null && (e?.userid ?? row?.userid) === session.userid;
  const editable = canEdit && (row ? row.canWrite : Boolean(own && e && e.locked !== 1)) && e?.locked !== 1;
  const readOnly = (row !== undefined || e !== undefined) && !editable;
  const status = [
    busy ?? (readOnly ? tr("閲覧のみ", "Read only") : null),
    v && v.source !== "live" && session?.online === false ? tr("手元の控え", "Saved copy") : null,
  ].filter(Boolean);
  const shown = new Set([...(v?.html ?? "").matchAll(/\/remote-upload\/\w+\/\d+\/(\d+)/g)].map((m) => Number(m[1])));
  const fields = e ? extraFields(e.metadata) : [];
  return (
    <>
      <div className="bar">
        {lead}
        <span className="id num">
          <b title={`${tr(...KIND[entityType])} #${id}`}>#{id}</b>
          <span className="el" role="status">
            {status.join(dot())}
          </span>
        </span>
        <span className="sp" />
        {tail ?? (
          <>
            {onBeside && <IconButton icon="columns" label={tr("横に並べる", "Show beside")} onClick={onBeside} />}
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
                    {canEdit && (
                      <MenuItem
                        icon="copy"
                        onClick={item(() => make(tr("複製しています", "Duplicating"), "remote.duplicate"))}
                      >
                        {tr("複製して新しい下書きを作成", "Duplicate as a new draft")}
                      </MenuItem>
                    )}
                    {session && (
                      <MenuItem icon="external" onClick={item(() => openInElab(session.baseUrl, entry))}>
                        {tr("eLabFTW で開く", "Open in eLabFTW")}
                      </MenuItem>
                    )}
                    <MenuItem icon="refresh" onClick={item(() => (refresh ? reload() : setRefresh(true)))}>
                      {tr("最新の内容を読み込む", "Load the latest version")}
                    </MenuItem>
                    {canEdit && (
                      <MenuItem
                        icon="pin"
                        on={!!v?.pinnedAt}
                        onClick={item(() =>
                          run(tr("保存しています", "Saving"), async () => {
                            await rpc(v?.pinnedAt ? "remote.unpin" : "remote.pin", entry);
                            reload();
                          }),
                        )}
                      >
                        {tr("オフライン用に固定", "Keep for offline use")}
                      </MenuItem>
                    )}
                  </>
                );
              }}
            >
              <Icon name="more" />
            </PopButton>
            {editable && (
              <button
                type="button"
                className="ink"
                disabled={busy !== null}
                onClick={() => void make(tr("取り込んでいます", "Importing"), "notes.checkout")}
              >
                {tr("編集する", "Edit")}
              </button>
            )}
          </>
        )}
      </div>
      <div className="scroll">
        <article className="sheet">
          <div className="paper">
            <h1 className="title">{e?.title ?? row?.title ?? ""}</h1>
            {e && (
              <Meta
                meta={{
                  date: e.date,
                  category: e.category_title ?? undefined,
                  status: e.status_title ?? undefined,
                  read: levelName(e.canread_base),
                  write: levelName(e.canwrite_base),
                  tags: e.tags_decoded?.map((t) => t.tag),
                }}
                entityType={entityType}
                author={own ? undefined : e.fullname}
                locked={e.locked === 1}
                shared={hasSharedTargets(e.canread, e.canwrite)}
              />
            )}
            {fields.length > 0 && (
              <dl className="props num">
                {fields.map(([k, value]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {error && <p className="error">{trError(error)}</p>}
            {v && <HtmlBody html={v.html} title={v.entity.title} uploads={e?.uploads} onOpen={onOpen} />}
            {!v && !error && <p className="m">{tr("読み込んでいます", "Loading")}</p>}
          </div>
          <div className="secs">
            {(row?.bookable || e?.is_bookable === 1) && (
              <ItemBookings
                item={{
                  id,
                  title: e?.title ?? row!.title,
                  ...(row?.bookable ?? { maxMinutes: e?.book_max_minutes ?? 0 }),
                }}
                session={session}
                onOpen={onOpen}
              />
            )}
            {e && (
              <>
                <StepList steps={e.steps ?? []} />
                <RemoteFiles
                  entry={entry}
                  uploads={(e.uploads ?? []).filter((u) => !shown.has(u.id))}
                  onOpen={onOpen}
                />
                <Links links={entryLinks(e)} onOpen={onOpen} />
                <Links title={tr("参照元", "Linked from")} links={backlinks(entry, e, notes)} onOpen={onOpen} />
                <Comments key={remoteKey(entry)} of={entry} readOnly={preview} />
              </>
            )}
          </div>
        </article>
      </div>
    </>
  );
}

export const openInElab = (baseUrl: string, { entityType, id }: RemoteRef) =>
  window.open(
    `${baseUrl}/${entityType === "items" ? "database" : "experiments"}.php?mode=view&id=${id}`,
    "_blank",
    "noreferrer",
  );

/** The body of a note as HTML, with its figures from the files beside it, and what it was compiled to. */
export function useNoteHtml(text: string | null, path: string) {
  const compiled = useMemo(
    () => (text === null ? null : compile(splitFrontmatter(text).body, dirName(path))),
    [text, path],
  );
  // a figure written again shows itself again
  const [writes, setWrites] = useState(0);
  useEffect(
    () =>
      onServerEvent((ev) => {
        if (ev.type === "file.changed" && compiled?.slots.some((s) => s.relPath === ev.path)) setWrites((n) => n + 1);
      }),
    [compiled],
  );
  const html = useMemo(() => {
    const files = new Map(compiled?.slots.map((s) => [s.slotId, s.relPath]));
    return (compiled?.template ?? "").replace(/elabox-slot:(\d+)/g, (_, n: string) =>
      escapeHtml(`${urlOfRef({ path: files.get(Number(n)) ?? "" })}&max=${MAX_IMAGE}${writes ? `&at=${writes}` : ""}`),
    );
  }, [compiled, writes]);
  return { compiled, html };
}

/** A local note as it reads: the reference sheet, a row looked at in the overview, and the main sheet on a device that may only read. */
export function NotePane({
  path,
  summary,
  lead,
  tail,
  notes,
  entries,
  sections,
  onOpen,
}: PaneProps & {
  path: string;
  summary: NoteSummary | undefined;
  /** Every entry known by name. */
  entries: Item[];
  /** With its steps, attachments, links and comments. */
  sections?: boolean;
}) {
  const [note, , error] = useRefresh(
    () => rpc("notes.open", { path }),
    [path],
    (ev) => ev.type === "notes.changed" && ev.path === path,
  );
  const parsed = useMemo(() => parseFrontmatter(note?.text ?? ""), [note]);
  const meta = parsed.meta;
  const rawPerms = useMemo(() => rawVisibility(parsed.raw), [parsed.raw]);
  const { compiled, html } = useNoteHtml(note?.text ?? null, path);
  const id = summary?.entityId ?? meta.id;
  const entity: RemoteRef | null =
    summary && summary.entityId !== null ? { entityType: summary.entityType, id: summary.entityId } : null;
  return (
    <>
      <div className="bar">
        {lead}
        <span className="id num" title={path}>
          <b>{id ? `#${id}` : draftName(summary?.entityType)}</b>
        </span>
        <span className="sp" />
        {tail}
      </div>
      <div className="scroll">
        <article className="sheet">
          <div className="paper">
            <h1 className="title">{meta.title ?? (summary ? noteTitle(summary) : "")}</h1>
            <Meta meta={meta} entityType={summary?.entityType ?? "experiments"} rawPermissions={rawPerms} />
            {error && <p className="error">{trError(error)}</p>}
            {note && <HtmlBody html={html} title={meta.title ?? path} onOpen={onOpen} />}
          </div>
          <div className="secs">
            {note && sections && (
              <>
                <Steps path={path} readOnly />
                <Attachments
                  path={path}
                  sha256={note.sha256}
                  files={(meta.attachments ?? []).map((a) => joinPath(dirName(path), a))}
                  entity={entity}
                  onOpen={onOpen}
                />
                <Links links={noteLinks(meta.links ?? [], compiled?.refs ?? [], entries)} onOpen={onOpen} />
                {entity && <Backlinks entry={entity} notes={notes} onOpen={onOpen} />}
                {entity && <Comments of={{ path }} readOnly />}
              </>
            )}
          </div>
        </article>
      </div>
    </>
  );
}
