/**
 * The elabox lab-note Markdown dialect: CommonMark + GFM tables/strikethrough, raw HTML
 * (`<sub>`, `<sup>`, `<br>`, `<details>`, the canonical `<figure>`), and TeX math.
 *
 * Math is tokenized by markdown-it rules that run before emphasis/links, so `$a*b*c$` keeps its `*`,
 * a `$` inside a code span/fence stays code, and `\$100` (CommonMark escape) stays a literal dollar.
 */
import MarkdownIt, { type StateBlock, type StateInline } from "markdown-it";

const DOLLAR = 0x24,
  BACKSLASH = 0x5c;
const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a;
const isDigit = (c: number) => c >= 0x30 && c <= 0x39;

/** `$tex$` (pandoc rules: no space just inside, closing `$` not followed by a digit) and `$$tex$$`. */
function mathInline(state: StateInline, silent: boolean): boolean {
  const src = state.src,
    start = state.pos;
  if (src.charCodeAt(start) !== DOLLAR) return false;
  const display = src.charCodeAt(start + 1) === DOLLAR;
  const open = display ? 2 : 1;
  if (!display && (start + 1 >= state.posMax || isSpace(src.charCodeAt(start + 1)))) return false;
  let pos = start + open;
  while (pos < state.posMax) {
    const c = src.charCodeAt(pos);
    if (c === BACKSLASH) {
      pos += 2;
      continue;
    }
    if (c === DOLLAR) {
      if (display) {
        if (src.charCodeAt(pos + 1) === DOLLAR) break;
      } else if (!isSpace(src.charCodeAt(pos - 1)) && !isDigit(src.charCodeAt(pos + 1))) break;
    }
    pos++;
  }
  if (pos >= state.posMax || pos === start + open) return false;
  if (!silent) {
    const t = state.push(display ? "math_inline_display" : "math_inline", "", 0);
    t.content = src.slice(start + open, pos);
    t.markup = display ? "$$" : "$";
  }
  state.pos = pos + open;
  return true;
}

/** A block starting with `$$` on its own line and ending with a line that ends in `$$`. */
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  let pos = state.bMarks[startLine]! + state.tShift[startLine]!;
  let max = state.eMarks[startLine]!;
  if (state.sCount[startLine]! - state.blkIndent >= 4) return false;
  if (!state.src.startsWith("$$", pos)) return false;
  let first = state.src.slice(pos + 2, max);
  let last = "";
  let line = startLine;
  let found = false;
  if (first.trim().endsWith("$$")) {
    first = first.trim().slice(0, -2);
    found = true;
  }
  if (silent) return true;
  while (!found) {
    line++;
    if (line >= endLine) break;
    pos = state.bMarks[line]! + state.tShift[line]!;
    max = state.eMarks[line]!;
    if (pos < max && state.sCount[line]! < state.blkIndent) break;
    if (state.src.slice(pos, max).trim().endsWith("$$")) {
      const l = state.src.slice(pos, max).trimEnd();
      last = l.slice(0, -2);
      found = true;
    }
  }
  if (!found) return false;
  state.line = line + 1;
  const t = state.push("math_block", "math", 0);
  t.block = true;
  t.content =
    (first && first.trim() ? first + "\n" : "") +
    state.getLines(startLine + 1, line, state.tShift[startLine]!, true) +
    (last.trim() ? last : "");
  t.markup = "$$";
  t.map = [startLine, state.line];
  return true;
}

export type Md = ReturnType<typeof MarkdownIt>;

