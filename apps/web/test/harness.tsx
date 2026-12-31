import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, vi } from "vitest";
import type {
  CompanionStatus,
  NoteSummary,
  PublishReview,
  RemoteSummary,
  ServerEvent,
  UiReportParams,
} from "@elabox/protocol";
import { App } from "../src/App.tsx";
import { AUTOSAVE_MS } from "../src/saveQueue.ts";
import { AccessCtx } from "../src/ui.tsx";

/** The viewer of 3Dmol.js and pdf.js without WebGL or a canvas: what they are asked for. The real ones run in `electron.test.ts`. */
const { mol, pdf } = vi.hoisted(() => ({
  mol: { calls: [] as [string, ...unknown[]][] },
  pdf: { ranges: [] as number[], pages: 3, layers: 0, drawn: [] as number[], ended: 0 },
}));
vi.mock("3dmol/build/3Dmol.es6-min.js", async (original) => ({
  ...(await original<object>()),
  createViewer: (box: HTMLElement) => {
    const canvas = box.appendChild(document.createElement("canvas"));
    const viewer: object = new Proxy(
      {},
      {
        get:
          (_t, name: string) =>
          (...args: unknown[]) => {
            mol.calls.push([name, ...args]);
            if (name === "addModel") return viewer;
            if (name === "destroy") canvas.remove();
            if (name === "getView") return [1, 2, 3, 4, 0, 0, 0, 1];
            if (name === "pngURI") return `data:image/png;base64,${btoa("png")}`;
            return args[0]; // a shape is known by what it was made of
          },
      },
    );
    return viewer;
  },
}));
vi.mock("pdfjs-dist/legacy/build/pdf.min.mjs", () => {
  class PDFDataRangeTransport {
    length: number;
    constructor(length: number) {
      this.length = length;
    }
    onDataRange(begin: number) {
      pdf.ranges.push(begin);
    }
  }
  const page = (n: number) => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, scale }),
    render: () => {
      pdf.drawn.push(n);
      return { promise: Promise.resolve(), cancel() {} };
    },
    streamTextContent: () => null,
  });
  return {
    GlobalWorkerOptions: {},
    PDFDataRangeTransport,
    TextLayer: class {
      async render() {
        pdf.layers++;
      }
      cancel() {}
    },
    getDocument: ({ range }: { range: PDFDataRangeTransport & { requestDataRange(a: number, b: number): void } }) => {
      range.requestDataRange(range.length - 10, range.length);
      return {
        promise: Promise.resolve({ numPages: pdf.pages, getPage: async (n: number) => page(n) }),
        destroy: async () => {
          pdf.ended++;
        },
      };
    },
  };
});

export { mol, pdf };

export const PATH = "exp/a.md";
export const BODY = "\nHello <sub>2</sub> world\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
export const TEXT = `---\n# keep me\ntitle: A\nx-lab-only: {keep: true}\n---\n${BODY}`;
export const sha = (t: string) => `sha:${t.length}:${t}`;

export const env = {
  disk: TEXT,
  saves: [] as { text: string; openSha256: string }[],
  reviews: 0,
  reports: [] as UiReportParams[],
  /** File contents by path, and what reached `/upload`. */
  assets: {} as Record<string, string>,
  uploads: [] as { dir: string; name: string }[],
  emit: (() => {}) as (e: ServerEvent) => void,
  root: null as unknown as Root,
  host: null as unknown as HTMLElement,
};

export const DEFAULT_COMPANION: CompanionStatus = {
  apps: [
    { id: "t3", label: "T3 Code" },
    { id: "codex", label: "Codex" },
    { id: "antigravity", label: "Antigravity" },
    { id: "claude", label: "Claude" },
    { id: "cursor", label: "Cursor" },
    { id: "vscode", label: "VS Code" },
    { id: "zed", label: "Zed" },
    { id: "files", label: "Finder" },
  ],
  mcpCommand: "elabox mcp --attach-only --workspace /ws",
  skills: [
    { dir: "/home/.agents/skills", path: "/home/.agents/skills/elabox/SKILL.md", installed: false, managed: false },
  ],
};

