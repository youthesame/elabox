import {
  Extension,
  InputRule,
  Node,
  mergeAttributes,
  type AnyExtension,
  type ChainedCommands,
  type Editor,
  type Range,
} from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, Selection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import Subscript from "@tiptap/extension-subscript";
import Superscript from "@tiptap/extension-superscript";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import Suggestion, { type SuggestionOptions } from "@tiptap/suggestion";
import { bookmarkClass } from "../Bookmark.tsx";
import { katexSync, loadKatex } from "../katex.ts";
import { IMAGE_RE, droppedFiles } from "../files.ts";
import { tr, type Words } from "../i18n.ts";
import { iconSvg, type IconName } from "../icons.ts";

const TOP = [
  "paragraph",
  "heading",
  "blockquote",
  "bulletList",
  "orderedList",
  "codeBlock",
  "horizontalRule",
  "table",
  "mathBlock",
  "figure",
  "rawBlock",
];

const hidden = (d: unknown) => ({ default: d, rendered: false, keepOnSplit: false, parseHTML: () => d });

const Attrs = Extension.create({
  name: "labNoteAttrs",
  addGlobalAttributes() {
    return [
      { types: TOP, attributes: { orig: hidden(null) } },
      { types: ["bulletList", "orderedList"], attributes: { tight: hidden(true) } },
      {
        types: ["tableCell", "tableHeader"],
        attributes: {
          align: {
            default: null,
            parseHTML: (el) => /text-align:\s*(left|center|right)/.exec(el.getAttribute("style") ?? "")?.[1] ?? null,
            renderHTML: (a) => (a.align ? { style: `text-align:${a.align}` } : {}),
          },
        },
      },
    ];
  },
});

/** `pos` is the node being edited; `null` inserts at the selection. */
export interface MathRequest {
  block: boolean;
  tex: string;
  pos: number | null;
}
export interface FigureRequest {
  pos: number;
  src: string;
  width: string | null;
  caption: string;
}

/** An entry `@` can link to. */
export interface Mention {
  href: string;
  title: string;
  aside: string;
  icon: IconName;
}

export interface EditorUi {
  /** What an `<img>` loads for a figure's `src` (as written in the note). */
  asset: (src: string) => string | Promise<string>;
  /** Call `f` whenever the file behind `src` may have changed (`written`: it did); returns the way to stop. */
  watch: (src: string, f: (written: boolean) => void) => () => void;
  math: (req: MathRequest) => void;
  figure: (req: FigureRequest) => void;
  /** Show an image dropped on a figure in its place. */
  replace: (at: Pick<FigureRequest, "pos" | "src">, image: File) => void;
  /** Open the research folder to insert a file at the cursor. */
  files: () => void;
  step: () => void;
  mentions: (query: string) => Mention[];
  /** The element with the card of a link that stands alone, until `drop` gets it back. */
  bookmark: { on: () => boolean; add: (href: string) => HTMLElement; drop: (host: globalThis.Node) => void };
}

const HEADLESS: EditorUi = {
  asset: (s) => s,
  watch: () => () => {},
  math: () => {},
  figure: () => {},
  replace: () => {},
  files: () => {},
  step: () => {},
  mentions: () => [],
  bookmark: { on: () => true, add: () => document.createElement("span"), drop: () => {} },
};
interface UiOptions {
  ui: EditorUi;
}

export function renderTex(el: HTMLElement, tex: string, display: boolean) {
  const draw = (k: NonNullable<ReturnType<typeof katexSync>>) => {
    try {
      k.render(tex, el, { displayMode: display, throwOnError: false, output: "htmlAndMathml" });
    } catch {
      el.textContent = tex;
    }
  };
  const k = katexSync();
  if (k) return draw(k);
  el.textContent = tex;
  void loadKatex().then(
    (loaded) => {
      if (el.isConnected) draw(loaded);
    },
    () => {},
  );
}

