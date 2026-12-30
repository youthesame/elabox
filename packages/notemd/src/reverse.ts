import MarkdownIt from "markdown-it";
import { entryRef } from "./compile.ts";
import {
  codeBlock,
  codeSpan,
  encodeAttr,
  encodeHref,
  EMPHASIS,
  escapeText,
  indentLines,
  renderFigure,
  settleEmphasis,
  tableMd,
  type Emphasis,
} from "./markdown.ts";

interface El {
  tag: string;
  attrs: Record<string, string>;
  kids: Node[];
}
type Node = El | string;

const VOID = new Set("area br col embed hr img input link meta source track wbr".split(" "));
const BLOCK = new Set(
  "p h1 h2 h3 h4 h5 h6 ul ol dl blockquote pre hr table figure div details section article aside header footer nav address center main form fieldset".split(
    " ",
  ),
);
const EMPHASIS_TAGS: Record<string, Emphasis> = {
  strong: "strong",
  b: "strong",
  em: "em",
  i: "em",
  s: "s",
  del: "s",
  strike: "s",
};

const { unescapeAll } = new MarkdownIt().utils;
/** Character references as the characters they are. */
export const decodeEntities = (s: string) => s.replace(/&(?:#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, unescapeAll);

function parse(html: string): Node[] {
  const root: El = { tag: "", attrs: {}, kids: [] };
  const stack = [root];
  const text = (s: string) => s && stack.at(-1)!.kids.push(decodeEntities(s));
  let last = 0;
  const TOKEN =
    /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>|<(\/?)([a-z][a-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  for (const m of html.matchAll(TOKEN)) {
    text(html.slice(last, m.index));
    last = m.index + m[0].length;
    const tag = m[3]?.toLowerCase();
    if (!tag) continue; // a comment, script or style
    if (m[2]) {
      const at = stack.findLastIndex((e) => e.tag === tag);
      if (at > 0) stack.length = at;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of m[4]!.matchAll(/([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g))
      attrs[a[1]!.toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "");
    const el: El = { tag, attrs, kids: [] };
    stack.at(-1)!.kids.push(el);
    if (!VOID.has(tag)) stack.push(el);
  }
  text(html.slice(last));
  return root.kids;
}

const isEl = (n: Node, ...tags: string[]): n is El =>
  typeof n !== "string" && (tags.length === 0 || tags.includes(n.tag));
const blank = (n: Node) => typeof n === "string" && !/\S/.test(n);
const solid = (e: El) => e.kids.filter((k) => !blank(k));
const hasBlock = (n: Node): boolean => isEl(n) && (BLOCK.has(n.tag) || n.kids.some(hasBlock));
const textOf = (n: Node): string => (isEl(n) ? (n.tag === "br" ? "\n" : n.kids.map(textOf).join("")) : n);
const alignOf = (e: El) => /text-align:\s*(left|center|right)/.exec(e.attrs.style ?? "")?.[1] ?? null;

/** Math as `mathInline` tokenizes it, or an escaped character (which can never open math). */
const MATH_RE = /\\[\s\S]|\$\$[\s\S]+?\$\$|\$(?!\s)(?:\\[\s\S]|[^$\\])*?(?<!\s)\$(?!\d)/g;

export interface ReverseOptions {
  /** Upload `long_name` → the reference to write in the note; other uploads keep their eLabFTW URL. */
  files?: ReadonlyMap<string, string>;
}

export function htmlToMarkdown(html: string, { files }: ReverseOptions = {}): string {
  const url = (u: string): string => {
    const upload = /(?:^|\/)(app\/download\.php\?(.*))$/.exec(u);
    if (upload) return files?.get(new URLSearchParams(upload[2]).get("f") ?? "") ?? upload[1]!;
    const entry = entryRef(u);
    return entry ? `${entry.entityType}/${entry.id}` : u;
  };

  /** The element as HTML again, with note references for URLs and no blank line (which would end an HTML block). */
  const raw = (n: Node, pre = false): string => {
    if (!isEl(n)) {
      const s = n.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      return pre ? s.replace(/\n(?=\n)/g, "&#10;") : s.replace(/\n\s*\n/g, "\n");
    }
    const attrs = Object.entries(n.attrs).map(
      ([k, v]) => ` ${k}="${encodeAttr(k === "src" || k === "href" ? url(v) : v)}"`,
    );
    const open = `<${n.tag}${attrs.join("")}>`;
    return VOID.has(n.tag) ? open : `${open}${rawAll(n.kids, pre || n.tag === "pre")}</${n.tag}>`;
  };
  const rawAll = (ns: Node[], pre = false) => ns.map((k) => raw(k, pre)).join("");

  const plain = (s: string, table: boolean): string => {
    let out = "";
    let run = "";
    let last = 0;
    const flush = () => {
      out += escapeText(run.replace(/[ \t]*[\r\n]\s*/g, "\n").replace(/[ \t]+/g, " "), table);
      run = "";
    };
    for (const m of s.matchAll(MATH_RE)) {
      run += s.slice(last, m.index);
      last = m.index + m[0].length;
      if (m[0][0] === "\\") run += m[0] === "\\$" ? "$" : m[0]; // `\$` is MathJax's literal dollar
      else {
        flush();
        const tex = m[0].replace(/\n\s*\n/g, "\n");
        out += table ? tex.replace(/\|/g, "\\|").replace(/\n/g, " ") : tex;
      }
    }
    run += s.slice(last);
    flush();
    return out;
  };

  const inline = (ns: Node[], table: boolean): string =>
    ns
      .map((n): string => {
        if (!isEl(n)) return plain(n, table);
        const inner = () => inline(n.kids, table);
        const mark = EMPHASIS_TAGS[n.tag];
        if (mark) {
          // spaces belong outside the delimiters, and nested equal marks collapse into one
          const [open, close] = EMPHASIS[mark];
          const [, before, body, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(
            inner().replaceAll(open, "").replaceAll(close, ""),
          )!;
          return body ? `${before}${open}${body}${close}${after}` : before! + after!;
        }
        switch (n.tag) {
          case "br":
            return "<br>";
          case "code": {
            const code = textOf(n).replace(/\s*\n\s*/g, " ");
            return code ? codeSpan(code, table) : "";
          }
          case "sub":
          case "sup":
            return `<${n.tag}>${inner()}</${n.tag}>`;
          case "a": {
            const text = inner();
            if (!n.attrs.href || !text.trim()) return text;
            const title = n.attrs.title ? ` "${n.attrs.title.replace(/["\\]/g, "\\$&")}"` : "";
            return `[${text}](${encodeHref(url(n.attrs.href))}${title})`;
          }
          case "img": {
            const src = url(n.attrs.src ?? "");
            // eLabFTW stores the last segment of the upload URL as `alt`
            const alt = n.attrs.alt?.startsWith("download.php?") ? "" : (n.attrs.alt ?? "");
            return n.attrs.width
              ? `<img src="${encodeAttr(src)}" width="${encodeAttr(n.attrs.width)}">`
              : `![${escapeText(alt, table)}](${encodeHref(src)})`;
          }
        }
        if (Object.keys(n.attrs).length === 0 && ["span", "font"].includes(n.tag)) return inner();
        const [open, close] = raw({ ...n, kids: ["\0"] }).split("\0");
        return close === undefined ? open! : `${open}${inner()}${close}`;
      })
      .join("");

  const figure = (img: El, caption: Node[]) =>
    renderFigure({
      src: url(img.attrs.src ?? ""),
      width: img.attrs.width ?? /(?:^|;)\s*width:\s*([\d.]+(?:px|%))/.exec(img.attrs.style ?? "")?.[1] ?? null,
      caption: rawAll(caption)
        .replace(/\s*\n\s*/g, " ")
        .trim(),
    });

  const paragraph = (ns: Node[]): string => {
    const only = ns.filter((k) => !blank(k));
    if (only.length === 1 && isEl(only[0]!, "img")) return figure(only[0], []);
    const md = settleEmphasis(inline(ns, false))
      .replace(/^(?:\s|<br>)+|(?:\s|<br>)+$/g, "")
      .replace(/ *\n */g, "\n");
    const display = /^\$\$((?:(?!\$\$)[\s\S])+)\$\$$/.exec(md);
    return display ? `$$\n${display[1]!.trim()}\n$$` : md;
  };

  const list = (n: El, marker: string): string => {
    const items: Node[][] = [];
    for (const k of solid(n)) {
      if (isEl(k, "li") || items.length === 0) items.push(isEl(k, "li") ? [...k.kids] : [k]);
      else items.at(-1)!.push(k); // `<ul><li>…</li><ul>…</ul></ul>`: a nested list outside its item
    }
    const tight = items.every((it) => it.every((k) => !hasBlock(k) || isEl(k, "ul", "ol")));
    const start = Number(n.attrs.start) || 1;
    return items
      .map((it, i) => {
        const m = n.tag === "ul" ? `${marker} ` : `${start + i}${marker} `;
        return indentLines(blocks(it).join(tight ? "\n" : "\n\n"), m, " ".repeat(m.length)).trimEnd();
      })
      .join(tight ? "\n" : "\n\n");
  };

  const table = (n: El): string | null => {
    const rows = solid(n)
      .flatMap((k) => (isEl(k, "thead", "tbody", "tfoot") ? solid(k) : [k]))
      .filter((k) => !isEl(k, "colgroup"));
    if (!rows.length || !rows.every((r) => isEl(r, "tr"))) return null;
    const cells = (rows as El[]).map(solid);
    const simple = cells.every(
      (r) =>
        r.length === cells[0]!.length &&
        r.every(
          (c) =>
            isEl(c, "td", "th") &&
            Number(c.attrs.colspan ?? 1) === 1 &&
            Number(c.attrs.rowspan ?? 1) === 1 &&
            c.kids.every((k) => !hasBlock(k) || (isEl(k, "p") && !k.kids.some(hasBlock))),
        ),
    );
    if (!simple) return null;
    const cell = (c: El) => {
      const parts = c.kids.some((k) => isEl(k, "p")) ? solid(c).map((p) => (isEl(p, "p") ? p.kids : [p])) : [c.kids];
      return parts.map((p) => settleEmphasis(inline(p, true)).trim()).join("<br>") || " ";
    };
    return tableMd(
      (cells as El[][]).map((r) => r.map(cell)),
      (cells[0] as El[]).map(alignOf),
    );
  };

  const block = (n: El, marker: string): string => {
    const styled = ["center", "right"].includes(alignOf(n) ?? "");
    switch (n.tag) {
      case "p":
        if (!styled) return n.kids.some(hasBlock) ? blocks(n.kids).join("\n\n") : paragraph(n.kids);
        break;
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const text = paragraph(n.kids).replace(/\s*\n\s*/g, " ");
        if (!styled && !n.kids.some(hasBlock)) return text && `${"#".repeat(Number(n.tag[1]))} ${text}`;
        break;
      }
      case "ul":
      case "ol":
        return list(n, marker);
      case "blockquote":
        return blocks(n.kids)
          .join("\n\n")
          .split("\n")
          .map((l) => (l ? `> ${l}` : ">"))
          .join("\n");
      case "pre": {
        const cls = `${n.attrs.class ?? ""} ${(solid(n).find((k) => isEl(k, "code")) as El | undefined)?.attrs.class ?? ""}`;
        return codeBlock(textOf(n).replace(/\n$/, ""), /language-(\S+)/.exec(cls)?.[1]);
      }
      case "hr":
        return "---";
      case "figure": {
        const [img, cap, ...rest] = solid(n);
        if (img && isEl(img, "img") && (!cap || isEl(cap, "figcaption")) && !rest.length)
          return figure(img, cap ? (cap as El).kids : []);
        break;
      }
      case "table": {
        const md = table(n);
        if (md) return md;
        break;
      }
      case "div":
        if (!n.attrs.class && !n.attrs.style) return blocks(n.kids).join("\n\n");
    }
    // an inline element around blocks needs a block-level tag for Markdown to see an HTML block
    return BLOCK.has(n.tag) ? raw(n) : `<div>${raw(n)}</div>`;
  };

  function blocks(ns: Node[]): string[] {
    const out: string[] = [];
    let run: Node[] = [];
    let previous = "";
    const push = (md: string, tag: string) => {
      if (!md) return;
      out.push(md);
      previous = tag;
    };
    const flush = () => {
      push(paragraph(run), "p");
      run = [];
    };
    for (const n of ns) {
      if (!isEl(n) || !hasBlock(n)) run.push(n);
      else {
        flush();
        // two lists in a row stay two: another marker starts a new list
        const other = previous === n.tag;
        push(block(n, n.tag === "ul" ? (other ? "*" : "-") : other ? ")" : "."), other ? "" : n.tag);
      }
    }
    flush();
    return out;
  }

  const md = blocks(parse(html.replace(/\r\n?/g, "\n"))).join("\n\n");
  return md && md + "\n";
}
