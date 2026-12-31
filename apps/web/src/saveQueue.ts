import type { SaveResult } from "@elabox/protocol";

export const AUTOSAVE_MS = 600;

export interface Disk {
  text: string;
  sha256: string;
}
export type SaveStatus = "saved" | "saving" | "conflict" | "error";
export interface SaveState {
  /** Hash of the bytes last read from / written to disk. */
  sha256: string;
  /** The editor holds text the disk does not (true from the first keystroke, before any timer runs). */
  dirty: boolean;
  status: SaveStatus;
  /** The disk version that collided with unsaved edits; auto-save is paused until the user picks a side. */
  conflict: Disk | null;
  error: string | null;
}

export interface SaveIo {
  /** The exact text a save would write now. */
  live: () => string;
  /** Optional O(1) hint: true when the live doc definitely differs in size from the last saved/adopted doc (skips per-keystroke serialization while already dirty). */
  fastDirty?: () => boolean;
  /** Called whenever a version becomes the saved baseline (adopt or write success) with its exact saved text. */
  onSaved?: (savedText: string) => void;
  write: (text: string, openSha256: string) => Promise<SaveResult>;
  read: () => Promise<Disk>;
  /** Replace the editor content with disk text. */
  load: (text: string) => void;
  onChange: (s: SaveState) => void;
}

export function createSaveQueue(io: SaveIo) {
  /** `null` until the note is loaded: nothing can be written before that. */
  let saved: Disk | null = null;
  let conflict: Disk | null = null;
  let error: string | null = null;
  let running: Promise<boolean> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let composing = false;
  let paused = false;
  let diskPending = false;
  let last: SaveState | null = null;
  /** The text of a save that got no answer: found on disk later, it is our own and no conflict. */
  let lost: string | null = null;

  const dirty = () => saved !== null && io.live() !== saved.text;
  /** `d` lets a caller that just computed `dirty()` skip a second `io.live()` serialization. */
  const state = (d = dirty()): SaveState => {
    return {
      sha256: saved?.sha256 ?? "",
      dirty: d,
      status: conflict ? "conflict" : error ? "error" : running || (d && !paused) ? "saving" : "saved",
      conflict,
      error,
    };
  };
  const notify = (d = dirty()) => {
    const s = state(d);
    if (
      last &&
      s.sha256 === last.sha256 &&
      s.dirty === last.dirty &&
      s.status === last.status &&
      s.conflict === last.conflict &&
      s.error === last.error
    )
      return;
    io.onChange((last = s));
  };

  /** Write until the disk equals the live text; edits typed during a write are picked up by the next round. */
  const drain = async (): Promise<boolean> => {
    for (;;) {
      const text = io.live();
      if (!saved || text === saved.text) {
        error = null;
        return true;
      }
      if (paused) return false;
      try {
        const r = await io.write(text, saved.sha256);
        if (r.ok) {
          saved = { text, sha256: r.sha256 };
          io.onSaved?.(text);
        } else {
          const d = { text: r.conflict.diskText, sha256: r.conflict.diskSha256 };
          if (d.text !== lost && d.text !== text) {
            conflict = d;
            return false;
          }
          saved = d;
        }
        lost = error = null;
      } catch (e) {
        lost = text;
        error = (e as Error).message;
        return false;
      }
    }
  };

  /** Save now. Resolves `true` only when the disk holds exactly what the editor shows; `false` on conflict, active IME composition, or error. */
  const flush = async (): Promise<boolean> => {
    clearTimeout(timer);
    for (;;) {
      if (conflict || composing || paused) return false;
      running ??= drain().finally(() => {
        running = null;
        notify();
      });
      notify();
      if (!(await running)) return false;
      if (!dirty()) return true;
    }
  };

  /** Something was (or may have been) edited: report it at once and restart the auto-save countdown. */
  const touch = () => {
    clearTimeout(timer);
    const d = last?.dirty && io.fastDirty?.() ? true : dirty();
    if (!conflict && !composing && !paused && d) timer = setTimeout(() => void flush(), AUTOSAVE_MS);
    notify(d);
  };

  /** Take disk text as the new truth (first open, silent reload, "discard mine"). */
  const adopt = (d: Disk) => {
    clearTimeout(timer);
    io.load(d.text);
    saved = d;
    io.onSaved?.(d.text);
    conflict = error = lost = null;
    notify();
  };

  /**
   * The file changed on disk (server event). The echo of our own save is ignored, a clean editor reloads
   * silently, a dirty one stops in `conflict`. Never interrupts an IME composition or a save in flight.
   */
  const disk = async (): Promise<void> => {
    for (;;) {
      await running;
      if (composing) {
        diskPending = true;
        return;
      }
      const before = saved?.sha256;
      const d = await io.read().catch(() => null);
      if (!d || !saved) return;
      if (running || saved.sha256 !== before) continue; // a save overlapped the read: read again
      if (composing) {
        diskPending = true;
        return;
      }
      if (d.sha256 === saved.sha256) return;
      if (d.text === lost || d.text === io.live()) {
        saved = d;
        conflict = null;
        await flush();
        return;
      }
      if (!dirty()) return adopt(d);
      clearTimeout(timer);
      conflict = d;
      return notify();
    }
  };

  return {
    touch,
    flush,
    adopt,
    disk,
    state,
    /** The connection is back: see what the disk holds now, then write what is still unsaved. */
    async resume(): Promise<void> {
      if (!saved || paused) return;
      await disk();
      if (error || dirty()) await flush();
    },
    /** Pause auto-saves while write permission is suspended, preserving unsaved edits in place. */
    pause(on: boolean) {
      if (paused === on) return;
      paused = on;
      if (on) {
        clearTimeout(timer);
        notify();
      } else touch();
    },
    /** IME composition: no auto-save and no reload under uncommitted text; both resume when it commits. */
    compose(on: boolean) {
      composing = on;
      if (on) return clearTimeout(timer);
      touch();
      if (diskPending) {
        diskPending = false;
        void disk();
      }
    },
    /** Conflict → keep mine: write over exactly the disk version the user was shown. */
    overwrite(): Promise<boolean> {
      if (conflict) {
        saved = conflict;
        conflict = null;
      }
      return flush();
    },
    /** Conflict → discard mine: load the disk version. */
    discard() {
      if (conflict) adopt(conflict);
    },
    stop() {
      clearTimeout(timer);
    },
  };
}