const MathInline = Node.create<UiOptions>({
  name: "mathInline",
  group: "inline",
  inline: true,
  atom: true,
  addOptions: () => ({ ui: HEADLESS }),
  addAttributes: () => ({ tex: { default: "" }, display: { default: false } }),
  parseHTML: () => [
    {
      tag: "span[data-math]",
      getAttrs: (el) => ({ tex: el.getAttribute("data-math"), display: el.hasAttribute("data-display") }),
    },
  ],
  renderHTML: ({ HTMLAttributes, node }) => [
    "span",
    mergeAttributes(HTMLAttributes, {
      "data-math": node.attrs.tex,
      ...(node.attrs.display ? { "data-display": "" } : {}),
    }),
  ],
  addNodeView() {
    const { ui } = this.options;
    return ({ node, getPos }) => {
      const dom = document.createElement("span");
      dom.className = "math-inline";
      renderTex(dom, node.attrs.tex, node.attrs.display);
      dom.onclick = () => {
        const pos = typeof getPos === "function" ? getPos() : undefined;
        if (pos !== undefined) ui.math({ block: false, tex: node.attrs.tex, pos });
      };
      return { dom };
    };
  },
  addInputRules() {
    return [
      new InputRule({
        find: /(?:^|[^\\$])(\$([^\s$](?:[^$]*[^\s$])?)\$)$/,
        handler: ({ state, range, match }) => {
          const start = range.from + match[0].indexOf(match[1]!);
          state.tr.replaceWith(start, range.to, this.type.create({ tex: match[2] }));
        },
      }),
    ];
  },
});

const MathBlock = Node.create<UiOptions>({
  name: "mathBlock",
  group: "block",
  atom: true,
  addOptions: () => ({ ui: HEADLESS }),
  addAttributes: () => ({ tex: { default: "" } }),
  parseHTML: () => [{ tag: "div[data-math]", getAttrs: (el) => ({ tex: el.getAttribute("data-math") }) }],
  renderHTML: ({ HTMLAttributes, node }) => ["div", mergeAttributes(HTMLAttributes, { "data-math": node.attrs.tex })],
  addNodeView() {
    const { ui } = this.options;
    return ({ node, getPos }) => {
      const dom = document.createElement("div");
      dom.className = "math-block";
      renderTex(dom, node.attrs.tex, true);
      dom.onclick = () => {
        const pos = typeof getPos === "function" ? getPos() : undefined;
        if (pos !== undefined) ui.math({ block: true, tex: node.attrs.tex, pos });
      };
      return { dom };
    };
  },
});

const SAFE_CAPTION_TAGS = new Set(["SUB", "SUP", "B", "STRONG", "I", "EM", "S", "CODE", "BR"]);

export function renderSafeCaption(target: HTMLElement, caption: string) {
  target.replaceChildren();
  const parsed = new DOMParser().parseFromString(caption, "text/html");
  const copy = (src: globalThis.Node, dst: globalThis.Node) => {
    for (const child of src.childNodes) {
      if (child.nodeType === 3) dst.appendChild(document.createTextNode(child.textContent ?? ""));
      else if (child.nodeType === 1) {
        const tag = (child as Element).tagName.toUpperCase();
        if (tag === "SCRIPT" || tag === "STYLE") continue;
        if (SAFE_CAPTION_TAGS.has(tag)) {
          const el = document.createElement(tag.toLowerCase());
          if (tag !== "BR") copy(child, el);
          dst.appendChild(el);
        } else {
          copy(child, dst);
        }
      }
    }
  };
  copy(parsed.body, target);
}

/** This much of a figure at its top and bottom belongs to the lines around it: a file dropped there is inserted. */
const FIGURE_EDGE = 0.2;

/** One image file from outside dropped on the middle of a figure takes its place; any other drop is the editor's. */
function takeDrops(dom: HTMLElement, editor: Editor, replace: (image: File) => void) {
  const aimed = (e: DragEvent) => {
    const { top, bottom, height } = dom.getBoundingClientRect();
    const files = [...(e.dataTransfer?.items ?? [])].filter((i) => i.kind === "file");
    return (
      editor.isEditable &&
      !editor.view.dragging && // a block of the text itself on its way
      files.length === 1 &&
      files[0]!.type.startsWith("image/") &&
      e.clientY > top + height * FIGURE_EDGE &&
      e.clientY < bottom - height * FIGURE_EDGE
    );
  };
  dom.addEventListener("dragover", (e) => {
    const on = aimed(e);
    dom.classList.toggle("replacing", on);
    if (on) e.preventDefault();
  });
  dom.addEventListener("dragleave", (e) => {
    if (!dom.contains(e.relatedTarget as globalThis.Node | null)) dom.classList.remove("replacing");
  });
  dom.addEventListener("drop", (e) => {
    dom.classList.remove("replacing");
    const image = aimed(e) ? droppedFiles(e.dataTransfer!)[0] : undefined;
    if (!image || !IMAGE_RE.test(image.name)) return;
    e.preventDefault(); // neither the editor nor the sheet around it inserts the file as well
    replace(image);
  });
}

