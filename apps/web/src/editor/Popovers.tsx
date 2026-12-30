/**
 * The editor's floating UI: the selection bubble (the only place formatting buttons live — it exists
 * only while text is selected) and the link / math / figure editors that replace browser prompts.
 */
import type { Editor } from "@tiptap/react";
import { TextSelection } from "@tiptap/pm/state";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyText } from "../compat.ts";
import { baseName, dirName } from "../files.ts";
import { openPreview } from "../Previews.tsx";
import { Floating, Icon, MenuItem, Segmented, isEnter, shortcut, toast, useAccess, type Anchor } from "../ui.tsx";
import { copyPath } from "../Sections.tsx";
import { renderTex, type FigureRequest, type MathRequest } from "./extensions.ts";
import { tr } from "../i18n.ts";

/** Viewport box of the current selection. */
export function selectionAnchor(editor: Editor): Anchor {
  const { from, to } = editor.state.selection;
  const a = editor.view.coordsAtPos(from),
    b = editor.view.coordsAtPos(to);
  return {
    left: Math.min(a.left, b.left),
    right: Math.max(a.right, b.right),
    top: Math.min(a.top, b.top),
    bottom: Math.max(a.bottom, b.bottom),
  };
}

/** Where a menu of the focused editor stands: `at` is asked again whenever that may have changed. */
function useAnchor(editor: Editor, at: (editor: Editor) => Anchor | null): Anchor | null {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  useEffect(() => {
    let pressed = false;
    const update = () => {
      if (editor.isDestroyed) return;
      setAnchor(!pressed && editor.view.hasFocus() ? at(editor) : null);
    };
    const down = () => {
      pressed = true;
      update();
    };
    const up = () => {
      if (pressed) {
        pressed = false;
        update();
      }
    };
    const dom = editor.view.dom;
    editor.on("transaction", update);
    editor.on("focus", update);
    editor.on("blur", update);
    dom.addEventListener("mousedown", down);
    document.addEventListener("mouseup", up);
    document.addEventListener("scroll", update, true);
    return () => {
      editor.off("transaction", update);
      editor.off("focus", update);
      editor.off("blur", update);
      dom.removeEventListener("mousedown", down);
      document.removeEventListener("mouseup", up);
      document.removeEventListener("scroll", update, true);
    };
  }, [editor, at]);
  return anchor;
}

/** A button of a menu over the text, which keeps the keyboard. */
const btn = (label: ReactNode, title: string, run: () => void, on = false) => (
  <button
    type="button"
    title={title}
    aria-label={title}
    className={on ? "on" : ""}
    onMouseDown={(e) => e.preventDefault()}
    onClick={run}
  >
    {label}
  </button>
);

const textAnchor = (editor: Editor) => {
  const { selection, doc } = editor.state;
  const show =
    selection instanceof TextSelection &&
    !selection.empty &&
    !selection.$from.parent.type.spec.code &&
    doc.textBetween(selection.from, selection.to, " ").trim() !== "";
  return show ? selectionAnchor(editor) : null;
};

export function BubbleMenu({ editor, onLink, onMath }: { editor: Editor; onLink: () => void; onMath: () => void }) {
  const anchor = useAnchor(editor, textAnchor);
  if (!anchor) return null;
  const c = () => editor.chain().focus();
  return (
    <Floating anchor={anchor} above center className="bubble">
      {btn(
        <b>B</b>,
        tr(`太字 (${shortcut("B")})`, `Bold (${shortcut("B")})`),
        () => c().toggleBold().run(),
        editor.isActive("bold"),
      )}
      {btn(
        <i>i</i>,
        tr(`斜体 (${shortcut("I")})`, `Italic (${shortcut("I")})`),
        () => c().toggleItalic().run(),
        editor.isActive("italic"),
      )}
      {btn(
        <s>S</s>,
        tr(`取り消し線 (${shortcut("Shift+S")})`, `Strikethrough (${shortcut("Shift+S")})`),
        () => c().toggleStrike().run(),
        editor.isActive("strike"),
      )}
      {btn(
        <Icon name="code" />,
        tr(`コード (${shortcut("E")})`, `Code (${shortcut("E")})`),
        () => c().toggleCode().run(),
        editor.isActive("code"),
      )}
      <span className="sep" />
      {btn(
        <span>
          x<sub>2</sub>
        </span>,
        tr(`下付き (${shortcut(",")})`, `Subscript (${shortcut(",")})`),
        () => c().toggleSubscript().run(),
        editor.isActive("subscript"),
      )}
      {btn(
        <span>
          x<sup>2</sup>
        </span>,
        tr(`上付き (${shortcut(".")})`, `Superscript (${shortcut(".")})`),
        () => c().toggleSuperscript().run(),
        editor.isActive("superscript"),
      )}
      <span className="sep" />
      {btn(
        <Icon name="link" />,
        tr(`リンク (${shortcut("K")})`, `Link (${shortcut("K")})`),
        onLink,
        editor.isActive("link"),
      )}
      {btn(<Icon name="sigma" />, tr("選択範囲を数式にする", "Turn the selection into math"), onMath)}
    </Floating>
  );
}

