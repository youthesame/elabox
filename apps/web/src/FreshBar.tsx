import { useEffect, useRef } from "react";
import type { FileEntry } from "@elabox/protocol";
import { IMAGE_RE, RESEARCH, baseName } from "./files.ts";
import { rpc } from "./rpc.ts";
import { IconButton, useAccess, useRefresh } from "./ui.tsx";
import { tr } from "./i18n.ts";

/** What the user knows of the results next to a note: all written up to `since`, and these versions of later ones. */
export interface Known {
  since: string;
  seen: Record<string, string>;
}
const POLL_MS = 5000;

/**
 * Says at the foot of the paper that a script has written a new result next to the figures of the note. It is there
 * only while the note can be written on, moves nothing and takes no focus.
 */
export function FreshBar({
  path,
  known,
  taken,
  onKnown,
  onPlace,
  onFiles,
}: {
  path: string;
  known: Known;
  /** Whether the note, as it is in the editor now, refers to a file. */
  taken: (file: string) => boolean;
  onKnown: (k: Known) => void;
  onPlace: (file: string) => void;
  onFiles: () => void;
}) {
  const { since, seen } = known;
  const [found, look] = useRefresh<FileEntry[]>(
    () => rpc("files.fresh", { path, since }),
    [path, since],
    (e) =>
      (e.type === "files.fresh" && e.note === path) ||
      (e.type === "notes.changed" && e.path === path) ||
      (e.type === "file.changed" && e.path === RESEARCH),
  );
  const remote = useAccess() !== "host";
  const again = useRef(look);
  again.current = look;
  useEffect(() => {
    const on = () => again.current();
    window.addEventListener("focus", on);
    // the hint stays on the host's own computer: another device looks for itself while somebody is there
    const t =
      remote &&
      setInterval(() => document.visibilityState === "visible" && document.hasFocus() && again.current(), POLL_MS);
    return () => {
      window.removeEventListener("focus", on);
      if (t) clearInterval(t);
    };
  }, [remote]);
  const files = (found ?? []).filter((f) => f.modifiedAt > since && seen[f.path] !== f.modifiedAt && !taken(f.path));
  const [first] = files;
  if (!first) return null;
  return (
    <div className="arrival">
      <div role="status">
        <span className="el" title={first.path}>
          {tr("新しいファイル", "New file")}: {baseName(first.path)}
        </span>
        <button
          type="button"
          className="tb"
          onClick={() => {
            onKnown({ since, seen: { ...seen, [first.path]: first.modifiedAt } });
            onPlace(first.path);
          }}
        >
          {IMAGE_RE.test(first.path)
            ? tr("本文に挿入", "Insert into the text")
            : tr("添付に追加", "Add to attachments")}
        </button>
        {files.length > 1 && (
          <button type="button" className="tb" onClick={onFiles}>
            {tr(`ほか ${files.length - 1} 件`, `${files.length - 1} more`)}
          </button>
        )}
        <IconButton
          icon="x"
          label={tr("新しいファイルの知らせを閉じる", "Dismiss the new file notice")}
          onClick={() => onKnown({ since: first.modifiedAt, seen: {} })}
        />
      </div>
    </div>
  );
}