const Figure = Node.create<UiOptions>({
  name: "figure",
  group: "block",
  atom: true,
  draggable: true,
  addOptions: () => ({ ui: HEADLESS }),
  addAttributes: () => ({ src: { default: "" }, width: { default: null }, caption: { default: "" } }),
  parseHTML: () => [
    {
      tag: "figure[data-src]",
      getAttrs: (el) => ({
        src: el.getAttribute("data-src"),
        width: el.getAttribute("data-width"),
        caption: el.getAttribute("data-caption") ?? "",
      }),
    },
  ],
  renderHTML: ({ node }) => [
    "figure",
    { "data-src": node.attrs.src, "data-width": node.attrs.width, "data-caption": node.attrs.caption },
  ],
  addNodeView() {
    const { ui } = this.options;
    return ({ node, getPos, editor }) => {
      const dom = document.createElement("figure");
      dom.className = "figure-block";
      const img = document.createElement("img");
      const missing = () => dom.classList.add("missing");
      const draw = async (again: string) => {
        const url = await ui.asset(node.attrs.src);
        img.src = url.startsWith("data:") ? url : url + again;
      };
      img.alt = node.attrs.src;
      img.onerror = missing;
      img.onload = () => dom.classList.remove("missing");
      void draw("").catch(missing);
      // a script that writes its plot again updates the figure in place
      const unwatch = ui.watch(node.attrs.src, (written) => {
        void draw(`&at=${Date.now()}`).catch(missing);
        if (!written) return;
        dom.classList.remove("updated");
        dom.getBoundingClientRect(); // a class put back at once starts no animation
        dom.classList.add("updated");
      });
      if (node.attrs.width) img.style.width = node.attrs.width;
      const cap = document.createElement("figcaption");
      renderSafeCaption(cap, node.attrs.caption);
      const path = document.createElement("code");
      path.textContent = node.attrs.src;
      dom.onclick = () => {
        const pos = typeof getPos === "function" ? getPos() : undefined;
        if (pos !== undefined)
          ui.figure({ pos, src: node.attrs.src, width: node.attrs.width, caption: node.attrs.caption });
      };
      takeDrops(dom, editor, (image) => {
        const pos = getPos();
        if (pos !== undefined) ui.replace({ pos, src: node.attrs.src }, image);
      });
      dom.append(img, cap, path);
      return { dom, destroy: unwatch };
    };
  },
});

/** Source the rich schema cannot represent exactly (e.g. `<details>`), edited as plain text. */
const RawBlock = Node.create({
  name: "rawBlock",
  group: "block",
  content: "text*",
  marks: "",
  code: true,
  defining: true,
  parseHTML: () => [{ tag: "pre[data-raw]", preserveWhitespace: "full" }],
  renderHTML: () => [
    "pre",
    { "data-raw": "", class: "raw-block", title: "Markdown/HTML source kept verbatim" },
    ["code", 0],
  ],
});

const PLACEHOLDER: Words = [
  "書きはじめる。「/」で図や手順、「@」でノートや試薬",
  "Start writing. / for figures and steps, @ for notes and reagents",
];

/** The invitation to write, on a note with nothing in it. */
const EmptyLine = Extension.create({
  name: "emptyLine",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("emptyLine"),
        props: {
          decorations: ({ doc }) => {
            const p = doc.firstChild;
            if (doc.childCount !== 1 || p?.type.name !== "paragraph" || p.childCount > 0) return null;
            return DecorationSet.create(doc, [
              Decoration.node(0, p.nodeSize, { class: "is-empty", "data-placeholder": tr(...PLACEHOLDER) }),
            ]);
          },
        },
      }),
    ];
  },
});

/** The one contiguous link that is all of a paragraph (cached per immutable PMNode). */
const bookmarkInfoCache = new WeakMap<PMNode, { href: string; className: string } | null>();
function bookmarkInfo(p: PMNode): { href: string; className: string } | null {
  const cached = bookmarkInfoCache.get(p);
  if (cached !== undefined) return cached;
  let info: { href: string; className: string } | null = null;
  if (p.type.name === "paragraph" && p.childCount > 0) {
    let onlyHref: string | null | undefined;
    let ok = true;
    p.forEach((n) => {
      if (!ok) return;
      const link = n.isText ? n.marks.find((m) => m.type.name === "link") : undefined;
      if (!link) {
        ok = false;
        return;
      }
      const h = String(link.attrs.href);
      if (onlyHref === undefined) onlyHref = h;
      else if (onlyHref !== h) ok = false;
    });
    if (ok && onlyHref) {
      const className = bookmarkClass(onlyHref, p.textContent);
      if (className) info = { href: onlyHref, className };
    }
  }
  bookmarkInfoCache.set(p, info);
  return info;
}

