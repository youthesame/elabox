/**
 * Lab-note Markdown ⇄ ProseMirror JSON, built for byte preservation rather than round-tripping:
 * every top-level node remembers the source block it came from (`orig`), and serialization emits the
 * original bytes for every node that still equals its loaded form. Only edited nodes are re-serialized.
 * Anything the rich schema cannot represent exactly becomes an opaque `rawBlock` holding its source.
 */
import type { JSONContent } from "@tiptap/core";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import {
  blockSource,
  codeBlock,
  codeSpan,
  EMPHASIS,
  encodeHref,
  escapeText,
  indentLines,
  joinPieces,
  parseFigure,
  renderFigure,
  segment,
  settleEmphasis,
  tableMd,
  type Piece,
  type Segmented,
  type Token,
} from "@elabox/notemd";
import { escapeHtml } from "../preview.ts";

export interface Loaded {
  doc: JSONContent;
  seg: Segmented;
  body: string;
  /** Each top-level node as loaded, by `orig` index. */
  originals: Map<number, PMNode>;
  /** The serialized piece of every top-level node seen so far (ProseMirror nodes are immutable). */
  pieceCache: WeakMap<PMNode, Piece>;
}

class Unsupported extends Error {}

const text = (t: string, marks: JSONContent["marks"]): JSONContent =>
  marks?.length ? { type: "text", text: t, marks } : { type: "text", text: t };

function inline(children: Token[]): JSONContent[] {
  const out: JSONContent[] = [];
  let marks: NonNullable<JSONContent["marks"]> = [];
  const open = (type: string, attrs?: Record<string, unknown>) =>
    (marks = [...marks, attrs ? { type, attrs } : { type }]);
  const close = (type: string) => {
    const i = marks.map((m) => m.type).lastIndexOf(type);
    if (i < 0) throw new Unsupported(`unbalanced ${type}`);
    marks = marks.filter((_, j) => j !== i);
  };
  for (const t of children) {
    switch (t.type) {
      case "text":
        if (t.content) out.push(text(t.content, marks));
        break;
      case "softbreak":
        out.push(text("\n", marks));
        break;
      case "hardbreak":
        out.push({ type: "hardBreak" });
        break;
      case "code_inline":
        out.push(text(t.content, [...marks, { type: "code" }]));
        break;
      case "strong_open":
        open("bold");
        break;
      case "strong_close":
        close("bold");
        break;
      case "em_open":
        open("italic");
        break;
      case "em_close":
        close("italic");
        break;
      case "s_open":
        open("strike");
        break;
      case "s_close":
        close("strike");
        break;
      case "link_open":
        open("link", { href: t.attrGet("href"), title: t.attrGet("title") ?? null });
        break;
      case "link_close":
        close("link");
        break;
      case "math_inline":
        out.push({ type: "mathInline", attrs: { tex: t.content, display: false } });
        break;
      case "math_inline_display":
        out.push({ type: "mathInline", attrs: { tex: t.content, display: true } });
        break;
      case "html_inline": {
        const h = t.content.trim().toLowerCase();
        if (/^<br\s*\/?>$/.test(h)) out.push({ type: "hardBreak" });
        else if (h === "<sub>") open("subscript");
        else if (h === "</sub>") close("subscript");
        else if (h === "<sup>") open("superscript");
        else if (h === "</sup>") close("superscript");
        // what `settleEmphasis` writes where `**` would not be read as emphasis
        else if (h === "<strong>") open("bold");
        else if (h === "</strong>") close("bold");
        else if (h === "<em>") open("italic");
        else if (h === "</em>") close("italic");
        else if (h === "<s>") open("strike");
        else if (h === "</s>") close("strike");
        else throw new Unsupported(`inline HTML ${h}`);
        break;
      }
      default:
        throw new Unsupported(t.type);
    }
  }
  if (marks.length) throw new Unsupported("unclosed inline markup");
  // merge adjacent text runs with identical marks (ProseMirror would do the same on load)
  return out.reduce<JSONContent[]>((acc, n) => {
    const prev = acc.at(-1);
    if (prev?.type === "text" && n.type === "text" && JSON.stringify(prev.marks) === JSON.stringify(n.marks))
      prev.text += n.text!;
    else acc.push(n);
    return acc;
  }, []);
}

