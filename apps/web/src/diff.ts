/** `-1` only before, `0` in both, `1` only after. */
export type Op<T> = [-1 | 0 | 1, T];

/** Longest common subsequence of `a` and `b`. */
export function lcs<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean = Object.is): Op<T>[] {
  const m = a.length,
    n = b.length;
  const t = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--)
      t[i]![j] = eq(a[i]!, b[j]!) ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
  const out: Op<T>[] = [];
  let i = 0,
    j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && eq(a[i]!, b[j]!)) {
      out.push([0, b[j]!]);
      i++;
      j++;
    } else if (i < m && (j >= n || t[i + 1]![j]! >= t[i]![j + 1]!)) out.push([-1, a[i++]!]);
    else out.push([1, b[j++]!]);
  }
  return out;
}

const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
const words = (s: string) => [...segmenter.segment(s)].map((x) => x.segment);
/** A match this short between two edits only chops the sentence up: it is shown as part of the edit. */
const MIN_MATCH = 5;

/** Word-level changes from `a` to `b`; within one edit the removed text comes first. */
export function runs(a: string, b: string): Op<string>[] {
  const merged: Op<string>[] = [];
  for (const [k, v] of lcs(words(a), words(b))) {
    const last = merged.at(-1);
    if (last?.[0] === k) last[1] += v;
    else merged.push([k, v]);
  }
  const out: Op<string>[] = [];
  let del = "",
    ins = "";
  const flush = () => {
    if (del) out.push([-1, del]);
    if (ins) out.push([1, ins]);
    del = ins = "";
  };
  merged.forEach(([k, v], i) => {
    if (k === 0 && (i === 0 || i === merged.length - 1 || v.length >= MIN_MATCH)) {
      flush();
      out.push([0, v]);
    } else {
      if (k <= 0) del += v;
      if (k >= 0) ins += v;
    }
  });
  flush();
  return out;
}

export interface TextBlock {
  text: string;
  heading: boolean;
}
export interface Change {
  /** The heading the change is under. */
  at: string;
  heading: boolean;
  ops: Op<string>[];
}

const squash = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();

/** The readable text of entry HTML, one block per paragraph, list item or table row. */
export function textBlocks(html: string): TextBlock[] {
  const out: TextBlock[] = [];
  const walk = (el: Element) => {
    for (const c of el.children) {
      if (/^(UL|OL|BLOCKQUOTE|TABLE|TBODY|THEAD|DIV|SECTION)$/.test(c.tagName) && c.children.length) walk(c);
      else {
        const text =
          c.tagName === "TR" ? [...c.children].map((x) => squash(x.textContent)).join("　") : squash(c.textContent);
        if (text) out.push({ text, heading: /^H[1-6]$/.test(c.tagName) });
      }
    }
  };
  walk(new DOMParser().parseFromString(html, "text/html").body);
  return out;
}

/** What changed between two versions of an entry's text (`null`: there was none, so everything is new). */
export function textChanges(before: string | null, after: string): Change[] {
  const next = textBlocks(after);
  if (before === null) return next.map((b) => ({ at: "", heading: b.heading, ops: [[0, b.text]] }));
  const out: Change[] = [];
  let at = "";
  let gone: TextBlock[] = [],
    added: TextBlock[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(gone.length, added.length); i++) {
      const [x, y] = [gone[i], added[i]];
      const heading = (y ?? x)!.heading;
      out.push({ at: heading ? "" : at, heading, ops: runs(x?.text ?? "", y?.text ?? "") });
    }
    gone = [];
    added = [];
  };
  for (const [k, b] of lcs(textBlocks(before), next, (x, y) => x.text === y.text && x.heading === y.heading)) {
    // a paragraph is never paired with a heading
    if (k === 0 || [...gone, ...added].some((x) => x.heading !== b.heading)) flush();
    if (k !== 0) (k < 0 ? gone : added).push(b);
    if (b.heading && k >= 0) at = b.text;
  }
  flush();
  return out;
}
