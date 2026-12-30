/**
 * One-way compiler: lab-note Markdown → eLabFTW 6.x `content_type: 1` HTML that `Filter::body()`
 * keeps (`<s>`, `style="text-align:…"`, `<figure>`+`<figcaption>`, `<pre class="language-…">`, no
 * `<thead>`/`<tbody>`), with TeX left as `$…$` / `$$…$$` text for the server's MathJax 4.1.3.
 *
 * Local attachments become typed slots: the template carries `elabox-slot:<n>` where the URL goes and
 * `renderTemplate` substitutes `app/download.php?…` URLs once uploads/reuses are durably resolved.
 * Only allocated slots ever appear as raw `elabox-slot:<n>`; literal user text is neutralized.
 */
import { slotToken, type Binding, type EntityType, type Slot } from "@elabox/protocol";
import {
  createMarkdown,
  decodeAttr,
  encodeAttr,
  encodeHref,
  escapeText,
  parseFigure,
  renderFigure,
} from "./markdown.ts";

export interface CompiledSlot {
  slotId: number;
  relPath: string;
  realName: string;
}
export interface CompileResult {
  template: string;
  slots: CompiledSlot[];
  csv: string[];
  /** Entries the body links to (`experiments/12`), in order of appearance. */
  refs: string[];
}

const escHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Only `& < >` are escaped inside TeX (quotes stay; MathJax reads the text content). */
const escTex = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Literal dollars in prose must not open MathJax math. */
const escText = (s: string) => escHtml(s).replace(/\$/g, "\\$");

/** An eLabFTW entry a link points to: `experiments/12` in a note, or the page URL it is published as. */
export function entryRef(url: string): { entityType: EntityType; id: number } | null {
  const note = /^(experiments|items)\/(\d+)$/.exec(url);
  if (note) return { entityType: note[1] as EntityType, id: Number(note[2]) };
  const page = /^(experiments|database)\.php\?(?:.*&)?id=(\d+)/.exec(url);
  return page && { entityType: page[1] === "database" ? "items" : "experiments", id: Number(page[2]) };
}
const entryUrl = (r: { entityType: EntityType; id: number }) =>
  `${r.entityType === "items" ? "database" : "experiments"}.php?mode=view&id=${r.id}`;

/** Marks a path under the research root (`research:261224_acene/fig.svg`); any other path is in the notes folder. */
export const RESEARCH = "research:";
export const isResearch = (path: string) => path.startsWith(RESEARCH);

