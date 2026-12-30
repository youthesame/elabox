import type { Editor } from "@tiptap/react";
import { closeHistory } from "@tiptap/pm/history";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { TableMap, addColumn, addRow, removeColumn, removeRow, type TableRect } from "@tiptap/pm/tables";
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Floating, Icon, MenuItem } from "../ui.tsx";
import { tr } from "../i18n.ts";

export type Axis = "row" | "col";
/** A drag this far adds one more; taking away follows the sizes of what is taken. */
const STEP: Record<Axis, number> = { row: 28, col: 56 };
/** A press that moves less than this is a click. */
const CLICK_PX = 4;

/** The whole table at `pos` of the document, as prosemirror-tables wants it. */
const tableAt = (doc: PMNode, pos: number): TableRect | null => {
  if (pos < 0 || pos >= doc.content.size) return null;
  const table = doc.nodeAt(pos);
  if (table?.type.spec.tableRole !== "table") return null;
  const map = TableMap.get(table);
  return { table, map, tableStart: pos + 1, left: 0, top: 0, right: map.width, bottom: map.height };
};
/** By its structure: a formula or a figure has no `textContent`. */
const isBlank = (cell: PMNode) =>
  cell.childCount === 1 && cell.firstChild!.type.name === "paragraph" && cell.firstChild!.content.size === 0;

/** How many rows or columns at the end are blank and may go: the header row, one more row and one column stay. */
export function removable({ table, map, ...all }: TableRect, axis: Axis): number {
  const [end, keep] = axis === "row" ? [all.bottom, 2] : [all.right, 1];
  const blank = (i: number) =>
    map
      .cellsInRect(axis === "row" ? { ...all, top: i, bottom: i + 1 } : { ...all, left: i, right: i + 1 })
      .every((pos) => isBlank(table.nodeAt(pos)!));
  let n = 0;
  while (end - n > keep && blank(end - n - 1)) n++;
  return n;
}

/** One change of the table at `pos` is one step of undo. */
const edit = (editor: Editor, pos: number, change: (tr: Transaction, t: TableRect) => void) => {
  const tr = closeHistory(editor.state.tr);
  const t = tableAt(tr.doc, pos);
  if (t) change(tr, t);
  if (tr.docChanged) editor.view.dispatch(tr);
};
/** `n` blank rows or columns more at the end, or that many fewer, as far as they are blank. */
const resize = (editor: Editor, pos: number, axis: Axis, n: number) =>
  edit(editor, pos, (tr, t) => {
    // the library maps the places of the table before the change itself, but takes one row or column away at a time
    for (let i = 0; i < n; i++)
      if (axis === "row") addRow(tr, t, t.bottom);
      else addColumn(tr, t, t.right);
    for (let i = Math.min(-n, removable(t, axis)); i > 0; i--) {
      const now = tableAt(tr.doc, pos)!;
      if (axis === "row") removeRow(tr, now, now.bottom - 1);
      else removeColumn(tr, now, now.right - 1);
    }
  });

/** What a drag by `px` means; `sizes` are those of what may be taken away, the last one first. */
export function dragged(px: number, step: number, sizes: number[]): number {
  if (px >= 0) return Math.round(px / step);
  let [n, left] = [0, -px];
  while (n < sizes.length && left > sizes[n]! / 2) left -= sizes[n++]!;
  return n && -n;
}

/** Where things are, relative to the surface the handles lie on. */
interface Box {
  pos: number;
  left: number;
  top: number;
  width: number;
  height: number;
  /** The row and the column with a menu. */
  row: { index: number; at: number; size: number };
  col: { index: number; at: number; size: number };
}
interface Drag {
  axis: Axis;
  fromX: number;
  fromY: number;
  sizes: number[];
  /** `null` until it is more than a click. */
  n: number | null;
}

const cellOf = (at: Node | null) =>
  (at instanceof Element ? at : at?.parentElement)?.closest<HTMLElement>(".ProseMirror :is(td, th)") ?? null;