export function LinkPopover({
  anchor,
  href,
  onApply,
  onClose,
}: {
  anchor: Anchor;
  href: string;
  onApply: (href: string) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(href);
  return (
    <Floating anchor={anchor} className="popv link-popover" onClose={onClose}>
      <Icon name="link" />
      <input
        autoFocus
        value={value}
        placeholder={tr("URL を貼り付け", "Paste a URL")}
        aria-label={tr("リンク先", "Link address")}
        spellCheck={false}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (isEnter(e)) {
            e.preventDefault();
            onApply(value.trim());
          }
        }}
      />
      {href && (
        <button type="button" className="tb" onClick={() => onApply("")}>
          {tr("外す", "Remove")}
        </button>
      )}
      <button type="button" className="ink" onClick={() => onApply(value.trim())}>
        {tr("適用", "Apply")}
      </button>
    </Floating>
  );
}

/** TeX source with a live KaTeX preview. Enter applies; Shift+Enter breaks a line in display math. */
export function MathPopover({
  anchor,
  req,
  onApply,
  onClose,
}: {
  anchor: Anchor;
  req: MathRequest;
  onApply: (tex: string) => void;
  onClose: () => void;
}) {
  const [tex, setTex] = useState(req.tex);
  const preview = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tex.trim()) renderTex(preview.current!, tex, req.block);
    else preview.current!.replaceChildren();
  }, [tex, req.block]);
  return (
    <Floating anchor={anchor} className="popv math-popover" onClose={onClose}>
      <div ref={preview} className="math-preview" data-empty={req.block ? "E = mc^2" : "x^2"} />
      <textarea
        autoFocus
        rows={req.block ? 3 : 1}
        value={tex}
        spellCheck={false}
        placeholder={req.block ? "\\int_0^1 x\\,dx" : "E_{\\text{onset}}"}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setTex(e.target.value)}
        onKeyDown={(e) => {
          if (isEnter(e) && !(e.shiftKey && req.block)) {
            e.preventDefault();
            onApply(tex.trim());
          }
        }}
      />
      <footer>
        <span className="m">TeX</span>
        <span className="sp" />
        {req.pos !== null && (
          <button type="button" className="tb" onClick={() => onApply("")}>
            {tr("削除", "Delete")}
          </button>
        )}
        <button type="button" className="ink" onClick={() => onApply(tex.trim())}>
          {tr("完了", "Done")}
        </button>
      </footer>
    </Floating>
  );
}

const WIDTHS = ["", "40%", "60%", "80%", "100%"];

/** One figure: where its file is, how wide it is drawn, and its caption. */
export function FigurePopover({
  anchor,
  req,
  path,
  onChange,
  onReplace,
  onRemove,
  onClose,
}: {
  anchor: Anchor;
  req: FigureRequest;
  /** Workspace path of the image file. */
  path: string;
  onChange: (attrs: { width: string | null; caption: string }) => void;
  onReplace: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const host = useAccess() === "host";
  const [width, setWidth] = useState(req.width ?? "");
  const [caption, setCaption] = useState(req.caption);
  const set = (w: string, c: string) => {
    setWidth(w);
    setCaption(c);
    onChange({ width: w || null, caption: c });
  };
  return (
    <Floating anchor={anchor} className="popv figure-popover" onClose={onClose}>
      <div className="pad">
        <b className="el">{baseName(path)}</b>
        <p className="m">{dirName(path) || tr("ノートのフォルダ", "Notes folder")}</p>
        <input
          className="in"
          value={caption}
          placeholder={tr("図の説明", "Caption")}
          aria-label={tr("図の説明", "Caption")}
          onChange={(e) => set(width, e.target.value)}
          onKeyDown={(e) => isEnter(e) && onClose()}
        />
        <Segmented
          value={width}
          options={[
            ...WIDTHS.map((w) => ({ value: w, label: w || tr("自動", "Auto") })),
            ...(WIDTHS.includes(width) ? [] : [{ value: width, label: width }]),
          ]}
          onChange={(w) => set(w, caption)}
        />
      </div>
      <hr />
      <MenuItem
        icon="expand"
        onClick={() => {
          onClose();
          openPreview(path);
        }}
      >
        {tr("拡大表示", "Enlarge")}
      </MenuItem>
      <MenuItem icon="image" onClick={onReplace}>
        {tr("画像を置換", "Replace image")}
      </MenuItem>
      <MenuItem
        icon="copy"
        onClick={() => {
          onClose();
          if (host) void copyPath(path);
          else
            void copyText(path).then((ok) =>
              toast(ok ? tr("パスをコピーしました", "Path copied") : tr("コピーできませんでした", "Could not copy")),
            );
        }}
      >
        {tr("パスをコピー", "Copy path")}
      </MenuItem>
      <MenuItem icon="x" onClick={onRemove}>
        {tr("本文から外す", "Remove from the text")}
      </MenuItem>
    </Floating>
  );
}
