/**
 * Top-level block segmentation with exact source line ranges, used by the rich editor to keep every
 * untouched block byte-identical. Multi-block raw HTML (`<details>` with blank lines inside, …) is
 * merged into one opaque block when its closing tag is found at top level; otherwise the document
 * cannot be isolated safely and `rawFallback` says why (the editor then opens raw Markdown).
 * Reference-link definitions (which markdown-it consumes without emitting tokens) are preserved as
 * independent opaque blocks so editing an adjacent block never drops them.
 */
import type { Token } from "markdown-it";
import { createMarkdown } from "./markdown.ts";

export interface Block {
  start: number;
  end: number;
  tokens: Token[];
  opaque: boolean;
}
export interface Segmented {
  lines: string[];
  blocks: Block[];
  rawFallback: string | null;
}

const BLOCK_TAGS =
  "details|div|table|section|figure|blockquote|ul|ol|dl|pre|aside|center|article|nav|header|footer|form|fieldset";
const TAG_RE = new RegExp(`<(/?)(${BLOCK_TAGS})\\b[^>]*>`, "gi");

/** Net open count of block-level tags in raw HTML (negative = stray closer). */
function balance(html: string): number {
  let n = 0;
  for (const m of html.matchAll(TAG_RE)) n += m[1] ? -1 : 1;
  return n;
}

const MD = createMarkdown();

export function segment(body: string): Segmented {
  const tokens = MD.parse(body, {});
  const lines = body.split("\n");
  const groups: Block[] = [];
  for (let i = 0; i < tokens.length;) {
    const t = tokens[i]!;
    let j = i + 1;
    if (t.nesting === 1) {
      let depth = 1;
      while (depth > 0 && j < tokens.length) depth += tokens[j++]!.nesting;
    }
    const map = t.map ?? [0, 0];
    groups.push({ start: map[0], end: map[1], tokens: tokens.slice(i, j), opaque: false });
    i = j;
  }
  const merged: Block[] = [];
  for (let g = 0; g < groups.length; g++) {
    const b = groups[g]!;
    const head = b.tokens[0]!;
    if (head.type !== "html_block") {
      merged.push(b);
      continue;
    }
    let open = balance(head.content);
    if (open < 0) return { lines, blocks: [], rawFallback: `stray closing HTML tag at line ${b.start + 1}` };
    let k = g;
    while (open > 0 && ++k < groups.length) {
      const n = groups[k]!.tokens[0]!;
      if (n.type === "html_block") open += balance(n.content);
      else if (
        groups[k]!.tokens.some(
          (x) => x.type === "html_block" || x.children?.some((c) => c.type === "html_inline" && TAG_RE.test(c.content)),
        )
      )
        break;
      TAG_RE.lastIndex = 0;
    }
    if (open !== 0)
      return { lines, blocks: [], rawFallback: `HTML block at line ${b.start + 1} does not close at top level` };
    const last = groups[k]!;
    merged.push({
      start: b.start,
      end: last.end,
      tokens: groups.slice(g, k + 1).flatMap((x) => x.tokens),
      opaque: true,
    });
    g = k;
  }
  const blocks: Block[] = [];
  const keepGap = (from: number, to: number) => {
    let s = from;
    while (s < to && !/\S/.test(lines[s]!)) s++;
    if (s >= to) return;
    let e = to;
    while (e > s && !/\S/.test(lines[e - 1]!)) e--;
    blocks.push({ start: s, end: e, tokens: [], opaque: true });
  };
  let prevEnd = 0;
  for (const b of merged) {
    keepGap(prevEnd, b.start);
    blocks.push(b);
    prevEnd = b.end;
  }
  keepGap(prevEnd, lines.length);
  return { lines, blocks, rawFallback: null };
}

export interface Piece {
  text: string;
  orig: { index: number; start: number; end: number } | null;
}

/**
 * Rebuild a body from pieces. Consecutive original blocks keep the exact original bytes between them
 * (blank lines, trailing text), and what stands before the first one always stays; anything edited is
 * separated by one blank line.
 */
export function joinPieces(seg: Segmented, original: string, pieces: Piece[]): string {
  const { lines, blocks } = seg;
  if (pieces.length === 0) return blocks.length === 0 ? original : "";
  const gap = (from: number, to: number) =>
    "\n" +
    lines
      .slice(from, to)
      .map((l) => l + "\n")
      .join("");
  let out = lines
    .slice(0, blocks[0]?.start ?? 0)
    .map((l) => l + "\n")
    .join("");
  pieces.forEach((p, i) => {
    const prev = pieces[i - 1];
    if (prev)
      out += prev.orig && p.orig && p.orig.index === prev.orig.index + 1 ? gap(prev.orig.end, p.orig.start) : "\n\n";
    out += p.text;
  });
  const last = pieces[pieces.length - 1]!;
  if (last.orig && last.orig.index === blocks.length - 1)
    out += last.orig.end < lines.length ? "\n" + lines.slice(last.orig.end).join("\n") : "";
  else out += "\n";
  return out;
}

export const blockSource = (seg: Segmented, b: Block) => seg.lines.slice(b.start, b.end).join("\n");
export type { Token } from "markdown-it";
