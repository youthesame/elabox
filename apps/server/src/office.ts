import { posix } from "node:path";
import { SaxesParser } from "saxes";
import type { OfficeSheet, OfficeView, PeekFact } from "@elabox/protocol";
import type { OfficePages, PagedExt } from "./officePages.ts";
import { sha256 } from "./util.ts";
import { openZip, type Zip } from "./zip.ts";

const MAX_ROWS = 500;
const MAX_COLS = 100;
/** Cells of a whole workbook as text, the blank ones before and between them included. */
const MAX_CELLS = 4 * 1024 * 1024;

const broken = (cause?: unknown) => new Error("ファイルが壊れているため、中身を読み取れません", { cause });

// ---------- XML ----------

type Attrs = Record<string, string>;
interface El {
  name: string;
  attrs: Attrs;
  children: (El | string)[];
}
const local = (name: string) => name.slice(name.indexOf(":") + 1);

/** Reads `xml` from start to end; element names come without their prefix. `false` from `open` ends it early. */
function scan(
  xml: string,
  on: {
    open: (name: string, attrs: Attrs) => boolean | void;
    text: (s: string) => void;
    close: (name: string) => void;
  },
) {
  const stop = new Error();
  const p = new SaxesParser();
  p.on("opentag", (t) => {
    if (on.open(local(t.name), t.attributes as Attrs) === false) throw stop;
  });
  p.on("text", on.text);
  p.on("cdata", on.text);
  p.on("closetag", (t) => on.close(local(t.name)));
  try {
    p.write(xml).close();
  } catch (e) {
    if (e !== stop) throw broken(e);
  }
}

export function parseXml(xml: string): El {
  const top: El = { name: "", attrs: {}, children: [] };
  const stack = [top];
  scan(xml, {
    open: (name, attrs) => {
      const el = { name, attrs, children: [] };
      stack.at(-1)!.children.push(el);
      stack.push(el);
    },
    text: (s) => void stack.at(-1)!.children.push(s),
    close: () => void stack.pop(),
  });
  return top;
}
/** The text directly inside. */
export const own = (el: El) => el.children.filter((c) => typeof c === "string").join("");
const kids = (el: El) => el.children.filter((c) => typeof c !== "string");
/** Every `name` below `el`, in order. */
export function* all(el: El, name: string): Generator<El> {
  for (const c of kids(el)) {
    if (c.name === name) yield c;
    yield* all(c, name);
  }
}
export const first = (el: El, name: string): El | undefined => all(el, name).next().value ?? undefined;
/** The value of `r:id`, `r:embed`…, whatever the prefix. */
const rel = (el: El, name: string) => Object.entries(el.attrs).find(([k]) => k.endsWith(`:${name}`))?.[1] ?? "";