/** Split a token run into [open, inner, close] groups at nesting 0. */
function groups(tokens: Token[]): Token[][] {
  const gs: Token[][] = [];
  for (let i = 0; i < tokens.length;) {
    let j = i + 1;
    if (tokens[i]!.nesting === 1) for (let d = 1; d > 0;) d += tokens[j++]!.nesting;
    gs.push(tokens.slice(i, j));
    i = j;
  }
  return gs;
}

const para = (inl: Token | undefined): JSONContent => {
  const content = inline(inl?.children ?? []);
  return content.length ? { type: "paragraph", content } : { type: "paragraph" };
};

/** Percent-escapes markdown-it added are undone; `%25`, `%23` and `%3F` stay, as they are not the character itself. */
const readable = (src: string) =>
  src
    .split(/(%25)/)
    .map((p) => {
      try {
        return p === "%25" ? p : decodeURI(p);
      } catch {
        return p;
      }
    })
    .join("");

/** `![caption](src)` standing alone is a figure. */
function loneImage(inl: Token | undefined): JSONContent | null {
  const [img, more] = inl?.children ?? [];
  if (img?.type !== "image" || more || img.attrGet("title") !== null) return null;
  const alt = (img.children ?? []).map((c) => c.content).join("");
  return {
    type: "figure",
    attrs: { src: readable(String(img.attrGet("src") ?? "")), width: null, caption: escapeHtml(alt) },
  };
}

function cellAlign(t: Token): string | null {
  return /text-align:\s*(left|center|right)/.exec(String(t.attrGet("style") ?? ""))?.[1] ?? null;
}

function block(g: Token[]): JSONContent {
  const t = g[0]!;
  const inner = g.slice(1, -1);
  switch (t.type) {
    case "paragraph_open":
      return loneImage(g[1]) ?? para(g[1]);
    case "heading_open":
      return { ...para(g[1]), type: "heading", attrs: { level: Number(t.tag.slice(1)) } };
    case "blockquote_open":
      return { type: "blockquote", content: groups(inner).map(block) };
    case "bullet_list_open":
    case "ordered_list_open": {
      const items = groups(inner);
      const tight = inner.every((x) => x.type !== "paragraph_open" || x.hidden);
      const content = items.map((it) => ({ type: "listItem", content: groups(it.slice(1, -1)).map(block) }));
      return t.type === "bullet_list_open"
        ? { type: "bulletList", attrs: { tight }, content }
        : { type: "orderedList", attrs: { tight, start: Number(t.attrGet("start") ?? 1) }, content };
    }
    case "fence":
    case "code_block": {
      const code = t.content.replace(/\n$/, "");
      return {
        type: "codeBlock",
        attrs: { language: t.info.trim() || null },
        ...(code ? { content: [{ type: "text", text: code }] } : {}),
      };
    }
    case "hr":
      return { type: "horizontalRule" };
    case "math_block":
      return { type: "mathBlock", attrs: { tex: t.content.replace(/\n$/, "") } };
    case "html_block": {
      const f = parseFigure(t.content);
      if (!f) throw new Unsupported("html block");
      return { type: "figure", attrs: f };
    }
    case "table_open": {
      const rows: JSONContent[] = [];
      for (const section of groups(inner)) {
        for (const tr of groups(section.slice(1, -1))) {
          rows.push({
            type: "tableRow",
            content: groups(tr.slice(1, -1)).map((c) => ({
              type: c[0]!.type === "th_open" ? "tableHeader" : "tableCell",
              attrs: { align: cellAlign(c[0]!) },
              content: [para(c[1])],
            })),
          });
        }
      }
      return { type: "table", content: rows };
    }
    default:
      throw new Unsupported(t.type);
  }
}

