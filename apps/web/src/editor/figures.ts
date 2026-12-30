import type { Editor, JSONContent } from "@tiptap/react";
import { closeHistory } from "@tiptap/pm/history";
import type { Transaction } from "@tiptap/pm/state";
import { resolveRef } from "@elabox/notemd";
import { IMAGE_RE, baseName, dirName, relRef } from "../files.ts";
import { tr } from "../i18n.ts";
import type { FileTarget } from "../library.ts";
import { escapeHtml } from "../preview.ts";
import { toast } from "../ui.tsx";
import type { FigureRequest } from "./extensions.ts";

/** Clipboard images arrive as `image.png`; give them a name that says when they were pasted. */
export function pastedName(f: File): File {
  if (!/^image\.\w+$/.test(f.name)) return f;
  const t = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  return new File([f], `pasted-${t.slice(0, 8)}-${t.slice(8)}${f.name.slice(f.name.lastIndexOf("."))}`, {
    type: f.type,
  });
}

/** Make `change` one step of the undo history, whatever is typed right before and after it. */
export function alone(editor: Editor, change: () => void) {
  editor.view.dispatch(closeHistory(editor.state.tr));
  change();
  editor.view.dispatch(closeHistory(editor.state.tr));
}

/** Insert block nodes at a block boundary: in place of an empty paragraph, else after the block at `pos`. */
export function insertBlocks(editor: Editor, nodes: JSONContent[], pos = editor.state.selection.from) {
  const $p = editor.state.doc.resolve(Math.min(pos, editor.state.doc.content.size));
  if ($p.depth === 0) return editor.chain().focus().insertContentAt($p.pos, nodes).run();
  const top = $p.node(1);
  const blank = top.type.name === "paragraph" && top.childCount === 0;
  return editor
    .chain()
    .focus()
    .insertContentAt(blank ? { from: $p.before(1), to: $p.after(1) } : $p.after(1), nodes)
    .run();
}

/** Follow a document position across concurrent ProseMirror transactions until `stop()` is called. */
export function trackPosition(editor: Editor, pos: number) {
  let at = pos;
  let deleted = false;
  const follow = ({ transaction }: { transaction: Transaction }) => {
    const m = transaction.mapping.mapResult(at, 1);
    if (m.deleted) deleted = true;
    at = m.pos;
  };
  editor.on("transaction", follow);
  return {
    get pos() {
      return at;
    },
    get deleted() {
      return deleted;
    },
    stop() {
      editor.off("transaction", follow);
    },
  };
}

/** Insert workspace file links or figure blocks into the rich editor at `pos`. */
export function insertRichPaths(editor: Editor, noteDir: string, paths: string[], pos?: number) {
  const link = (p: string): JSONContent => ({
    type: "text",
    text: baseName(p),
    marks: [{ type: "link", attrs: { href: relRef(noteDir, p) } }],
  });
  const at = Math.min(pos ?? editor.state.selection.from, editor.state.doc.content.size);
  const parent = editor.state.doc.resolve(at).parent;
  if (paths.every((p) => !IMAGE_RE.test(p)) && parent.isTextblock && !parent.type.spec.code) {
    editor
      .chain()
      .focus()
      .insertContentAt(
        at,
        paths.flatMap((p, i) => (i ? [{ type: "text", text: " " }, link(p)] : [link(p)])),
      )
      .run();
    return;
  }
  insertBlocks(
    editor,
    paths.map((p) =>
      IMAGE_RE.test(p)
        ? { type: "figure", attrs: { src: relRef(noteDir, p), width: null, caption: "" } }
        : { type: "paragraph", content: [link(p)] },
    ),
    at,
  );
}

/** Position after the last figure from `file`'s folder, or at the end of the document. */
export function freshFigurePos(editor: Editor, noteDir: string, file: string): number {
  let at = editor.state.doc.content.size;
  editor.state.doc.forEach((n, offset) => {
    if (n.type.name === "figure" && dirName(resolveRef(noteDir, String(n.attrs.src))) === dirName(file))
      at = offset + n.nodeSize;
  });
  return at;
}

/** Figure node pointing to `png` with a caption linking back to `target`. */
export function figureNode(noteDir: string, png: string, { file, name }: FileTarget): JSONContent {
  const from = "path" in file ? relRef(noteDir, file.path) : "id" in file ? `${file.entityType}/${file.id}` : "";
  const caption = `<a href="${escapeHtml(from)}">${escapeHtml(name)}</a>`;
  return { type: "figure", attrs: { src: relRef(noteDir, png), width: null, caption } };
}

/** Show another image in a figure, with its caption and width. The text may change until the image is there. */
export async function replaceFigureImage(
  editor: Editor,
  noteDir: string,
  { pos, src }: Pick<FigureRequest, "pos" | "src">,
  image: Promise<string | null>,
  canApply: () => boolean,
) {
  const tracked = trackPosition(editor, pos);
  try {
    const path = await image;
    if (path === null || editor.isDestroyed) return;
    const figure =
      !tracked.deleted && tracked.pos >= 0 && tracked.pos < editor.state.doc.content.size
        ? editor.state.doc.nodeAt(tracked.pos)
        : null;
    if (!canApply() || figure?.type.name !== "figure" || figure.attrs.src !== src)
      return toast(tr("図が変わっていたため、置き換えませんでした", "The figure has changed, so it was not replaced"));
    alone(editor, () =>
      editor.view.dispatch(editor.state.tr.setNodeAttribute(tracked.pos, "src", relRef(noteDir, path))),
    );
  } catch (e) {
    toast((e as Error).message);
  } finally {
    tracked.stop();
  }
}
