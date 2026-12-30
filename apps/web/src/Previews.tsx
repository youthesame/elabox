import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { AssetRef, ServerEvent } from "@elabox/protocol";
import { RESEARCH, isResearch, parseCsv } from "./files.ts";
import { fileAt, type FileTarget } from "./library.ts";
import { MAX_IMAGE, MAX_THUMB, assetSrc, onServerEvent, readHead, rpc, thumbSrc } from "./rpc.ts";
import { Icon, store, toast, useRefresh } from "./ui.tsx";
import { plural, tr, trError } from "./i18n.ts";

const MAX_ROWS = 200;

/** Counts the writes to `path` (and reconnects / research-root swaps), so what shows the file can load it again. */
function useWrites(path: string | null): number {
  const [n, setN] = useState(0);
  useEffect(
    () =>
      onServerEvent((e) => {
        if (
          e.type === "resync" ||
          (e.type === "file.changed" && path !== null && (e.path === path || (e.path === RESEARCH && isResearch(path))))
        )
          setN((x) => x + 1);
      }),
    [path],
  );
  return n;
}

/** An image of the notes, the research folder, an entry or a review; larger than `max` bytes it is not loaded. */
export function AssetImage({
  of,
  max = MAX_IMAGE,
  localOnly = false,
  alt = "",
  className,
  fallback = alt && tr("画像を表示できません", "Cannot show the image"),
}: {
  of: AssetRef;
  max?: number;
  localOnly?: boolean;
  alt?: string;
  className?: string;
  /** In place of one that cannot be shown. */
  fallback?: ReactNode;
}) {
  const [src, setSrc] = useState<string | null>();
  const writes = useWrites("path" in of ? of.path : null);
  const key = JSON.stringify(of);
  useEffect(() => {
    let live = true;
    Promise.resolve(max > MAX_THUMB ? assetSrc(of, max, localOnly) : thumbSrc(of, localOnly)).then(
      (u) => live && setSrc(writes && !u.startsWith("data:") ? `${u}&at=${writes}` : u),
      () => live && setSrc(null),
    );
    return () => {
      live = false;
    };
  }, [key, max, localOnly, writes]);
  if (src === null) return typeof fallback === "string" ? <span className="m">{fallback}</span> : fallback;
  return src && <img className={className} src={src} alt={alt} loading="lazy" onError={() => setSrc(null)} />;
}

export interface Head {
  text: string;
  /** The file goes on. */
  more: boolean;
}

/** The server says that the file was written, or that another folder is behind its path. */
export const touches = (of: AssetRef) => (e: ServerEvent) =>
  e.type === "file.changed" && "path" in of && (e.path === of.path || (e.path === RESEARCH && isResearch(of.path)));

/** Which bytes the file has now: what shows it loads it again when `version` changes, not on every reconnection. */
export function useVersion(of: AssetRef) {
  const [v, , error] = useRefresh(
    () => rpc("asset.get", { ...of, offset: 0, length: 0 }),
    [JSON.stringify(of)],
    touches(of),
  );
  return { version: v?.version, size: v?.size ?? 0, error: error !== null };
}

export const Loading = () => <p className="faint">{tr("読み込んでいます", "Loading")}</p>;
export const Unreadable = ({ children }: { children?: ReactNode }) => (
  <p className="error">
    {typeof children === "string"
      ? trError(children)
      : (children ??
        tr(
          "ファイルを読み込めません。削除または移動された可能性があります。",
          "Cannot read the file. It may have been deleted or moved.",
        ))}
  </p>
);

export function WithHead({ of, children }: { of: AssetRef; children: (head: Head) => ReactNode }) {
  const [head, , error] = useRefresh(() => readHead(of), [JSON.stringify(of)], touches(of));
  if (error !== null) return <Unreadable />;
  return head === null ? <Loading /> : children(head);
}

/** A table to read and to copy from. */
export function Grid({ head, rows, note }: { head: string[]; rows: string[][]; note: ReactNode }) {
  return (
    <div className="csv">
      <div className="csv-scroll">
        <table>
          <thead>
            <tr>
              <th className="n" />
              {head.map((c, j) => (
                <th key={j}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td className="n">{i + 1}</td>
                {r.map((c, j) => (
                  <td key={j}>{c}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="faint">{note}</p>
    </div>
  );
}

/** `name` picks the separator. */
export function CsvGrid({ text, more, name }: Head & { name: string }) {
  const [head, ...rows] = parseCsv(text, MAX_ROWS + 1, name.toLowerCase().endsWith(".tsv") ? "\t" : ",");
  if (!head) return <p className="faint">{tr("空のファイルです。", "The file is empty.")}</p>;
  return (
    <Grid
      head={head}
      rows={rows}
      note={
        more || rows.length >= MAX_ROWS
          ? tr(`先頭 ${rows.length} 行`, `First ${plural(rows.length, "row")}`)
          : tr(`${rows.length} 行`, `${plural(rows.length, "row")}`)
      }
    />
  );
}

/** Puts a picture of the structure or page shown into the note being written; `null` when there is none to write in. */
export const FigureCtx = createContext<((image: File, source: FileTarget) => Promise<void>) | null>(null);

/** Over a page or slide: puts it as `draw` makes it into the note being written. */
export function InsertPage({
  of,
  name,
  n,
  label,
  draw,
}: {
  of: AssetRef;
  name: string;
  n: number;
  /** What the page is called: `スライド 1`. */
  label: string;
  draw: () => Promise<BlobPart>;
}) {
  const insert = useContext(FigureCtx);
  const [busy, setBusy] = useState(false);
  if (!insert) return null;
  const run = async () => {
    setBusy(true);
    try {
      const png = new File([await draw()], `${name.replace(/\.\w+$/, "")}-${n}.png`, { type: "image/png" });
      await insert(png, { file: of, name });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      className="tb insert-page"
      aria-label={tr(`${label}を図として挿入`, `Insert ${label.trim()} as a figure`)}
      disabled={busy}
      onClick={() => void run()}
    >
      <Icon name="image" />
      {tr("図として挿入", "Insert as figure")}
    </button>
  );
}

/** A file, or a picture taken out of one. */
type Previewed = FileTarget | { src: string; name: string; of?: AssetRef };
const previewed = store<Previewed>();
export const usePreviewed = previewed.use;
/** Show a file over the window. */
export const openPreview = (of: string | AssetRef, name = tr("画像", "Image"), image?: boolean) =>
  previewed.set(typeof of === "string" ? fileAt(of) : { file: of, name, ...(image && { image }) });
export const openPicture = (src: string, name: string, of?: AssetRef) =>
  previewed.set({ src, name, ...(of && { of }) });
export const closePreview = () => previewed.set(null);
