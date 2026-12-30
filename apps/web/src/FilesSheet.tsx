import { useEffect, useRef, useState } from "react";
import type { ResearchState } from "@elabox/protocol";
import {
  DRAG_PATH,
  IMAGE_RE,
  RESEARCH,
  baseName,
  dirName,
  droppedFiles,
  fileKind,
  fmtSize,
  isResearch,
} from "./files.ts";
import { FileView } from "./FileView.tsx";
import type { OpenLink } from "./HtmlBody.tsx";
import { AssetImage } from "./Previews.tsx";
import { MAX_THUMB, importFile, rpc } from "./rpc.ts";
import { Icon, IconButton, Sheet, isIme, toast, useAccess, usePersisted, useRefresh } from "./ui.tsx";
import { plural, tr, trError } from "./i18n.ts";

const SEARCH_DEBOUNCE_MS = 150;
const KIND_ICON = { note: "note", image: "image", csv: "table", structure: "molecule", file: "page" } as const;

/** Over the relay a list of rows stays a list: only the chosen file is fetched. */
function Thumb({ path, size }: { path: string; size: number }) {
  const host = useAccess() === "host";
  return host && IMAGE_RE.test(path) && size <= MAX_THUMB ? (
    <span className="th">
      <AssetImage of={{ path }} max={MAX_THUMB} />
    </span>
  ) : (
    <span className="th f">
      <Icon name={KIND_ICON[fileKind(path)]} />
    </span>
  );
}

/** Where browsing starts: where it stopped last, but a note about one folder starts in that folder. */
const startDir = (last: string | null, folders: string[], research: ResearchState): string => {
  const own = folders[0] === undefined ? null : RESEARCH + folders[0];
  if (own !== null && folders.length === 1) return last !== null && `${last}/`.startsWith(`${own}/`) ? last : own;
  return last ?? own ?? (research === "none" ? "" : RESEARCH);
};

/** The folders above `dir`, itself last. */
function crumbs(dir: string): { dir: string; name: string }[] {
  const root = isResearch(dir) ? RESEARCH : "";
  const parts = dir.slice(root.length).split("/").filter(Boolean);
  return [
    { dir: root, name: root ? tr("研究フォルダ", "Research folder") : tr("ノート", "Notes") },
    ...parts.map((name, i) => ({ dir: root + parts.slice(0, i + 1).join("/"), name })),
  ];
}

