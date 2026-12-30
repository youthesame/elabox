/**
 * Publish Review state for the open note. Whether a review may still be approved is never stored: it is
 * derived from the live editor state on every render, so the first keystroke after a review disables
 * Approve at once and no late `publish.review` answer can bring a stale review back.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { NoteMeta, PublishReview } from "@elabox/protocol";
import type { FileTarget, RemoteRef } from "./library.ts";
import { onServerEvent, rpc } from "./rpc.ts";
import type { SaveStatus } from "./saveQueue.ts";

/** What the rest of the app knows about the open note's editor. */
export interface EditorState {
  sha256: string;
  dirty: boolean;
  status: SaveStatus;
  mode: "rich" | "raw";
}

/** What the rest of the app may ask of the open note. */
export interface EditorApi {
  /** Save now; `true` only when the disk holds exactly what the editor shows. */
  flush: () => Promise<boolean>;
  /** Reference workspace files where they are: in the text at the cursor, or under `attachments:`. */
  place: (paths: string[], how: "body" | "attach") => void;
  /** Keep `image` among the files of the note and show it as a figure at the cursor, its caption naming where it is from. */
  insertFigure: (image: File, source: FileTarget) => Promise<void>;
  /** Link to an entry at the cursor. */
  cite: (ref: RemoteRef, title: string) => void;
  /** The entries the note links to. */
  links: () => RemoteRef[];
  patchMeta: (patch: NoteMeta) => void;
  /** Take over the entry's current version, and offer to put the previous text back. */
  pull: () => Promise<void>;
  /** Put the body of an earlier version back, as an edit that can be undone. */
  restoreBody: (body: string) => Promise<void>;
  /** Give the keyboard back to the note without moving its scroll position. */
  focus: () => void;
}

/** A review describes the note only while it is the open note, nothing is unsaved, and the file still has the reviewed bytes. */
export const reviewFresh = (
  r: { path: string; sourceSha256: string },
  path: string | null,
  ed: { dirty: boolean; sha256: string } | null,
) => r.path === path && ed !== null && !ed.dirty && ed.sha256 === r.sourceSha256;

export type Review = ReturnType<typeof useReview>;

export function useReview(path: string | null, ed: EditorState | null, api: RefObject<EditorApi | null>) {
  const [held, setHeld] = useState<{ review: PublishReview; touched: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const now = useRef(path);
  now.current = path;

  /** Save everything, then ask for a fresh review. Only the newest request for the still-open note is shown. */
  const request = useCallback(async () => {
    const p = now.current;
    if (p === null) return;
    const id = ++seq.current;
    setBusy(true);
    setError(null);
    try {
      if (!(await api.current?.flush()))
        throw new Error("ノートを保存できません。題名の上の保存状態を確かめてください。");
      const review = await rpc("publish.review", { path: p });
      if (id === seq.current && p === now.current) setHeld({ review, touched: false });
    } catch (e) {
      if (id === seq.current) setError((e as Error).message);
    } finally {
      if (id === seq.current) setBusy(false);
    }
  }, [api]);

  /** Something the review pins changed outside the note text (a Step, or the server refused the approval). */
  const invalidate = useCallback(() => {
    seq.current++;
    setBusy(false);
    setHeld((h) => h && { ...h, touched: true });
  }, []);

  useEffect(
    () =>
      onServerEvent((e) => {
        if (e.type === "publish.changed" && e.path === now.current) invalidate();
      }),
    [invalidate],
  );

  const clear = useCallback(() => {
    seq.current++;
    setBusy(false);
    setError(null);
    setHeld(null);
  }, []);

  const review = held?.review.path === path ? held.review : null;
  return {
    review,
    stale: review !== null && (held!.touched || !reviewFresh(review, path, ed)),
    busy,
    error,
    request,
    invalidate,
    clear,
  };
}