const raw = (source: string): JSONContent => ({
  type: "rawBlock",
  ...(source ? { content: [{ type: "text", text: source }] } : {}),
});

/** Parse a note body. Nodes the schema rejects degrade to `rawBlock` (never to lost content). */
export function load(body: string, schema: Schema): Loaded {
  const seg = segment(body);
  const valid = (n: JSONContent) => {
    try {
      schema.nodeFromJSON(n).check();
      return true;
    } catch {
      return false;
    }
  };
  const content = seg.blocks.map((b, i) => {
    let n: JSONContent;
    try {
      n = b.opaque && b.tokens.length !== 1 ? raw(blockSource(seg, b)) : block(b.tokens);
    } catch {
      n = raw(blockSource(seg, b));
    }
    if (!valid(n)) n = raw(blockSource(seg, b));
    return { ...n, attrs: { ...n.attrs, orig: i } };
  });
  return {
    doc: { type: "doc", content: content.length ? content : [{ type: "paragraph" }] },
    seg,
    body,
    originals: new Map(),
    pieceCache: new WeakMap(),
  };
}

const origPiece = (l: Loaded, i: number): Piece => {
  const b = l.seg.blocks[i]!;
  return { text: blockSource(l.seg, b), orig: { index: i, start: b.start, end: b.end } };
};

/** Record the loaded form of every top-level node (as the editor normalized it). */
export function remember(l: Loaded, doc: PMNode) {
  l.originals.clear();
  l.pieceCache = new WeakMap();
  doc.forEach((child) => {
    const i = child.attrs.orig;
    if (typeof i !== "number" || !l.seg.blocks[i]) return;
    l.originals.set(i, child);
    l.pieceCache.set(child, origPiece(l, i));
  });
}

/** Untouched nodes are O(1) cache hits; a node edited back to equal its loaded form keeps the original bytes. */
export function serialize(l: Loaded, doc: PMNode): string {
  const pieces: Piece[] = [];
  doc.forEach((child) => {
    let piece = l.pieceCache.get(child);
    if (!piece) {
      const i = child.attrs.orig;
      const orig = typeof i === "number" ? l.originals.get(i) : undefined;
      piece = orig && child.eq(orig) ? origPiece(l, i) : { text: blockMd(child.toJSON()), orig: null };
      l.pieceCache.set(child, piece);
    }
    if (piece.text !== "" || piece.orig) pieces.push(piece);
  });
  return joinPieces(l.seg, l.body, pieces);
}

// ---------- serialization of edited nodes ----------

const MARK_ORDER = ["link", "bold", "italic", "strike", "subscript", "superscript"];

const MARK_MD: Record<string, readonly [string, string]> = {
  bold: EMPHASIS.strong,
  italic: EMPHASIS.em,
  strike: EMPHASIS.s,
  subscript: ["<sub>", "</sub>"],
  superscript: ["<sup>", "</sup>"],
};
const openMark = (m: { type: string }) => (m.type === "link" ? "[" : (MARK_MD[m.type]?.[0] ?? ""));

function closeMark(m: { type: string; attrs?: Record<string, unknown> }) {
  if (m.type === "link") {
    const rawHref = typeof m.attrs?.href === "string" ? m.attrs.href : "";
    const title = typeof m.attrs?.title === "string" && m.attrs.title ? ` "${m.attrs.title.replace(/"/g, '\\"')}"` : "";
    return `](${encodeHref(rawHref)}${title})`;
  }
  return MARK_MD[m.type]?.[1] ?? "";
}