export function createMarkdown(): Md {
  const md = new MarkdownIt({ html: true, linkify: false, typographer: false });
  md.inline.ruler.after("escape", "math_inline", mathInline);
  md.block.ruler.before("fence", "math_block", mathBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
  return md;
}

/** Canonical figure block: `<figure><img src="rel/path.png" width="60%"><figcaption>…</figcaption></figure>`. */
export const FIGURE_RE =
  /^<figure><img src="([^"]*)"(?: width="([^"]*)")?><figcaption>([\s\S]*?)<\/figcaption><\/figure>\s*$/;

export interface FigureParts {
  src: string;
  width: string | null;
  caption: string;
}

export function parseFigure(html: string): FigureParts | null {
  const m = FIGURE_RE.exec(html.trim());
  return m ? { src: decodeAttr(m[1]!), width: m[2] ? decodeAttr(m[2]) : null, caption: m[3]! } : null;
}

export function renderFigure(f: FigureParts): string {
  const w = f.width ? ` width="${encodeAttr(f.width)}"` : "";
  return `<figure><img src="${encodeAttr(f.src)}"${w}><figcaption>${f.caption}</figcaption></figure>`;
}

/** Plain text as Markdown that renders to exactly that text (`table`: inside a one-line GFM cell). */
export function escapeText(s: string, table = false): string {
  const r = s
    .replace(/[\\`*[\]$]|<(?=[a-z/!?]|$)|&(?=#?\w+;|$)|~(?=~|$)|(?<=~|^)~/gi, (c) => `\\${c}`)
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\_")
    .replace(
      /(^|\n)([ \t]*)(>|[+-](?=\s|$)|#(?=#{0,5}(?:\s|$))|[=-](?=[=\s-]*(?:\n|$))|\d+[.)](?=\s|$))/g,
      (_m, a, sp, c) => `${a}${sp}${c.length > 1 ? c.slice(0, -1) + "\\" + c.slice(-1) : "\\" + c}`,
    );
  return table ? r.replace(/\|/g, "\\|").replace(/\n/g, " ") : r;
}

export function codeSpan(s: string, table = false): string {
  const runs = s.match(/`+/g)?.map((x) => x.length) ?? [];
  const fence = "`".repeat(Math.max(0, ...runs) + 1);
  const pad = /^`|`$|^ .* $/.test(s) ? " " : "";
  const body = table ? s.replace(/\|/g, "\\|") : s;
  return `${fence}${pad}${body}${pad}${fence}`;
}

export function codeBlock(code: string, language = ""): string {
  const fence = "`".repeat(Math.max(3, ...(code.match(/`+/g)?.map((x) => x.length + 1) ?? [])));
  return `${fence}${language}\n${code}\n${fence}`;
}

/** A link target as `[text](here)` writes it. */
export const encodeHref = (href: string) => href.replace(/[ ()<>]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);

export type Emphasis = "strong" | "em" | "s";
/** `[open, close]` placeholders for emphasis; `settleEmphasis` writes the real markup once its neighbours are known. */
export const EMPHASIS: Record<Emphasis, readonly [string, string]> = {
  strong: ["\ufdd0", "\ufdd1"],
  em: ["\ufdd2", "\ufdd3"],
  s: ["\ufdd4", "\ufdd5"],
};
const DELIMITER: Record<Emphasis, string> = { strong: "**", em: "*", s: "~~" };

/**
 * Emphasis as `**…**` where CommonMark reads it as emphasis, else as `<strong>…</strong>`: `**「A」**は` is
 * literal asterisks, because a delimiter between punctuation and a letter cannot close.
 */
export function settleEmphasis(s: string): string {
  const kindAt = (i: number) => (["strong", "em", "s"] as const)[(s.charCodeAt(i) - 0xfdd0) >> 1]!;
  const isMark = (i: number) => /[\ufdd0-\ufdd5]/.test(s[i] ?? "");
  const isOpen = (i: number) => s.charCodeAt(i) % 2 === 0;
  const space = (c: string) => c === "" || /\s/u.test(c);
  const punct = (c: string) => /[\p{P}\p{S}]/u.test(c);
  /** The nearest character on one side that is not itself a placeholder. */
  const near = (i: number, d: 1 | -1) => {
    let j = i + d;
    while (isMark(j)) j += d;
    return s[j] ?? "";
  };
  const works = (i: number) => {
    const out = isOpen(i) ? -1 : 1;
    const inside = near(i, isOpen(i) ? 1 : -1);
    const outside = near(i, out);
    const touching = isMark(i + out) && isOpen(i + out) !== isOpen(i); // `**a****b**`
    return !touching && !space(inside) && (!punct(inside) || space(outside) || punct(outside));
  };
  const tag = new Map<number, string>();
  const stack: number[] = [];
  for (const { index: i } of s.matchAll(/[\ufdd0-\ufdd5]/g)) {
    if (isOpen(i)) {
      stack.push(i);
      continue;
    }
    const o = stack.pop()!;
    const k = kindAt(o);
    const md = works(o) && works(i);
    tag.set(o, md ? DELIMITER[k] : `<${k}>`);
    tag.set(i, md ? DELIMITER[k] : `</${k}>`);
  }
  return s.replace(/[\ufdd0-\ufdd5]/g, (_c, i: number) => tag.get(i) ?? "");
}

/** A GFM table; the first row is its header and `aligns` its columns' alignment. */
export function tableMd(rows: string[][], aligns: (string | null)[]): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const rule = aligns.map((a) => ({ left: ":--", center: ":-:", right: "--:" })[a ?? ""] ?? "---");
  return [line(rows[0] ?? []), line(rule), ...rows.slice(1).map(line)].join("\n");
}

/** Prefix the first line with `first` and every other non-blank line with `rest`. */
export const indentLines = (s: string, first: string, rest: string) =>
  s
    .split("\n")
    .map((l, i) => (i === 0 ? first + l : l ? rest + l : l))
    .join("\n");

export const encodeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
export const decodeAttr = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