/** A transaction that carries it asks `ui.bookmark.on` anew. */
export const bookmarksKey = new PluginKey<DecorationSet>("bookmarks");
/** A link on a line of its own reads as a card. It is drawn over the text, which stays what it is. */
const Bookmarks = Extension.create<UiOptions>({
  name: "bookmarks",
  addOptions: () => ({ ui: HEADLESS }),
  addProseMirrorPlugins() {
    const { bookmark } = this.options.ui;
    const cards = (doc: PMNode) => {
      if (!bookmark.on()) return DecorationSet.empty;
      const all: Decoration[] = [];
      doc.forEach((p, pos) => {
        const info = bookmarkInfo(p);
        if (!info) return;
        const end = pos + p.nodeSize;
        all.push(
          Decoration.node(pos, end, { class: info.className }),
          Decoration.widget(end - 1, () => bookmark.add(info.href), {
            side: 1,
            key: `bookmark ${info.href}`,
            ignoreSelection: true,
            stopEvent: () => true,
            destroy: bookmark.drop,
          }),
        );
      });
      return DecorationSet.create(doc, all);
    };
    return [
      new Plugin({
        key: bookmarksKey,
        state: {
          init: (_, { doc }) => cards(doc),
          apply: (tr, old) => (tr.docChanged || tr.getMeta(bookmarksKey) !== undefined ? cards(tr.doc) : old),
        },
        props: {
          decorations: (state) => bookmarksKey.getState(state),
          handleKeyDown(view, event) {
            if (event.key !== "ArrowRight" || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey)
              return false;
            const { empty, $from } = view.state.selection;
            if (
              !empty ||
              $from.depth !== 1 ||
              $from.parentOffset !== $from.parent.content.size ||
              !bookmarksKey.getState(view.state)!.find($from.pos, $from.pos).length
            )
              return false;
            const next = Selection.findFrom(view.state.doc.resolve($from.after()), 1);
            if (!next) return false;
            view.dispatch(view.state.tr.setSelection(next).scrollIntoView());
            return true;
          },
        },
      }),
    ];
  },
});

/** `run` for items that open a panel must not re-focus the editor (TipTap focuses on the next frame and would steal its focus). */
export interface SlashItem {
  title: Words;
  /** Markdown shortcut shown on the right. */
  keys?: string;
  icon: IconName;
  /** Extra words the filter matches, next to the titles in both languages. */
  find: string;
  run: (e: Editor, r: Range, ui: EditorUi) => void;
}

const block = (
  title: Words,
  icon: IconName,
  find: string,
  keys: string,
  make: (c: ChainedCommands) => ChainedCommands,
) => ({
  title,
  icon,
  find,
  keys,
  run: (e: Editor, r: Range) => make(e.chain().focus().deleteRange(r)).run(),
});

export const SLASH_ITEMS: SlashItem[] = [
  {
    title: ["図・ファイル", "Figure or file"],
    icon: "image",
    find: "figure image file upload 画像 添付 研究フォルダ",
    run: (e, r, ui) => {
      e.chain().deleteRange(r).run();
      ui.files();
    },
  },
  {
    title: ["ノート・試薬へのリンク", "Link to a note or reagent"],
    keys: "@",
    icon: "link",
    find: "mention link リソース",
    run: (e, r) => e.chain().focus().insertContentAt(r, "@").run(),
  },
  {
    title: ["手順", "Step"],
    icon: "steps",
    find: "step todo チェックリスト",
    run: (e, r, ui) => {
      e.chain().deleteRange(r).run();
      ui.step();
    },
  },
  block(["見出し", "Heading"], "h2", "h2 heading title", "##", (c) => c.setHeading({ level: 2 })),
  block(["小見出し", "Subheading"], "h3", "h3 heading", "###", (c) => c.setHeading({ level: 3 })),
  block(["大見出し", "Large heading"], "h1", "h1 heading", "#", (c) => c.setHeading({ level: 1 })),
  block(["箇条書き", "Bulleted list"], "bullets", "ul bullet list", "-", (c) => c.toggleBulletList()),
  block(["番号付きリスト", "Numbered list"], "numbered", "ol ordered list", "1.", (c) => c.toggleOrderedList()),
  block(["表", "Table"], "table", "table grid", "", (c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true })),
  {
    title: ["数式", "Equation"],
    keys: "$$",
    icon: "sigma",
    find: "math equation tex latex",
    run: (e, r, ui) => {
      e.chain().deleteRange(r).run();
      ui.math({ block: true, tex: "", pos: null });
    },
  },
  {
    title: ["文中の数式", "Inline equation"],
    keys: "$",
    icon: "mathInline",
    find: "inline math equation tex latex",
    run: (e, r, ui) => {
      e.chain().deleteRange(r).run();
      ui.math({ block: false, tex: "", pos: null });
    },
  },
  block(["コード", "Code"], "codeBlock", "code pre snippet", "```", (c) => c.setCodeBlock()),
  block(["引用", "Quote"], "quote", "quote blockquote", ">", (c) => c.toggleBlockquote()),
  block(["区切り線", "Divider"], "divider", "divider hr rule", "---", (c) => c.setHorizontalRule()),
  block(["HTML / Markdown のまま", "Raw HTML or Markdown"], "code", "raw html details", "", (c) =>
    c.insertContent({
      type: "rawBlock",
      content: [{ type: "text", text: `<details>\n<summary>${tr("詳細", "Details")}</summary>\n\n</details>` }],
    }),
  ),
];

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
  const e = document.createElement(tag);
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};