export function inlineMd(nodes: JSONContent[], table = false): string {
  let out = "";
  let stack: NonNullable<JSONContent["marks"]> = [];
  const key = (m: object) => JSON.stringify(m);
  for (const n of [...nodes, null]) {
    const marks = (n?.marks ?? [])
      .filter((m) => m.type !== "code")
      .sort((a, b) => MARK_ORDER.indexOf(a.type) - MARK_ORDER.indexOf(b.type));
    let keep = 0;
    while (keep < stack.length && keep < marks.length && key(stack[keep]!) === key(marks[keep]!)) keep++;
    for (const m of stack.slice(keep).reverse()) out += closeMark(m);
    for (const m of marks.slice(keep)) out += openMark(m);
    stack = marks;
    if (!n) break;
    if (n.type === "text")
      out += n.marks?.some((m) => m.type === "code") ? codeSpan(n.text!, table) : escapeText(n.text!, table);
    else if (n.type === "hardBreak") out += "<br>";
    else if (n.type === "mathInline") {
      const tex = table ? String(n.attrs!.tex).replace(/\|/g, "\\|") : n.attrs!.tex;
      out += n.attrs!.display ? `$$${tex}$$` : `$${tex}$`;
    }
  }
  return settleEmphasis(out);
}

function cellMd(cell: JSONContent): string {
  return (
    (cell.content ?? [])
      .map((p) => (p.type === "paragraph" ? inlineMd(p.content ?? [], true) : blockMd(p).replace(/\n+/g, "<br>")))
      .filter(Boolean)
      .join("<br>") || " "
  );
}

export function blockMd(n: JSONContent): string {
  const kids = n.content ?? [];
  switch (n.type) {
    case "paragraph":
      return inlineMd(kids);
    case "heading":
      return `${"#".repeat(Number(n.attrs?.level ?? 1))} ${inlineMd(kids).replace(/\n/g, " ")}`;
    case "blockquote":
      return kids
        .map(blockMd)
        .join("\n\n")
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n");
    case "bulletList":
    case "orderedList": {
      const tight = n.attrs?.tight !== false;
      const start = Number(n.attrs?.start ?? 1);
      return kids
        .map((item, i) => {
          const marker = n.type === "bulletList" ? "- " : `${start + i}. `;
          const body = (item.content ?? []).map(blockMd).join(tight ? "\n" : "\n\n");
          return indentLines(body, marker, " ".repeat(marker.length));
        })
        .join(tight ? "\n" : "\n\n");
    }
    case "codeBlock": {
      const code = kids.map((k) => k.text ?? "").join("");
      return codeBlock(code, String(n.attrs?.language ?? ""));
    }
    case "horizontalRule":
      return "---";
    case "mathBlock":
      return `$$\n${n.attrs?.tex ?? ""}\n$$`;
    case "figure":
      return renderFigure({
        src: String(n.attrs?.src ?? ""),
        width: (n.attrs?.width as string | null) ?? null,
        caption: String(n.attrs?.caption ?? ""),
      });
    case "rawBlock":
      return kids.map((k) => k.text ?? "").join("");
    case "table": {
      const grid: string[][] = kids.map(() => []);
      const aligns: (string | null)[] = [];
      for (let r = 0; r < kids.length; r++) {
        let c = 0;
        for (const cell of kids[r]?.content ?? []) {
          while (grid[r]![c] !== undefined) c++;
          const cs = Math.max(1, Number(cell.attrs?.colspan) || 1);
          const rs = Math.min(kids.length - r, Math.max(1, Number(cell.attrs?.rowspan) || 1));
          for (let dr = 0; dr < rs; dr++)
            for (let dc = 0; dc < cs; dc++) grid[r + dr]![c + dc] = dr === 0 && dc === 0 ? cellMd(cell) : " ";
          if (r === 0) {
            const a = (cell.attrs?.align as string | null) ?? null;
            for (let dc = 0; dc < cs; dc++) aligns[c + dc] = a;
          }
          c += cs;
        }
      }
      const width = Math.max(1, ...grid.map((r) => r.length));
      for (const r of grid) while (r.length < width) r.push(" ");
      while (aligns.length < width) aligns.push(null);
      return tableMd(grid, aligns);
    }
    default:
      return "";
  }
}
