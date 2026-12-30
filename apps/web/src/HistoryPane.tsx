import { useEffect, useMemo, useState, type ReactNode } from "react";
import { splitFrontmatter } from "@elabox/notemd";
import type { NoteVersion, VersionKind } from "@elabox/protocol";
import { textChanges } from "./diff.ts";
import { useNoteHtml } from "./EntryPane.tsx";
import { HtmlBody, type OpenLink } from "./HtmlBody.tsx";
import { shortDate } from "./library.ts";
import { Changes } from "./PublishSheet.tsx";
import { rpc } from "./rpc.ts";
import { Segmented, useRefresh } from "./ui.tsx";
import { dot, tr, trError, type Words } from "./i18n.ts";

const KINDS: Record<VersionKind, Words> = {
  local: ["手元", "Local"],
  external: ["外部", "Outside"],
  published: ["公開", "Published"],
  elabftw: ["eLabFTW", "eLabFTW"],
};
const keyOf = (v: NoteVersion) => `${v.kind}:${v.id}`;

/** What the note being written once was: every version kept here and in eLabFTW, read or compared with it as it is now. */
export function HistoryPane({
  path,
  lead,
  tail,
  onOpen,
  onRestore,
}: {
  path: string;
  lead: ReactNode;
  tail: ReactNode;
  onOpen: OpenLink;
  /** Put a body back in the open note; `null` while the note is not there to take it. */
  onRestore: ((body: string) => void) | null;
}) {
  const saved = (ev: { type: string; path?: string }) =>
    (ev.type === "notes.changed" || ev.type === "publish.changed") && ev.path === path;
  const [versions, , error] = useRefresh(
    () => rpc("history.list", { path }),
    [path],
    (ev) => saved(ev) || ev.type === "remote.changed" || ev.type === "resync",
  );
  const [now] = useRefresh(
    () => rpc("notes.open", { path }),
    [path],
    (ev) => saved(ev) || ev.type === "resync",
  );
  const [mode, setMode] = useState<"read" | "diff">("read");
  const [picked, setPicked] = useState<string | null>(null);
  const version = versions?.find((v) => keyOf(v) === picked) ?? versions?.[0];
  const key = version && keyOf(version);
  // the newest version is still being written: refresh whenever the note or its timestamp changes
  const [got, , stuck] = useRefresh(
    async () => (version ? { key, ...(await rpc("history.get", { path, kind: version.kind, id: version.id })) } : null),
    [path, key, version?.at, now?.sha256],
    (ev) => (version?.kind !== "elabftw" && saved(ev)) || ev.type === "resync",
  );
  const shown = got?.key === key ? got : null;
  const text = shown && "text" in shown ? shown.text : null;
  const note = useNoteHtml(text, path);
  const html = shown && ("html" in shown ? shown.html : note.html);
  const current = useNoteHtml(now?.text ?? null, path).html;
  const changes = useMemo(
    () => (mode === "diff" && html !== null && now ? textChanges(html, current) : null),
    [mode, html, now, current],
  );
  useEffect(() => setPicked(null), [path]);
  const body = text === null ? null : splitFrontmatter(text).body;
  return (
    <>
      <div className="bar">
        {lead}
        <span className="id">
          <b>{tr("履歴", "History")}</b>
        </span>
        <span className="sp" />
        <Segmented
          label={tr("表示", "View")}
          value={mode}
          options={[
            { value: "read", label: tr("仕上がり", "Result") },
            { value: "diff", label: tr("差分", "Changes") },
          ]}
          onChange={setMode}
        />
        {tail}
      </div>
      <div className="versions" role="listbox" aria-label={tr("版", "Versions")}>
        {versions?.map((v) => (
          <button
            key={keyOf(v)}
            type="button"
            role="option"
            className={`mi num${keyOf(v) === key ? " cur" : ""}`}
            aria-selected={keyOf(v) === key}
            onClick={() => setPicked(keyOf(v))}
          >
            <span>
              {shortDate(v.at.slice(0, 10))} {v.at.slice(11, 16)}
            </span>
            <span className="aside">{[v.by, tr(...KINDS[v.kind])].filter(Boolean).join(dot())}</span>
          </button>
        ))}
        {!versions && !error && <p className="m pad">{tr("読み込んでいます", "Loading")}</p>}
        {versions?.length === 0 && <p className="m pad">{tr("まだありません", "Nothing here yet")}</p>}
      </div>
      <div className="scroll">
        <article className="sheet">
          <div className="paper">
            {version && (
              <p className="version m">
                <span>
                  {version.kind === "elabftw"
                    ? tr(
                        "eLabFTW の版は、読んでコピーするためのものです。",
                        "Versions in eLabFTW are for reading and copying.",
                      )
                    : ""}
                  {mode === "read" &&
                    html?.includes("<img") &&
                    tr("図は今の画像で表示しています。", "Figures show the images as they are now.")}
                  {mode === "diff" &&
                    tr("この版から今の本文までの変更です。", "Changes from this version to the text now.")}
                </span>
                {body !== null && onRestore && (
                  <button
                    type="button"
                    className="btn"
                    disabled={!now || body === splitFrontmatter(now.text).body}
                    onClick={() => onRestore(body)}
                  >
                    {tr("この時点に戻す", "Restore this version")}
                  </button>
                )}
              </p>
            )}
            {(error ?? stuck) && <p className="error">{trError((error ?? stuck)!)}</p>}
            {html !== null &&
              (changes === null ? (
                <HtmlBody html={html} title={tr("選んだ版", "Selected version")} onOpen={onOpen} />
              ) : changes.length > 0 ? (
                <Changes list={changes} />
              ) : (
                <p className="m">{tr("文章に変更はありません。", "No changes in the text.")}</p>
              ))}
          </div>
        </article>
      </div>
    </>
  );
}
