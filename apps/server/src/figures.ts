import { watch, type FSWatcher } from "node:fs";
import { baseName, dirName, RESEARCH } from "@elabox/notemd";

const NOTES = 8;
const SETTLE_MS = 100;
const FRESH_MS = 1000;

/** Results a note may want to take in when they come next to the ones it has. */
export const FRESH_RE = /\.(svg|png|jpe?g|webp|gif|pdf|csv|tsv|xyz|cif)$/i;
/** The first folders of the research files a note refers to; never the research root itself. */
export const freshFolders = (files: string[]) =>
  [...new Set(files.map(dirName))].filter((d) => d !== RESEARCH).slice(0, 3);

/**
 * Tells when a file that a recently used note refers to is written, or a result comes next to one. Only the folders holding those files are
 * watched, each on its own and never deeper, so the size of the research root does not matter.
 */
export class FigureWatch {
  private notes = new Map<string, string[]>();
  private dirs = new Map<string, FSWatcher>();
  private written = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Notes next to whose figures a new result was seen, told once a second. */
  private fresh = new Set<string>();
  private freshTimer: ReturnType<typeof setTimeout> | undefined;
  private abs: (path: string) => string;
  private onChange: (path: string) => void;
  private onFresh: (note: string) => void;

  constructor(abs: (path: string) => string, onChange: (path: string) => void, onFresh: (note: string) => void) {
    this.abs = abs;
    this.onChange = onChange;
    this.onFresh = onFresh;
  }

  /** `note` is in use and refers to `files`. */
  use(note: string, files: string[]) {
    this.notes.delete(note);
    this.notes.set(note, files);
    if (this.notes.size > NOTES) this.notes.delete(this.notes.keys().next().value!);
    this.sync();
  }

  /** The folders being watched. */
  get watched(): string[] {
    return [...this.dirs.keys()];
  }

  /** Watch exactly the folders the notes need. One that is missing (an unmounted drive) is tried again next time. */
  sync() {
    const want = new Set([...this.notes.values()].flat().map(dirName));
    for (const [dir, w] of this.dirs)
      if (!want.has(dir)) {
        w.close();
        this.dirs.delete(dir);
      }
    for (const dir of want) {
      if (this.dirs.has(dir)) continue;
      try {
        const w = watch(this.abs(dir), (_e, name) => this.touched(dir, name));
        this.dirs.set(dir, w);
        w.on("error", () => {
          w.close();
          if (this.dirs.get(dir) === w) this.dirs.delete(dir);
        });
      } catch {
        /* not there now */
      }
    }
  }

  private touched(dir: string, name: string | null) {
    const same = name?.normalize("NFC");
    if (same !== undefined && !same.startsWith(".") && FRESH_RE.test(same)) this.arrived(dir, same);
    for (const f of [...this.notes.values()].flat())
      if (dirName(f) === dir && (same === undefined || baseName(f).normalize("NFC") === same)) this.written.add(f);
    if (!this.written.size) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const paths = [...this.written];
      this.written.clear();
      for (const p of paths) this.onChange(p);
    }, SETTLE_MS);
  }

  private arrived(dir: string, name: string) {
    for (const [note, files] of this.notes)
      if (freshFolders(files).includes(dir) && !files.some((f) => f.normalize("NFC") === `${dir}/${name}`))
        this.fresh.add(note);
    if (this.fresh.size)
      this.freshTimer ??= setTimeout(() => {
        const notes = [...this.fresh];
        this.fresh.clear();
        this.freshTimer = undefined;
        for (const n of notes) this.onFresh(n);
      }, FRESH_MS);
  }

  /** Forget every watcher: the root moved or came back. */
  reset() {
    for (const w of this.dirs.values()) w.close();
    this.dirs.clear();
    this.sync();
  }

  close() {
    clearTimeout(this.timer);
    clearTimeout(this.freshTimer);
    this.notes.clear();
    this.sync();
  }
}