/** What `part` refers to inside the file, by id. */
function relations(zip: Zip, part: string) {
  const file = posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`);
  const out = new Map<string, { type: string; part: string }>();
  if (!zip.has(file)) return out;
  for (const { attrs } of all(parseXml(zip.xml(file)), "Relationship"))
    if (attrs.TargetMode !== "External")
      out.set(attrs.Id ?? "", {
        type: (attrs.Type ?? "").split("/").pop()!,
        part: posix.resolve("/", posix.dirname(part), attrs.Target ?? "").slice(1),
      });
  return out;
}

// ---------- Excel ----------

/** The number formats that are dates or times without the workbook saying so. */
const BUILT_IN = new Map<number, string>([
  ...[14, 15, 16, 17, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58].map(
    (n) => [n, "y"] as [number, string],
  ),
  ...[18, 19, 20, 21, 32, 33, 45].map((n) => [n, "h"] as [number, string]),
  [22, "y h"],
  [46, "[h]"],
  [47, "s.0"],
]);

/** A number under the format `code`: a date or time in ISO style where the format is one, else the plain number. */
export function cellNumber(raw: string, code = "", date1904 = false): string {
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) return raw;
  const plain = String(Number(n.toPrecision(15))); // as many digits as Excel itself shows
  const c = code
    .replace(/"[^"]*"|\\.|[_*]./g, "")
    .split(";")[0]!
    .replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]|AM\/PM|A\/P|General/gi, "");
  const elapsed = /\[[hms]+\]/i.test(c);
  const time = /[hs]/i.test(c) || elapsed;
  const date = /[yd]/i.test(c) || (/m/i.test(c) && !time);
  if ((!date && !time) || n < 0 || n >= 2958466) return plain;
  const millis = /s\.0/i.test(c);
  const ms = millis ? Math.round(n * 86_400_000) : Math.round(n * 86_400) * 1000;
  const clock = new Date(ms).toISOString().slice(11, millis ? 23 : 19);
  if (elapsed) return `${Math.floor(ms / 3_600_000)}${clock.slice(2)}`;
  if (!date) return clock;
  const day = Math.floor(ms / 86_400_000);
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, day < 60 ? 31 : 30);
  // the 1900 calendar has a 29 February that never was
  const iso = !date1904 && day === 60 ? "1900-02-29" : new Date(epoch + ms).toISOString().slice(0, 10);
  return time ? `${iso} ${clock}` : iso;
}

/** The text of a string item without the readings (`rPh`) Japanese cells carry. */
const itemText = (el: El): string =>
  kids(el)
    .map((c) => (c.name === "t" ? own(c) : c.name === "rPh" ? "" : itemText(c)))
    .join("");

/** `C7` → 2. */
const column = (ref: string) =>
  ref
    .replace(/[^A-Z]/g, "")
    .split("")
    .reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

function workbook(zip: Zip) {
  const main = "xl/workbook.xml";
  const book = parseXml(zip.xml(main));
  const parts = relations(zip, main);
  return {
    parts,
    date1904: /^(1|true)$/.test(first(book, "workbookPr")?.attrs.date1904 ?? ""),
    sheets: [...all(book, "sheet")].flatMap((s) => {
      const at = parts.get(rel(s, "id"));
      const shown = !/hidden/i.test(s.attrs.state ?? "");
      return shown && at?.type === "worksheet" && zip.has(at.part) ? [{ name: s.attrs.name ?? "", part: at.part }] : [];
    }),
  };
}

function excel(zip: Zip): OfficeView {
  const { date1904, parts, sheets } = workbook(zip);
  const part = (type: string) => {
    const p = [...parts.values()].find((x) => x.type === type)?.part;
    return p && zip.has(p) ? parseXml(zip.xml(p)) : null;
  };
  const strings = part("sharedStrings");
  const shared = strings ? [...all(strings, "si")].map(itemText) : [];
  const styles = part("styles");
  const custom = new Map(
    styles ? [...all(styles, "numFmt")].map((f) => [Number(f.attrs.numFmtId), f.attrs.formatCode ?? ""]) : [],
  );
  const xfs = styles && first(styles, "cellXfs");
  const formats = (xfs ? kids(xfs) : []).map((x) => {
    const id = Number(x.attrs.numFmtId ?? 0);
    return custom.get(id) ?? BUILT_IN.get(id) ?? "";
  });

  let left = MAX_CELLS;
  const read = (name: string, xml: string): OfficeSheet => {
    const sheet: OfficeSheet = { name, rows: [], more: false, uncalculated: 0 };
    let row = 0;
    let col = -1;
    /** The cell being read, and the text of its `v`, `f` and `t`. */
    let cell: { type: string; style: number; formula: boolean; hasV: boolean; v: string; f: string; t: string } | null =
      null;
    let into: "v" | "f" | "t" | null = null;
    let phonetic = false;
    const value = (c: NonNullable<typeof cell>) => {
      if (c.type === "s") return shared[Number(c.v)] ?? "";
      if (c.type === "inlineStr") return c.t;
      if (c.type === "b") return c.v === "1" ? "TRUE" : "FALSE";
      return c.type === "n" ? cellNumber(c.v, formats[c.style], date1904) : c.v;
    };
    scan(xml, {
      open: (tag, a) => {
        if (tag === "row") {
          row = a.r ? Number(a.r) : row + 1;
          col = -1;
          if (row >= 1 && row <= MAX_ROWS && left > 0) return;
          sheet.more = true;
          return false;
        }
        if (tag === "c") {
          if (left <= 0) {
            sheet.more = true;
            return false;
          }
          col = a.r ? column(a.r) : col + 1;
          cell = { type: a.t ?? "n", style: Number(a.s ?? 0), formula: false, hasV: false, v: "", f: "", t: "" };
        } else if (cell) {
          if (tag === "rPh") phonetic = true;
          if (tag === "f") cell.formula = true;
          if (tag === "v") cell.hasV = true;
          into = tag === "v" || tag === "f" || (tag === "t" && !phonetic) ? tag : null;
        }
      },
      text: (s) => {
        if (cell && into) cell[into] += s;
      },
      close: (tag) => {
        into = null;
        if (tag === "rPh") phonetic = false;
        if (tag !== "c" || !cell) return;
        const open =
          cell.formula && (!cell.hasV || (cell.type === "n" && cell.v.trim() === "")) && cell.type !== "inlineStr";
        const text = open ? `=${cell.f || "…"}` : !cell.hasV && cell.t === "" ? "" : value(cell);
        cell = null;
        if (text === "") return;
        if (col < 0 || col >= MAX_COLS) {
          sheet.more = true;
          return;
        }
        const width = sheet.rows[row - 1]?.length ?? 0;
        const cost = text.length + 3 * (Math.max(0, col - width) + row - Math.min(row, sheet.rows.length));
        if (cost > left && sheet.rows.length > 0) {
          left = 0;
          sheet.more = true;
          return;
        }
        left -= cost;
        if (open) sheet.uncalculated++;
        while (sheet.rows.length < row) sheet.rows.push([]);
        const cells = sheet.rows[row - 1]!;
        while (cells.length < col) cells.push("");
        cells[col] = text;
      },
    });
    return sheet;
  };
  return { kind: "xlsx", sheets: sheets.map((s) => read(s.name, zip.xml(s.part))) };
}

// ---------- PowerPoint ----------

/** The parts of the slides, in the order they are shown. */
function slideParts(zip: Zip) {
  const main = "ppt/presentation.xml";
  const parts = relations(zip, main);
  return [...all(parseXml(zip.xml(main)), "sldId")].flatMap((s) => {
    const at = parts.get(rel(s, "id"));
    return at && zip.has(at.part) ? [at.part] : [];
  });
}

const textOf = (el: El): string =>
  kids(el)
    .map((c) => (c.name === "t" ? own(c) : c.name === "br" ? "\n" : textOf(c)))
    .join("");
const paragraphs = (el: El) => [...all(el, "p")].map(textOf).filter((s) => s.trim());

/** The title of a slide; the first line of one that has none. */
function slideTitle(zip: Zip, part: string): string {
  const shapes = [...all(parseXml(zip.xml(part)), "sp")].map((el) => ({
    kind: first(el, "ph")?.attrs.type ?? "",
    text: paragraphs(el),
  }));
  const title = shapes.filter((s) => /^(title|ctrTitle)$/.test(s.kind)).flatMap((s) => s.text);
  return title.join(" ") || (shapes.find((s) => !/^(sldNum|dt|ftr|hdr)$/.test(s.kind) && s.text[0])?.text[0] ?? "");
}

const MAIN: Record<string, string> = {
  ".xlsx": "xl/workbook.xml",
  ".pptx": "ppt/presentation.xml",
  ".docx": "word/document.xml",
};
function open(name: string, file: Buffer): { ext: string; zip: Zip } {
  const ext = posix.extname(name).toLowerCase();
  const main = MAIN[ext];
  if (!main) throw new Error("この形式はプレビューできません");
  const zip = openZip(file);
  if (!zip.has(main)) throw broken();
  return { ext, zip };
}

/** The Office file `name`: the cells of a workbook; how many pages another has, or with `page` the picture of that one. */
export async function office(
  pages: OfficePages,
  name: string,
  file: Buffer,
  page?: number,
  version?: string,
): Promise<OfficeView> {
  if (page !== undefined && !(Number.isSafeInteger(page) && page >= 1))
    throw new Error("page must be a positive integer");
  const ver = sha256(file);
  if (version !== undefined && version !== ver) throw new Error("the file changed while it was read");
  const { ext, zip } = open(name, file);
  if (ext !== ".xlsx") return pages.draw(ext as PagedExt, file, page, zip.checkAll, ver);
  if (page !== undefined) throw new Error("page is for slides and Word pages");
  return excel(zip);
}

const GIST_LINES = 4;
/** A few words about an Office file, reading no more of it than they take. */
export function officeGist(name: string, file: Buffer): { facts: PeekFact[]; lines: string[] } {
  const { ext, zip } = open(name, file);
  if (ext === ".xlsx") {
    const rows = (part: string) => {
      const xml = zip.xml(part);
      const used = /<(?:\w+:)?dimension\b[^>]*\bref="[^"]*?(\d+)"/.exec(xml)?.[1];
      return used !== undefined ? Number(used) : xml.split(/<(?:\w+:)?row[\s>]/).length - 1;
    };
    const { sheets } = workbook(zip);
    return {
      facts: sheets.slice(0, 6).map((s) => ({ kind: "sheetRows", sheet: s.name, rows: rows(s.part) })),
      lines: [],
    };
  }
  if (ext === ".pptx") {
    const parts = slideParts(zip);
    const title = parts[0] ? slideTitle(zip, parts[0]) : "";
    return { facts: [{ kind: "slides", count: parts.length }], lines: title ? [title] : [] };
  }
  const lines: string[] = [];
  let line = "";
  let text = false;
  scan(zip.xml("word/document.xml"), {
    open: (tag) => {
      text = tag === "t";
      return lines.length < GIST_LINES;
    },
    text: (s) => {
      if (text) line += s;
    },
    close: (tag) => {
      text = false;
      if (tag !== "p") return;
      if (line.trim()) lines.push(line.trim());
      line = "";
    },
  });
  return { facts: [], lines };
}