export function FilesSheet({
  note,
  uploadDir,
  folders,
  research,
  dragging,
  onDragging,
  replacing,
  onPlace,
  onLaunch,
  onOpen,
  onClose,
}: {
  /** Title of the note files go into; `null` when no note is open. */
  note: string | null;
  uploadDir: string;
  /** Names of the research folders the note refers to. */
  folders: string[];
  research: ResearchState;
  /** A row is being dragged onto the note: the sheet steps aside. */
  dragging: boolean;
  onDragging: (on: boolean) => void;
  /** Choosing the image a figure shows instead of its own: only images are offered. */
  replacing: boolean;
  onPlace: (path: string, how: "body" | "attach") => void;
  /** Open a folder in the other program; `null` where there is none. */
  onLaunch: ((dir: string) => void) | null;
  /** Follow a link of a Markdown file. */
  onOpen: OpenLink;
  onClose: () => void;
}) {
  const [last, setLast] = usePersisted<string | null>("elabox.filesDir", null);
  const [dir, setDir] = useState(() => startDir(last, folders, research));
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [q]);
  const [found, , error] = useRefresh(
    () => rpc("files.list", { dir, ...(query && { query }) }),
    [dir, query],
    (ev) =>
      ev.type === "notes.changed" || (ev.type === "file.changed" && (ev.path === RESEARCH || dirName(ev.path) === dir)),
  );
  const go = (to: string, select: string | null = null) => {
    setDir(to);
    setLast(to);
    setSel(select);
    setQ("");
    setQuery("");
  };
  // notes are opened from the navigator, not placed in one another
  const shown = (found?.dir === dir ? found.entries : []).filter(
    (f) => (isResearch(f.path) || !f.path.endsWith(".md")) && (!replacing || f.kind === "dir" || IMAGE_RE.test(f.path)),
  );
  const file = shown.find((f) => f.path === sel) ?? shown.find((f) => f.kind === "file") ?? shown[0];
  const chosen = file?.kind === "file" ? file : undefined;
  useEffect(() => {
    list.current?.querySelector(".sel")?.scrollIntoView?.({ block: "nearest" });
  }, [file?.path]);
  const image = chosen !== undefined && IMAGE_RE.test(chosen.path);

  const add = async (picked: File[]) => {
    setOver(false);
    try {
      let path: string | null = null;
      for (const f of picked) path = await importFile(uploadDir, f);
      if (path === null) return;
      go(dirName(path), path);
      toast(
        picked.length === 1
          ? tr(`${picked[0]!.name} を取り込みました`, `Added ${picked[0]!.name}`)
          : tr(`${picked.length} 件を取り込みました`, `Added ${plural(picked.length, "file")}`),
      );
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const tabs = [
    ...(research === "none" ? [] : [{ dir: RESEARCH, name: tr("研究フォルダ", "Research folder") }]),
    { dir: "", name: tr("ノート", "Notes") },
    ...folders.map((name) => ({ dir: RESEARCH + name, name })),
  ];
  const away = isResearch(dir) && research === "disconnected";
  return (
    <Sheet
      className={`files${over ? " drop" : ""}${dragging ? " away" : ""}`}
      label={tr("研究フォルダ", "Research folder")}
      onClose={onClose}
    >
      <div
        className="files-body"
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          void add(droppedFiles(e.dataTransfer));
        }}
      >
        <div className="q">
          <Icon name="search" />
          <input
            autoFocus
            value={q}
            placeholder={tr("このフォルダ内を検索", "Search in this folder")}
            aria-label={tr("ファイルを検索", "Search files")}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (isIme(e)) return;
              const i = shown.indexOf(file!);
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setSel(
                  shown[Math.max(0, Math.min(shown.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]?.path ?? null,
                );
              } else if (e.key === "Enter" && file?.kind === "dir") go(file.path);
              else if (e.key === "Enter" && chosen && note !== null) onPlace(chosen.path, image ? "body" : "attach");
            }}
          />
          <button type="button" className="tb" onClick={() => picker.current?.click()}>
            <Icon name="upload" />
            {tr("取り込む", "Add files")}
          </button>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              void add([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
          <IconButton icon="x" label={tr("閉じる", "Close")} onClick={onClose} />
        </div>
        <nav className="jump" aria-label={tr("フォルダへ移動", "Go to folder")}>
          {tabs.map((t) => (
            <button key={t.dir} type="button" aria-current={t.dir === dir} onClick={() => go(t.dir)}>
              {t.name}
            </button>
          ))}
        </nav>
        <nav className="crumbs" aria-label={tr("場所", "Location")}>
          {crumbs(dir).map((c, i) => (
            <span key={c.dir}>
              {i > 0 && <Icon name="chevronRight" />}
              <button type="button" disabled={c.dir === dir} onClick={() => go(c.dir)}>
                {c.name}
              </button>
            </span>
          ))}
          <span className="sp" />
          {/* never the research root itself: it can hold millions of files */}
          {onLaunch && dir !== RESEARCH && (
            <IconButton
              icon="external"
              label={tr("外部アプリでこのフォルダを開く", "Open this folder in another app")}
              onClick={() => onLaunch(dir)}
            />
          )}
        </nav>
        <div className="two">
          <div className="fl" ref={list}>
            {shown.map((f) =>
              f.kind === "dir" ? (
                <button
                  key={f.path}
                  type="button"
                  className={`fr${f === file ? " sel" : ""}`}
                  onClick={() => go(f.path)}
                >
                  <span className="th f">
                    <Icon name="folder" />
                  </span>
                  <span className="el">{baseName(f.path)}</span>
                </button>
              ) : (
                <button
                  key={f.path}
                  type="button"
                  className={`fr${f === file ? " sel" : ""}`}
                  draggable={!replacing}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(DRAG_PATH, f.path);
                    e.dataTransfer.effectAllowed = "copy";
                    // after the browser has taken the drag image from the row
                    setTimeout(() => onDragging(true));
                  }}
                  onDragEnd={() => {
                    onDragging(false);
                    onClose();
                  }}
                  onClick={() => setSel(f.path)}
                >
                  <Thumb path={f.path} size={f.size} />
                  <span className="el">
                    <span className="el">{baseName(f.path)}</span>
                    <small className="num">{fmtSize(f.size)}</small>
                  </span>
                </button>
              ),
            )}
            {(away || error) && (
              <p className="error none">
                {away
                  ? tr(
                      "研究フォルダのドライブが接続されていません",
                      "The drive of the research folder is not connected",
                    )
                  : trError(error!)}
              </p>
            )}
            {!away && !error && found && !shown.length && (
              <p className="m none">
                {query
                  ? tr("一致するファイルはありません", "No matching files")
                  : replacing
                    ? tr("画像はまだありません", "No images yet")
                    : tr("図やデータはまだありません", "No figures or data yet")}
              </p>
            )}
            {found?.truncated && (
              <p className="m none">
                {tr("ほかにもあります。検索で絞り込んでください", "There are more. Search to narrow them down")}
              </p>
            )}
          </div>
          <div className="pv">
            {chosen && (
              <>
                <FileView of={{ path: chosen.path }} name={baseName(chosen.path)} onOpen={onOpen} />
                <h2>{baseName(chosen.path)}</h2>
                <dl className="props num">
                  <div>
                    <dt>{tr("場所", "Location")}</dt>
                    <dd>{dirName(chosen.path) || "/"}</dd>
                  </div>
                  <div>
                    <dt>{tr("大きさ", "Size")}</dt>
                    <dd>{fmtSize(chosen.size)}</dd>
                  </div>
                </dl>
              </>
            )}
          </div>
        </div>
        <footer>
          {chosen && (
            <>
              <span className="el">
                {note === null
                  ? tr("ノートを開くと挿入できます", "Open a note to insert")
                  : tr(`「${note || "無題"}」へ`, `To “${note || "Untitled"}”`)}
              </span>
              <span className="sp" />
              {note !== null && (
                <>
                  {!replacing && (
                    <button
                      type="button"
                      className="tb"
                      onClick={() => onPlace(chosen.path, image ? "attach" : "body")}
                    >
                      {image ? tr("添付に追加", "Add to attachments") : tr("本文にリンク", "Link in the text")}
                    </button>
                  )}
                  <button type="button" className="ink" onClick={() => onPlace(chosen.path, image ? "body" : "attach")}>
                    {replacing
                      ? tr("この画像に置換", "Replace with this image")
                      : image
                        ? tr("本文に挿入", "Insert into the text")
                        : tr("添付に追加", "Add to attachments")}
                  </button>
                </>
              )}
            </>
          )}
        </footer>
      </div>
    </Sheet>
  );
}