export const summary = (over: Partial<NoteSummary> = {}): NoteSummary => ({
  path: PATH,
  title: "A",
  status: "unpublished",
  entityType: "experiments",
  entityId: null,
  modifiedAt: "2026-12-20T00:00:00Z",
  meta: {},
  folders: [],
  refs: [],
  ...over,
});
export const remoteRow = (id: number, title: string, over: Partial<RemoteSummary> = {}): RemoteSummary => ({
  entityType: "experiments",
  id,
  title,
  modifiedAt: "2026-12-20 10:00:00",
  locked: false,
  fullname: "Owner",
  userid: 1,
  canWrite: true,
  categoryTitle: null,
  statusTitle: null,
  tags: [],
  pinned: false,
  ...over,
});
/** `remote.view` of any entry. */
export const view = (p: { id: number }) => ({
  entity: {
    id: p.id,
    title: `Entry ${p.id}`,
    date: "2026-12-20",
    locked: 0,
    userid: 2,
    fullname: "Peer",
    canread_base: 30,
    canwrite_base: 10,
    uploads: [],
  },
  html: "<p>x</p>",
  source: "live",
  pinnedAt: null,
  savedUploadIds: [],
});
export const handlers: Record<string, (p: never) => unknown> = {
  "session.info": () => ({
    baseUrl: "https://elab.example",
    notesDir: "/ws",
    research: "connected",
    user: "Owner",
    userid: 1,
    team: 1,
    online: true,
    utcOffset: 540,
  }),
  "companion.status": () => DEFAULT_COMPANION,
  "ui.report": (p: UiReportParams) => {
    env.reports.push(p);
    return { ok: true };
  },
  "notes.list": () => [summary()],
  "notes.open": () => ({ path: PATH, text: env.disk, sha256: sha(env.disk), meta: {}, summary: summary(), assets: [] }),
  "notes.save": ({ text, openSha256 }: { text: string; openSha256: string }) => {
    env.saves.push({ text, openSha256 });
    if (openSha256 !== sha(env.disk)) return { ok: false, conflict: { diskText: env.disk, diskSha256: sha(env.disk) } };
    env.disk = text;
    return { ok: true, sha256: sha(env.disk) };
  },
  catalog: () => ({
    categories: [{ id: 1, title: "Synthesis", color: "#29AEB9" }],
    statuses: [{ id: 2, title: "Running", color: "#29AEB9" }],
  }),
  "config.get": () => ({ notesDir: "/ws", researchRoot: "/research", paperLookup: true, path: "/cfg/config.json" }),
  "files.list": ({ dir }: { dir: string }) => ({ dir, entries: [], truncated: false }),
  "asset.get": ({ path, offset = 0, length }: { path: string; offset?: number; length: number }) => {
    const bytes = Buffer.from(env.assets[path]!);
    return {
      type: "text/plain",
      base64: bytes.subarray(offset, offset + length).toString("base64"),
      size: bytes.length,
      version: "v",
    };
  },
  "remote.list": () => [],
  "remote.refresh": () => ({ count: 0 }),
  "attachments.list": () => ({ local: [], remote: [] }),
  "comments.list": () => [],
  search: () => [],
  "steps.list": () => [],
  "publish.status": () => ({
    phase: "idle",
    pending: [],
    inflight: null,
    entityId: null,
    localChanged: false,
    approval: null,
  }),
  "publish.review": (): PublishReview => ({
    reviewId: `r${++env.reviews}`,
    path: PATH,
    sourceSha256: sha(env.disk),
    dest: { entityType: "experiments", entityId: null },
    locked: false,
    remoteChanged: false,
    visibility: { read: 30, write: 20 },
    fields: [{ field: "title", local: "A", base: null, remote: null, conflict: false }],
    bodyHtml: { local: "<p>Hello</p>", base: null, remote: null },
    attachments: [],
    csvNotice: [],
    steps: [],
    tagsToAdd: [],
    linksToAdd: [],
    blockers: [],
  }),
};