/** A menu under the cursor for a character typed in the text (`/`, `@`): a small DOM list driven by @tiptap/suggestion. */
function suggestMenu<T>({
  row,
  ...options
}: Pick<SuggestionOptions<T, T>, "editor" | "char" | "items" | "command" | "allowedPrefixes"> & {
  row: (item: T) => { icon: IconName; label: string; aside?: string };
}) {
  return Suggestion<T, T>({
    ...options,
    pluginKey: new PluginKey(`suggest ${options.char}`),
    render: () => {
      let menu: HTMLDivElement | null = null;
      let sel = 0;
      let items: T[] = [];
      let pick: (i: T) => void = () => {};
      let at: DOMRect | null = null;
      const hide = () => menu?.remove();
      const draw = (rect: DOMRect | null | undefined) => {
        if (!menu) return;
        at = rect ?? at;
        if (items.length === 0) {
          menu.remove();
          return;
        }
        if (!menu.isConnected) document.body.append(menu);
        const rows = items.map((it, i) => {
          const { icon, label, aside } = row(it);
          const b = el("button", `mi${i === sel ? " cur" : ""}`);
          b.type = "button";
          b.innerHTML = iconSvg(icon);
          b.append(el("span", "el", label));
          if (aside) b.append(el("span", "aside num", aside));
          b.onmousedown = (ev) => {
            ev.preventDefault();
            pick(it);
          };
          return b;
        });
        menu.replaceChildren(...rows);
        if (at) {
          const h = menu.offsetHeight;
          const below = at.bottom + 5;
          Object.assign(menu.style, {
            left: `${Math.max(8, Math.min(at.left, innerWidth - menu.offsetWidth - 8))}px`,
            top: `${below + h > innerHeight - 8 && at.top - h - 5 > 8 ? at.top - h - 5 : below}px`,
          });
        }
        rows[sel]?.scrollIntoView?.({ block: "nearest" });
      };
      return {
        onStart: (p) => {
          menu = el("div", "floating popv suggest");
          options.editor.on("blur", hide);
          [items, pick, sel] = [p.items, p.command, 0];
          draw(p.clientRect?.());
        },
        onUpdate: (p) => {
          [items, pick, sel] = [p.items, p.command, 0];
          draw(p.clientRect?.());
        },
        onKeyDown: ({ event }) => {
          if (event.isComposing || event.keyCode === 229) return false; // IME candidate keys are not menu keys
          if (event.key === "Escape" && menu?.isConnected) {
            menu.remove();
            return true;
          }
          if (!items.length || !menu?.isConnected) return false;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            sel = (sel + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
            draw(null);
            return true;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            pick(items[sel]!);
            return true;
          }
          return false;
        },
        onExit: () => {
          options.editor.off("blur", hide);
          menu?.remove();
          menu = null;
        },
      };
    },
  });
}

