import type { Editor } from "@tiptap/react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { UiSelection } from "@elabox/protocol";
import { serialize, type Loaded } from "./convert.ts";

const MAX_SEL_TEXT = 8 * 1024;
const MAX_SEL_BLOCK = 16 * 1024;
const SEL_DEBOUNCE_MS = 80;

const UTF8 = new TextEncoder();

function truncateUtf8(s: string, maxBytes: number): { value: string; truncated: boolean } {
  const { read } = UTF8.encodeInto(s, new Uint8Array(maxBytes));
  return read === s.length ? { value: s, truncated: false } : { value: s.slice(0, read), truncated: true };
}

function readSelection(
  editor: Editor,
  mode: "rich" | "raw",
  rawEl: HTMLTextAreaElement | null,
  loaded: Loaded | null,
): UiSelection | null {
  if (mode === "raw") {
    if (!rawEl) return null;
    const from = Math.min(rawEl.selectionStart ?? 0, rawEl.selectionEnd ?? 0);
    const to = Math.max(rawEl.selectionStart ?? 0, rawEl.selectionEnd ?? 0);
    if (from === to) return null;
    const full = rawEl.value;
    const t = truncateUtf8(full.slice(from, to), MAX_SEL_TEXT);
    const fromLine = full.slice(0, from).split("\n").length;
    const toLine = full.slice(0, Math.max(from, to - 1)).split("\n").length;
    return { text: t.value, truncated: t.truncated, fromLine, toLine };
  }
  if (editor.isDestroyed) return null;
  const { from, to, empty } = editor.state.selection;
  if (empty) return null;
  const t = truncateUtf8(editor.state.doc.textBetween(from, to, "\n\n"), MAX_SEL_TEXT);
  const overlapping: PMNode[] = [];
  editor.state.doc.forEach((child, offset) => {
    const start = offset;
    const end = offset + child.nodeSize;
    if (end > from && start < to) overlapping.push(child);
  });
  let blockMarkdown: string | undefined;
  let blockTruncated: boolean | undefined;
  if (overlapping.length > 0 && loaded) {
    const subDoc = editor.schema.node("doc", null, overlapping);
    const md = serialize(loaded, subDoc).replace(/^\n+|\n+$/g, "");
    const b = truncateUtf8(md, MAX_SEL_BLOCK);
    blockMarkdown = b.value;
    blockTruncated = b.truncated;
  }
  return {
    text: t.value,
    truncated: t.truncated,
    ...(blockMarkdown !== undefined && { blockMarkdown, blockTruncated }),
  };
}

/** Reports the current rich or raw selection after a short pause, and clears it on unmount. */
export function useSelectionReport({
  editor,
  mode,
  active,
  rawEl,
  loaded,
  onSelection,
}: {
  editor: Editor;
  mode: "rich" | "raw";
  active: boolean;
  rawEl: RefObject<HTMLTextAreaElement | null>;
  loaded: () => Loaded | null;
  onSelection: (sel: UiSelection | null) => void;
}): () => void {
  const latest = useRef({ mode, active, loaded, onSelection });
  latest.current = { mode, active, loaded, onSelection };
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const schedule = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const { mode: curMode, active: curActive, loaded: getLoaded, onSelection: report } = latest.current;
      report(curActive ? readSelection(editor, curMode, rawEl.current, getLoaded()) : null);
    }, SEL_DEBOUNCE_MS);
  }, [editor, rawEl]);

  useEffect(() => {
    editor.on("selectionUpdate", schedule);
    editor.on("update", schedule);
    const onDocSel = () => {
      if (latest.current.mode === "raw") schedule();
    };
    document.addEventListener("selectionchange", onDocSel);
    return () => {
      clearTimeout(timer.current);
      editor.off("selectionUpdate", schedule);
      editor.off("update", schedule);
      document.removeEventListener("selectionchange", onDocSel);
      latest.current.onSelection(null);
    };
  }, [editor, schedule]);

  useEffect(() => {
    schedule();
  }, [mode, active, schedule]);

  return schedule;
}