/** Panels are drawn into <body>, next to the app. */
export const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
export const pointerClick = async (el: Element) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
    (el as HTMLElement).click();
  });
  await wait();
};
export const text = (sel: string) => $(sel)?.textContent ?? null;
export const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => (b.textContent?.includes(label) || b.getAttribute("aria-label") === label) && !b.closest("[hidden]"),
  )!;
/** Let pending promises and `ms` of timers run, inside React's act. */
export const wait = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
export const click = async (el: Element) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await wait();
};
export const key = async (init: KeyboardEventInit) => {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
  await wait();
};
/** A navigator row, by a piece of its text. */
export const row = (label: string) =>
  [...env.host.querySelectorAll<HTMLElement>(".list .row")].find((r) => r.textContent?.includes(label))!;
export const title = () => $<HTMLTextAreaElement>("textarea.title")!;
export const saveState = () => text(".note-editor .bar .id > :last-child");
/** Another program writes the open file. */
export const external = async (next: string) => {
  env.disk = next;
  env.emit({ type: "notes.changed", path: PATH });
  await wait(50);
};
/** Swap RPC handlers for one test. */
export const withHandlers = async (over: Record<string, (p: never) => unknown>, run: () => Promise<void>) => {
  const prev = { ...handlers };
  Object.assign(handlers, over);
  try {
    await run();
  } finally {
    for (const k of Object.keys(over)) delete handlers[k];
    Object.assign(handlers, prev);
  }
};
/** Unmount and mount the app again (localStorage survives, like a page reload). */
export const reload = async () => {
  await act(async () => env.root.unmount());
  env.root = createRoot(env.host);
  await act(async () => env.root.render(<App />));
  await wait();
};
/** Type into a controlled field the way the browser does (native value setter + input event). */
export const type = async (el: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) as object, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
/** ⌘Z in the text. */
export const undo = async () => {
  await act(async () => {
    $(".ProseMirror")!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
    );
  });
  await wait(AUTOSAVE_MS);
};
export const as = async (access: "operate" | "read") => {
  await act(async () =>
    env.root.render(
      <AccessCtx value={access}>
        <App />
      </AccessCtx>,
    ),
  );
  await wait();
};
export const box = (over: Partial<DOMRect>) => ({ ...new DOMRect().toJSON(), ...over }) as DOMRect;

export const setupApp = () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T05:00:00Z"));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    env.disk = TEXT;
    env.saves = [];
    env.reviews = 0;
    env.reports = [];
    env.assets = {};
    env.uploads = [];
    localStorage.clear();
    localStorage.setItem("elabox.note", JSON.stringify(PATH));
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
    // jsdom has no layout: ProseMirror asks for these to scroll the cursor into view
    Object.assign(Range.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
    vi.stubGlobal("matchMedia", (q: string) => ({
      matches: q !== "(hover: none)",
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(f, 0));
    vi.stubGlobal(
      "EventSource",
      class {
        onmessage: ((m: { data: string }) => void) | null = null;
        constructor() {
          env.emit = (e) => this.onmessage?.({ data: JSON.stringify(e) });
        }
      },
    );
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      const q = new URL(url, "http://localhost").searchParams;

      if (url.startsWith("/upload?")) {
        env.uploads.push({ dir: q.get("dir")!, name: q.get("name")! });
        return { ok: true, json: async () => ({ path: `${q.get("dir")}/${q.get("name")}` }) };
      }
      const { method, params } = JSON.parse(init.body) as { method: string; params: never };
      const h = handlers[method];
      return {
        ok: true,
        json: async () => (h ? { ok: true, result: await h(params) } : { ok: false, error: `no ${method}` }),
      };
    });
    env.host = document.body.appendChild(document.createElement("div"));
    env.root = createRoot(env.host);
    await act(async () => {
      env.root.render(<App />);
    });
    await wait();
  });

  afterEach(async () => {
    await act(async () => {
      env.root.unmount();
    });
    env.host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
};