/** A file on this machine; not a URL, nor an upload that eLabFTW already serves (`app/download.php?…`). */
export const isLocalRef = (url: string) =>
  isResearch(url) || (url !== "" && !/^([a-z][a-z0-9+.-]*:|#|\/|app\/download\.php\?)/i.test(url));

/**
 * Resolve `ref` (as written in a note at `noteDir`) to a `/`-separated path. A ref escaping its folder
 * keeps the leading `..` (never aliased to a root file), so it can't be read.
 */
export function resolveRef(noteDir: string, ref: string): string {
  const dec = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  return joinPath(noteDir, ref.split(/[?#]/)[0]!.split("/").map(dec).join("/"));
}

/** Like `resolveRef` for a plain file path (`attachments:`), where `#`, `?` and `%` are ordinary characters. */
export function joinPath(noteDir: string, path: string): string {
  if (isResearch(path)) return RESEARCH + joinPath("", path.slice(RESEARCH.length));
  if (isResearch(noteDir)) return RESEARCH + joinPath(noteDir.slice(RESEARCH.length), path);
  const parts = `${noteDir}/${path}`.split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === ".." && out.length && out[out.length - 1] !== "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

/** The file `path` seen from `noteDir` (`assets/fig.png`, `../shared/a.csv`), as written under `attachments:`. */
export function relPath(noteDir: string, path: string): string {
  if (isResearch(path)) return path;
  const from = noteDir ? noteDir.split("/") : [];
  const to = path.split("/");
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...from.slice(i).map(() => ".."), ...to.slice(i)].join("/");
}
/** `relPath` as a link or image target in the body: URL-special `%`, `#`, `?` and character references are escaped. */
export const relRef = (noteDir: string, path: string) =>
  relPath(noteDir, path).replace(/[%#?]|&(?=#?\w+;)/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const split = (path: string) => Math.max(path.lastIndexOf("/"), isResearch(path) ? RESEARCH.length - 1 : -1) + 1;
export const baseName = (path: string) => path.slice(split(path));
/** `""` for a file at the notes root, `research:` for one at the research root. */
export const dirName = (path: string) => path.slice(0, split(path)).replace(/\/$/, "");

/** Folders directly under the research root that `slots` lie in; a file of the root itself names none. */
export const researchFolders = (slots: { relPath: string }[]): string[] => [
  ...new Set(
    slots.flatMap(({ relPath }) => {
      const parts = isResearch(relPath) ? relPath.slice(RESEARCH.length).split("/") : [];
      return parts.length > 1 && parts[0] !== ".." ? [parts[0]!] : [];
    }),
  ),
];

export const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg)$/i;
/** Ready-to-paste source that shows (an image) or links the file `path` in a note at `noteDir`. */
export function refMarkdown(noteDir: string, path: string): string {
  const ref = relRef(noteDir, path);
  return IMAGE_RE.test(path)
    ? renderFigure({ src: ref, width: null, caption: "" })
    : `[${escapeText(baseName(path))}](${encodeHref(ref)})`;
}

const isHtmlSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

/**
 * Quote-aware HTML start-tag scanner that binds local `src` and `href` attribute values to slots while
 * preserving surrounding markup (`>` inside quoted attributes, `figcaption` links, non-matching attributes
 * such as `data-src`, and HTML comments).
 */
function bindHtmlRefs(html: string, mapUrl: (u: string) => string): string {
  let out = "";
  let i = 0;
  const n = html.length;
  while (i < n) {
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end < 0) {
        out += html.slice(i);
        break;
      }
      out += html.slice(i, end + 3);
      i = end + 3;
      continue;
    }
    if (html[i] !== "<" || i + 1 >= n || !/[a-zA-Z]/.test(html[i + 1]!)) {
      out += html[i]!;
      i++;
      continue;
    }
    let j = i + 1;
    while (j < n && /[a-zA-Z0-9_.:-]/.test(html[j]!)) j++;
    out += html.slice(i, j);
    i = j;
    while (i < n) {
      if (html[i] === ">") {
        out += ">";
        i++;
        break;
      }
      if (html[i] === "/" && html[i + 1] === ">") {
        out += "/>";
        i += 2;
        break;
      }
      if (isHtmlSpace(html[i]!)) {
        out += html[i]!;
        i++;
        continue;
      }
      const nameStart = i;
      while (
        i < n &&
        !isHtmlSpace(html[i]!) &&
        html[i] !== "=" &&
        html[i] !== ">" &&
        !(html[i] === "/" && html[i + 1] === ">")
      )
        i++;
      const attrName = html.slice(nameStart, i);
      out += attrName;
      if (!attrName) {
        if (i < n) {
          out += html[i]!;
          i++;
        }
        continue;
      }
      const wsBeforeEq = i;
      while (i < n && isHtmlSpace(html[i]!)) i++;
      if (i >= n || html[i] !== "=") {
        out += html.slice(wsBeforeEq, i);
        continue;
      }
      out += html.slice(wsBeforeEq, i + 1);
      i++;
      const wsAfterEq = i;
      while (i < n && isHtmlSpace(html[i]!)) i++;
      out += html.slice(wsAfterEq, i);
      if (i >= n) break;
      const q = html[i] === '"' || html[i] === "'" ? html[i]! : "";
      let rawVal = "";
      let rawSpan = "";
      if (q) {
        const closeQ = html.indexOf(q, i + 1);
        if (closeQ < 0) {
          out += html.slice(i);
          i = n;
          break;
        }
        rawVal = html.slice(i + 1, closeQ);
        rawSpan = html.slice(i, closeQ + 1);
        i = closeQ + 1;
      } else {
        const valStart = i;
        while (i < n && !isHtmlSpace(html[i]!) && html[i] !== ">") i++;
        rawVal = html.slice(valStart, i);
        rawSpan = rawVal;
      }
      const lower = attrName.toLowerCase();
      if (lower === "src" || lower === "href") {
        const dec = decodeAttr(rawVal);
        if (isLocalRef(dec)) {
          out += `"${encodeAttr(mapUrl(dec))}"`;
          continue;
        }
      }
      out += rawSpan;
    }
  }
  return out;
}

/** The per-call URL mapper `compile()` passes as markdown-it's `env`, so one configured instance serves every call. */
const urlOf = (env: unknown) => (env as { url: (u: string) => string }).url;

const MD = createMarkdown();
const r = MD.renderer.rules;
r.text = (t, i) => escText(t[i]!.content);
r.math_inline = (t, i) => `$${escTex(t[i]!.content)}$`;
r.math_inline_display = (t, i) => `$$${escTex(t[i]!.content)}$$`;
r.math_block = (t, i) => `$$${escTex(t[i]!.content.replace(/\n$/, ""))}$$\n`;
r.fence = (t, i) => {
  const lang = t[i]!.info.trim().split(/\s+/)[0];
  return `<pre${lang ? ` class="language-${encodeAttr(lang)}"` : ""}><code>${escHtml(t[i]!.content)}</code></pre>\n`;
};
r.code_block = (t, i) => `<pre><code>${escHtml(t[i]!.content)}</code></pre>\n`;
for (const k of ["thead_open", "thead_close", "tbody_open", "tbody_close"]) r[k] = () => "";
r.image = (t, i, _o, env) => {
  const tok = t[i]!;
  const alt = tok.children ? tok.children.map((c) => c.content).join("") : tok.content;
  return `<img src="${encodeAttr(urlOf(env)(String(tok.attrGet("src") ?? "")))}" alt="${escHtml(alt)}">`;
};
const linkOpen = r.link_open ?? ((t, i, o, _e, self) => self.renderToken(t, i, o));
r.link_open = (t, i, o, env, self) => {
  // the tokens are parsed afresh by each `MD.render`, so rewriting `href` in place is never observed elsewhere
  const href = t[i]!.attrGet("href");
  if (href !== null) t[i]!.attrSet("href", urlOf(env)(String(href)));
  return linkOpen(t, i, o, env, self);
};
r.html_inline = (t, i, _o, env) => bindHtmlRefs(t[i]!.content, urlOf(env));
r.html_block = (t, i, _o, env) => {
  const f = parseFigure(t[i]!.content);
  return f ? bindHtmlRefs(renderFigure(f), urlOf(env)) + "\n" : bindHtmlRefs(t[i]!.content, urlOf(env));
};

/** `attachments` (paths relative to the note) get slots after the body's own, so they are uploaded with it. */
export function compile(body: string, noteDir: string, attachments: string[] = []): CompileResult {
  const slots: CompiledSlot[] = [];
  const csv: string[] = [];
  const refs = new Set<string>();
  const slotFor = (relPath: string) => {
    let s = slots.find((x) => x.relPath === relPath);
    if (!s) slots.push((s = { slotId: slots.length + 1, relPath, realName: baseName(relPath) }));
    if (/\.csv$/i.test(relPath) && !csv.includes(relPath)) csv.push(relPath);
    return `\0${s.slotId}\0`;
  };
  const url = (u: string) => {
    const entry = entryRef(u);
    if (entry) refs.add(`${entry.entityType}/${entry.id}`);
    return entry ? entryUrl(entry) : isLocalRef(u) ? slotFor(resolveRef(noteDir, u)) : u;
  };
  // markdown-it maps every U+0000 in the source to U+FFFD, so `\0<n>\0` can only come from `slotFor`.
  // User-authored `elabox-slot:` text (prose, code, math, alt, raw HTML, URLs) is neutralized to an HTML
  // character reference that renders and copies identically but is never substituted at Publish.
  const template = MD.render(body, { url })
    .replace(/elabox-slot:(?=\d)/g, "elabox&#45;slot:")
    .replace(/\0(\d+)\0/g, (_t, n: string) => slotToken(Number(n)));
  for (const a of attachments) slotFor(joinPath(noteDir, a));
  return { template, slots, csv, refs: [...refs] };
}

export function downloadUrl(b: Binding, realName: string): string {
  return `app/download.php?f=${encodeURIComponent(b.longName)}&name=${encodeURIComponent(realName)}&storage=${b.storage}`;
}

/** Substitute every slot token with the download URL of its durable binding. */
export function renderTemplate(template: string, slots: Slot[], bindings: Binding[]): string {
  return template.replace(/elabox-slot:(\d+)/g, (tok, n: string) => {
    const b = bindings.find((x) => x.slotId === Number(n));
    const sl = slots.find((x) => x.slotId === Number(n));
    if (!b || !sl) throw new Error(`unbound ${tok}`);
    return encodeAttr(downloadUrl(b, sl.realName));
  });
}