/** Bars at the ends of a table add or take away by click and drag; the row and column under the pointer have menus. */
export function TableHandles({ editor }: { editor: Editor }) {
  const ref = useRef<HTMLDivElement>(null);
  /** The cell under the pointer, and the one the handles stand at. */
  const hovered = useRef<HTMLElement | null>(null);
  const active = useRef<HTMLElement | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [menu, setMenu] = useState<Axis | null>(null);
  const grips = { row: useRef<HTMLButtonElement>(null), col: useRef<HTMLButtonElement>(null) };
  const held = useRef(false);
  held.current = drag !== null || menu !== null;
  /** The click that ends a drag is not a click. */
  const moved = useRef(false);
  const closeMenu = useCallback(() => setMenu(null), []);

  useEffect(() => {
    const surface = ref.current!.parentElement!;
    let frame: number | null = null;
    let sized: Element | null = null;
    const measure = () => {
      frame = null;
      if (editor.isDestroyed) return;
      const { view, state } = editor;
      const using = held.current || ref.current!.contains(document.activeElement);
      const cell =
        [
          using ? active.current : null,
          hovered.current,
          // taken away under the pointer: what is now last stands in for it
          hovered.current && sized?.querySelector<HTMLElement>("tr:last-child > :last-child"),
        ].find((c) => c?.isConnected) ?? (view.hasFocus() ? cellOf(view.domAtPos(state.selection.from).node) : null);
      active.current = cell;
      const dom = cell?.closest("table");
      if (dom !== sized) {
        if (sized) sizes?.unobserve(sized);
        if (dom) sizes?.observe(dom);
        sized = dom ?? null;
      }
      if (!cell || !dom) {
        setMenu(null);
        setDrag(null);
        return setBox(null);
      }
      const $at = state.doc.resolve(view.posAtDOM(cell, 0));
      let depth = $at.depth;
      while ($at.node(depth).type.spec.tableRole !== "table") depth--;
      const pos = $at.before(depth);
      const at = TableMap.get($at.node(depth)).findCell($at.before(depth + 2) - pos - 1);
      const [o, t, c] = [surface, dom, cell].map((e) => e.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
      const seen = dom.parentElement!.getBoundingClientRect(); // a wide table scrolls inside its wrapper
      const next: Box = {
        pos,
        left: Math.max(t.left, seen.left) - o.left,
        top: t.top - o.top,
        width: Math.min(t.right, seen.right) - Math.max(t.left, seen.left),
        height: t.height,
        row: { index: at.top, at: c.top - o.top, size: c.height },
        col: { index: at.left, at: c.left - o.left, size: c.width },
      };
      setBox((b) => (JSON.stringify(b) === JSON.stringify(next) ? b : next));
    };
    /** Everything is measured once per frame, whatever happened in it. */
    const update = () => {
      frame ??= requestAnimationFrame(measure);
    };
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    sizes?.observe(surface);
    const over = (e: MouseEvent) => {
      const at = e.target as Element;
      if (held.current || ref.current?.contains(at)) return;
      const cell = surface.contains(at) ? cellOf(at) : null;
      if (cell === hovered.current) return;
      hovered.current = cell;
      update();
    };
    const events = ["transaction", "focus", "blur"] as const;
    for (const e of events) editor.on(e, update);
    document.addEventListener("mouseover", over);
    surface.addEventListener("scroll", update, true);
    update();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      sizes?.disconnect();
      for (const e of events) editor.off(e, update);
      document.removeEventListener("mouseover", over);
      surface.removeEventListener("scroll", update, true);
    };
  }, [editor]);

  const at = box && tableAt(editor.state.doc, box.pos);
  const colLeft = box ? Math.max(box.left, box.col.at) : 0;
  const colWidth = box ? Math.min(box.left + box.width, box.col.at + box.col.size) - colLeft : 0;
  useEffect(() => {
    if (menu === "col" && colWidth <= 0) setMenu(null);
  }, [menu, colWidth]);
  if (!box || !at) return <div ref={ref} className="table-handles" />;

  const start = (axis: Axis, e: ReactPointerEvent<HTMLElement>) => {
    moved.current = false;
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const table = (editor.view.nodeDOM(box.pos) as HTMLElement).querySelector("tbody")!;
    const [of, size] =
      axis === "row"
        ? [table.children, (c: Element) => c.getBoundingClientRect().height]
        : [table.lastElementChild!.children, (c: Element) => c.getBoundingClientRect().width];
    const n = removable(at, axis);
    const sizes = n ? [...of].slice(-n).map(size).toReversed() : [];
    setDrag({ axis, fromX: e.clientX, fromY: e.clientY, sizes, n: null });
  };
  const move = (e: ReactPointerEvent) => {
    if (!drag) return;
    const dx = e.clientX - drag.fromX;
    const dy = e.clientY - drag.fromY;
    if (drag.n === null && Math.hypot(dx, dy) < CLICK_PX) return;
    moved.current = true;
    const px = drag.axis === "row" ? dy : dx;
    setDrag({ ...drag, n: dragged(px, STEP[drag.axis], drag.sizes) });
  };
  const drop = () => {
    setDrag(null);
    if (drag?.n) resize(editor, box.pos, drag.axis, drag.n);
  };
  const bar = (axis: Axis, label: string) => (
    <button
      type="button"
      className={`table-bar ${axis}${drag?.axis === axis ? " on" : ""}`}
      style={
        axis === "row"
          ? { left: box.left, top: box.top + box.height, width: box.width }
          : { left: box.left + box.width, top: box.top, height: box.height }
      }
      title={tr(`${label}。ドラッグで増減`, `${label}. Drag to add or remove`)}
      aria-label={label}
      onMouseDown={(e) => e.preventDefault()} // the text keeps the keyboard
      onPointerDown={(e) => start(axis, e)}
      onPointerMove={move}
      onPointerUp={drop}
      onPointerCancel={() => setDrag(null)}
      onLostPointerCapture={() => setDrag(null)}
      onClick={() => {
        if (!moved.current) resize(editor, box.pos, axis, 1);
        moved.current = false;
      }}
    >
      <Icon name="plus" />
    </button>
  );

  const ghost = () => {
    if (drag?.n == null) return null;
    const { axis, n, sizes } = drag;
    const long = n > 0 ? n * STEP[axis] : sizes.slice(0, -n).reduce((a, b) => a + b, 0);
    const [end, across] = axis === "row" ? [box.top + box.height, box.width] : [box.left + box.width, box.height];
    const from = n < 0 ? end - long : end;
    return (
      <div
        className={`table-ghost${n < 0 ? " less" : ""}`}
        style={
          axis === "row"
            ? { left: box.left, top: from, width: across, height: long }
            : { left: from, top: box.top, width: long, height: across }
        }
      >
        <b className="num">{n > 0 ? `+${n}` : n < 0 ? `−${-n}` : "0"}</b>
      </div>
    );
  };

  const item = (label: string, change: (tr: Transaction, t: TableRect) => void, disabled = false) => (
    <MenuItem
      disabled={disabled}
      onClick={() => {
        closeMenu();
        edit(editor, box.pos, change);
        editor.view.focus();
      }}
    >
      {label}
    </MenuItem>
  );
  const { row, col } = box;
  const grip = (axis: Axis, label: string) => {
    if (axis === "col" && colWidth <= 0) return null;
    return (
      <button
        ref={grips[axis]}
        type="button"
        className={`table-grip ${axis}`}
        style={
          axis === "row"
            ? { left: box.left, top: row.at, height: row.size }
            : { left: colLeft, top: box.top, width: colWidth }
        }
        title={label}
        aria-label={label}
        aria-haspopup="true"
        aria-expanded={menu === axis}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setMenu(menu === axis ? null : axis)}
      >
        <Icon name="more" />
      </button>
    );
  };
  const menuAnchor = menu ? (grips[menu].current?.getBoundingClientRect() ?? null) : null;
  return (
    <div ref={ref} className="table-handles">
      {grip("row", tr("行の操作", "Row actions"))}
      {grip("col", tr("列の操作", "Column actions"))}
      {bar("row", tr("行を追加", "Add row"))}
      {bar("col", tr("列を追加", "Add column"))}
      {ghost()}
      {menu && menuAnchor && (
        <Floating anchor={menuAnchor} triggerRef={grips[menu]} className="popv" onClose={closeMenu}>
          {menu === "row" ? (
            <>
              {row.index > 0 && item(tr("上に行を挿入", "Insert row above"), (tr, t) => addRow(tr, t, row.index))}
              {item(tr("下に行を挿入", "Insert row below"), (tr, t) => addRow(tr, t, row.index + 1))}
              {row.index > 0 &&
                item(tr("この行を削除", "Delete this row"), (tr, t) => removeRow(tr, t, row.index), at.bottom <= 2)}
            </>
          ) : (
            <>
              {item(tr("左に列を挿入", "Insert column left"), (tr, t) => addColumn(tr, t, col.index))}
              {item(tr("右に列を挿入", "Insert column right"), (tr, t) => addColumn(tr, t, col.index + 1))}
              {item(
                tr("この列を削除", "Delete this column"),
                (tr, t) => removeColumn(tr, t, col.index),
                at.right === 1,
              )}
            </>
          )}
          <hr />
          {item(tr("表を削除", "Delete table"), (tr, { table }) => {
            // a text is never without a block
            const left = tr.doc.childCount === 1 ? [editor.schema.nodes.paragraph!.create()] : [];
            tr.replaceWith(box.pos, box.pos + table.nodeSize, left);
          })}
        </Floating>
      )}
    </div>
  );
}
