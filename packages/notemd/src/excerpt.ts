import { decodeAttr } from "./markdown.ts";

/** The running text of an HTML body, up to `max` characters: no headings, figures, tables or code blocks. */
export function excerpt(html: string, max = 200): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(h[1-6]|figure|table|pre|script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(/<\/?(?:a|b|i|u|s|em|strong|code|sub|sup|span|small|mark)\b[^>]*>/gi, "")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_m, n: string) =>
      String.fromCodePoint(Math.min(Number(n.replace(/^x/i, "0x")), 0x10ffff)),
    );
  const plain = decodeAttr(text).replace(/\\\$/g, "$").replace(/\s+/g, " ").trim();
  if (plain.length <= max) return plain;
  return `${plain.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`; // no half of a surrogate pair
}
