/** Paths as the UI sees them: kinds, references from a note, and the CSV preview reader. */
import { CSV_RE, IMAGE_RE, baseName, structureFormat } from "@elabox/notemd";

export {
  CSV_RE,
  IMAGE_RE,
  OFFICE_RE,
  PDF_RE,
  RESEARCH,
  TEXT_RE,
  baseName,
  dirName,
  isResearch,
  kindOf,
  relPath,
  relRef,
  structureFormat,
} from "@elabox/notemd";

/** `DataTransfer` type carrying the logical path of a file dragged out of the files sheet. */
export const DRAG_PATH = "application/x-elabox-path";

export type FileKind = "note" | "image" | "csv" | "structure" | "file";
export const fileKind = (path: string): FileKind =>
  path.endsWith(".md")
    ? "note"
    : IMAGE_RE.test(path)
      ? "image"
      : CSV_RE.test(path)
        ? "csv"
        : structureFormat(path)
          ? "structure"
          : "file";

export const joinPath = (...parts: string[]) =>
  parts
    .flatMap((p) => p.split("/"))
    .filter(Boolean)
    .join("/");
export const stem = (path: string) => baseName(path).replace(/\.md$/, "");

export const fmtSize = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 ** 2
      ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`
      : `${(n / 1024 ** 2).toFixed(1)} MB`;

/** Minimal RFC 4180 reader for the read-only preview (quotes, escaped quotes, CRLF). */
export function parseCsv(text: string, maxRows = 200, sep = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = "",
    q = false;
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

/** Files of a drop or paste; dropped folders are skipped (they have no bytes to upload). */
export const droppedFiles = (dt: DataTransfer): File[] =>
  [...dt.items]
    .filter((i) => i.kind === "file" && !i.webkitGetAsEntry?.()?.isDirectory)
    .map((i) => i.getAsFile())
    .filter((f): f is File => f !== null);