const Suggestions = Extension.create<UiOptions>({
  name: "suggestions",
  addOptions: () => ({ ui: HEADLESS }),
  addProseMirrorPlugins() {
    const { ui } = this.options;
    return [
      suggestMenu<SlashItem>({
        editor: this.editor,
        char: "/",
        // Japanese is written without spaces: a slash after punctuation opens the menu too, `1/2` and `mg/mL` do not
        allowedPrefixes: [" ", "　", "。", "、", "）"],
        items: ({ query }) => {
          const q = query.toLowerCase();
          return SLASH_ITEMS.filter((i) => `${i.title.join(" ")} ${i.find}`.toLowerCase().includes(q));
        },
        command: ({ editor, range, props }) => props.run(editor, range, ui),
        row: (i) => ({ icon: i.icon, label: tr(...i.title), aside: i.keys }),
      }),
      suggestMenu<Mention>({
        editor: this.editor,
        char: "@",
        allowedPrefixes: null,
        items: ({ query }) => ui.mentions(query),
        command: ({ editor, range, props }) =>
          editor
            .chain()
            .focus()
            .insertContentAt(range, [
              { type: "text", text: props.title, marks: [{ type: "link", attrs: { href: props.href } }] },
              { type: "text", text: " " },
            ])
            .run(),
        row: (m) => ({ icon: m.icon, label: m.title, aside: m.aside }),
      }),
    ];
  },
});

/** GFM tables have no colspan/rowspan: expand merged pasted HTML cells into a rectangular 1×1 grid so no column is dropped on save. */
function unmergeHtmlTables(html: string): string {
  if (!/<table[\s>]/i.test(html) || !/\b(col|row)span\s*=/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const table of [...doc.querySelectorAll("table")].reverse()) {
    const trs = [...table.rows];
    if (!trs.length) continue;
    const grid: HTMLElement[][] = trs.map(() => []);
    for (let r = 0; r < trs.length; r++) {
      let c = 0;
      for (const cell of trs[r]!.cells) {
        while (grid[r]![c]) c++;
        const cs = Math.max(1, Number.parseInt(cell.getAttribute("colspan") ?? "1", 10) || 1);
        const rs = Math.min(trs.length - r, Math.max(1, Number.parseInt(cell.getAttribute("rowspan") ?? "1", 10) || 1));
        cell.removeAttribute("colspan");
        cell.removeAttribute("rowspan");
        for (let dr = 0; dr < rs; dr++) {
          for (let dc = 0; dc < cs; dc++) {
            grid[r + dr]![c + dc] =
              dr === 0 && dc === 0 ? cell : doc.createElement(r + dr === 0 && cell.tagName === "TH" ? "th" : "td");
          }
        }
        c += cs;
      }
    }
    const width = Math.max(0, ...grid.map((row) => row.length));
    for (let r = 0; r < trs.length; r++) {
      const row = grid[r]!;
      const tag = r === 0 && row.some((e) => e?.tagName === "TH") ? "th" : "td";
      for (let c = 0; c < width; c++) row[c] ??= doc.createElement(tag);
      trs[r]!.replaceChildren(...row.slice(0, width));
    }
  }
  return doc.body.innerHTML;
}

const GfmTableHeader = TableHeader.extend({
  content: "paragraph+",
  addAttributes() {
    return {
      ...this.parent?.(),
      colspan: { default: 1, parseHTML: () => 1 },
      rowspan: { default: 1, parseHTML: () => 1 },
    };
  },
});

const GfmTableCell = TableCell.extend({
  content: "paragraph+",
  addAttributes() {
    return {
      ...this.parent?.(),
      colspan: { default: 1, parseHTML: () => 1 },
      rowspan: { default: 1, parseHTML: () => 1 },
    };
  },
});

const TablePaste = Extension.create({
  name: "gfmTablePaste",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("gfmTablePaste"),
        props: { transformPastedHTML: unmergeHtmlTables },
      }),
    ];
  },
});

export function extensions(hooks: Partial<EditorUi> = {}): AnyExtension[] {
  const ui: EditorUi = { ...HEADLESS, ...hooks };
  return [
    StarterKit.configure({
      underline: false,
      trailingNode: false,
      link: { openOnClick: false, autolink: false, linkOnPaste: false, protocols: ["research"] },
    }),
    Subscript,
    Superscript,
    Table.configure({ resizable: false, renderWrapper: true }),
    TableRow,
    GfmTableHeader,
    GfmTableCell,
    TablePaste,
    MathInline.configure({ ui }),
    MathBlock.configure({ ui }),
    Figure.configure({ ui }),
    RawBlock,
    Attrs,
    EmptyLine,
    Bookmarks.configure({ ui }),
    Suggestions.configure({ ui }),
  ];
}
