/**
 * The app end to end in jsdom, against an in-memory RPC: what reaches `notes.save` (and when), the navigator,
 * the sheet with its second one beside it, and the sheets for files, publishing and settings.
 */
import type { Editor } from "@tiptap/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Booking,
  CompanionStatus,
  DesktopUpdateState,
  NoteSummary,
  NoteVersion,
  PublishReview,
  RemoteSummary,
  ServerEvent,
  UiReportParams,
} from "@elabox/protocol";
import { App } from "../src/App.tsx";
import { StructureThumb, forgetStructures } from "../src/Molecule.tsx";
import { Disconnected, setTransport } from "../src/rpc.ts";
import { AUTOSAVE_MS } from "../src/saveQueue.ts";
import { AccessCtx, toast } from "../src/ui.tsx";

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

const PATH = "exp/a.md";
const BODY = "\nHello <sub>2</sub> world\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
const TEXT = `---\n# keep me\ntitle: A\nx-lab-only: {keep: true}\n---\n${BODY}`;
const sha = (t: string) => `sha:${t.length}:${t}`;

let disk = TEXT;
let saves: { text: string; openSha256: string }[] = [];
let reviews = 0;
let reports: UiReportParams[] = [];
/** File contents by path, and what reached `/upload`. */
let assets: Record<string, string> = {};
let uploads: { dir: string; name: string }[] = [];
let emit: (e: ServerEvent) => void = () => {};
let root: Root;
let host: HTMLElement;

const DEFAULT_COMPANION: CompanionStatus = {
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

const summary = (over: Partial<NoteSummary> = {}): NoteSummary => ({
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
const remoteRow = (id: number, title: string, over: Partial<RemoteSummary> = {}): RemoteSummary => ({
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
const view = (p: { id: number }) => ({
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
const handlers: Record<string, (p: never) => unknown> = {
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
    reports.push(p);
    return { ok: true };
  },
  "notes.list": () => [summary()],
  "notes.open": () => ({ path: PATH, text: disk, sha256: sha(disk), meta: {}, summary: summary(), assets: [] }),
  "notes.save": ({ text, openSha256 }: { text: string; openSha256: string }) => {
    saves.push({ text, openSha256 });
    if (openSha256 !== sha(disk)) return { ok: false, conflict: { diskText: disk, diskSha256: sha(disk) } };
    disk = text;
    return { ok: true, sha256: sha(disk) };
  },
  catalog: () => ({
    categories: [{ id: 1, title: "Synthesis", color: "#29AEB9" }],
    statuses: [{ id: 2, title: "Running", color: "#29AEB9" }],
  }),
  "config.get": () => ({ notesDir: "/ws", researchRoot: "/research", paperLookup: true, path: "/cfg/config.json" }),
  "files.list": ({ dir }: { dir: string }) => ({ dir, entries: [], truncated: false }),
  "asset.get": ({ path, offset = 0, length }: { path: string; offset?: number; length: number }) => {
    const bytes = Buffer.from(assets[path]!);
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
    reviewId: `r${++reviews}`,
    path: PATH,
    sourceSha256: sha(disk),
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
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const pointerClick = async (el: Element) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
    (el as HTMLElement).click();
  });
  await wait();
};
const text = (sel: string) => $(sel)?.textContent ?? null;
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => (b.textContent?.includes(label) || b.getAttribute("aria-label") === label) && !b.closest("[hidden]"),
  )!;
/** Let pending promises and `ms` of timers run, inside React's act. */
const wait = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const click = async (el: Element) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await wait();
};
const key = async (init: KeyboardEventInit) => {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
  await wait();
};
/** A navigator row, by a piece of its text. */
const row = (label: string) =>
  [...host.querySelectorAll<HTMLElement>(".list .row")].find((r) => r.textContent?.includes(label))!;
const title = () => $<HTMLTextAreaElement>("textarea.title")!;
const saveState = () => text(".note-editor .bar .id > :last-child");
/** Another program writes the open file. */
const external = async (next: string) => {
  disk = next;
  emit({ type: "notes.changed", path: PATH });
  await wait(50);
};
/** Swap RPC handlers for one test. */
const withHandlers = async (over: Record<string, (p: never) => unknown>, run: () => Promise<void>) => {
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
const reload = async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(<App />));
  await wait();
};
/** Type into a controlled field the way the browser does (native value setter + input event). */
const type = async (el: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) as object, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(async () => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  disk = TEXT;
  saves = [];
  reviews = 0;
  reports = [];
  assets = {};
  uploads = [];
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
        emit = (e) => this.onmessage?.({ data: JSON.stringify(e) });
      }
    },
  );
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const q = new URL(url, "http://localhost").searchParams;

    if (url.startsWith("/upload?")) {
      uploads.push({ dir: q.get("dir")!, name: q.get("name")! });
      return { ok: true, json: async () => ({ path: `${q.get("dir")}/${q.get("name")}` }) };
    }
    const { method, params } = JSON.parse(init.body) as { method: string; params: never };
    const h = handlers[method];
    return {
      ok: true,
      json: async () => (h ? { ok: true, result: await h(params) } : { ok: false, error: `no ${method}` }),
    };
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root.render(<App />);
  });
  await wait();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the note", () => {
  it("opens without writing: viewing, ⌘S, Markdown and back, and the publish sheet cost zero saves", async () => {
    expect(title().value).toBe("A");
    expect(saveState()).toBe(""); // saved is the usual case, and says nothing
    expect($(".note-editor .bar .save")!.getAttribute("role")).toBe("status");
    await key({ key: "s", metaKey: true });
    await click(button("その他"));
    await click(button("Markdown のまま編集"));
    expect($<HTMLTextAreaElement>("textarea.raw")!.value).toBe(TEXT);
    await click(button("その他"));
    await click(button("Markdown のまま編集"));
    expect($("textarea.raw")).toBeNull();
    await click(button("eLabFTW に反映"));
    await wait(AUTOSAVE_MS * 3);
    expect(saves).toEqual([]);
    expect(reviews).toBe(1);
  });

  it("⌘Z right after opening, or after an outside edit, neither empties nor saves the note", async () => {
    const undo = async () => {
      await act(async () => {
        $(".ProseMirror")!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
        );
      });
      await wait(AUTOSAVE_MS * 2);
    };
    await undo();
    expect(text(".ProseMirror p")).toBe("Hello 2 world");
    await external(TEXT.replace("world", "earth"));
    await undo();
    expect(text(".ProseMirror p")).toContain("earth");
    expect(saves).toEqual([]);
  });

  it("the line of properties: one pill for the status, plain text, people and # for the rest; what is not set is added", async () => {
    const tags = Array.from({ length: 8 }, (_, i) => `t${i}`);
    const front = `---\ntitle: A\ndate: 2025-12-27\nstatus: Running\ncategory: Synthesis\nread: team\nwrite: owner\ntags: [${tags.join()}]\n---\n`;
    const shapes = (sel: string) =>
      [...$(sel)!.children].map((e) => [e.className, e.tagName, e.textContent, e.querySelector(".icon path") !== null]);
    const shown = (tag: string) => [
      ["date", tag, "2025年12月27日", false],
      ["status", tag, "Running", false],
      ["category", tag, "Synthesis", false],
      ["visibility", tag, "チーム閲覧・自分編集", true],
      ["tags", tag, "#t0#t1#t2#t3#t4#t5+2", false],
    ];
    expect(shapes(".note-editor .meta").map(([c, , t]) => [c, t])).toEqual(
      ["日付", "状態", "カテゴリ", "公開範囲", "タグ"].map((l) => ["unset", l]),
    );
    await external(`${front}x\n`);
    expect(shapes(".note-editor .meta")).toEqual(shown("BUTTON"));
    expect($<HTMLElement>(".note-editor .meta .sd")!.style.background).toBe("rgb(41, 174, 185)");
    const entity = {
      ...view({ id: 9 }).entity,
      date: "2025-12-27",
      status_title: "Running",
      category_title: "Synthesis",
      tags_decoded: tags.map((tag) => ({ tag })),
      locked: 1,
    };
    await withHandlers(
      {
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items" ? [] : [remoteRow(9, "Nine")],
        "remote.view": (p: { id: number }) => ({ ...view(p), entity }),
      },
      async () => {
        await reload();
        await click(row("Nine"));
        expect(shapes(".main > .scroll .meta")).toEqual([
          ["", "SPAN", "Peer", false],
          ...shown("SPAN"),
          ["badge locked", "SPAN", "ロック中", true],
        ]);
        await click($(".main > .scroll .meta .tags button")!);
        expect(text(".main > .scroll .meta .tags")).toBe(tags.map((t) => `#${t}`).join(""));
        expect($(".popv")).toBeNull();
      },
    );
  });

  it("saves a title edit 600 ms later, leaving the body and unknown YAML untouched", async () => {
    await type(title(), "A2");
    expect(saveState()).toBe("");
    await wait(AUTOSAVE_MS - 1);
    expect(saves).toEqual([]);
    await wait(1);
    expect(saves).toEqual([{ text: TEXT.replace("title: A", "title: A2"), openSha256: sha(TEXT) }]);
    emit({ type: "notes.changed", path: PATH }); // the echo of our own save
    await wait(AUTOSAVE_MS * 2);
    expect(saveState()).toBe("");
    expect(saves).toHaveLength(1);
    expect($(".banner")).toBeNull();
    expect($(".agent")).toBeNull();
  });

  it("mentions a save only when it takes 1.5 s, and one that failed at once", async () => {
    let end: (r: object) => void = () => {};
    await withHandlers({ "notes.save": () => new Promise((ok) => (end = ok)) }, async () => {
      await type(title(), "slow");
      await wait(1499);
      expect(saveState()).toBe("");
      await wait(1);
      expect(saveState()).toBe("保存中");
      await act(async () => end({ ok: true, sha256: sha("x") }));
      await wait();
      expect(saveState()).toBe("");
    });
    const fail = () => {
      throw new Error("disk full");
    };
    await withHandlers({ "notes.save": fail }, async () => {
      await type(title(), "lost");
      await wait(AUTOSAVE_MS);
      expect(button("保存できません。再試行").title).toContain("disk full");
    });
  });

  it("an external edit under unsaved text stops everything until the user decides", async () => {
    await type(title(), "mine");
    await external(TEXT.replace("Hello", "Hallo"));
    await wait(AUTOSAVE_MS * 3);
    expect(saveState()).toBe("外部でも変更あり");
    expect(saves).toEqual([]);
    expect(button("eLabFTW に反映").disabled).toBe(true);
    await click(button("差分を見る"));
    expect(text(".banner pre")).toContain("Hallo");
    await click(button("こちらの内容で上書き"));
    expect(saves).toEqual([
      { text: TEXT.replace("title: A", "title: mine"), openSha256: sha(TEXT.replace("Hello", "Hallo")) },
    ]);
    expect(saveState()).toBe("");
  });

  it("an external edit of a clean note keeps the place, is marked, and can be taken back byte for byte", async () => {
    const scroll = $(".note-editor .scroll")!;
    scroll.scrollTop = 240;
    await external(TEXT.replace("world", "brave world").replace("| 1 | 2 |", "| 1 | 3 |"));
    expect(scroll.scrollTop).toBe(240);
    expect(text(".agent > span")).toBe("外部で更新"); // two blocks in a row are one place
    expect(text(".tiptap p .fresh")).toContain("brave");
    await click(button("変更を見る"));
    expect(text(".tiptap .ins")).toContain("brave");
    await click(button("元に戻す"));
    expect($(".agent")).toBeNull();
    await wait(AUTOSAVE_MS);
    expect(disk).toBe(TEXT);

    await external(TEXT.replace("world", "again"));
    await click(button("確認"));
    await wait(AUTOSAVE_MS);
    expect($(".agent")).toBeNull();
    expect(disk).toContain("again");
    expect(saves).toHaveLength(1); // only the undo wrote
  });

  it("keeps the Markdown view, its scroll and its selection through an external edit", async () => {
    await click(button("その他"));
    await click(button("Markdown のまま編集"));
    await external("line1\r\nline2\r\nthree\r\n");
    const raw = $<HTMLTextAreaElement>("textarea.raw")!;
    const at = raw.value.indexOf("three");
    raw.scrollTop = 180;
    raw.setSelectionRange(at, at + 5);
    act(() => void raw.dispatchEvent(new Event("select", { bubbles: true })));
    await wait(120);
    expect(reports.at(-1)?.note?.selection).toMatchObject({ text: "three", fromLine: 3, toLine: 3 });
    await external(`${disk}more\r\n`);
    const after = $<HTMLTextAreaElement>("textarea.raw")!;
    expect(after.value).toContain("more");
    expect([after.scrollTop, after.selectionStart, after.selectionEnd]).toEqual([180, at, at + 5]);
  });

  it("edits properties from their panels: catalog values, visibility and tags", async () => {
    await click(button("カテゴリ"));
    await click(button("Synthesis"));
    await click(button("状態"));
    expect($<HTMLElement>(".popv .sd")!.style.background).toBe("rgb(41, 174, 185)");
    await click(button("Running"));
    await click(button("公開範囲"));
    const level = (heading: string, name: string) => {
      const items = [...document.querySelectorAll(".popv > *")];
      const from = items.findIndex((e) => e.textContent === heading);
      return items.slice(from).find((e) => e.textContent === name)!;
    };
    await click(level("閲覧できる人", "チーム"));
    await click(level("編集できる人", "チーム"));
    expect(text(".note-editor .meta")).toContain("チーム共同編集");
    await click(button("タグ"));
    await type($<HTMLInputElement>('input[aria-label="タグを追加"]')!, "Pd");
    await act(async () => {
      $('input[aria-label="タグを追加"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await wait(AUTOSAVE_MS);
    expect(text(".note-editor .meta")).toContain("Synthesis");
    expect(disk).toMatch(/category: Synthesis\nstatus: Running/);
    expect(disk).toMatch(/read: team\nwrite: team/);
    expect(disk).toMatch(/tags:\s*(\[ ?Pd ?\]|\n\s*- Pd)/);
    expect(disk).toContain("# keep me");
    expect(disk.endsWith(BODY)).toBe(true);

    // Raw frontmatter `permissions:` shows authoritative visibility + shared indicator and disables misleading simplified read/write edits
    await external(
      `---\ntitle: A\npermissions:\n  canread: { base: 50, teams: [2] }\n  canwrite: { base: 10 }\n---\n\n${BODY}`,
    );
    expect(text(".note-editor .meta")).toContain("誰でも閲覧・自分編集・個別共有あり");
    expect(button("公開範囲")).toBeUndefined();
  });

  it("creates a note with one click: no dialog, the server's path, the title ready to type", async () => {
    const path = "2026-12-27.md";
    const made = {
      path,
      text: "",
      sha256: "sha:n",
      meta: {},
      summary: summary({ path, title: "2026-12-27" }),
      assets: [],
    };
    const created: unknown[] = [];
    const openA = handlers["notes.open"]!;
    await withHandlers(
      {
        "notes.create": (p) => {
          created.push(p);
          return made;
        },
        "notes.open": (p: { path: string }) => (p.path === path ? made : openA(p as never)),
      },
      async () => {
        await click(button("新しいノート"));
        await wait(20);
        expect(created).toEqual([{ title: "", entityType: "experiments" }]);
        expect($(".modal")).toBeNull();
        expect(title().value).toBe("");
        expect(document.activeElement).toBe(title());
      },
    );
  });
});

describe("the navigator", () => {
  const team = remoteRow(8, "Peer work", { fullname: "Peer", userid: 2, canWrite: false, tags: ["xrd"] });
  const lists = {
    "notes.list": () => [summary(), summary({ path: "b.md", title: "B", status: "modified", entityId: 7 })],
    "remote.list": ({ entityType }: { entityType: string }) =>
      entityType === "items"
        ? [remoteRow(7, "Reagent", { entityType: "items", categoryTitle: "試薬" })]
        : [remoteRow(7, "B"), remoteRow(9, "On the Web"), team],
    "remote.view": view,
  };
  const rows = () => [...host.querySelectorAll(".list .row")].map((r) => r.querySelector(".t")!.textContent);
  const signs = (label: string) =>
    [...row(label).querySelectorAll<HTMLElement>("[role=img]")].map((s) => s.getAttribute("aria-label"));

  it("lists own notes and entries as one, never twice, and keeps files out", async () => {
    await withHandlers(lists, async () => {
      await reload();
      expect(rows().sort()).toEqual(["A", "B", "On the Web"]);
      expect(signs("A")).toEqual([]);
      expect(row("A").textContent).toContain("下書き");
      expect(signs("B")).toEqual(["まだ eLabFTW に反映していない変更があります"]);
      expect(row("B").textContent).toContain("#7");
      expect(row("B").textContent).not.toContain("下書き");
      expect(signs("On the Web")).toEqual([]);
      await click(button("全員のノート"));
      expect(rows().sort()).toEqual(["B", "On the Web", "Peer work"]); // one's own too, but no draft
      expect(row("Peer work").textContent).toContain("Peer");
      await click(button("リソース"));
      expect(rows()).toEqual(["Reagent"]);
      expect(text(".list h3")).toBe("試薬");
      expect(text(".foot")).toBe(""); // connected is the usual case, and says nothing
    });
  });

  it("a status is a dot in its colour, or its name where the colour is not known; a lock is said once", async () => {
    await withHandlers(
      {
        ...lists,
        "notes.list": () => [
          summary({ meta: { status: "Unheard of" } }),
          summary({ path: "b.md", title: "B", status: "blockedLocked", entityId: 7 }),
          summary({ path: "c.md", title: "C", status: "blockedLocked", entityId: 9 }),
        ],
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items"
            ? []
            : [
                remoteRow(7, "B", { locked: true }),
                remoteRow(9, "C"),
                remoteRow(10, "Web", { statusTitle: "Running" }),
              ],
      },
      async () => {
        await reload();
        const dot = row("Web").querySelector<HTMLElement>(".st-dot")!;
        expect([dot.getAttribute("role"), dot.getAttribute("aria-label"), dot.title]).toEqual([
          "img",
          "状態: Running",
          "Running",
        ]);
        expect(dot.querySelector<HTMLElement>(".sd")!.style.background).toBe("rgb(41, 174, 185)");
        expect(row("Web").textContent).not.toContain("Running");
        expect(row("A").querySelector(".st-dot")).toBeNull();
        expect(row("A").querySelector(".s")!.textContent).toContain("Unheard of");
        expect(signs("B")).toContain("ロック中");
        expect(row("B").textContent).not.toContain("ロック中");
        expect(signs("C")).not.toContain("ロック中");
        expect(row("C").textContent).toContain("ロック中");
      },
    );
  });

  it("the bar of an entry says only what is out of the ordinary", async () => {
    let locked = 0;
    await withHandlers(
      { ...lists, "remote.view": (p: { id: number }) => ({ ...view(p), entity: { ...view(p).entity, locked } }) },
      async () => {
        await reload();
        await click(row("On the Web"));
        const id = $(".main > .bar b")!;
        expect([id.textContent, id.title, id.nextElementSibling!.textContent]).toEqual(["#9", "実験 #9", ""]);
        locked = 1;
        await reload();
        await click(row("On the Web"));
        expect($(".main > .bar b")!.nextElementSibling!.textContent).toBe("閲覧のみ");
      },
    );
  });

  it("searches everything at once by title, #ID, author and tag; ⌘K gets there, Esc clears", async () => {
    await withHandlers(lists, async () => {
      await reload();
      await key({ key: "k", metaKey: true });
      await wait(10);
      const input = $<HTMLInputElement>(".find input")!;
      expect(document.activeElement).toBe(input);
      for (const [q, found] of [
        ["#7", ["B", "Reagent"]],
        ["peer", ["Peer work"]],
        ["xrd", ["Peer work"]],
      ] as const) {
        await type(input, q);
        await wait();
        expect(rows(), q).toEqual(found);
      }
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(input.value).toBe("");
    });
  });

  it("a colleague's entry is only read: it can be commented on and duplicated, not edited", async () => {
    const calls: [string, unknown][] = [];
    let comments: object[] = [];
    await withHandlers(
      {
        ...lists,
        "comments.list": () => comments,
        "comments.add": (p: { comment: string }) => {
          calls.push(["comment", p]);
          comments = [{ id: 1, comment: p.comment, fullname: "Owner", created_at: "2026-12-27 10:00:00" }];
          return comments;
        },
        "remote.duplicate": (p) => {
          calls.push(["duplicate", p]);
          return { path: PATH };
        },
      },
      async () => {
        await reload();
        await click(button("全員のノート"));
        await click(row("Peer work"));
        expect(text(".main h1.title")).toBe("Entry 8");
        expect(text(".main > .bar")).toContain("閲覧のみ");
        expect(button("編集する")).toBeUndefined();
        expect(reports.at(-1)?.remote).toEqual({ entityType: "experiments", id: 8 });
        const say = $<HTMLInputElement>(".main .say input")!;
        await type(say, "再現できました");
        await act(async () => {
          say.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        });
        await wait();
        expect(calls).toEqual([["comment", { entityType: "experiments", id: 8, comment: "再現できました" }]]);
        expect(text(".main .timeline p")).toBe("再現できました");
        expect(say.value).toBe("");
        await click(button("その他"));
        await click(button("複製して新しい下書きを作成"));
        expect(calls.at(-1)).toEqual(["duplicate", { entityType: "experiments", id: 8 }]);
        expect(title().value).toBe("A");
      },
    );
  });

  it("編集する checks out an entry written on the Web and opens the note", async () => {
    const got: unknown[] = [];
    await withHandlers(
      {
        ...lists,
        "notes.checkout": (p) => {
          got.push(p);
          return { path: PATH };
        },
      },
      async () => {
        await reload();
        await click(row("On the Web"));
        await click(button("編集する"));
        expect(got).toEqual([{ entityType: "experiments", id: 9 }]);
        expect($(".main h1.title")).toBeNull();
        expect(title().value).toBe("A");
      },
    );
  });

  it("左＝書く紙、右＝見る紙: links open on the right with a way back, the list always opens on the left", async () => {
    disk = `${TEXT}\n[nine](experiments/9) [eight](experiments/8)\n`;
    await withHandlers(lists, async () => {
      await reload();
      const [field, body] = [title(), $(".ProseMirror")!];
      const link = (t: string) => [...body.querySelectorAll("a")].find((a) => a.textContent === t)!;
      await type(field, "Unsaved");
      await click(link("nine"));
      expect(text(".pane.ref h1.title")).toBe("Entry 9");
      expect($(".frame")!.classList.contains("off")).toBe(false); // the list stays
      expect([title(), $(".ProseMirror")]).toEqual([field, body]);
      expect(field.value).toBe("Unsaved");
      expect(saves).toEqual([]);
      expect(button("前の参照に戻る")).toBeUndefined();
      await click(link("eight"));
      expect(text(".pane.ref h1.title")).toBe("Entry 8");
      await click(button("前の参照に戻る"));
      expect(text(".pane.ref h1.title")).toBe("Entry 9");
      await click(button("書いているノートにリンクを挿入"));
      await wait(AUTOSAVE_MS);
      expect(disk).toContain("[On the Web](experiments/9)");

      // ⌥ or not, two sheets or one: a row of the list goes to the left
      await act(async () => {
        row("B").dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true }));
      });
      await wait();
      expect(JSON.parse(localStorage.getItem("elabox.note")!)).toBe("b.md");
      expect(text(".pane.ref h1.title")).toBe("Entry 9");
      await click(button("ページ全体で開く"));
      expect(text(".main h1.title")).toBe("Entry 9");
      expect($(".pane.ref.open")).toBeNull();
      await click(button("横に並べる"));
      expect($(".main > .note-editor")!.hidden).toBe(false);
      expect(text(".pane.ref h1.title")).toBe("Entry 9");
      await key({ key: "Escape" });
      await wait(400);
      expect($(".pane.ref h1")).toBeNull();
    });
  });

  it("reading an entry over the note keeps the editor; shortcuts work inside the entry's text", async () => {
    await withHandlers(lists, async () => {
      await reload();
      const body = $(".ProseMirror")!;
      await click(row("On the Web"));
      expect($(".note-editor")!.hidden).toBe(true);
      const frame = $<HTMLIFrameElement>("iframe.html-body")!;
      await act(async () => {
        frame.dispatchEvent(new Event("load"));
      });
      await act(async () => {
        frame.contentDocument!.dispatchEvent(
          new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }),
        );
      });
      expect($(".modal.set")).not.toBeNull();
      await key({ key: ",", metaKey: true });
      await click(button("書いていたノートに戻る"));
      expect($(".note-editor")!.hidden).toBe(false);
      expect($(".ProseMirror")).toBe(body);
    });
  });

  it("says when eLabFTW cannot be reached", async () => {
    const session = handlers["session.info"]!({} as never) as object;
    await withHandlers({ "session.info": () => ({ ...session, online: false }) }, async () => {
      await reload();
      expect(text(".foot")).toBe("eLabFTW に接続できません");
      expect($(".foot [role=status]")!.title).toBe("https://elab.example");
    });
  });
});

describe("sorting, filtering and the width of the navigator", () => {
  const lists = {
    "notes.list": () => [summary({ meta: { tags: ["Pd"], status: "Running", date: "2026-12-01" } })],
    "remote.list": ({ entityType }: { entityType: string }) =>
      entityType === "items"
        ? []
        : [
            remoteRow(9, "On the Web", { statusTitle: "Done", categoryTitle: "Synthesis", tags: ["Pd", "xrd"] }),
            remoteRow(10, "Bare", { locked: true }),
          ],
    "remote.view": view,
  };
  const rows = () => [...host.querySelectorAll(".list .row .t")].map((t) => t.textContent);
  const pick = async (menu: string, label: string) => {
    if (!$(".popv")) await pointerClick(button(menu));
    await click([...document.querySelectorAll(".popv .mi")].find((b) => b.textContent === label)!);
  };

  it("sorts from the menu and remembers it", async () => {
    await withHandlers(lists, async () => {
      await reload();
      expect(rows()).toEqual(["A", "On the Web", "Bare"]); // the draft is in progress, over the days
      await pick("並び替え", "日付が古い順");
      expect(rows()[0]).toBe("A");
      await pick("並び替え", "タイトル順");
      expect(rows()).toEqual(["A", "Bare", "On the Web"]);
      await reload();
      expect(rows()).toEqual(["A", "Bare", "On the Web"]);
      await pick("並び替え", "ステータス順");
      expect([...host.querySelectorAll(".list h3")].map((h) => h.textContent)).toEqual(["Done", "Running", "その他"]);
    });
  });

  const chips = () => [...document.querySelectorAll(".chip")].map((c) => c.textContent);
  const option = (label: string) =>
    [...document.querySelectorAll(".popv .mi")].find((b) => b.querySelector(".el")?.textContent === label);

  it("filters from the menu, which counts what each value would show; each chip takes its filter away", async () => {
    await withHandlers(lists, async () => {
      await reload();
      await pointerClick(button("絞り込み"));
      expect(option("#Pd")!.textContent).toBe("#Pd2");
      expect(option("Running")!.textContent).toBe("Running1");
      expect(button("条件を探す")).toBeUndefined(); // few enough to see
      await click(option("#Pd")!);
      expect(rows().sort()).toEqual(["A", "On the Web"]);
      expect(option("Webのみ")!.textContent).toBe("Webのみ1"); // Bare has no such tag
      await click(option("Running")!);
      expect(rows()).toEqual(["A"]);
      expect(chips()).toEqual(["#Pd", "Running"]);
      await click(button("Pd の絞り込みを外す"));
      expect(rows()).toEqual(["A"]);
      await click(option("#Pd")!);
      await click($(".chips .clear")!);
      expect(rows()).toHaveLength(3);
      expect(chips()).toEqual([]);
      await click(option("Webのみ")!);
      expect(rows().sort()).toEqual(["Bare", "On the Web"]);
      await click(option("Synthesis")!);
      expect(rows()).toEqual(["On the Web"]);
      await click(option("すべて解除")!);
      expect(rows()).toHaveLength(3);
    });
  });

  it("with many values there is a field to find one; the rest unfold", async () => {
    const tags = Array.from({ length: 30 }, (_, i) => `tag-${i}`);
    await withHandlers({ ...lists, "notes.list": () => [summary({ meta: { tags } })] }, async () => {
      await reload();
      await pointerClick(button("絞り込み"));
      const shown = () =>
        [...document.querySelectorAll(".popv .mi .el")].filter((e) => e.textContent!.startsWith("#tag"));
      expect(shown().length).toBeLessThan(10);
      await type($<HTMLInputElement>(".popv input")!, "tag-29");
      expect(shown().map((e) => e.textContent)).toEqual(["#tag-29"]);
      await type($<HTMLInputElement>(".popv input")!, "");
      await click([...document.querySelectorAll(".popv .mi")].find((e) => e.textContent?.startsWith("ほか"))!);
      expect(shown()).toHaveLength(30);
    });
  });

  it("a search and the filters hold together, for words inside the text too", async () => {
    const hit = (kind: "local" | "remote", ref: string, id: number | null) => ({
      kind,
      ref,
      id,
      title: "",
      snippet: "a [needle] here",
      entityType: "experiments",
    });
    let needleHits = [hit("local", PATH, null), hit("remote", "experiments/9", 9), hit("remote", "experiments/10", 10)];
    const search = () => needleHits;
    await withHandlers(
      {
        ...lists,
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items"
            ? [remoteRow(77, "Catalyst needle", { entityType: "items", fullname: "Peer", userid: 2, tags: ["cat"] })]
            : (lists["remote.list"]({ entityType }) as object[]),
        search,
      },
      async () => {
        await reload();
        await type($<HTMLInputElement>(".find input")!, "needle");
        await wait(200);
        expect(rows().sort()).toEqual(["A", "Bare", "Catalyst needle", "On the Web"]);
        expect([...host.querySelectorAll(".list h3")].map((h) => h.textContent)).toEqual(["リソース", "本文に含む"]);
        await pointerClick(button("絞り込み"));
        expect(option("#cat")!.textContent).toBe("#cat1"); // global search facets include matched resources & authors
        expect(option("Peer")!.textContent).toBe("Peer1");
        await click(option("#Pd")!);
        expect(rows().sort()).toEqual(["A", "On the Web"]);
        await click(option("Done")!);
        expect(rows()).toEqual(["On the Web"]);
        expect(chips()).toEqual(["#Pd", "Done"]);
        await click($(".chips .clear")!);
        needleHits = [hit("remote", "experiments/9", 9)];
        act(() => emit({ type: "notes.changed", path: PATH }));
        await wait(220);
        expect(rows().sort()).toEqual(["Catalyst needle", "On the Web"]);
        if (!$(".popv")) await pointerClick(button("絞り込み"));
        await click(option("#Pd")!);
        await click(option("Done")!);
        await type($<HTMLInputElement>(".find input")!, "bare");
        expect(rows()).toEqual([]);
        expect(text(".list .none")).toBe("条件に合うものはありません");
      },
    );
  });

  it("a click on a row, on its tag too, only opens it; tags are named only when they are the reason", async () => {
    await withHandlers(lists, async () => {
      await reload();
      expect(row("On the Web").textContent).not.toContain("Pd");
      expect(row("On the Web").querySelectorAll("button")).toHaveLength(1);
      await type($<HTMLInputElement>(".find input")!, "#xr");
      const tag = [...row("On the Web").querySelectorAll(".s .el")].find((t) => t.textContent === "#xrd")!;
      expect(row("On the Web").textContent).not.toContain("#Pd");
      await click(tag);
      expect(text(".main h1.title")).toBe("Entry 9");
      expect(chips()).toEqual([]);
    });
  });

  it("draws a long list as it is scrolled", async () => {
    const many = Array.from({ length: 450 }, (_, i) => remoteRow(100 + i, `E${i}`));
    await withHandlers(
      { ...lists, "remote.list": (p: { entityType: string }) => (p.entityType === "items" ? [] : many) },
      async () => {
        await reload();
        expect(rows()).toHaveLength(200);
        await act(async () => void $(".list")!.dispatchEvent(new Event("scroll", { bubbles: true })));
        expect(rows()).toHaveLength(400);
      },
    );
  });

  it("shows the status in its colour and a lock", async () => {
    await withHandlers(lists, async () => {
      await reload();
      expect(row("A").querySelector(".st-dot i")!.getAttribute("style")).toMatch(/29AEB9|41, 174, 185/i);
      expect(row("Bare").querySelector('[aria-label="ロック中"]')).not.toBeNull();
      expect(row("A").querySelector('[aria-label="ロック中"]')).toBeNull();
    });
  });

  it("is dragged between 220 and 440 px, keeps the width, and a double click resets it", async () => {
    let held = false;
    Object.assign(HTMLElement.prototype, {
      setPointerCapture: () => (held = true),
      hasPointerCapture: () => held,
    });
    const width = () => $(".side")!.style.getPropertyValue("--side-width");
    const pointer = (name: string, clientX = 0) =>
      act(async () => {
        $(".grip")!.dispatchEvent(new MouseEvent(name, { bubbles: true, cancelable: true, clientX }));
      });
    expect(width()).toBe("264px");
    await pointer("pointermove", 300);
    expect(width()).toBe("264px"); // not pressed
    await pointer("pointerdown", 264);
    for (const [x, w] of [
      [330, "330px"],
      [900, "440px"],
      [10, "220px"],
      [350, "350px"],
    ] as const) {
      await pointer("pointermove", x);
      expect(width()).toBe(w);
    }
    await reload();
    expect(width()).toBe("350px");
    await pointer("dblclick");
    expect(width()).toBe("264px");
  });
});

describe("the overview", () => {
  const lists = {
    "notes.list": () => [
      summary({ meta: { status: "Running", category: "Synthesis", tags: ["Pd"], date: "2026-12-01" } }),
      summary({ path: "b.md", title: "B", entityId: 7, status: "modified" }),
    ],
    "remote.list": ({ entityType }: { entityType: string }) =>
      entityType === "items"
        ? []
        : [remoteRow(7, "B"), remoteRow(8, "Peer work", { fullname: "Peer", userid: 2, tags: ["xrd"] })],
    "remote.view": view,
    "notes.open": ({ path }: { path: string }) => ({
      path,
      text: path === PATH ? disk : "---\ntitle: B\n---\nbody of B\n",
      sha256: path === PATH ? sha(disk) : "sha:b",
      meta: {},
      summary: path === PATH ? summary() : summary({ path, title: "B", entityId: 7, status: "modified" }),
      assets: [],
    }),
    "steps.list": ({ path }: { path: string }) =>
      path === "b.md" ? [{ id: null, localIndex: 0, body: "weigh", finished: false, pending: false }] : [],
  };
  const rows = () => [...host.querySelectorAll(".list tbody .t")].map((t) => t.textContent);
  const wide = () => $(".frame")!.classList.contains("wide");
  const toggle = () => key({ key: "|", code: "Backslash", metaKey: true, shiftKey: true });
  const heading = (label: string) =>
    [...host.querySelectorAll<HTMLElement>(".list thead th")].find((h) => h.textContent === label)!;
  const enter = async (el: Element) => {
    await act(async () => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await wait();
  };

  it("takes the place of the note, which stays mounted; columns sort, and search and filters go on", async () => {
    await withHandlers(lists, async () => {
      await reload();
      const [field, body] = [title(), $(".ProseMirror")!];
      await type(field, "Unsaved");
      await toggle();
      expect(wide()).toBe(true);
      expect($(".pane.main")!.hidden).toBe(true);
      expect([title(), $(".ProseMirror")]).toEqual([field, body]);
      await click(button("全員のノート"));
      expect([...host.querySelectorAll(".list thead th")].map((h) => h.textContent)).toEqual([
        "状態",
        "タイトル",
        "カテゴリ",
        "著者",
        "日付",
        "タグ",
        "",
      ]);
      expect(row("Peer work").textContent).toContain("#xrd");
      await click(heading("タイトル").querySelector("button")!);
      expect(rows()).toEqual(["B", "Peer work"]);
      expect(heading("タイトル").getAttribute("aria-sort")).toBe("ascending");
      await click(heading("タイトル").querySelector("button")!);
      expect(rows()).toEqual(["Peer work", "B"]);
      await type($<HTMLInputElement>(".find input")!, "peer");
      expect(rows()).toEqual(["Peer work"]);
      expect($(".tools")).not.toBeNull();
      await toggle();
      expect(wide()).toBe(false);
      expect($(".pane.main")!.hidden).toBe(false);
      expect(title()).toBe(field);
      expect(field.value).toBe("Unsaved");
    });
  });

  it("a click looks at a row on the right, a second one opens it", async () => {
    await withHandlers(lists, async () => {
      await reload();
      await click(button("一覧を広げる (Ctrl+Shift+\\)"));
      await click(row("B"));
      expect(wide()).toBe(true);
      expect(text(".pane.ref h1.title")).toBe("B");
      expect(row("B").classList.contains("sel")).toBe(true);
      expect(text(".pane.ref .step")).toBe("weigh");
      expect($<HTMLButtonElement>(".pane.ref .step")!.disabled).toBe(true); // only to look at
      expect($(".pane.ref .addin")).toBeNull();
      expect($(".pane.ref .say")).toBeNull();
      await click(button("全員のノート"));
      await click(row("Peer work"));
      expect(text(".pane.ref h1.title")).toBe("Entry 8");
      expect($(".pane.ref .say")).toBeNull(); // overview preview is read-only: no comment composer
      await click(button("自分のノート"));
      expect(JSON.parse(localStorage.getItem("elabox.note")!)).toBe(PATH);
      await click(row("A"));
      expect(text(".pane.ref h1.title")).toBe("A");
      expect($(".pane.ref .say")).toBeNull(); // unpublished draft has no comment form either
      expect(host.querySelectorAll(".list .sel")).toHaveLength(1);
      await click(row("B"));
      await click(row("B"));
      await wait(20);
      expect(wide()).toBe(false);
      expect(title().value).toBe("B");
      expect($(".pane.ref.open")).toBeNull();
    });
  });

  it("opens from the button of the preview and with Enter as well", async () => {
    await withHandlers(lists, async () => {
      await reload();
      await click(button("全員のノート"));
      await toggle();
      await click(row("Peer work"));
      expect(text(".pane.ref h1.title")).toBe("Entry 8");
      expect(reports.at(-1)?.remote).toEqual({ entityType: "experiments", id: 8 });
      await click(button("開く"));
      expect(wide()).toBe(false);
      expect(text(".main h1.title")).toBe("Entry 8");
      await toggle();
      await click(row("B"));
      expect(button("編集")).toBeDefined();
      await enter(row("B"));
      await wait(20);
      expect(wide()).toBe(false);
      expect(title().value).toBe("B");
    });
  });

  it("Esc goes back one layer at a time: menu, search text, preview, overview", async () => {
    await withHandlers(lists, async () => {
      await reload();
      const body = $(".ProseMirror")!;
      const esc = async (at: EventTarget = document.body) => {
        await act(async () => {
          at.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        });
        await wait();
      };
      await toggle();
      await click(row("B"));
      const input = $<HTMLInputElement>(".find input")!;
      input.focus();
      await type(input, "b");
      await pointerClick(button("絞り込み"));
      const open = () => [$(".popv") !== null, input.value, $(".pane.ref.open") !== null, wide()];
      expect(open()).toEqual([true, "b", true, true]);
      await esc();
      expect(open()).toEqual([false, "b", true, true]);
      input.focus();
      await esc(input);
      expect(open()).toEqual([false, "", true, true]);
      await esc(input);
      expect(open()).toEqual([false, "", false, true]);
      await esc(input);
      expect(open()).toEqual([false, "", false, false]);
      expect($(".ProseMirror")).toBe(body);
    });
  });
});

describe("links of a note", () => {
  const lists = {
    "remote.list": ({ entityType }: { entityType: string }) =>
      entityType === "items"
        ? [remoteRow(3, "Reagent", { entityType: "items" })]
        : [remoteRow(7, "A", { locked: true }), remoteRow(9, "Nine"), remoteRow(8, "Eight")],
    "remote.view": view,
  };
  const section = (title: string) =>
    [...document.querySelectorAll<HTMLElement>(".sec")].find((s) => s.querySelector("h3")?.textContent === title);
  const lines = (title: string) => [...(section(title)?.querySelectorAll(".nm") ?? [])].map((l) => l.textContent);

  it("are added by search, opened on the right, and removed with a way back; one in the text is only shown", async () => {
    disk = `${TEXT}\n[eight](experiments/8)\n`;
    await withHandlers(lists, async () => {
      await reload();
      expect(lines("リンク")).toEqual(["Eight"]);
      expect(section("リンク")!.textContent).toContain("本文中");
      expect(button("Eight へのリンクを外す")).toBeUndefined();
      await pointerClick(button("リンクを追加"));
      await type($<HTMLInputElement>('[aria-label="リンクする記録を検索"]')!, "reag");
      await click([...document.querySelectorAll(".popv .mi")].find((b) => b.textContent?.includes("Reagent"))!);
      await wait(AUTOSAVE_MS);
      expect(disk).toMatch(/links:\s*(\[ ?|\n\s*- )items\/3/);
      expect(lines("リンク")).toEqual(["Reagent", "Eight"]);
      await click([...section("リンク")!.querySelectorAll(".nm")][0]!);
      expect(text(".pane.ref h1.title")).toBe("Entry 3");
      await click(button("Reagent へのリンクを外す"));
      await wait(AUTOSAVE_MS);
      expect(disk).not.toContain("items/3");
      await pointerClick(button("リンクを追加"));
      await click([...document.querySelectorAll(".popv .mi")].find((b) => b.textContent?.includes("Nine"))!);
      await wait(AUTOSAVE_MS);
      expect(disk).toContain("experiments/9");
      await click($(".toast button")!);
      await wait(AUTOSAVE_MS);
      expect(disk).toContain("items/3");
      expect(disk).toContain("experiments/9");
    });
  });

  it("without any there is only a button for the first one", async () => {
    await withHandlers(lists, async () => {
      await reload();
      expect(section("リンク")).toBeUndefined();
      expect($(".adders")!.textContent).toContain("リンク");
      await pointerClick(button("リンクを追加"));
      await click([...document.querySelectorAll(".popv .mi")].find((b) => b.textContent?.includes("Nine"))!);
      expect(lines("リンク")).toEqual(["Nine"]);
      expect($(".adders")?.textContent ?? "").not.toContain("リンク");
    });
  });

  it("参照元 joins eLabFTW's back links and local notes, under an entry and under its note; a lock is named", async () => {
    const back = (p: { id: number }) => ({
      ...view(p),
      entity: { ...view(p).entity, related_items_links: [{ entityid: 3, title: "Reagent" }] },
    });
    const bound = summary({ entityId: 7, status: "published" });
    const notes = () => [bound, summary({ path: "d.md", title: "Draft", refs: ["experiments/7", "experiments/9"] })];
    const openA = handlers["notes.open"]!;
    await withHandlers(
      {
        ...lists,
        "remote.view": back,
        "notes.list": notes,
        "notes.open": (p) => ({ ...(openA(p) as object), summary: bound }),
      },
      async () => {
        await reload();
        expect(lines("参照元")).toEqual(["Reagent", "Draft"]);
        expect(text(".note-editor .bar .locked")).toBe("ロック中");
        await click(row("Nine"));
        const main = [...document.querySelectorAll<HTMLElement>(".main .sec")].filter((s) => !s.closest("[hidden]"));
        expect(main.find((s) => s.textContent?.startsWith("参照元"))!.textContent).toContain("Draft");
      },
    );
  });
});

describe("a note as a whole", () => {
  const menu = async (label: string) => {
    await click(button("その他"));
    await click(button(label));
  };
  const items = async () => {
    await click(button("その他"));
    const all = [...document.querySelectorAll(".popv .mi")].map((b) => b.textContent);
    await click(button("その他"));
    return all;
  };

  it("is duplicated after its edits are saved, and the copy opens on the left", async () => {
    const made = { path: "exp/copy.md", text: "---\ntitle: A のコピー\n---\nx\n", sha256: "s", meta: {}, assets: [] };
    const openA = handlers["notes.open"]!;
    const seen: boolean[] = [];
    await withHandlers(
      {
        "notes.duplicate": () => {
          seen.push(disk.includes("Edited"));
          return made;
        },
        "notes.open": (p: { path: string }) =>
          p.path === made.path ? { ...made, summary: summary({ path: made.path }) } : openA(p as never),
      },
      async () => {
        await type(title(), "Edited");
        await menu("複製して新しい下書きを作成");
        await wait(20);
        expect(seen).toEqual([true]);
        expect(title().value).toBe("A のコピー");
        expect(JSON.parse(localStorage.getItem("elabox.note")!)).toBe(made.path);
      },
    );
  });

  it("a draft is deleted only after confirming with the hash seen before opening the dialog", async () => {
    const gone: unknown[] = [];
    await withHandlers(
      {
        "notes.delete": (p) => {
          gone.push(p);
          return { ok: true };
        },
      },
      async () => {
        expect(await items()).not.toContain("Web の最新を取り込む");
        const beforeSha = sha(TEXT);
        await menu("下書きを削除");
        expect(gone).toEqual([]);
        // another device edits the file while the confirmation dialog is open
        disk = `${TEXT}\nexternal change\n`;
        emit({ type: "notes.changed", path: PATH });
        await wait(30);
        const confirm = [...document.querySelectorAll<HTMLButtonElement>(".modal button")].find(
          (b) => b.textContent === "削除",
        )!;
        await click(confirm);
        await wait(20);
        expect(gone).toEqual([{ path: PATH, openSha256: beforeSha }]);
        expect($(".note-editor")).toBeNull();
        expect(JSON.parse(localStorage.getItem("elabox.note") ?? "null")).toBeNull();
      },
    );
  });

  it("pulls the Web's version, which can be undone", async () => {
    const openA = handlers["notes.open"]!;
    const bound = summary({ entityId: 7, status: "published" });
    await withHandlers(
      {
        "notes.open": (p) => ({ ...(openA(p) as object), summary: bound }),
        "notes.pull": () => {
          disk = TEXT.replace("Hello", "From the Web");
          emit({ type: "notes.changed", path: PATH });
          return {};
        },
      },
      async () => {
        await reload();
        expect(await items()).not.toContain("下書きを削除");
        await menu("Web の最新を取り込む");
        await wait(50);
        expect(text(".tiptap")).toContain("From the Web");
        expect($(".agent")).toBeNull();
        expect(text(".toast")).toContain("Web の最新の内容を取り込みました");
        await click($(".toast button")!);
        await wait(AUTOSAVE_MS);
        expect(disk).toBe(TEXT);
      },
    );
  });

  it("a draft changes between experiment and resource", async () => {
    const set: unknown[] = [];
    let entityType: NoteSummary["entityType"] = "experiments";
    const openA = handlers["notes.open"]!;
    await withHandlers(
      {
        "notes.open": (p) => ({ ...(openA(p) as object), summary: summary({ entityType }) }),
        "notes.setMeta": (p: { meta: { entity: typeof entityType } }) => {
          set.push(p.meta);
          entityType = p.meta.entity;
          return { ok: true, sha256: sha(disk) };
        },
      },
      async () => {
        expect(text(".note-editor .bar .id b")).toBe("下書き");
        await menu("リソースの下書きに変更");
        await wait(20);
        expect(text(".note-editor .bar .id b")).toBe("リソース下書き");
        await menu("実験の下書きに変更");
        await wait(20);
        expect(set).toEqual([{ entity: "items" }, { entity: "experiments" }]);
        expect(text(".note-editor .bar .id b")).toBe("下書き");
      },
    );
  });

  it("only a local draft step can be removed", async () => {
    let steps = [
      { id: null, localIndex: 0, body: "draft", finished: false, pending: false },
      { id: 4, localIndex: null, body: "sent", finished: false, pending: false },
    ];
    const removed: unknown[] = [];
    await withHandlers(
      {
        "steps.list": () => steps,
        "steps.removeLocal": (p) => {
          removed.push(p);
          steps = steps.slice(1);
          return steps;
        },
      },
      async () => {
        await reload();
        expect(button("手順「sent」を削除")).toBeUndefined();
        await click(button("手順「draft」を削除"));
        expect(removed).toEqual([{ path: PATH, localIndex: 0, body: "draft" }]);
        expect(document.querySelectorAll(".step")).toHaveLength(1);
      },
    );
  });
});

describe("tables and figures", () => {
  const cursor = async (el: Element) => {
    await act(async () => {
      $(".ProseMirror")!.focus();
      document.getSelection()!.collapse(el.firstChild ?? el, 0);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await wait(50);
  };

  const size = () => {
    const rows = [...document.querySelectorAll(".ProseMirror tr")];
    return [rows.length, rows[0]?.children.length];
  };
  const cells = () => [...document.querySelectorAll(".ProseMirror :is(td, th)")];
  /** The note with this table, its last cell under the pointer. */
  const table = async (md: string) => {
    await wait(AUTOSAVE_MS); // an unsaved note would not take it in
    await external(`---\ntitle: A\n---\n\n${md}\n`);
    saves = [];
    await hover(cells().at(-1)!);
  };
  const hover = async (el: Element) => {
    await act(async () => void el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    await wait(20);
  };
  const undo = () =>
    act(async () => {
      $(".ProseMirror")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
  const pointer = (label: string, name: string, at: number) =>
    act(async () => {
      button(label).dispatchEvent(
        new MouseEvent(name, { bubbles: true, cancelable: true, clientX: at, clientY: at, button: 0 }),
      );
    });
  /** Press the bar, move by `px`, look, and let go. */
  const drag = async (label: string, px: number) => {
    await pointer(label, "pointerdown", 500);
    await pointer(label, "pointermove", 500 + px);
    const ghost = text(".table-ghost");
    const during = size();
    await pointer(label, "pointerup", 500 + px);
    await click(button(label)); // the browser sends one after the press
    return { ghost, during };
  };
  beforeEach(() => {
    Object.assign(HTMLElement.prototype, { setPointerCapture: () => {} });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 60, 30));
  });
  afterEach(() => vi.restoreAllMocks());

  it("a click on the bar at the end adds a row or a column", async () => {
    expect(button("行を追加")).toBeUndefined();
    await cursor($(".ProseMirror td p")!);
    expect(size()).toEqual([2, 2]);
    await click(button("行を追加"));
    await click(button("列を追加"));
    expect(size()).toEqual([3, 3]);
    await wait(AUTOSAVE_MS);
    expect(disk).toMatch(/\| a \| +b \| +\|/);
    expect(document.querySelectorAll(".ProseMirror th")).toHaveLength(3);
  });

  it("a drag shows how many it adds, and is one save and one step of undo", async () => {
    await table("| a | b |\n|---|---|\n| 1 | 2 |");
    const before = disk;
    expect(await drag("行を追加", 28 * 3)).toEqual({ ghost: "+3", during: [2, 2] });
    expect(size()).toEqual([5, 2]);
    await wait(AUTOSAVE_MS);
    expect(saves).toHaveLength(1);
    expect((await drag("列を追加", 56 * 2)).ghost).toBe("+2");
    expect(size()).toEqual([5, 4]);
    expect(document.querySelectorAll(".ProseMirror th")).toHaveLength(4);
    expect($(".ProseMirror .tableWrapper")).not.toBeNull();
    await undo();
    expect(size()).toEqual([5, 2]);
    await undo();
    expect(size()).toEqual([2, 2]);
    await wait(AUTOSAVE_MS);
    expect(disk).toBe(before);
    expect((await drag("行を追加", 5)).ghost).toBe("0"); // moved, but not far enough for one
    expect(size()).toEqual([2, 2]);

    // A transverse swipe across the bottom bar is not a click, and an external shrink of the note does not crash TableHandles
    const swipe = (name: string, x: number, y: number) =>
      act(async () => {
        button("行を追加").dispatchEvent(
          new MouseEvent(name, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }),
        );
      });
    await swipe("pointerdown", 500, 500);
    await swipe("pointermove", 600, 501);
    await swipe("pointerup", 600, 501);
    await click(button("行を追加"));
    expect(size()).toEqual([2, 2]);

    // Pasting a merged HTML table expands colspan into rectangular GFM columns without losing cells on save
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, {
      clipboardData: {
        files: [],
        types: ["text/html", "text/plain"],
        getData: (t: string) =>
          t === "text/html"
            ? "<table><tr><th colspan='2'>Header</th></tr><tr><td>Left</td><td>CRITICAL</td></tr></table>"
            : "Header\nLeft\tCRITICAL",
      },
    });
    await act(async () => {
      $(".ProseMirror")!.dispatchEvent(paste);
    });
    await wait(AUTOSAVE_MS);
    expect(disk).toContain("CRITICAL");
    expect(disk).toMatch(/\| Header \| +\|/);

    await external("short\n");
    expect(button("行を追加")).toBeUndefined();
  });

  it("a drag inwards takes blank rows and columns away, and stops at anything written, a formula too", async () => {
    await table("| a |  |  |\n|---|---|---|\n| $x$ |  |  |\n|  |  |  |\n|  |  |  |");
    expect(await drag("行を追加", -1000)).toEqual({ ghost: "−2", during: [4, 3] });
    expect(size()).toEqual([2, 3]);
    expect((await drag("列を追加", -61)).ghost).toBe("−1");
    expect(size()).toEqual([2, 2]);
    expect((await drag("列を追加", -1000)).ghost).toBe("−1");
    expect(size()).toEqual([2, 1]);
    expect((await drag("列を追加", -1000)).ghost).toBe("0");
    await undo();
    expect(size()).toEqual([2, 2]);

    await table("| a | b |\n|---|---|\n|  | $y$ |\n|  | $z$ |");
    for (const bar of ["行を追加", "列を追加"]) expect((await drag(bar, -1000)).ghost).toBe("0");
    expect(size()).toEqual([3, 2]);

    await table("|  |  |\n|---|---|\n|  |  |\n|  |  |");
    await drag("行を追加", -1000);
    await drag("列を追加", -1000);
    expect(size()).toEqual([2, 1]); // the header, one row, one column
  });

  it("the menus act on the row and the column under the pointer; the header row stays the header", async () => {
    const menu = async (axis: "行" | "列") => {
      await click(button(`${axis}の操作`));
      return [...document.querySelectorAll<HTMLButtonElement>(".popv .mi")].filter((b) => !b.disabled);
    };
    const pick = async (axis: "行" | "列", label: string) => {
      await click((await menu(axis)).find((b) => b.textContent === label)!);
      await wait(20);
    };
    const labels = async (axis: "行" | "列") => {
      const all = (await menu(axis)).map((b) => b.textContent);
      await click(button(`${axis}の操作`));
      return all;
    };
    const written = () => cells().map((c) => c.textContent);
    await table("| a | b |\n|---|---|\n| 1 | 2 |");
    expect(await labels("行")).toEqual(["上に行を挿入", "下に行を挿入", "表を削除"]); // the last row under the header
    await hover(cells()[0]!);
    expect(await labels("行")).toEqual(["下に行を挿入", "表を削除"]);
    await pick("行", "下に行を挿入");
    expect(written()).toEqual(["a", "b", "", "", "1", "2"]);
    expect(document.querySelectorAll(".ProseMirror th")).toHaveLength(2);
    await hover(cells()[3]!);
    await pick("行", "この行を削除");
    await hover(cells()[3]!);
    await pick("列", "左に列を挿入");
    expect(written()).toEqual(["a", "", "b", "1", "", "2"]);
    await hover(cells()[0]!);
    await pick("列", "この列を削除");
    expect(written()).toEqual(["", "b", "", "2"]);
    await pick("列", "表を削除"); // the only block of the note
    expect(size()).toEqual([0, undefined]);
    expect(button("行の操作")).toBeUndefined();
    await wait(AUTOSAVE_MS);
    expect(disk).not.toContain("|");
  });

  it("a figure opens at full size from its menu and from the text of an entry", async () => {
    disk = "![plot](research:x/fig.svg)\n";
    await withHandlers(
      {
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items" ? [] : [remoteRow(9, "On the Web")],
        "remote.view": (p: { id: number }) => ({
          ...view(p),
          entity: { ...view(p).entity, uploads: [{ id: 5, real_name: "図.png", long_name: "l.png", filesize: 9 }] },
        }),
      },
      async () => {
        await reload();
        await click($(".figure-block img")!);
        await click(button("拡大表示"));
        expect(text(".modal.preview h2")).toBe("fig.svg");
        expect($<HTMLImageElement>(".modal.preview img")!.getAttribute("src")).toContain("fig.svg");
        await click(button("閉じる"));

        await click(row("On the Web"));
        const frame = $<HTMLIFrameElement>("iframe.html-body")!;
        await act(async () => {
          frame.dispatchEvent(new Event("load"));
        });
        const img = frame.contentDocument!.createElement("img");
        img.setAttribute("src", "/remote-upload/experiments/9/5");
        frame.contentDocument!.body.append(img);
        await click(img);
        expect(text(".modal.preview h2")).toBe("図.png");
        expect($<HTMLImageElement>(".modal.preview img")!.getAttribute("src")).toContain(
          "/remote-upload/experiments/9/5",
        );
        await click(button("閉じる"));
      },
    );
  });
});

describe("the folders in settings", () => {
  const folders = async () => {
    await key({ key: ",", metaKey: true });
    await click([...document.querySelectorAll(".settings-nav button")].find((b) => b.textContent!.startsWith("eLab"))!);
    return [...document.querySelectorAll<HTMLButtonElement>(".folder button")];
  };

  it("are chosen in the system's dialog in the desktop app; cancelling changes nothing", async () => {
    const asked: unknown[] = [];
    let answer: string | null = null;
    vi.stubGlobal("elaboxDesktop", {
      remoteUrl: null,
      pathForFile: () => "",
      pickFolder: async (from?: string) => {
        asked.push(from);
        return answer;
      },
    });
    const [notes, research] = await folders();
    const values = () => [...document.querySelectorAll<HTMLInputElement>(".folder input")].map((i) => i.value);
    await click(notes!);
    expect(values()).toEqual(["/ws", "/research"]);
    answer = "/new";
    await click(research!);
    expect(values()).toEqual(["/ws", "/new"]);
    expect(asked).toEqual(["/ws", "/research"]);
  });

  it("have no such button in a browser", async () => {
    expect(await folders()).toEqual([]);
  });
});

describe("the update button of the desktop app", () => {
  let state: DesktopUpdateState;
  let heard: ((s: DesktopUpdateState) => void) | undefined;
  let acts: string[];
  const off = vi.fn();
  /** The app in a desktop window whose updater is in this state. */
  const shown = async (over: Partial<DesktopUpdateState>) => {
    state = {
      enabled: true,
      status: "idle",
      currentVersion: "0.1.0-alpha.1",
      availableVersion: "0.1.0-alpha.2",
      releaseNotes: null,
      releaseUrl: "https://github.com/youthesame/elabox/releases/tag/v0.1.0-alpha.2",
      percent: null,
      installKind: "restart",
      error: null,
      ...over,
    };
    acts = [];
    vi.stubGlobal("elaboxDesktop", {
      remote: null,
      update: {
        get: async () => state,
        subscribe(cb: typeof heard) {
          heard = cb;
          return off;
        },
        act: async () => void acts.push(disk),
      },
    });
    await reload();
  };
  const pill = () => $<HTMLButtonElement>(".stop .update button");

  it("is not there in a browser, nor where the app cannot update itself", async () => {
    expect(pill()).toBeNull();
    await shown({ enabled: false });
    expect(pill()).toBeNull();
  });

  it("says what a click does, follows the updater, and stops listening with the list", async () => {
    await shown({ availableVersion: null });
    expect(pill()!.getAttribute("aria-label")).toBe("更新を確認");
    expect(pill()!.title).toContain("v0.1.0-alpha.1");
    await click(pill()!);
    expect(acts).toHaveLength(1);
    expect(text(".toast")).toBe("最新の版です");
    const said = async (over: Partial<DesktopUpdateState>) => {
      await act(async () => heard!({ ...state, ...over }));
      return [pill()!.getAttribute("aria-label"), pill()!.ariaDisabled === "true"];
    };
    const v = { availableVersion: "0.1.0-alpha.2" };
    expect(await said({ status: "checking" })).toEqual(["更新を確認中", true]);
    expect(pill()!.className).toContain("spin");
    expect(await said({ status: "error", error: { step: "check", message: "offline" } })).toEqual([
      "更新を確認できませんでした。もう一度試す",
      false,
    ]);
    expect(pill()!.title).toContain("offline");
    expect(await said({ ...v, status: "available", releaseNotes: "<p>a <script>x</script>&amp; b</p>" })).toEqual([
      "v0.1.0-alpha.2 をダウンロード",
      false,
    ]);
    expect(text(".update-pop p")).toContain("& b");
    expect($(".update-pop script")).toBeNull();
    expect(await said({ ...v, status: "downloading", percent: 40 })).toEqual(["更新をダウンロード中 40%", true]);
    expect($(".update-ring circle + circle")!.getAttribute("stroke-dashoffset")).toBe("60");
    const failed = (step: "download" | "open") => said({ ...v, status: "error", error: { step, message: "" } });
    expect(await failed("download")).toEqual(["更新をダウンロードできませんでした。もう一度試す", false]);
    expect(await failed("open")).toEqual(["インストーラを開けませんでした。もう一度ダウンロード", false]);
    off.mockClear();
    await act(async () => root.render(null));
    expect(off).toHaveBeenCalledOnce();
  });

  it("restarts only after asking, with the open note on disk", async () => {
    await shown({ status: "downloaded" });
    await type(title(), "Written just now");
    await click(pill()!);
    expect(text(".modal h2")).toBe("v0.1.0-alpha.2 を適用して再起動しますか");
    expect(acts).toEqual([]);
    await click($(".modal footer .ink")!);
    expect(acts).toEqual([expect.stringContaining("title: Written just now")]);
  });

  it("does not restart over a note that cannot be saved", async () => {
    await shown({ status: "downloaded" });
    await type(title(), "Mine");
    disk = TEXT.replace("world", "theirs");
    await click(pill()!);
    await click($(".modal footer .ink")!);
    expect(text(".modal .error")).toBe("ノートを保存できないため、中止しました");
    expect(acts).toEqual([]);
    await click(button("キャンセル"));
    expect($(".modal")).toBeNull();
  });

  it("opens the installer where the app cannot replace itself, and says what to do with it", async () => {
    await shown({ status: "downloaded", installKind: "open" });
    expect(pill()!.getAttribute("aria-label")).toBe("v0.1.0-alpha.2 のインストーラを開く");
    const downloaded = state;
    state = { ...state, status: "error", error: { step: "open", message: "no such file" } }; // when it is asked after the click
    await click(pill()!);
    expect(text(".toast") ?? "").not.toContain("elabox を終了してから");
    state = downloaded;
    await click(pill()!);
    expect(acts).toHaveLength(2);
    expect(text(".toast")).toContain("elabox を終了してから");
  });

  it("keeps the focus while it is busy, tells of a new version, and closes its popover with Escape", async () => {
    await shown({ status: "checking" });
    pill()!.focus();
    await click(pill()!);
    expect(acts).toEqual([]);
    expect(document.activeElement).toBe(pill());
    expect(text(".update [role=status]")).toBe("");
    await act(async () => heard!({ ...state, status: "available" }));
    expect(text(".update [role=status]")).toBe("elabox v0.1.0-alpha.2 があります");
    const escape = () =>
      act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
    await act(async () => $<HTMLAnchorElement>(".update-pop a")!.focus());
    await escape();
    expect($(".update-pop")).toBeNull();
    expect(document.activeElement).toBe(pill());
    await act(async () => pill()!.blur());
    await act(async () => pill()!.focus());
    expect($(".update-pop")).not.toBeNull();
  });
});

describe("the research folder", () => {
  const file = (path: string, kind: "file" | "dir" = "file") => ({ path, kind, size: 8, modifiedAt: "2026-12-20" });
  const tree: Record<string, ReturnType<typeof file>[]> = {
    "": [file("exp", "dir"), file("n.md")],
    "research:": [file("research:261124_frd", "dir"), file("research:261224_acene", "dir")],
    "research:261224_acene": [file("research:261224_acene/fig 1#a.svg"), file("research:261224_acene/run.csv")],
    "research:261124_frd": [file("research:261124_frd/x.txt")],
  };
  const listed: string[] = [];
  const list = {
    "files.list": ({ dir }: { dir: string }) => {
      listed.push(dir);
      return { dir, entries: tree[dir] ?? [], truncated: false };
    },
  };
  const fileRow = (name: string) =>
    [...document.querySelectorAll<HTMLElement>(".fr")].find((r) => r.textContent?.includes(name))!;

  it("references files where they are: a figure in the text, data under 添付, nothing uploaded", async () => {
    assets["research:261224_acene/run.csv"] = "t,x\n1,2\n";
    await withHandlers(list, async () => {
      await key({ key: "o", metaKey: true });
      expect(listed.at(-1)).toBe("research:");
      expect([...document.querySelectorAll(".fr")]).toHaveLength(2);
      await click(fileRow("261224_acene"));
      expect(listed.at(-1)).toBe("research:261224_acene"); // one folder at a time
      expect(text(".crumbs")).toContain("研究フォルダ261224_acene");
      await click(fileRow("run.csv"));
      expect(text(".pv thead")).toBe("tx");
      await click(button("添付に追加"));
      expect($(".modal")).toBeNull();
      await click(button("研究フォルダ"));
      await click(fileRow("fig 1#a.svg")); // it opens where browsing stopped
      await click(button("本文に挿入"));
      await wait(AUTOSAVE_MS);
      expect(disk).toMatch(/attachments:\s*(\[ ?|\n\s*- )"?research:261224_acene\/run\.csv/);
      expect(disk).toContain(
        '<figure><img src="research:261224_acene/fig 1%23a.svg"><figcaption></figcaption></figure>',
      );
      expect($<HTMLImageElement>(".figure-block img")!.getAttribute("src")).toContain(
        `path=${encodeURIComponent("research:261224_acene/fig 1#a.svg")}`,
      );
      expect(uploads).toEqual([]);
      expect(text(".sec")).toContain("run.csv");
      await click(button("添付から外す") ?? $(".sec .line .ib:last-of-type")!);
      await wait(AUTOSAVE_MS);
      expect(disk).not.toContain("run.csv");
    });
  });

  it("starts in the folder a note is about; with several, one click goes to each", async () => {
    let folders = ["261224_acene"];
    await withHandlers({ ...list, "notes.list": () => [summary({ folders })] }, async () => {
      await reload();
      await key({ key: "o", metaKey: true });
      expect(listed.at(-1)).toBe("research:261224_acene");
      await click(button("閉じる"));
      folders = ["261224_acene", "261124_frd"];
      await reload();
      await key({ key: "o", metaKey: true });
      const chips = [...document.querySelectorAll<HTMLElement>(".jump button")];
      expect(chips.map((b) => b.textContent)).toEqual(["研究フォルダ", "ノート", "261224_acene", "261124_frd"]);
      await click(chips[3]!);
      expect(fileRow("x.txt")).toBeTruthy();
      await click(chips[1]!);
      expect(document.querySelectorAll(".fr")).toHaveLength(1); // notes are not files here
      expect(button("外部アプリでこのフォルダを開く")).toBeTruthy();
      await click(chips[0]!);
      expect(button("外部アプリでこのフォルダを開く")).toBeUndefined(); // never the root of everything
    });
  });

  it("a click on a research link shows the file here; a figure written again is drawn again", async () => {
    const csv = "research:261224_acene/run (1).csv";
    assets[csv] = "t,x\n1,2\n";
    disk = `[data](research:261224_acene/run%20%281%29.csv)\n\n![plot](research:261224_acene/fig.svg)\n`;
    await reload();
    const winOpen = vi.spyOn(window, "open");
    await click($(".tiptap a")!);
    expect(text(".pane.ref .bar b")).toBe("run (1).csv");
    expect(text(".pane.ref thead")).toBe("tx");
    expect(winOpen).not.toHaveBeenCalled();
    await click(button("大きく表示"));
    expect(text(".modal.preview h2")).toBe("run (1).csv");
    expect(text(".modal.preview thead")).toBe("tx");
    await click(button("閉じる"));

    const src = () => $<HTMLImageElement>(".figure-block img")!.getAttribute("src")!;
    const before = src();
    expect(text(".figure-block figcaption")).toBe("plot");
    act(() => emit({ type: "file.changed", path: "research:261224_acene/other.svg" }));
    await wait();
    expect(src()).toBe(before);
    act(() => emit({ type: "file.changed", path: "research:261224_acene/fig.svg" }));
    await wait();
    expect(src()).toMatch(/&at=\d+$/);
    await wait(AUTOSAVE_MS);
    expect(saves).toEqual([]);
  });

  it("dropping onto the note: a file of the research folder stays where it is, anything else is copied into assets", async () => {
    const asked: string[] = [];
    const paths: Record<string, string> = {
      "fig 1.svg": "/research/261224_acene/fig 1.svg",
      "raw.zip": "/tmp/raw.zip",
    };
    vi.stubGlobal("elaboxDesktop", { pathForFile: (f: File) => paths[f.name] ?? "", remoteUrl: null });
    const refs = {
      "files.ref": ({ path }: { path: string }) => {
        asked.push(path);
        return { path: path.startsWith("/research/") ? `research:${path.slice(10)}` : null };
      },
    };
    await withHandlers(refs, async () => {
      const drop = async (list: File[]) => {
        const e = new Event("drop", { bubbles: true, cancelable: true });
        const items = list.map((f) => ({ kind: "file", getAsFile: () => f }));
        Object.assign(e, { dataTransfer: { types: ["Files"], items, files: list, getData: () => "" } });
        await act(async () => {
          $(".note-editor .scroll")!.dispatchEvent(e);
        });
        await wait(20);
      };
      await drop([new File(["<svg>"], "fig 1.svg")]);
      expect(uploads).toEqual([]);
      await drop([new File(["<SVG>"], "pasted.svg"), new File(["z"], "raw.zip")]);
      expect(uploads).toEqual([
        { dir: "exp/assets", name: "pasted.svg" },
        { dir: "exp/assets", name: "raw.zip" },
      ]);
      expect(asked).toEqual([paths["fig 1.svg"], paths["raw.zip"]]); // a file without a path is never asked about
      await wait(AUTOSAVE_MS);
      expect(disk).toContain('src="research:261224_acene/fig 1.svg"');
      expect(disk).toContain('src="assets/pasted.svg"');
      expect(disk).toMatch(/attachments:\s*(\[ ?|\n\s*- )assets\/raw\.zip/);
    });
  });
});

describe("eLabFTW に反映", () => {
  const approve = () => button("反映する");

  /** One publish of the open note, whose job ends as the test says. */
  const job = () => {
    const sent: { reviewId: string; approvalId: string }[] = [];
    let status: object = handlers["publish.status"]!({} as never) as object;
    const end = async (phase: string, outcome: string) => {
      status = { ...status, phase, entityId: 12, approval: { id: sent.at(-1)!.approvalId, outcome } };
      act(() => emit({ type: "publish.changed", path: PATH }));
      await wait(100);
    };
    return {
      sent,
      end,
      over: {
        "publish.status": () => status,
        "publish.approve": (p: { reviewId: string; approvalId: string }) => {
          sent.push(p);
          status = { ...status, phase: "running", approval: { id: p.approvalId, outcome: null } };
          return status;
        },
      },
    };
  };

  it("an idle job that was cancelled elsewhere is not called sent, and a failed one asks what to do", async () => {
    const j = job();
    await withHandlers(j.over, async () => {
      await click(button("eLabFTW に反映"));
      await click(approve());
      await j.end("idle", "cancelled");
      expect(text(".toast")).toBe("送信は取り消されました");
      expect($(".modal.pub")).not.toBeNull();
      await click(approve());
      await j.end("readFailed", "failed");
      expect(text(".ask h3")).toBe("送信が止まっています");
      expect(new Set(j.sent.map((s) => s.approvalId)).size).toBe(2);
    });
  });

  it("shows each file as the review froze it, under its whole path", async () => {
    const review = handlers["publish.review"]! as unknown as () => PublishReview;
    const row = { slotId: 1, relPath: "research:261224_acene/plots/fig.svg", realName: "fig.svg", sha256: "s" };
    await withHandlers(
      {
        "publish.review": () => ({
          ...review(),
          attachments: [{ ...row, action: "upload", uploadId: null }],
          blockers: ["disconnected attachment research:x/a.png"],
        }),
      },
      async () => {
        await click(button("eLabFTW に反映"));
        expect(text(".up .where")).toBe(row.relPath);
        expect($<HTMLImageElement>(".up img")!.getAttribute("src")).toMatch(/^\/review-asset\/r\d+\/1$/);
        expect(text(".modal .notice")).toBe("research:x/a.png のあるドライブが接続されていません");
      },
    );
  });

  it("shows the target in plain words, sends exactly that version, and says so", async () => {
    const j = job();
    await withHandlers(j.over, async () => {
      await click(button("eLabFTW に反映"));
      expect(text(".modal .kv")).toContain("新しい記録");
      expect(text(".modal .kv")).toContain("チーム閲覧・自分と管理者編集");
      expect(text(".modal")).not.toMatch(/SHA|slot|sha:|reviewId/);
      await click(approve());
      expect(j.sent).toEqual([{ reviewId: "r1", approvalId: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
      expect(text(".modal .body")).toContain("送信中です");
      await j.end("idle", "published");
      expect($(".modal")).toBeNull();
      expect(text(".toast")).toContain("#12 に反映しました");
    });
  });

  it("goes stale the moment the note differs from what is shown, and can be checked again", async () => {
    await click(button("eLabFTW に反映"));
    expect(approve().disabled).toBe(false);
    await type(title(), "A3"); // e.g. another window's edit reaching this editor
    expect(saves).toEqual([]);
    expect(approve().disabled).toBe(true);
    await click(button("もう一度確認"));
    expect(saves).toHaveLength(1);
    expect(reviews).toBe(2);
    expect(approve().disabled).toBe(false);
    act(() => emit({ type: "publish.changed", path: PATH })); // a Step added by the CLI
    await wait();
    expect(approve().disabled).toBe(true);
  });

  const conflict = (resolved: () => boolean) => ({
    "publish.status": () => ({
      phase: resolved() ? "idle" : "conflict",
      pending: [],
      inflight: null,
      entityId: 5,
      localChanged: true,
      approval: { id: "job-1", outcome: resolved() ? "cancelled" : "failed" },
    }),
    "publish.review": () => ({
      ...(review() as PublishReview),
      dest: { entityType: "experiments", entityId: 5 },
      remoteChanged: !resolved(),
      bodyHtml: { base: "<p>old text</p>", local: "<p>my text</p>", remote: "<p>web text</p>" },
    }),
  });
  const review = handlers["publish.review"]! as unknown as () => unknown;

  it("a Web edit asks for one decision; keeping the note's text leads to a fresh diff", async () => {
    const calls: unknown[] = [];
    let resolved = false;
    await withHandlers(
      {
        ...conflict(() => resolved),
        "publish.resolve": (p) => {
          calls.push(p);
          resolved = true;
          return { ok: true };
        },
      },
      async () => {
        await click(button("eLabFTW に反映"));
        expect(text(".ask h3")).toBe("Web でもこの記録が編集されています");
        expect(text(".ask .web ins")).toContain("web");
        expect(approve()?.classList.contains("ink")).not.toBe(true); // nothing can be sent yet
        await click(button("このノートの内容で反映する"));
        expect(calls).toEqual([{ path: PATH, action: "adoptRemote", approvalId: "job-1" }]);
        expect($(".ask")).toBeNull();
        expect(button("反映する").disabled).toBe(false);
      },
    );
  });

  it("taking the Web's version replaces the note without calling it an outside edit, and can be undone", async () => {
    await withHandlers(
      {
        ...conflict(() => false),
        "notes.pull": (p: { openSha256: string }) => {
          expect(p.openSha256).toBe(sha(TEXT));
          disk = TEXT.replace("Hello", "From the Web");
          emit({ type: "notes.changed", path: PATH });
          return {};
        },
      },
      async () => {
        await click(button("eLabFTW に反映"));
        await click(button("Web の最新の内容を取り込む"));
        await wait(50);
        expect($(".modal")).toBeNull();
        expect(text(".tiptap")).toContain("From the Web");
        expect($(".agent")).toBeNull();
        await click($(".toast button")!);
        await wait(AUTOSAVE_MS);
        expect(disk).toBe(TEXT);

        // Editing after pull prevents a lingering undo toast from wiping the new edit
        await click(button("eLabFTW に反映"));
        await click(button("Web の最新の内容を取り込む"));
        await wait(50);
        await type(title(), "Edited After Pull");
        await click($(".toast button")!);
        expect(title().value).toBe("Edited After Pull");
        expect(text(".toast")).toContain("取り込み後に編集されたため、元に戻せません");
      },
    );
  });

  it("names a state that waits for the user on the button, and a finished one as 反映済み", async () => {
    const openA = handlers["notes.open"]!;
    let status: NoteSummary["status"] = "needsReconciliation";
    await withHandlers(
      { "notes.open": (p) => ({ ...(openA(p) as object), summary: summary({ status, entityId: 5 }) }) },
      async () => {
        const show = async (s: typeof status) => {
          status = s;
          emit({ type: "publish.changed", path: PATH });
          await wait(100);
        };
        await show("needsReconciliation");
        expect(button("送信結果を確認")).toBeTruthy();
        await show("published");
        expect(button("反映済み")).toBeTruthy();
        await type(title(), "A4");
        expect(button("反映済み")).toBeUndefined();
        expect(button("eLabFTW に反映")).toBeTruthy();
      },
    );
  });
});

describe("around the note", () => {
  it("〜で開く: one folder at a click, none or several ask; unsaved edits are written first or nothing opens", async () => {
    const opened: unknown[] = [];
    let folders = ["261224_acene"];
    const items = () => [...document.querySelectorAll(".popv .mi")].map((b) => b.textContent);
    const pick = (label: string) =>
      click([...document.querySelectorAll(".popv .mi")].find((b) => b.textContent === label)!);
    await withHandlers(
      {
        "notes.list": () => [summary({ folders })],
        "companion.open": (p) => {
          opened.push(p);
          return { ok: true };
        },
      },
      async () => {
        await reload();
        await type(title(), "Flushed");
        expect(button("T3 Code で開く").title).toContain("261224_acene を開く");
        await click(button("T3 Code で開く"));
        expect(saves).toHaveLength(1);
        expect(opened).toEqual([{ id: "t3", dir: "research:261224_acene" }]);

        const arrow = $('[aria-label="開くフォルダとアプリを選ぶ"]')!;
        await pointerClick(arrow);
        expect([...document.querySelectorAll(".popv h4")].map((h) => h.textContent)).toEqual(["フォルダ", "アプリ"]);
        expect(items()).toEqual([
          "261224_acene",
          "ノートのフォルダ",
          "ほかのフォルダ…",
          ...DEFAULT_COMPANION.apps.map((a) => a.label),
          "MCP コマンドをコピー",
        ]);
        await pick("Antigravity");
        await pick("ノートのフォルダ");
        expect($(".popv")).toBeNull();
        expect(opened.at(-1)).toEqual({ id: "antigravity", dir: "" });
        expect(button("Antigravity で開く")).toBeTruthy();

        folders = ["261224_acene", "261124_frd"];
        await reload();
        await key({ key: "O", metaKey: true, shiftKey: true });
        expect(opened).toHaveLength(2); // several: it asks
        expect(items().slice(0, 2)).toEqual(folders);
        await pick("261124_frd");
        expect(opened.at(-1)).toEqual({ id: "antigravity", dir: "research:261124_frd" });
        folders = ["261224_acene"];
        await reload();
        opened.splice(0, 2);
        saves = [];

        await type(title(), "Conflicted");
        await external(TEXT.replace("Hello", "Theirs"));
        await key({ key: "O", metaKey: true, shiftKey: true });
        expect(opened).toHaveLength(1);
        await click(button("こちらの内容で上書き"));
        await key({ key: "O", metaKey: true, shiftKey: true });
        expect(opened).toHaveLength(2);
      },
    );
  });

  it("関連資料をオフライン用に保存 saves the note before the server reads its links", async () => {
    const seen: boolean[] = [];
    await withHandlers(
      {
        "remote.pinNoteLinks": () => {
          seen.push(disk.includes("title: Linked"));
          return { targets: [{ entityType: "items", id: 3 }], savedFiles: 3, skippedFiles: 1 };
        },
      },
      async () => {
        await type(title(), "Linked");
        await click(button("その他"));
        await click(button("関連資料をオフライン用に保存"));
        expect(seen).toEqual([true]);
        expect(text(".toast")).toContain("1 件をオフライン用に保存しました");
      },
    );
  });

  it("⌘, opens and closes settings; Esc in a filled field only leaves the field", async () => {
    let skills = DEFAULT_COMPANION.skills;
    const pairing: unknown[] = [];
    let relay: object = {
      workerUrl: null,
      connected: false,
      error: null,
      fingerprint: "f".repeat(43),
      pairingUrl: null,
      pairing: { open: false, expiresAt: null, pending: [] },
      devices: [],
      spa: { hash: null, gen: null },
    };
    const tab = (label: string) =>
      [...document.querySelectorAll(".settings-nav button")].find((b) => b.textContent === label)!;
    const esc = (el: Element) =>
      act(async () => {
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
    await withHandlers(
      {
        "companion.installSkill": () => {
          skills = [{ ...skills[0]!, installed: true, managed: true }];
          return { written: [skills[0]!.path], skipped: [], status: { ...DEFAULT_COMPANION, skills } };
        },
        "relay.status": () => relay,
        "relay.pairing": (p) => {
          pairing.push(p);
          return relay;
        },
      },
      async () => {
        await key({ key: ",", metaKey: true });
        expect(text(".modal h2")).toBe("設定");
        expect(text(".settings-nav")).toBe("外観eLabFTW と外部アプリほかの端末");
        await click(button("ライト"));
        expect(document.documentElement.dataset.theme).toBe("light");

        await click(tab("eLabFTW と外部アプリ"));
        expect([...document.querySelectorAll<HTMLInputElement>(".settings-main input")].map((i) => i.value)).toEqual([
          "/ws",
          "/research",
        ]);
        for (const s of ["https://elab.example", "Owner", "elabox here --json", DEFAULT_COMPANION.mcpCommand])
          expect(text(".settings-main")).toContain(s);
        expect(text(".set-skill .badge")).toBe("未インストール");
        await click(button("スキルをインストール / 更新"));
        expect(text(".set-skill .badge")).toBe("インストール済");

        await click(tab("ほかの端末"));
        const token = $<HTMLInputElement>('input[name="cfToken"]')!;
        token.focus();
        await type(token, "typed");
        await esc(token);
        expect($('input[name="cfToken"]')).toBe(token);
        expect(token.value).toBe("typed");
        expect(document.activeElement).not.toBe(token);
        relay = {
          ...relay,
          workerUrl: "https://w.workers.dev",
          pairingUrl: "https://w.workers.dev/s/x/#f",
          pairing: { open: true, expiresAt: null, pending: [] },
        };
        await click(tab("外観"));
        await click(tab("ほかの端末"));
        expect(pairing).toEqual([]);
        await click(button("端末をペアリング"));
        expect([...document.querySelectorAll(".modal h2")].map((h) => h.textContent)).toContain(
          "新しい端末を受け付けています",
        );
        await click(tab("外観")); // leaving the tab ends the pairing window
        expect(pairing).toEqual([{ open: true }, { open: false }]);

        await esc(document.body);
        expect($(".modal")).toBeNull();
        await key({ key: ",", metaKey: true });
        await key({ key: ",", metaKey: true });
        expect($(".modal")).toBeNull();
        expect(title().value).toBe("A");
      },
    );
  });

  it("ui.report carries the selection as Markdown or as lines; ui.openReview opens the publish sheet in the addressed view", async () => {
    expect(reports.at(-1)).toMatchObject({
      visible: true,
      note: { path: PATH, dirty: false, status: "saved", mode: "rich", selection: null },
      remote: null,
    });
    const pm = $(".ProseMirror")!;
    pm.focus();
    const p = pm.querySelector("p")!;
    const range = document.createRange();
    range.setStart(p.firstChild!, 0);
    range.setEnd(p.lastChild!, p.lastChild!.textContent!.length);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    act(() => void document.dispatchEvent(new Event("selectionchange")));
    await wait(120);
    expect(reports.at(-1)!.note?.selection?.blockMarkdown).toBe("Hello <sub>2</sub> world");

    await click(button("その他"));
    await click(button("Markdown のまま編集"));
    const raw = $<HTMLTextAreaElement>("textarea.raw")!;
    const at = raw.value.indexOf("Hello");
    raw.setSelectionRange(at, at + 5);
    act(() => void raw.dispatchEvent(new Event("select", { bubbles: true })));
    await wait(120);
    expect(reports.at(-1)!.note).toMatchObject({ mode: "raw", selection: { text: "Hello", fromLine: 7, toLine: 7 } });

    for (const state of ["hidden", "visible"]) {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
      await wait();
      expect(reports.at(-1)?.visible).toBe(state === "visible");
    }

    act(() => emit({ type: "ui.openReview", path: PATH, viewId: "other-tab-id" }));
    await wait(60);
    expect(reviews).toBe(0);
    await key({ key: ",", metaKey: true });
    act(() => emit({ type: "ui.openReview", path: PATH }));
    await wait(100);
    expect($(".modal.set")).toBeNull();
    expect($(".modal.pub")).not.toBeNull();
    expect(reviews).toBe(1);
  });
});

describe("the lab bench", () => {
  const NO_CARD = { excerpt: "", image: null, steps: null, facts: [] };
  const wideOf = async () => click(button("一覧を広げる (Ctrl+Shift+\\)"));
  /** Counts the calls of `methods` while `run` goes on. */
  const counting = (...methods: string[]) => {
    const calls = Object.fromEntries(methods.map((m) => [m, 0]));
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init: { body: string }) => {
      const { method } = JSON.parse(init.body) as { method: string };
      if (method in calls) calls[method]!++;
      return send(url, init);
    });
    return calls;
  };

  it("the note, a note beside it and an entry have one skeleton: the paper, and what comes with it", async () => {
    const lists = {
      "notes.list": () => [summary(), summary({ path: "exp/b.md", title: "B", entityId: 7, status: "published" })],
      "remote.list": ({ entityType }: { entityType: string }) =>
        entityType === "items" ? [] : [remoteRow(9, "On the Web")],
      "remote.view": view,
    };
    const shape = (pane: string) =>
      [...$(`${pane} .sheet`)!.children].map((c) => `${c.className}:${c.querySelector("h1, textarea") !== null}`);
    await withHandlers(lists, async () => {
      disk = TEXT.replace("Hello", "[B](experiments/7) Hello");
      await reload();
      const editor = $(".ProseMirror");
      expect(shape(".note-editor")).toEqual(["paper:true", "secs:false"]);
      expect($(".note-editor .paper .tail")).not.toBeNull();
      expect($(".note-editor .secs .adders")).not.toBeNull();
      await click($(".tiptap a")!);
      expect(shape(".pane.ref")).toEqual(["paper:true", "secs:false"]);
      await click(button("参照を閉じる"));
      await click(row("On the Web"));
      expect(shape(".pane.main > .scroll")).toEqual(["paper:true", "secs:false"]);
      expect($(".ProseMirror")).toBe(editor); // never mounted again
    });
  });

  it("a click beside the text writes on at its end, one among the attachments does not: it opens beside the note", async () => {
    disk = TEXT.replace("title: A", "title: A\nattachments: [run.csv, fig.png]");
    assets["exp/run.csv"] = "t,x\n1,2\n";
    await reload();
    const paragraphs = () => document.querySelectorAll(".ProseMirror > p").length;
    const before = paragraphs();
    await click($(".secs")!);
    await click($(".sheet")!);
    expect(paragraphs()).toBe(before);
    await click(button("run.csv"));
    expect(text(".pane.ref thead")).toBe("tx");
    await click(button("fig.png"));
    expect($(".modal.preview")).toBeNull();
    expect($<HTMLImageElement>(".pane.ref img")!.getAttribute("src")).toContain("fig.png");
    await click(button("前の参照に戻る"));
    expect(text(".pane.ref .bar b")).toBe("run.csv");
    await click($(".paper .tail")!);
    expect(paragraphs()).toBe(before + 1);
  });

  it("a figure written again pulses, each time; one that is only looked up again does not", async () => {
    disk = "![plot](research:x/fig.svg)\n";
    await reload();
    const figure = $(".figure-block")!;
    const took = vi.spyOn(figure.classList, "remove");
    act(() => emit({ type: "resync" }));
    expect(figure.classList.contains("updated")).toBe(false);
    for (const n of [1, 2]) {
      act(() => emit({ type: "file.changed", path: "research:x/fig.svg" }));
      expect(figure.classList.contains("updated")).toBe(true);
      expect(took.mock.calls.filter(([c]) => c === "updated")).toHaveLength(n); // taken away first, to start afresh
    }
  });

  describe("resting on a link", () => {
    const CARD = {
      excerpt: "無水で保存する",
      image: { entityType: "items", id: 3, uploadId: 5 },
      steps: null,
      facts: [
        ["CAS", "108-88-3"],
        ["残量", "0 g"],
      ],
    };
    const asked: unknown[][] = [];
    const lists = {
      "notes.list": () => [
        summary(),
        summary({
          path: "exp/b.md",
          title: "B",
          modifiedAt: "2026-11-01T00:00:00Z",
          meta: { date: "2026-12-24", links: [] },
          status: "published",
          entityId: 7,
        }),
      ],
      "remote.list": ({ entityType }: { entityType: string }) =>
        entityType === "items" ? [remoteRow(3, "Toluene", { entityType: "items", categoryTitle: "溶媒" })] : [],
      "remote.view": view,
      cards: ({ of }: { of: Record<string, unknown>[] }) => {
        asked.push(of);
        return of.map((c) =>
          c.id === 3 ? CARD : { ...NO_CARD, excerpt: "本文の抜粋", steps: { done: 3, total: 4, next: "洗浄" } },
        );
      },
    };
    const over = async (el: Element, type = "mouseover") => {
      await act(async () => {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true }));
      });
    };
    const card = () => text(".peek-card");

    it("shows its card after a moment, in the text, among the links and in a rendered body, and asks for no entry", async () => {
      disk = TEXT.replace("Hello", "[t](items/3) [b](b.md) [x](https://x.org) [f](research:p/run.csv) Hello");
      await withHandlers(lists, async () => {
        await reload();
        asked.length = 0;
        const calls = counting("remote.view", "cards");
        const [toluene, b, web, csv] = document.querySelectorAll(".ProseMirror a");
        await over(toluene!);
        await wait(200);
        expect(card()).toBeNull();
        await wait(100);
        expect(card()).toBe("Toluene#3溶媒 · OwnerCAS108-88-3残量0 g無水で保存する");
        expect($<HTMLImageElement>(".peek-card img")!.getAttribute("src")).toBe("/remote-upload/items/3/5");
        await over(toluene!, "mouseout");
        await over(b!);
        await wait();
        expect(card()).toBe("B#712月24日 · Owner · 3 / 4本文の抜粋"); // at once: a card is out already
        await over(b!, "mouseout");
        await wait(150);
        expect(card()).toBeNull();
        await over(web!);
        await wait(400);
        expect(card()).toBeNull();
        await over(csv!);
        await wait(400);
        expect(card()).toBe("run.csv内容を取得できません");
        await over(csv!, "mouseout");
        await wait(150);

        await over([...document.querySelectorAll(".secs .nm")].find((x) => x.textContent === "Toluene")!);
        await wait(300);
        expect(card()).toContain("Toluene#3");
        expect(asked.flat()).toEqual([{ entityType: "items", id: 3 }, { path: "exp/b.md" }]); // each of them once
        expect(calls).toEqual({ "remote.view": 0, cards: 2 });
        await key({ key: "Escape" });
        expect(card()).toBeNull();
        act(() => emit({ type: "remote.changed" }));
        await wait(100);
        await over(b!);
        await over(b!, "mouseout");
        await over(toluene!);
        await wait(300);
        expect(calls.cards).toBe(4); // what the list shows, and the one looked at

        // Moving onto the card keeps it open, loads its scrollable body, ignores inner wheel/scroll/mousedown, and opens beside
        const peekEl = $(".peek-card")!;
        await act(async () => {
          toluene!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: peekEl }));
          peekEl.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: toluene! }));
        });
        await wait(250);
        expect($(".peek-card.interactive")).not.toBeNull();
        expect(calls["remote.view"]).toBe(1);
        const body = $(".peek-body")!;
        await act(async () => {
          body.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
          body.dispatchEvent(new Event("scroll", { bubbles: true }));
          body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        });
        expect($(".peek-card.interactive")).not.toBeNull();
        await click(button("右に開く"));
        expect($(".peek-card")).toBeNull();
        expect(text(".pane.ref .bar b")).toBe("#3");
        // Escape dismisses a visible peek without also closing the reference pane behind it
        await over(toluene!);
        await wait(300);
        expect(card()).toContain("Toluene#3");
        await key({ key: "Escape" });
        expect(card()).toBeNull();
        expect(text(".pane.ref .bar b")).toBe("#3");
      });
    });

    it("stays wholly in the window: over a link near the bottom, no taller than the room, and there once entered", async () => {
      disk = TEXT.replace("Hello", "[t](items/3) [p](research:p/doc.pdf) Hello");
      Object.defineProperty(window, "innerHeight", { value: 700, configurable: true });
      let tall = 300;
      const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.className === "peek-body" ? tall - 50 : this.className === "peek-top" ? 50 : 0;
      });
      const place = () => {
        const { top, maxHeight } = $(".peek-card")!.style;
        const [y, max] = [parseFloat(top), parseFloat(maxHeight)];
        const bottom = y + Math.min(tall, max);
        expect(y).toBeGreaterThanOrEqual(12);
        expect(bottom).toBeLessThanOrEqual(700 - 12);
        return [y, bottom];
      };
      await withHandlers(lists, async () => {
        await reload();
        const a = $(".ProseMirror a")!;
        const hoverAt = async (top: number) => {
          await key({ key: "Escape" });
          vi.spyOn(a, "getBoundingClientRect").mockReturnValue(new DOMRect(300, top, 40, 16));
          await over(a);
          await wait(300);
        };
        await hoverAt(100);
        expect(place()).toEqual([121, 421]);
        await hoverAt(600);
        expect(place()).toEqual([295, 595]);
        tall = 2000;
        for (const top of [0, 100, 340, 500, 684]) {
          await hoverAt(top);
          place();
        }
        // short, it stands under the link; what comes later turns it over, but no longer when the pointer is on it
        tall = 60;
        await hoverAt(600);
        expect(place()).toEqual([621, 681]);
        tall = 300;
        act(() => void window.dispatchEvent(new Event("resize")));
        expect(place()).toEqual([295, 595]);
        await hoverAt(380);
        expect(place()).toEqual([75, 375]);
        tall = 60;
        await hoverAt(380);
        expect(place()).toEqual([401, 461]);
        tall = 2000; // the whole of it is taller than the glance
        const peek = $(".peek-card")!;
        await act(async () => {
          a.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: peek }));
          peek.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: a }));
        });
        expect($(".peek-card.interactive")).not.toBeNull();
        expect(place()).toEqual([401, 688]);

        // a previewable file (PDF / 3D / Office) near the bottom reserves room and opens over from the start
        const pdfLink = document.querySelectorAll(".ProseMirror a")[1]!;
        await key({ key: "Escape" });
        tall = 80;
        vi.spyOn(pdfLink, "getBoundingClientRect").mockReturnValue(new DOMRect(300, 600, 40, 16));
        await over(pdfLink);
        await wait(300);
        expect($(".peek-card")!.classList.contains("over")).toBe(true);
        expect($(".peek-card")!.style.maxHeight).toBe("440px");
      });
      height.mockRestore();
    });

    it("is there at once with the name of what is still being read, says so a little later, and then what came of it", async () => {
      disk = TEXT.replace("Hello", "[t](items/3) [my data](research:p/run.csv) [gone](items/8) Hello");
      const waiting: ((v: unknown) => void)[] = [];
      const failing: ((e: Error) => void)[] = [];
      const later = () =>
        new Promise((ok, ko) => {
          waiting.push(ok);
          failing.push(ko);
        });
      await withHandlers({ ...lists, cards: later, "asset.peek": later }, async () => {
        await reload();
        waiting.length = failing.length = 0; // what the list shows
        const [toluene, csv, gone] = document.querySelectorAll(".ProseMirror a");
        await over(toluene!);
        await wait(270);
        expect(card()).toBe("Toluene#3溶媒 · Owner");
        await wait(120);
        expect(card()).toBe("Toluene#3溶媒 · Owner読み込み中…");

        waiting[0]!([CARD]);
        await wait();
        expect(card()).toBe("Toluene#3溶媒 · OwnerCAS108-88-3残量0 g無水で保存する");

        await over(csv!);
        await wait();
        expect(card()).toBe("run.csv");
        await wait(150);
        expect(card()).toBe("run.csv読み込み中…");
        failing[1]!(new Error("gone"));
        await wait();
        expect(card()).toBe("run.csv内容を取得できません");

        await over(gone!);
        await wait();
        expect(card()).toBe("gone#8");
        failing[2]!(new Error("gone"));
        await wait();
        expect(card()).toBe("gone#8内容を取得できません");
        // it is asked for again once something may have changed
        act(() => emit({ type: "resync" }));
        await wait();
        expect(waiting).toHaveLength(4);
        await wait(150);
        expect(card()).toBe("gone#8読み込み中…");
        waiting[3]!(Array(2).fill({ ...NO_CARD, excerpt: "戻った" })); // with the one of the list
        await wait();
        expect(card()).toBe("gone#8戻った");
      });
    });

    it("in the text of an entry the card stands where the link is in the window; the listeners go with the document", async () => {
      await withHandlers(lists, async () => {
        await reload();
        await click(button("リソース"));
        await click(row("Toluene"));
        const frame = $<HTMLIFrameElement>("iframe.html-body")!;
        frame.getBoundingClientRect = () => new DOMRect(300, 50, 500, 500);
        const load = () => act(async () => void frame.dispatchEvent(new Event("load")));
        await load();
        await load();
        const doc = frame.contentDocument!;
        const link = (href: string) => {
          const a = Object.assign(doc.createElement("a"), { textContent: "x" });
          a.setAttribute("href", href);
          a.getBoundingClientRect = () => new DOMRect(20, 100, 40, 16);
          doc.body.append(a);
          return a;
        };
        const calls = counting("remote.view");
        const b = link("/asset?path=exp%2Fb.md");
        await over(b);
        await wait(300);
        expect(card()).toContain("B#7");
        expect([$(".peek-card")!.style.left, $(".peek-card")!.style.top]).toEqual(["320px", "171px"]);
        await act(async () => {
          doc.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
        });
        expect(card()).toBeNull();
        await over(link("database.php?mode=view&id=3"));
        await wait(300);
        expect(card()).toContain("Toluene#3");
        expect(calls["remote.view"]).toBe(0);
        await click(button("書いていたノートに戻る"));
        expect(card()).toBeNull();
        await over(b);
        await wait(300);
        expect(card()).toBeNull();
      });
    });

    it("stays away from touch screens, a pressed button, typing, and anything that is open", async () => {
      disk = TEXT.replace("Hello", "[t](items/3) Hello");
      await withHandlers(lists, async () => {
        await reload();
        const a = $(".ProseMirror a")!;
        const none = async () => {
          await wait(400);
          expect(card()).toBeNull();
          await over(a, "mouseout");
        };
        await act(async () => {
          a.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, buttons: 1 }));
        });
        await none();
        await over(a);
        await key({ key: "a" });
        await none();
        await over(a);
        await click(button("その他"));
        expect($(".popv")).not.toBeNull();
        await none();
        await click(button("その他"));
        const mm = globalThis.matchMedia;
        vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
        await over(a);
        await none();
        vi.stubGlobal("matchMedia", mm);
        await over(a);
        await wait(300);
        expect(card()).toContain("Toluene");
      });
    });
  });

  it("files and links beside the text turn into cards together, remembered, with one switch; no file is fetched for it", async () => {
    const asked: [string, unknown][] = [];
    const note = (method: string, f: (p: never) => unknown) => (p: never) => {
      asked.push([method, p]);
      return f(p);
    };
    let busy = 0;
    let most = 0;
    const peek = async (p: { path?: string; uploadId?: number }) => {
      most = Math.max(most, ++busy);
      await new Promise((ok) => setTimeout(ok, 10));
      busy--;
      if (p.path === "exp/bad.csv") throw new Error("gone");
      return {
        name: p.path ?? `u${p.uploadId}`,
        size: 9,
        kind: "?",
        here: p.path !== undefined || p.uploadId === 6,
        facts: p.path === "exp/run.csv" ? [["Sheet1", "3 行"]] : [],
        excerpt: "t,x",
      };
    };
    const up = (id: number, real_name: string) => ({ id, real_name, filesize: 10, hash: `h${id}` });
    const entity = {
      ...view({ id: 7 }).entity,
      uploads: [up(5, "far.png"), up(6, "near.png")],
      related_experiments_links: [{ entityid: 9, title: "Later" }],
    };
    disk = TEXT.replace("title: A", "title: A\nattachments: [run.csv, fig.png, bad.csv]\nlinks: [items/3]");
    const local = ["run.csv", "fig.png", "bad.csv"].map((f) => ({ relPath: `exp/${f}`, sha256: f, size: 2048 }));
    const over = {
      "notes.list": () => [summary({ entityId: 7, status: "published" })],
      "notes.open": () => ({
        path: PATH,
        text: disk,
        sha256: sha(disk),
        meta: {},
        assets: [],
        summary: summary({ entityId: 7, status: "published" }),
      }),
      "remote.list": ({ entityType }: { entityType: string }) =>
        entityType === "items"
          ? [remoteRow(3, "Toluene", { entityType: "items", categoryTitle: "溶媒", statusTitle: "Open" })]
          : [remoteRow(9, "Later")],
      "remote.view": () => ({ ...view({ id: 7 }), entity }),
      "attachments.list": () => ({ local, remote: entity.uploads }),
      "asset.peek": note("asset.peek", peek),
      "asset.get": note("asset.get", () => {
        throw new Error("no file is fetched");
      }),
      cards: ({ of }: { of: unknown[] }) => of.map(() => ({ ...NO_CARD, excerpt: "無水で保存する" })),
    };
    await withHandlers(over, async () => {
      await reload();
      const cards = () => [...document.querySelectorAll(".note-editor .rcard")].map((c) => c.textContent);
      const images = () => [...document.querySelectorAll(".note-editor .rcard img")].map((i) => i.getAttribute("src"));
      expect([...document.querySelectorAll(".note-editor .sec.rail h3 .el")].map((h) => h.textContent)).toEqual([
        "添付",
        "リンク",
        "参照元",
      ]);
      expect(cards()).toEqual([]);
      expect(asked).toEqual([]);
      expect([button("一覧"), button("カード")].map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false"]);

      await click(button("カード"));
      expect([button("一覧"), button("カード")].map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
      // name, kind and size are there before anything is read
      expect(cards().slice(0, 5)).toEqual([
        "run.csv表 · 2.0 KB",
        "fig.png画像 · 2.0 KB",
        "bad.csv表 · 2.0 KB",
        "far.png画像 · 10 B",
        "near.png画像 · 10 B",
      ]);
      await wait(100);
      expect(cards()).toEqual([
        "t,xrun.csv3 行 · 2.0 KB",
        "fig.png画像 · 2.0 KB",
        "bad.csv表 · 2.0 KB",
        "t,xfar.png画像 · 10 B",
        "near.png画像 · 10 B",
        "Toluene#3 · 溶媒無水で保存する",
        "Later#9 · 12月20日無水で保存する",
      ]);
      expect([...document.querySelectorAll(".rcards")].map((r) => [r.className, r.childElementCount])).toEqual([
        ["rcards", 5],
        ["rcards links", 1],
        ["rcards links", 1],
      ]);
      expect(images()).toEqual(["/asset?path=exp%2Ffig.png&max=2097152", "/remote-upload/experiments/7/6?local=1"]);
      expect(most).toBe(3);
      expect(asked.map(([m]) => m)).toEqual(Array(5).fill("asset.peek")); // each once

      await click(button("fig.png"));
      expect(text(".pane.ref .bar b")).toBe("fig.png");
      await click(button("Toluene"));
      expect(text(".pane.ref .bar b")).toBe("#3");
      await click(button("Toluene へのリンクを外す"));
      expect(cards().join()).not.toContain("Toluene");

      await reload();
      await wait(100);
      expect(cards().length).toBeGreaterThan(4);
      await click(button("一覧"));
      expect(cards()).toEqual([]);
      expect(localStorage.getItem("elabox.railView")).toBe('"list"');

      // queued peeks waiting behind the concurrency limit never leak out after unmount
      const gates: (() => void)[] = [];
      let leaked = 0;
      let gone = false;
      await withHandlers(
        {
          "asset.peek": () => {
            if (gone) leaked++;
            return new Promise<never>((_, ko) => void gates.push(() => ko(new Error("closed"))));
          },
        },
        async () => {
          await click(button("カード"));
          await wait();
          expect(gates).toHaveLength(3); // 3 in flight, 2 waiting in limiter(3)
          gone = true;
          await act(async () => root.render(null));
          gates.forEach((g) => g());
          await wait(20);
          expect(leaked).toBe(0);
        },
      );
    });
  });

  describe("a paper", () => {
    const DOI = "10.1021/jacs.5b01601";
    const INFO = {
      title: "Self-Healing",
      authors: "A. Neal, Z. Guan",
      venue: "JACS",
      year: "2015",
      abstract: "It heals.",
      doi: "",
    };
    const asked: string[][] = [];
    let known: Record<string, object | null> = {};
    const over = {
      papers: ({ keys }: { keys: string[] }) => {
        asked.push(keys);
        return { papers: Object.fromEntries(keys.map((k) => [k, known[k] ?? null])) };
      },
    };
    let copied: string[] = [];
    let opened: unknown[][] = [];
    beforeEach(() => {
      asked.length = 0;
      known = { [`doi:${DOI}`]: INFO };
      [copied, opened] = [[], []];
      vi.stubGlobal("open", (...a: unknown[]) => void opened.push(a));
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (t: string) => void copied.push(t) },
        configurable: true,
      });
    });
    const paste = async (plain: string) => {
      const e = new Event("paste", { bubbles: true, cancelable: true });
      const getData = (t: string) => (t === "text/plain" ? plain : "");
      Object.assign(e, { clipboardData: { files: [], types: ["text/plain"], getData } });
      await act(async () => {
        $(".ProseMirror")!.dispatchEvent(e);
      });
    };
    const undo = () =>
      act(async () => {
        $(".ProseMirror")!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
        );
      });
    const editor = () => ($(".ProseMirror") as unknown as { editor: import("@tiptap/core").Editor }).editor;

    it("alone in a paragraph reads as a card, any other page from its address alone; the note stays as it was", async () => {
      disk = `[${DOI}](https://doi.org/${DOI})\n\n[A page](https://www.example.org/a/b?c)\n\n[a](https://example.org/u) [b](https://example.org/u)\n\nsee [x](https://doi.org/10.1/x)\n\n[E](https://elab.example/experiments.php?mode=view&id=3)\n\n- [y](https://example.org/)\n`;
      const before = disk;
      await withHandlers(over, async () => {
        const calls = vi.spyOn(globalThis, "fetch");
        await reload();
        await wait(50);
        const cards = [...document.querySelectorAll<HTMLElement>(".ProseMirror .bookmark")];
        expect(cards.map((c) => [c.className, c.textContent])).toEqual([
          ["bookmark bare", `${DOI}Self-HealingA. Neal, Z. Guan · JACS · 2015DOI${DOI}`],
          ["bookmark", "A pageexample.orghttps://www.example.org/a/b?c"],
        ]);
        // ArrowRight at the end of a bookmark paragraph lands at the start of the next paragraph (never skipping a letter)
        const endOfFirst = 1 + DOI.length;
        await act(async () => void editor().commands.setTextSelection(endOfFirst));
        await act(async () => {
          $(".ProseMirror")!.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
          );
        });
        expect(editor().state.selection.from).toBe(endOfFirst + 2);
        await act(async () => void editor().commands.setTextSelection(1));
        expect(cards.every((c) => c.querySelector<HTMLElement>(".bm")!.contentEditable === "false")).toBe(true);
        expect(asked).toEqual([[`doi:${DOI}`]]);
        await click(button("引用をコピー"));
        expect(copied).toEqual([`A. Neal, Z. Guan, "Self-Healing", JACS (2015). https://doi.org/${DOI}`]);
        expect(button("コピーしました")).toBeDefined();
        for (const b of document.querySelectorAll('[aria-label="外部で開く"]')) await click(b);
        expect(opened).toEqual([
          [`https://doi.org/${DOI}`, "_blank", "noopener,noreferrer"],
          ["https://www.example.org/a/b?c", "_blank", "noopener,noreferrer"],
        ]);
        await wait(AUTOSAVE_MS * 3);
        expect([saves, disk]).toEqual([[], before]);
        // nothing went anywhere but to the host
        expect(new Set(calls.mock.calls.map(([url]) => url))).toEqual(new Set(["/rpc"]));
        // more words in the paragraph, and it is a line of text again
        await act(async () => void editor().commands.insertContentAt(1, "see "));
        await wait();
        expect(document.querySelectorAll(".ProseMirror .bookmark")).toHaveLength(1);
        await wait(AUTOSAVE_MS);
        expect(disk).toBe(before.replace("[", "see ["));
      });
    });

    it("its identifier becomes a link when pasted, and one ⌘Z takes it back; code and other text stay as they are", async () => {
      disk = "a\n\n```\ncode\n```\n";
      const before = disk;
      await withHandlers(over, async () => {
        await reload();
        const at = (pos: number) => act(async () => void editor().commands.setTextSelection(pos));
        await at(2);
        await paste(`  doi:${DOI}\n`);
        await wait(AUTOSAVE_MS);
        expect(disk).toBe(before.replace("a", `a[${DOI}](https://doi.org/${DOI})`));
        await undo();
        await wait(AUTOSAVE_MS);
        expect(disk).toBe(before);
        await at(2);
        await paste("arXiv:2401.12345v2");
        await wait(AUTOSAVE_MS);
        expect(disk).toContain("a[arXiv:2401.12345v2](https://arxiv.org/abs/2401.12345v2)");
        await undo();

        await at(2);
        await paste(`see ${DOI}`);
        expect($(".ProseMirror a")).toBeNull();
        await undo();
        await act(async () => void editor().commands.setTextSelection({ from: 1, to: 2 }));
        await act(async () => void editor().commands.setMark("code"));
        await paste(DOI);
        expect($(".ProseMirror a")).toBeNull();
        await at(editor().state.doc.content.size - 2);
        await paste(DOI);
        expect($(".ProseMirror a")).toBeNull();
        expect(text(".ProseMirror pre")).toContain(DOI);
        await wait(AUTOSAVE_MS);
      });
    });

    it("resting on its link in the text shows what it is about; one that is not found says so", async () => {
      disk = `Read [this](https://doi.org/${DOI}) and [that](https://arxiv.org/abs/2401.12345) or [page](https://example.org/)\n`;
      await withHandlers(over, async () => {
        await reload();
        expect(asked).toEqual([]); // not before one rests on it
        const [found, lost, page] = document.querySelectorAll(".ProseMirror a");
        const rest = async (el: Element) => {
          await act(async () => void el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
          await wait(300);
        };
        await rest(found!);
        expect(text(".peek-card")).toBe(
          `Self-Healing引用をコピー外部で開くA. Neal, Z. GuanJACS · 2015DOI ${DOI}It heals.`,
        );
        await click($(".peek-card .tb")!);
        expect(copied).toHaveLength(1);
        expect(text(".peek-card .tb")).toBe("コピーしました");
        await wait(1600);
        expect(text(".peek-card .tb")).toBe("引用をコピー");
        await click(document.querySelectorAll(".peek-card .tb")[1]!);
        expect(opened).toEqual([[`https://doi.org/${DOI}`, "_blank", "noopener,noreferrer"]]);
        await rest(lost!);
        expect(text(".peek-card")).toBe("that外部で開くarXiv 2401.12345書誌情報を取得できません");
        await key({ key: "Escape" });
        await rest(page!);
        expect($(".peek-card")).toBeNull();
        expect(asked).toEqual([[`doi:${DOI}`], ["arxiv:2401.12345"]]);
      });
    });

    it("reads as a card in the text of an entry too, inside its frame, while linked images stay images", async () => {
      const html = `<p><a href="https://doi.org/${DOI}">Our paper</a></p><p><a href="https://example.org/pic"><img alt="pic" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a></p><p><a href="experiments.php?mode=view&id=3">E</a></p><ul><li><p><a href="https://example.org/">x</a></p></li></ul>`;
      const lists = {
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items" ? [] : [remoteRow(9, "On the Web")],
        "remote.view": (p: { id: number }) => ({ ...view(p), html }),
      };
      await withHandlers({ ...over, ...lists }, async () => {
        await reload();
        await click(row("On the Web"));
        const frame = $<HTMLIFrameElement>("iframe.html-body")!;
        frame.contentDocument!.body.innerHTML = html;
        await act(async () => void frame.dispatchEvent(new Event("load")));
        await wait();
        const cards = [...frame.contentDocument!.querySelectorAll(".bookmark")];
        expect(cards.map((c) => c.textContent)).toEqual([
          `Our paperSelf-HealingA. Neal, Z. Guan · JACS · 2015DOI${DOI}`,
        ]);
        await click(cards[0]!.querySelector("button")!);
        expect(copied).toHaveLength(1);
      });
    });

    it("however much there is to say of it, only its name and what one can do stay above; the rest scrolls", async () => {
      const long = {
        title: "On the ".repeat(60).trim(),
        authors: `${Array.from({ length: 10 }, (_, i) => `Author Number ${i}`).join(", ")} et al.`,
        venue: "Journal of ".repeat(30).trim(),
        year: "2020",
        abstract: "Much. ".repeat(200).trim(),
        doi: `10.1234/${"y".repeat(300)}`,
      };
      known = { [`doi:${DOI}`]: long };
      disk = `Read [this](https://doi.org/${DOI}).\n`;
      await withHandlers(over, async () => {
        await reload();
        const link = $(".ProseMirror a")!;
        await act(async () => void link.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
        await wait(300);
        expect(text(".peek-top")).toBe(`${long.title}引用をコピー外部で開く`);
        expect($(".peek-top b")!.title).toBe(long.title); // cut off after three lines, it is still there to read
        for (const part of [long.authors, `${long.venue} · 2020`, `DOI ${DOI} · DOI ${long.doi}`, long.abstract])
          expect(text(".peek-body")).toContain(part);
      });
    });

    it("→ at its end goes on to the figure under it, not past it", async () => {
      disk = `[${DOI}](https://doi.org/${DOI})\n\n![](fig.png)\n\nafter\n`;
      await withHandlers(over, async () => {
        await reload();
        await wait(50);
        const right = async () => {
          const e = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
          await act(async () => void $(".ProseMirror")!.dispatchEvent(e));
        };
        await act(async () => void editor().commands.setTextSelection(1 + DOI.length));
        await right();
        const { selection } = editor().state;
        expect(selection.toJSON()).toMatchObject({ type: "node", anchor: DOI.length + 2 });
        expect(editor().state.doc.nodeAt(selection.from)!.type.name).toBe("figure");
        await wait(50);
      });
    });

    it("the host's own window turns the lookup on and off for everybody; the cards follow, there and back", async () => {
      let on = true;
      const sent: object[] = [];
      const config = () => ({ notesDir: "/ws", researchRoot: null, paperLookup: on, path: "/cfg/config.json" });
      const { papers } = over;
      const settings = {
        "config.get": config,
        "config.set": (p: { paperLookup: boolean }) => {
          sent.push(p);
          on = p.paperLookup;
          emit({ type: "resync" });
          return config();
        },
        papers: (p: { keys: string[] }) =>
          on ? papers(p) : { papers: Object.fromEntries(p.keys.map((k) => [k, null])) },
      };
      disk = `[${DOI}](https://doi.org/${DOI})\n`;
      await withHandlers(settings, async () => {
        await reload();
        await wait(50);
        const head = () => text(".ProseMirror .bm-head b");
        expect(head()).toBe("Self-Healing");
        await key({ key: ",", metaKey: true });
        await click(button("eLabFTW と外部アプリ"));
        const group = () => $('[aria-label="DOI と arXiv の書誌取得"]')!;
        const choose = async (label: string) => {
          await click([...group().children].find((b) => b.textContent === label)!);
          await wait(50);
          return group().querySelector('[aria-checked="true"]')!.textContent;
        };
        expect(await choose("オン")).toBe("オン"); // it is already
        expect(await choose("オフ")).toBe("オフ");
        expect(head()).not.toBe("Self-Healing");
        expect(await choose("オン")).toBe("オン");
        expect(head()).toBe("Self-Healing");
        expect(sent).toEqual([{ paperLookup: false }, { paperLookup: true }]);
      });
    });

    it("stays a plain link while the setting is off: at once in the open note and in frames, which costs no save and no ⌘Z", async () => {
      disk = `[${DOI}](https://doi.org/${DOI})\n\n[A page](https://www.example.org/a/b?c)\n`;
      const before = disk;
      const lists = {
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items" ? [] : [remoteRow(9, "On the Web")],
        "remote.view": view,
      };
      await withHandlers({ ...over, ...lists }, async () => {
        await reload();
        await click(row("On the Web"));
        const frame = $<HTMLIFrameElement>("iframe.html-body")!;
        const load = async () => {
          frame.contentDocument!.body.innerHTML = `<p><a href="https://doi.org/${DOI}">${DOI}</a></p><p class="own"><a href="https://example.org/">x</a></p>`;
          await act(async () => void frame.dispatchEvent(new Event("load")));
          await wait();
        };
        await load();
        const places = () => [$(".ProseMirror")!, frame.contentDocument!.body];
        const all = (sel: string) => places().map((p) => p.querySelectorAll(sel).length);
        const heads = () => places().map((p) => p.querySelector(".bm-head b")?.textContent);
        const right = async () => {
          await act(async () => void editor().commands.setTextSelection(1 + DOI.length));
          const e = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
          await act(async () => void $(".ProseMirror")!.dispatchEvent(e));
          return e.defaultPrevented;
        };
        const choose = (label: string) =>
          click([...$('[aria-label="リンクのカード表示"]')!.children].find((b) => b.textContent === label)!);
        const doc = editor().state.doc;
        expect(all(".bookmark")).toEqual([2, 2]);
        expect(await right()).toBe(true);
        expect(localStorage.getItem("elabox.bookmarks")).toBe("true");

        await key({ key: ",", metaKey: true });
        for (let n = 0; n < 2; n++) {
          const hosts = places().flatMap((p) => [...p.querySelectorAll(".bm")]);
          expect(hosts.every((h) => h.childNodes.length > 0)).toBe(true);
          await choose("オフ");
          expect([all(".bookmark"), all(".bare"), all(".bm")]).toEqual(Array(3).fill([0, 0]));
          expect(hosts.map((h) => h.childNodes.length)).toEqual([0, 0, 0, 0]); // React let go of them
          expect(all("p > a")).toEqual([2, 2]);
          expect(all("p.own")).toEqual([0, 1]);
          expect(await right()).toBe(false);
          expect(localStorage.getItem("elabox.bookmarks")).toBe("false");
          await choose("オン");
          expect([all(".bookmark"), all(".bare"), all(".bm")]).toEqual([
            [2, 2],
            [1, 1],
            [2, 2],
          ]);
          expect(heads()).toEqual(["Self-Healing", "Self-Healing"]);
        }
        await wait(AUTOSAVE_MS * 3);
        expect([saves, disk, saveState()]).toEqual([[], before, ""]);
        expect(editor().state.doc).toBe(doc);
        expect(editor().can().undo()).toBe(false);

        // remembered; nothing is asked for a card that is not there
        await choose("オフ");
        asked.length = 0;
        await reload();
        expect(all(".bookmark")[0]).toBe(0);
        expect(asked).toEqual([]);
        // an edit under it is saved as ever, and still no card
        await act(async () => void editor().commands.insertContentAt(doc.content.size, "z"));
        await wait(AUTOSAVE_MS);
        expect(disk).not.toBe(before);
        expect(document.querySelectorAll(".ProseMirror .bookmark")).toHaveLength(0);
      });
    });
  });

  it("the overview turns into cards and back, and remembers it: a figure, or else the text; groups, search and filters stay", async () => {
    const cards: Record<string, object> = {
      [PATH]: { ...NO_CARD, excerpt: "only words", steps: { done: 1, total: 3, next: "x" } },
      9: { ...NO_CARD, excerpt: "behind the figure", image: { entityType: "experiments", id: 9, uploadId: 4 } },
    };
    await withHandlers(
      {
        "notes.list": () => [summary({ meta: { tags: ["Pd", "xrd", "nmr", "cv"], status: "Running" } })],
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items"
            ? []
            : [remoteRow(9, "On the Web", { date: "2026-11-02", categoryTitle: "Synthesis" })],
        "remote.view": view,
        cards: ({ of }: { of: { path?: string; id?: number }[] }) => of.map((c) => cards[c.path ?? c.id!] ?? null),
      },
      async () => {
        await reload();
        expect(button("カード")).toBeUndefined(); // only in the overview
        await wideOf();
        expect($(".list table")).not.toBeNull();
        await click(button("カード"));
        expect($(".list table")).toBeNull();
        const tile = (label: string) => row(label);
        const headings = () => [...document.querySelectorAll(".gallery h3")].map((h) => h.textContent);
        expect(headings()).toEqual(["12月", "11月"]);
        expect($(".tile .face p")!.textContent).toBe("only words");
        expect(tile("only words").textContent).toBe("only wordsA下書きOwner12月20日#Pd#xrd+21/3");
        const img = tile("On the Web").querySelector("img")!;
        expect(img.getAttribute("src")).toBe("/remote-upload/experiments/9/4");
        await act(async () => {
          img.dispatchEvent(new Event("error"));
        });
        expect(tile("On the Web").querySelector(".face")!.textContent).toBe("behind the figure");

        await reload();
        await wideOf();
        expect(document.querySelectorAll(".tile")).toHaveLength(2);
        await type($<HTMLInputElement>(".find input")!, "web");
        expect(document.querySelectorAll(".tile")).toHaveLength(1);
        await click(button("表"));
        expect($(".list table")).not.toBeNull();
      },
    );
  });

  it("cards are drawn 60 at a time", async () => {
    let most = 0;
    await withHandlers(
      {
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items" ? [] : Array.from({ length: 150 }, (_, i) => remoteRow(i + 10, `R${i}`)),
        cards: ({ of }: { of: unknown[] }) => {
          most = Math.max(most, of.length);
          return of.map(() => NO_CARD);
        },
      },
      async () => {
        localStorage.setItem("elabox.wideView", '"cards"');
        await reload();
        await wideOf();
        expect(document.querySelectorAll(".tile")).toHaveLength(60);
        await act(async () => {
          $(".list")!.dispatchEvent(new Event("scroll", { bubbles: true }));
        });
        await wait();
        expect(document.querySelectorAll(".tile")).toHaveLength(120);
        expect(most).toBe(60);
      },
    );
  });

  it("a double click opens the card it began on, although the cards moved under the pointer; a second click and Enter open too", async () => {
    await withHandlers(
      {
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items" ? [] : [remoteRow(9, "Nine"), remoteRow(10, "Ten")],
        "remote.view": view,
      },
      async () => {
        localStorage.setItem("elabox.wideView", '"cards"');
        await reload();
        const press = async (el: Element, detail: number) => {
          await act(async () => {
            el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
          });
          await wait();
        };
        const wide = () => $(".frame")!.classList.contains("wide");
        const keep = vi.fn();
        Object.assign(Element.prototype, { scrollIntoView: keep });
        await wideOf();
        await press(row("Nine"), 1);
        expect([text(".pane.ref h1"), wide()]).toEqual(["Entry 9", true]);
        expect(keep.mock.contexts.at(-1)).toBe(row("Nine"));
        expect(keep).toHaveBeenLastCalledWith({ block: "nearest" });
        await press(row("Ten"), 2); // what lies there now
        expect([text(".pane.main > .scroll .title"), wide()]).toEqual(["Entry 9", false]);

        await wideOf();
        await press(row("Ten"), 1);
        await press(row("Nine"), 1);
        expect([text(".pane.ref h1"), wide()]).toEqual(["Entry 9", true]); // two clicks on two cards
        await press(row("Nine"), 1);
        expect(wide()).toBe(false);

        await wideOf();
        await press(row("Ten"), 1);
        await act(async () => {
          row("Ten").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        });
        await wait();
        expect([text(".pane.main > .scroll .title"), wide()]).toEqual(["Entry 10", false]);
        delete (Element.prototype as Partial<Element>).scrollIntoView;
      },
    );
  });

  it("what is under way stands on top, with its next step: at most 5, once, and nothing old or done", async () => {
    const at = "2026-12-22 09:00:00";
    const note = (n: number, over: Partial<NoteSummary>) =>
      summary({ path: `exp/n${n}.md`, title: `N${n}`, modifiedAt: "2026-12-22T00:00:00Z", ...over });
    const asked: number[] = [];
    let list = [
      note(1, { meta: { date: "2026-12-20" }, entityId: 101, status: "modified" }),
      note(2, { meta: { date: "2026-12-22" } }), // a draft
      note(3, { meta: { date: "2026-12-21", status: "Running" }, entityId: 103, status: "published" }),
      note(4, { meta: { date: "2026-12-19", status: "Running" }, entityId: 104, status: "published" }),
      note(5, { meta: { date: "2026-12-18" }, entityId: 105, status: "published" }),
    ];
    await withHandlers(
      {
        "notes.list": () => list,
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items"
            ? []
            : [
                ...Array.from({ length: 40 }, (_, i) =>
                  remoteRow(i + 200, `Old ${i}`, { statusTitle: "Running", modifiedAt: "2026-12-01 10:00:00" }),
                ),
                remoteRow(300, "Peer's", { userid: 2, modifiedAt: at }),
                remoteRow(301, "Locked", { locked: true, modifiedAt: at }),
              ],
        cards: ({ of }: { of: { path?: string }[] }) => {
          asked.push(of.length);
          return of.map((c) => ({
            ...NO_CARD,
            steps:
              c.path === "exp/n3.md"
                ? { done: 3, total: 4, next: "洗浄" }
                : c.path === "exp/n4.md"
                  ? { done: 2, total: 2, next: null }
                  : null,
          }));
        },
      },
      async () => {
        await reload();
        const section = () => $(".list section")!;
        const titles = (el: ParentNode) => [...el.querySelectorAll(".row .t")].map((t) => t.textContent);
        expect(section().querySelector("h3")!.textContent).toBe("進行中");
        expect(titles(section())).toEqual(["N2", "N3", "N1"]);
        expect(titles($(".list")!).filter((t) => t === "N3")).toHaveLength(1);
        expect(titles($(".list")!)).toEqual(expect.arrayContaining(["N4", "N5", "Old 0", "Locked"]));
        expect(asked).toEqual([5]);
        expect(row("N3").querySelector(".s")!.textContent).toBe("次: 洗浄3/4");
        expect(row("N3").querySelector(".ring")!.getAttribute("aria-label")).toBe("状態: Running、手順 3 / 4");
        expect(row("N3").querySelector(".ring circle:last-child")!.getAttribute("stroke-dasharray")).toBe("3 4");
        expect(row("N2").querySelector(".ring")).toBeNull();

        // typing in an older one moves nothing
        list = list.map((n) => (n.path === "exp/n1.md" ? { ...n, modifiedAt: "2026-12-22T05:00:00Z" } : n));
        act(() => emit({ type: "notes.changed", path: "exp/n1.md" }));
        await wait(100);
        expect(titles(section())).toEqual(["N2", "N3", "N1"]);

        list = Array.from({ length: 9 }, (_, i) => note(i, { meta: { date: `2026-12-1${i}` } }));
        act(() => emit({ type: "notes.changed", path: "" }));
        await wait(100);
        expect(titles(section())).toEqual(["N8", "N7", "N6", "N5", "N4"]);
        await type($<HTMLInputElement>(".find input")!, "N");
        expect(text(".list")).not.toContain("進行中");
      },
    );
  });

  describe("a new result next to the note's figures", () => {
    const fresh = (name: string, day = "22") => ({
      path: `research:p/${name}`,
      kind: "file",
      size: 9,
      modifiedAt: `2026-12-${day}T00:00:00.000Z`,
    });
    let found: ReturnType<typeof fresh>[] = [];
    const asked: { path: string; since: string }[] = [];
    const lists = {
      "files.fresh": (p: { path: string; since: string }) => {
        asked.push(p);
        return found.filter((f) => f.modifiedAt > p.since);
      },
    };
    const bar = () => text(".arrival");
    const NOTE = "one\n\n![](research:p/fig.svg)\n\ntwo\n\n![](research:q/other.svg)\n\nthree\n";
    beforeEach(() => {
      asked.length = 0;
      found = [];
      disk = NOTE;
    });

    it("is offered on opening; inserted, it comes after the last figure of its folder, and one ⌘Z takes it back", async () => {
      found = [fresh("new.png", "23"), fresh("run.csv")];
      await withHandlers(lists, async () => {
        await reload();
        expect(asked).toEqual([{ path: PATH, since: "2026-12-20T00:00:00Z" }]); // from the last change of the note
        expect(bar()).toBe("新しいファイル: new.png本文に挿入ほか 1 件");
        expect(document.activeElement).toBe(document.body);
        await click(button("本文に挿入"));
        await wait(AUTOSAVE_MS);
        const IMG = '<figure><img src="research:p/new.png"><figcaption></figcaption></figure>';
        expect(disk).toBe(NOTE.replace("fig.svg)\n", `fig.svg)\n\n${IMG}\n`));
        expect(bar()).toBe("新しいファイル: run.csv添付に追加");
        await act(async () => {
          $(".ProseMirror")!.dispatchEvent(
            new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
          );
        });
        await wait(AUTOSAVE_MS);
        expect(disk).toBe(NOTE);
        expect(bar()).toContain("run.csv"); // the user took it back: it is not offered again
        await click(button("添付に追加"));
        await wait(AUTOSAVE_MS);
        expect(disk).toMatch(/attachments:.*research:p\/run\.csv/s);
        expect(bar()).toBeNull();
      });
    });

    it("with no figure of its folder it goes to the end, never to the start", async () => {
      disk = "one\n\ntwo\n";
      found = [fresh("new.png")];
      await withHandlers(lists, async () => {
        await reload();
        await click(button("本文に挿入"));
        await wait(AUTOSAVE_MS);
        expect(disk).toMatch(/^one\n\ntwo\n\n<figure><img src="research:p\/new\.png">/);
      });
    });

    it("dismissed, it stays away over autosaves and reloads until something newer comes; the host's hint and the window's focus ask again", async () => {
      found = [fresh("new.png")];
      await withHandlers(lists, async () => {
        await reload();
        await click(button("新しいファイルの知らせを閉じる"));
        expect(bar()).toBeNull();
        await type(title(), "Renamed");
        await wait(AUTOSAVE_MS);
        await reload();
        expect(bar()).toBeNull();
        expect(asked.at(-1)!.since).toBe("2026-12-22T00:00:00.000Z");
        found = [fresh("new.png", "24")]; // drawn again
        act(() => emit({ type: "files.fresh", note: "exp/other.md" }));
        await wait(100);
        expect(bar()).toBeNull();
        act(() => emit({ type: "files.fresh", note: PATH }));
        await wait(100);
        expect(bar()).toContain("new.png");
        await click(button("新しいファイルの知らせを閉じる"));
        found = [fresh("later.png", "25")];
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
        });
        await wait();
        expect(bar()).toContain("later.png");
        const n = asked.length;
        await wait(20_000);
        expect(asked).toHaveLength(n); // the host's own window is told, it does not poll
      });
    });

    it("another device looks for itself while somebody is there; one that only reads never asks", async () => {
      found = [fresh("new.png")];
      const as = async (access: "operate" | "read") => {
        await act(async () =>
          root.render(
            <AccessCtx value={access}>
              <App />
            </AccessCtx>,
          ),
        );
        await wait();
      };
      await withHandlers(lists, async () => {
        const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
        await as("operate");
        expect(bar()).toContain("new.png");
        const n = asked.length;
        await wait(10_000);
        expect(asked).toHaveLength(n + 2);
        focus.mockReturnValue(false);
        await wait(10_000);
        expect(asked).toHaveLength(n + 2);
        focus.mockReturnValue(true);
        await as("read");
        expect(bar()).toBeNull();
        await wait(10_000);
        expect(asked).toHaveLength(n + 2);
        focus.mockRestore();
      });
    });
  });
});

/** ⌘Z in the text. */
const undo = async () => {
  await act(async () => {
    $(".ProseMirror")!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
    );
  });
  await wait(AUTOSAVE_MS);
};
const as = async (access: "operate" | "read") => {
  await act(async () =>
    root.render(
      <AccessCtx value={access}>
        <App />
      </AccessCtx>,
    ),
  );
  await wait();
};
const box = (over: Partial<DOMRect>) => ({ ...new DOMRect().toJSON(), ...over }) as DOMRect;

describe("another image in a figure", () => {
  const FIG = '<figure><img src="assets/old.png" width="60%"><figcaption>PXRD, 77 K</figcaption></figure>';
  const NOTE = `one\n\n${FIG}\n\ntwo\n`;
  const REPLACED = NOTE.replace("assets/old.png", "assets/new.png");
  const image = (name = "new.png", type = "image/png") => new File(["x"], name, { type });
  const drag = async (kind: "dragover" | "drop", files: File[], y: number) => {
    const e = new Event(kind, { bubbles: true, cancelable: true });
    const items = files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f }));
    Object.assign(e, { clientX: 10, clientY: y, dataTransfer: { types: ["Files"], files, items, getData: () => "" } });
    const figure = $(".figure-block")!;
    figure.getBoundingClientRect = () => box({ top: 100, bottom: 200, height: 100, width: 100, right: 100 });
    await act(async () => void figure.querySelector("img")!.dispatchEvent(e));
    await wait();
  };
  const lit = () => $(".figure-block")!.classList.contains("replacing");
  beforeEach(async () => {
    document.elementFromPoint = () => null; // jsdom has no layout
    disk = NOTE;
    await reload();
  });

  it("dropped on its middle it keeps the caption, the width and the place, and one ⌘Z brings the old one back", async () => {
    await drag("dragover", [image()], 150);
    expect(lit()).toBe(true);
    await drag("drop", [image()], 150);
    expect(lit()).toBe(false);
    await wait(AUTOSAVE_MS);
    expect(uploads).toEqual([{ dir: "exp/assets", name: "new.png" }]);
    expect(disk).toBe(REPLACED);
    await undo();
    expect(disk).toBe(NOTE);
  });

  it("at its edge, two at once, or no image: the drop goes on being one into the text", async () => {
    for (const [files, y] of [
      [[image()], 110],
      [[image()], 190],
      [[image(), image("b.png")], 150],
      [[image("a.csv", "text/csv")], 150],
    ] as const) {
      await drag("dragover", [...files], y);
      expect(lit()).toBe(false);
    }
    await drag("drop", [image()], 110);
    await wait(AUTOSAVE_MS);
    expect(disk).toContain(FIG); // the figure is as it was, the new image next to it
    expect(disk).toContain('<img src="assets/new.png">');
  });

  it("over a slow connection: what is typed meanwhile moves it along, a figure changed meanwhile is left alone", async () => {
    let arrive = () => {};
    const slow = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.startsWith("/upload?")) await new Promise<void>((ok) => (arrive = ok));
      return slow(url, init);
    });
    const editor = () => ($(".ProseMirror") as unknown as { editor: import("@tiptap/core").Editor }).editor;
    await drag("drop", [image()], 150);
    await act(async () => void editor().commands.insertContentAt(1, "zero "));
    await act(async () => arrive());
    await wait(AUTOSAVE_MS);
    expect(disk).toBe(`zero ${REPLACED}`);

    await drag("drop", [image("third.png")], 150);
    await act(async () => {
      const { state, view } = editor();
      state.doc.descendants((n, pos) => {
        if (n.type.name === "figure") view.dispatch(state.tr.setNodeAttribute(pos, "src", "assets/else.png"));
      });
    });
    await act(async () => arrive());
    await wait(AUTOSAVE_MS);
    expect(disk).toContain("assets/else.png");
    expect(text(".toast")).toBe("図が変わっていたため、置き換えませんでした");
  });

  it("from its menu the files sheet offers images only, and closing it changes nothing", async () => {
    const file = (name: string) => ({
      path: `assets/${name}`,
      kind: "file",
      size: 9,
      modifiedAt: "2026-12-20T00:00:00Z",
    });
    await withHandlers(
      {
        "files.list": ({ dir }: { dir: string }) => ({
          dir,
          entries: [file("run.csv"), file("best.png")],
          truncated: false,
        }),
      },
      async () => {
        await click($(".figure-block img")!);
        await click(button("画像を置換"));
        expect([...document.querySelectorAll(".fr")].map((r) => r.textContent)).toEqual(["best.png9 B"]);
        await click(button("閉じる"));
        await click($(".figure-block img")!);
        await click(button("画像を置換"));
        await click(button("この画像に置換"));
        await wait(AUTOSAVE_MS);
        expect($(".modal")).toBeNull();
        expect(disk).toBe(NOTE.replace("assets/old.png", "../assets/best.png"));
        expect(saves).toHaveLength(1);
      },
    );
  });
});

describe("what a note once was", () => {
  const FRONT = "---\nid: 12\ntitle: Now\nread: team\ntags: [a]\n---\n";
  const NOW = `${FRONT}\nthe  text   now\n\n- same\n`;
  const versions: NoteVersion[] = [
    { kind: "local", id: 3, at: "2026-12-20 14:05:00", by: null },
    { kind: "elabftw", id: 3, at: "2026-12-20 13:00:00", by: "Peer" },
    { kind: "published", id: 2, at: "2026-12-20 12:00:00", by: null },
    { kind: "external", id: 1, at: "2026-12-19 09:30:00", by: null },
  ];
  const texts: Record<string, object> = {
    "local:3": { text: NOW },
    "elabftw:3": { html: "<p>the text now</p><ul><li>same</li></ul>" },
    "published:2": { text: "---\ntitle: P\n---\nthe text <u>then</u>\n" },
    "external:1": { text: '---\nid: 99\ntitle: Old\n---\n\nthe text then\n\n<figure><img src="a.png"></figure>\n' },
  };
  let sealed = 0;
  const history = {
    "history.list": () => versions,
    "history.get": ({ kind, id }: { kind: string; id: number }) => texts[`${kind}:${id}`],
    "history.seal": () => {
      sealed++;
      return { ok: true };
    },
  };
  const open = async () => {
    disk = NOW;
    await reload();
    await click(button("その他"));
    await click(button("履歴"));
  };
  const pickVersion = (label: string) =>
    click([...document.querySelectorAll(".versions button")].find((b) => b.textContent?.includes(label))!);
  beforeEach(() => (sealed = 0));

  it("is one list on the right: when, and whose; as it read, or what changed since, without differences of notation", async () => {
    await withHandlers(history, async () => {
      await open();
      expect([...document.querySelectorAll(".pane.ref .versions button")].map((b) => b.textContent)).toEqual([
        "12月20日 14:05手元",
        "12月20日 13:00Peer・eLabFTW",
        "12月20日 12:00公開",
        "12月19日 09:30外部",
      ]);
      expect($(".note-editor")!.hidden).toBe(false);
      expect(button("この時点に戻す").disabled).toBe(true); // that is the text now
      await pickVersion("eLabFTW");
      await click(button("差分"));
      expect(text(".pane.ref .paper")).toContain("文章に変更はありません");
      expect(button("この時点に戻す")).toBeUndefined(); // its HTML is only read
      await pickVersion("外部");
      expect([...document.querySelectorAll(".pane.ref .paper ins")].map((e) => e.textContent)).toEqual(["now", "same"]);
      await click(button("仕上がり"));
      expect($<HTMLIFrameElement>(".pane.ref iframe")!.srcdoc).toContain("the text then");
      expect(text(".pane.ref .version")).toContain("図は今の画像で表示しています");
      expect(saves).toEqual([]);
    });
  });

  it("puts back the body byte-for-byte even when frontmatter lacks a trailing newline, and one ⌘Z undoes it to the byte", async () => {
    const prev = texts["external:1"]!;
    const gapBody = 'first\n\n\nsecond\n\n<figure><img src="f.png"><figcaption>c</figcaption></figure>\n';
    const bareFront = "---\nid: 12\ntitle: Now\nread: team\ntags: [a]\n---";
    texts["external:1"] = { text: gapBody };
    try {
      await withHandlers(history, async () => {
        disk = bareFront;
        await reload();
        await click(button("その他"));
        await click(button("履歴"));
        await pickVersion("外部");
        await click(button("この時点に戻す"));
        await wait(AUTOSAVE_MS);
        expect(disk).toBe(`${bareFront}\n${gapBody}`);
        await undo();
        await wait(AUTOSAVE_MS);
        expect(disk).toBe(bareFront);
      });
    } finally {
      texts["external:1"] = prev;
    }
  });

  it("puts back the body alone, keeps what was there as a version, and one ⌘Z undoes it to the byte", async () => {
    await withHandlers(history, async () => {
      await open();
      await type(title(), "Typed just now");
      await pickVersion("外部");
      await click(button("この時点に戻す"));
      const kept = NOW.replace("title: Now", "title: Typed just now");
      expect(saves.map((s) => s.text)).toEqual([kept]); // saved and sealed before anything is replaced
      expect(sealed).toBe(1);
      await wait(AUTOSAVE_MS);
      expect(disk).toContain("title: Typed just now\nread: team\ntags: [a]\n---\n");
      expect(disk).toContain("id: 12");
      expect(disk).toContain("\nthe text then\n\n<figure>");
      expect(disk).not.toContain("the  text   now");
      await undo();
      expect(disk).toBe(kept);
    });
  });

  it("a text the editor cannot show goes back as Markdown, and the button of the message undoes it", async () => {
    texts["external:1"] = { text: "<div>\n\nopen\n" };
    await withHandlers(history, async () => {
      await open();
      await pickVersion("外部");
      await click(button("この時点に戻す"));
      await wait(AUTOSAVE_MS);
      expect(disk).toBe(`${FRONT}<div>\n\nopen\n`);
      await click($(".toast button")!);
      await wait(AUTOSAVE_MS);
      expect(disk).toBe(NOW);
    });
  });

  it("closes with its note and on a device that may only read, which is offered none", async () => {
    await withHandlers(history, async () => {
      await open();
      expect($(".versions")).not.toBeNull();
      await as("read");
      await wait(400);
      expect($(".versions")).toBeNull();
      expect(button("履歴")).toBeUndefined();
    });
  });
});

describe("bookings", () => {
  const RIG = remoteRow(7, "Rigaku SmartLab", { entityType: "items", bookable: { maxMinutes: 0 } });
  const SEM = remoteRow(8, "SEM", { entityType: "items", bookable: { maxMinutes: 120 } });
  const booking = (id: number, over: Partial<Booking> = {}): Booking => ({
    id,
    itemId: 7,
    itemTitle: "Rigaku SmartLab",
    title: "",
    start: "2026-12-29 13:00:00",
    end: "2026-12-29 15:00:00",
    userid: 1,
    fullname: "Owner",
    experiment: null,
    ...over,
  });
  let list: Booking[] = [];
  let resources: RemoteSummary[] = [];
  let calls: [string, object][] = [];
  const record = (method: string) => (p: object) => {
    calls.push([method, p]);
    return { ok: true };
  };
  const lab = {
    "remote.list": ({ entityType }: { entityType: string }) => (entityType === "items" ? resources : []),
    "bookings.list": ({ from, to }: { from: string; to: string }) => ({
      at: "2026-12-29 14:00:00",
      bookings: list.filter((b) => b.start < to && b.end > from),
    }),
    "bookings.create": record("create"),
    "bookings.update": record("update"),
    "bookings.delete": record("delete"),
  };
  const show = async (width = 900) => {
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { value: width, configurable: true });
    await reload();
    await click(button("予約"));
  };
  const line = (i = 0) => document.querySelectorAll<HTMLElement>(".day")[i]!;
  const press = async (el: Element, from: number, to: number) => {
    el.getBoundingClientRect = () => box({ left: 0, right: 960, width: 960, top: 100, bottom: 128 }); // 40 px an hour
    Object.assign(el, { setPointerCapture() {} });
    for (const [kind, hour] of [
      ["pointerdown", from],
      ["pointermove", to],
      ["pointerup", to],
    ] as const)
      await act(async () => void el.dispatchEvent(new MouseEvent(kind, { bubbles: true, clientX: hour * 40 })));
  };
  const field = (i: number) => document.querySelectorAll<HTMLInputElement>(".booking input")[i]!;
  const submit = () => $<HTMLButtonElement>(".booking footer .ink")!;
  beforeEach(() => {
    vi.setSystemTime(new Date("2026-12-29T05:00:00Z")); // 14:00 where the host is
    calls = [];
    list = [];
    resources = [RIG, SEM];
  });
  afterEach(() => {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  });

  it("are offered once a resource can be booked, and a row says who uses it now, by the host's clock", async () => {
    list = [
      booking(1, { userid: 2, fullname: "佐藤" }),
      booking(2, { itemId: 8, start: "2026-12-29 15:00:00", end: "2026-12-29 16:00:00" }),
    ];
    resources = [remoteRow(7, "Beaker", { entityType: "items" })];
    await withHandlers(lab, async () => {
      await reload();
      expect(button("予約")).toBeUndefined();
      resources = [RIG, SEM];
      await reload();
      expect(button("予約")).toBeTruthy();
      await click(button("リソース"));
      expect(row("Rigaku").querySelector(".s")!.textContent).toBe("#715:00 まで 佐藤");
      expect(row("SEM").querySelector(".s")!.textContent).toBe("#8"); // free is not worth a word
      const info = handlers["session.info"]!;
      await withHandlers(
        { "session.info": (p) => ({ ...(info(p) as object), utcOffset: 600 }) }, // the same moment, an hour later there
        async () => {
          await reload();
          expect(row("Rigaku").querySelector(".s")!.textContent).toBe("#7");
          expect(row("SEM").querySelector(".s")!.textContent).toBe("#816:00 まで Owner");
        },
      );
    });
  });

  it("start with today; overlapping ones each have their line; other days are a step away", async () => {
    list = [
      booking(1),
      booking(2, { start: "2026-12-29 14:00:00", end: "2026-12-29 16:00:00", userid: 2, fullname: "Peer" }),
      booking(3, { start: "2026-12-29 22:00:00", end: "2026-12-30 02:00:00" }),
    ];
    await withHandlers(lab, async () => {
      await show();
      const slots = () => [...line().querySelectorAll<HTMLElement>("button.slot")];
      const hours = (percent: string) => Math.round(parseFloat(percent) * 24) / 100;
      expect(slots().map(({ style }) => [hours(style.left), hours(style.width), style.top])).toEqual([
        [13, 2, "3px"],
        [14, 2, "27px"],
        [22, 2, "3px"],
      ]);
      expect(slots().map((s) => s.classList.contains("own"))).toEqual([true, false, true]);
      expect(hours($(".day .now")!.style.left)).toBe(14);
      await click(button("次の日"));
      expect(slots().map((s) => s.title)).toEqual(["12月29日 22:00–02:00 Owner"]);
      expect($(".day .now")).toBeNull();
      await click(button("今日へ戻る"));
      expect(slots()).toHaveLength(3);
    });
  });

  it("a drag only chooses the time; the panel books it, as wall clock text", async () => {
    await withHandlers(lab, async () => {
      await show();
      await press(line(), 16, 17.5);
      expect(calls).toEqual([]);
      expect(text(".slot.new")).toBe("16:00–17:30");
      expect([field(0).value, field(1).value]).toEqual(["2026-12-29T16:00", "2026-12-29T17:30"]);
      await type(field(0), "2026-12-29T18:00"); // it keeps its length
      expect(field(1).value).toBe("2026-12-29T19:30");
      await type(field(2), "PXRD");
      await click(submit());
      expect(calls).toEqual([
        ["create", { itemId: 7, title: "PXRD", start: "2026-12-29 18:00:00", end: "2026-12-29 19:30:00" }],
      ]);
      expect($(".booking")).toBeNull();
      await press(line(1), 9, 14);
      expect(field(1).value).toBe("2026-12-29T11:00"); // no longer than the resource allows
    });
  });

  it("one's own is changed or removed, and a refusal is told in the server's words", async () => {
    list = [booking(1, { title: "old" })];
    const refuse = () => {
      throw new Error("Event cancellation is not permitted.");
    };
    await withHandlers({ ...lab, "bookings.delete": refuse }, async () => {
      await show();
      await click($("button.slot")!);
      expect(submit().disabled).toBe(true);
      await type(field(2), "new");
      await click(submit());
      await click($("button.slot")!);
      await type(field(1), "2026-12-29T15:30");
      await click(submit());
      expect(calls).toEqual([
        ["update", { id: 1, target: "title", title: "new" }],
        [
          "update",
          { id: 1, target: "datetime", title: "old", start: "2026-12-29 13:00:00", end: "2026-12-29 15:30:00" },
        ],
      ]);
      await click($("button.slot")!);
      await click(button("削除"));
      await click(button("本当に削除する"));
      expect(text(".booking .error")).toBe("Event cancellation is not permitted.");
    });
  });

  it("a colleague's leads to its experiment; without one it only says what is known", async () => {
    list = [
      booking(1, { userid: 2, fullname: "Peer", experiment: { id: 40, title: "Film" } }),
      booking(2, { userid: 2, fullname: "Peer", start: "2026-12-29 18:00:00", end: "2026-12-29 19:00:00" }),
    ];
    await withHandlers({ ...lab, "remote.view": view }, async () => {
      await show();
      const [linked, bare] = document.querySelectorAll("button.slot");
      await click(linked!);
      expect($(".booking")).toBeNull();
      expect(text(".pane.ref .bar b")).toBe("#40");
      expect($(".bookings")).not.toBeNull();
      await click(bare!);
      expect(text(".booking")).toBe("Rigaku SmartLab18:00–19:00Peer");
    });
  });

  it("in a narrow sheet they are lists with a button, on a device that reads without one, and offline as they were", async () => {
    list = [booking(1, { title: "PXRD" })];
    await withHandlers(lab, async () => {
      await show(400);
      expect($(".day")).toBeNull();
      expect(text(".bookings .line")).toBe("13:00–15:00Owner・PXRD");
      await click(button("SEM を予約"));
      expect([field(0).value, field(1).value]).toEqual(["2026-12-29T14:00", "2026-12-29T15:00"]);
      await as("read");
      expect(button("SEM を予約")).toBeUndefined();
      const info = handlers["session.info"]!;
      await withHandlers({ "session.info": (p) => ({ ...(info(p) as object), online: false }) }, async () => {
        await show(400);
        expect(button("SEM を予約")).toBeUndefined();
        expect(text(".bookings .line")).toContain("PXRD");
        expect(text(".asof")).toBe("14:00 時点・オフラインのあいだは予約できません");
        await click($(".bookings .line .nm")!);
        expect(submit().disabled).toBe(true);
      });
    });
  });

  it("what cannot be read is never shown as free", async () => {
    const down = () => {
      throw new Error("eLabFTW に接続できません");
    };
    await withHandlers({ ...lab, "bookings.list": down }, async () => {
      await show();
      expect($(".day")).toBeNull();
      expect(text(".bookings")).toBe("eLabFTW に接続できません");
    });
  });

  it("a resource shows its next bookings beside its text", async () => {
    list = [
      booking(1, { start: "2026-12-29 09:00:00", end: "2026-12-29 10:00:00" }),
      booking(2, { start: "2026-12-31 09:00:00", end: "2026-12-31 10:00:00" }),
      booking(3, { itemId: 8 }),
    ];
    await withHandlers({ ...lab, "remote.view": view }, async () => {
      await reload();
      await click(button("リソース"));
      await click(row("Rigaku"));
      expect([...document.querySelectorAll(".secs .line")].map((l) => l.textContent)).toEqual([
        "12月31日 09:00–10:00Owner",
      ]);
      expect(button("Entry 7 を予約")).toBeTruthy();
    });
  });

  describe("and notes", () => {
    const DRAFT = summary({ refs: ["items/7"], meta: { date: "2026-12-29" } });
    const NOTE = "---\ntitle: A\ndate: 2026-12-29\nlinks: [items/7]\n---\nx\n";
    const rail = () => [...document.querySelectorAll<HTMLElement>(".note-editor .secs .sec")];
    const notes = (s: NoteSummary) => ({
      "notes.list": () => [s],
      "notes.open": () => ({ path: PATH, text: disk, sha256: sha(disk), meta: {}, summary: s, assets: [] }),
    });
    beforeEach(() => {
      disk = NOTE;
      list = [
        booking(1),
        booking(2, { userid: 2, fullname: "Peer", start: "2026-12-29 16:00:00", end: "2026-12-29 17:00:00" }),
        booking(3, { start: "2026-12-30 09:00:00", end: "2026-12-30 10:00:00" }),
      ];
    });

    it("the note shows the day of what it links to, and links its own bookings once it is an experiment", async () => {
      await withHandlers({ ...lab, ...notes(DRAFT) }, async () => {
        await reload();
        const sec = rail().find((s) => s.textContent!.includes("の予約"))!;
        expect(sec.querySelector("h3")!.textContent).toContain("Rigaku SmartLab の予約12月29日");
        expect(sec.querySelectorAll(".line")).toHaveLength(2);
        expect(button("紐づける")).toBeUndefined();
      });
      await withHandlers({ ...lab, ...notes({ ...DRAFT, entityId: 12, status: "published" }) }, async () => {
        await reload();
        expect(document.querySelectorAll(".secs .line .tb")).toHaveLength(1); // not the colleague's
        await click(button("紐づける"));
        expect(calls).toEqual([["update", { id: 1, target: "experiment", entityId: 12 }]]);
      });
    });

    it.each([true, false])(
      "publishing links the booking when the box stays on: %s; a refusal leaves it published",
      async (on) => {
        let status = handlers["publish.status"]!({} as never) as object;
        const refused = (p: object) => {
          calls.push(["update", p]);
          throw new Error("no permission");
        };
        const over = {
          ...lab,
          ...notes(DRAFT),
          "bookings.update": refused,
          "publish.status": () => status,
          "publish.approve": (p: { approvalId: string }) =>
            (status = { ...status, phase: "running", approval: { id: p.approvalId, outcome: null } }),
        };
        await withHandlers(over, async () => {
          await reload();
          await click(button("eLabFTW に反映"));
          const check = $<HTMLButtonElement>(".pub .links [role=checkbox]")!;
          expect(check.textContent).toBe("13:00–15:00 Rigaku SmartLab の予約に紐づける");
          expect(check.getAttribute("aria-checked")).toBe("false");
          if (on) await click(check);
          await click(button("反映する"));
          // A newly arriving booking after approval is never linked behind the user's back
          list = [...list, booking(99, { start: "2026-12-29 16:00:00", end: "2026-12-29 17:00:00" })];
          act(() => emit({ type: "remote.changed" }));
          expect(calls).toEqual([]); // not before the entry is there
          const { approval } = status as { approval: object };
          status = { ...status, phase: "idle", entityId: 12, approval: { ...approval, outcome: "published" } };
          act(() => emit({ type: "publish.changed", path: PATH }));
          await wait(100);
          expect($(".modal")).toBeNull();
          expect(calls).toEqual(on ? [["update", { id: 1, target: "experiment", entityId: 12 }]] : []);
          expect(text(".toast")).toContain(on ? "予約に紐づけられません: no permission" : "#12 に反映しました");
        });
      },
    );

    it("a booking opens the draft it is for, or starts one on its day", async () => {
      const made: object[] = [];
      const over = {
        ...lab,
        ...notes(DRAFT),
        "notes.create": () => ({ path: "new.md", text: "", sha256: "s0" }),
        "notes.setMeta": (p: object) => {
          made.push(p);
          return { ok: true, sha256: "s1" };
        },
      };
      await withHandlers(over, async () => {
        await show();
        const [today] = document.querySelectorAll("button.slot");
        await click(today!);
        expect(button("この予約でノートを作成")).toBeUndefined();
        await click(button("A を開く"));
        expect($(".bookings")).toBeNull();
        expect($(".note-editor")!.hidden).toBe(false);
        await click(button("予約"));
        await click(button("次の日"));
        await click($("button.slot")!);
        await click(button("この予約でノートを作成"));
        expect(made).toEqual([{ path: "new.md", meta: { date: "2026-12-30", links: ["items/7"] }, openSha256: "s0" }]);
        expect(JSON.parse(localStorage.getItem("elabox.note")!)).toBe("new.md");
      });
    });

    it("a linked one opens the local note of its experiment, or the entry on the right", async () => {
      list = [
        booking(1, { experiment: { id: 12, title: "A" } }),
        booking(2, { experiment: { id: 40, title: "B" }, start: "2026-12-29 18:00:00", end: "2026-12-29 19:00:00" }),
      ];
      const over = { ...lab, ...notes({ ...DRAFT, entityId: 12, status: "published" }), "remote.view": view };
      await withHandlers(over, async () => {
        await show();
        await click(document.querySelectorAll("button.slot")[1]!);
        await click(button("ノートを開く"));
        expect(text(".pane.ref .bar b")).toBe("#40");
        await click(document.querySelectorAll("button.slot")[0]!);
        await click(button("ノートを開く"));
        expect($(".note-editor")!.hidden).toBe(false);
      });
    });
  });
});

describe("what is in a file", () => {
  const FILES = `attachments: [${"opt.xyz NaCl.cif mol.cif POSCAR XDATCAR npt.lammpstrj box.gro md.extxyz homo.cube weak.cube faint.cube empty.xyz paper.pdf t.xlsx talk.pptx doc.docx job.out".replaceAll(" ", ", ")}]`;
  const withFiles = TEXT.replace("title: A", `title: A\n${FILES}`);
  const HEAD = "S\n1\n6 0 0\n0 6 0\n0 0 6\nS H\n1 1\n";
  const step = (n: number) => `Direct configuration= ${n}\n0 0 0\n.${n} .5 .5\n`;
  const dump = (n: number) =>
    `ITEM: TIMESTEP\n${n}\nITEM: NUMBER OF ATOMS\n1\nITEM: BOX BOUNDS pp pp pp\n0 5\n0 5\n0 5\nITEM: ATOMS id type element x y z\n1 1 C ${n} 0 0\n`;
  const STRUCTURES: Record<string, string> = {
    "opt.xyz": Array.from({ length: 12 }, (_, i) => `3\nstep ${i + 1}\nC 0 0 0\nH 1 0 0\nH 0 1 ${i / 100}\n`).join(""),
    "NaCl.cif":
      "data_x\n_cell_length_a 5\n_cell_length_b 6\n_cell_length_c 7\nloop_\n_symmetry_equiv_pos_as_xyz\nx,y,z\n-x,-y,-z\nloop_\n_atom_site_label\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\nNa1 0 0 0\nCl1 .3 .3 .3\n",
    // a molecule across a face of its cell
    "mol.cif":
      "data_x\n_cell_length_a 8\n_cell_length_b 8\n_cell_length_c 8\nloop_\n_atom_site_label\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\nO1 .99 .5 .5\nH1 .1 .5 .5\n",
    POSCAR: `${HEAD}Direct\n0 0 0\n.5 .5 .5\n`,
    XDATCAR: HEAD + step(1) + step(2),
    "npt.lammpstrj": dump(1) + dump(2),
    "box.gro": "t\n    1\n    1SOL     OW    1   0.100   0.100   0.100\n   1.00000   1.00000   1.00000\n",
    "md.extxyz": '1\nLattice="4 0 0 0 4 0 0 0 4" Properties=species:S:1:pos:R:3\nSi 0 0 0\n',
    "homo.cube": "homo\n\n-1 0 0 0\n2 1 0 0\n1 0 1 0\n2 0 0 1\n8 8 0 0 1\n2 5 6\n.1 0 -.1 0 .01 0 .1 0\n",
    "weak.cube": "weak\n\n1 0 0 0\n2 1 0 0\n1 0 1 0\n2 0 0 1\n8 8 0 0 1\n.01 0 -.01 0\n",
    "faint.cube": "faint\n\n1 0 0 0\n2 1 0 0\n1 0 1 0\n2 0 0 1\n8 8 0 0 1\n.0004 0 -.0004 0\n",
    "empty.xyz": "0\n\n",
  };
  const calls = (name: string) => mol.calls.filter(([n]) => n === name);
  /** The atoms as they were drawn last. */
  const drawn = () => calls("addAtoms").at(-1)![1] as { elem: string; x: number; bonds: number[]; color: string }[];
  const elements = () =>
    drawn()
      .map((a) => a.elem)
      .join(" ");
  const cylinders = () => calls("addCylinder").map(([, l]) => l as { color: string; radius: number });
  const pressed = (label: string) => button(label)?.getAttribute("aria-pressed");
  const select = (label: string) => $<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  const pick = (label: string, value: string) =>
    act(async () => {
      select(label).value = value;
      select(label).dispatchEvent(new Event("change", { bubbles: true }));
    });
  const openFile = async (name: string) => {
    await click(button(name));
    await settled();
  };
  /** Every request that named a file, by method. */
  let asked: [string, Record<string, unknown>][] = [];
  const note = (method: string, f: (p: never) => unknown) => (p: never) => {
    asked.push([method, p]);
    return f(p);
  };
  beforeEach(() => {
    asked = [];
    mol.calls = [];
    Object.assign(pdf, { ranges: [], layers: 0, drawn: [], ended: 0 });
    assets["exp/paper.pdf"] = "paper.pdf".repeat(9);
    Object.assign(assets, Object.fromEntries(Object.entries(STRUCTURES).map(([f, text]) => [`exp/${f}`, text])));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  });
  afterEach(() => vi.restoreAllMocks());
  const show = async () => {
    disk = withFiles;
    await reload();
  };
  /** Dynamic imports settle outside the fake clock. */
  const settled = async () => {
    for (let i = 0; i < 8; i++) {
      await act(() => vi.dynamicImportSettled());
      await wait();
    }
  };
  const mount = async (access: "read" | "operate" | "host") => {
    await act(async () =>
      root.render(
        <AccessCtx value={access}>
          <App />
        </AccessCtx>,
      ),
    );
    await wait();
  };

  it("a trajectory shows its last frame, steps through the others and plays; closing it lets the viewer go", async () => {
    await show();
    expect(mol.calls).toEqual([]);
    await openFile("opt.xyz");
    expect(calls("addAtoms")).toHaveLength(1);
    expect(drawn().map((a) => a.bonds)).toEqual([[1, 2], [0], [0]]);
    const at = () => text(".frames span:last-child");
    expect(at()).toBe("12 / 12");
    expect(button("次のフレーム").disabled).toBe(true);
    await click(button("前のフレーム"));
    expect(at()).toBe("11 / 12");
    await click(button("再生"));
    await wait(80);
    expect(at()).toBe("12 / 12");
    // at its end it stops, and plays from the start again
    await click(button("再生"));
    expect(at()).toBe("1 / 12");
    await wait(80);
    await wait(80);
    expect(at()).toBe("3 / 12");
    await click(button("一時停止"));
    await wait(500);
    expect(at()).toBe("3 / 12");
    expect([button("Cell"), button("Pack"), button("View along a")]).toEqual([undefined, undefined, undefined]);
    await click(button("Text"));
    expect(text(".mol .source")).toContain("step 1");
    expect(calls("destroy")).toEqual([]);
    await click(button("参照を閉じる"));
    await wait(400);
    expect(calls("destroy")).toHaveLength(1);
  });

  it("as in Mercury: ball & stick, stick or spacefill, on white and without fog, hydrogens with or without", async () => {
    await show();
    await openFile("opt.xyz");
    expect(calls("setProjection")).toEqual([["setProjection", "orthographic"]]);
    expect(elements()).toBe("C H H");
    expect(drawn().map((a) => a.color)).toEqual(["#8F9297", "#E8ECF0", "#E8ECF0"]);
    expect(pressed("H")).toBe("true");
    expect(calls("setStyle").at(-1)![2]).toEqual({
      stick: { radius: 0.11, doubleBondScaling: 0.65, tripleBondScaling: 0.42 },
      sphere: { scale: 0.27 },
    });
    await click(button("H"));
    expect(elements()).toBe("C");
    expect(pressed("H")).toBe("false");
    await click(button("Spacefill"));
    expect(calls("setStyle").at(-1)!.slice(1)).toEqual([{}, { sphere: { scale: 1 } }]);
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "Stick")!);
    expect(
      calls("setStyle")
        .slice(-2)
        .map((c) => c.slice(1)),
    ).toMatchObject([
      [{}, { stick: { radius: 0.16 } }],
      [{ bonds: 0 }, { sphere: { scale: 0.27 } }],
    ]);
    await click(button("H"));
    expect(elements()).toBe("C H H");
  });

  it("Shift turns the picture in its plane, ⌘ or Ctrl moves it, and any other drag is the viewer's", async () => {
    await show();
    await openFile("opt.xyz");
    const canvas = $(".pane.ref .mol-view canvas")!;
    const seen = vi.fn();
    canvas.addEventListener("mousedown", seen);
    const drag = (keys: MouseEventInit) => {
      const at = (type: string, on: EventTarget, x: number, y: number, buttons: number) =>
        act(
          () =>
            void on.dispatchEvent(
              new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, buttons, ...keys }),
            ),
        );
      at("mousedown", canvas, 100, 100, 1);
      at("mousemove", window, 120, 90, 1);
      at("mouseup", window, 120, 90, 0);
      at("mousemove", window, 300, 300, 0);
    };
    drag({ shiftKey: true });
    expect(calls("rotate")).toEqual([["rotate", -9, "vz"]]);
    drag({ metaKey: true });
    drag({ ctrlKey: true });
    expect(calls("translateScene")).toEqual([
      ["translateScene", 20, -10],
      ["translateScene", 20, -10],
    ]);
    expect(seen).not.toHaveBeenCalled();
    drag({});
    expect(seen).toHaveBeenCalledOnce();
    expect(mol.calls.filter(([n]) => n === "rotate" || n === "translateScene")).toHaveLength(3);
  });

  it("the wheel scrolls the page until the viewer is clicked; over the window it zooms at once", async () => {
    await show();
    await click(button("opt.xyz"));
    await settled();
    const canvas = (sel: string) => {
      const c = $(`${sel} .mol-view canvas`)!;
      const seen = vi.fn();
      c.addEventListener("wheel", seen);
      const turn = () => {
        seen.mockClear();
        act(() => void c.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true })));
        return seen.mock.calls.length;
      };
      return { c, turn };
    };
    const { c, turn } = canvas(".pane.ref");
    expect(turn()).toBe(0);
    act(() => void c.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(turn()).toBe(1);
    act(() => void c.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
    expect(turn()).toBe(0);
    await click(button("大きく表示"));
    await settled();
    expect(canvas(".modal").turn()).toBe(1);
    await click(button("閉じる"));
  });

  it("a crystal is filled by its symmetry, framed in grey with coloured axes, seen along a, b or c and repeated", async () => {
    await show();
    await openFile("NaCl.cif");
    expect(elements()).toBe("Na Cl Cl");
    expect(button("Pack")).toBeUndefined(); // ions are no molecule
    expect(cylinders()).toHaveLength(12 + 3);
    expect(cylinders().slice(-3)).toMatchObject([
      { color: "#D1495B", radius: 0.055 },
      { color: "#2A9D67", radius: 0.055 },
      { color: "#3778BF", radius: 0.055 },
    ]);
    expect(cylinders()[0]).toMatchObject({ radius: 0.025, fromCap: 1, toCap: 1 });
    await click(button("Cell"));
    expect(calls("removeShape")).toHaveLength(15);
    expect(cylinders()).toHaveLength(15);
    await click(button("Cell"));

    const turn = () => (calls("setView").at(-1)![1] as number[]).slice(4).map((x) => Math.abs(+x.toFixed(3)));
    expect(turn()).toEqual([0, 0, 0, 1]);
    await click(button("View along a"));
    expect(turn()).toEqual([0.5, 0.5, 0.5, 0.5]);
    await click(button("View along b"));
    expect(turn()).toEqual([0, 0.707, 0.707, 0]);
    await click(button("視点をリセット"));
    expect(turn()).toEqual([0, 0, 0, 1]);
    await pick("Repeat a", "3");
    expect(drawn()).toHaveLength(9);
    await pick("Repeat c", "2");
    expect(drawn()).toHaveLength(18);
    expect($(".pane.ref .mol p")).toBeNull(); // nothing is written under the picture

    // written again, it is drawn again from where one looked
    const before = handlers["asset.get"]!;
    const again = (p: never) => ({ ...(before(p) as object), version: "v2" });
    await withHandlers({ "asset.get": again }, async () => {
      act(() => emit({ type: "file.changed", path: "exp/NaCl.cif" }));
      await wait(100);
      await settled();
    });
    expect(calls("destroy")).toHaveLength(1);
    expect(calls("setView").at(-1)).toEqual(["setView", [1, 2, 3, 4, 0, 0, 0, 1]]);
  });

  it("a molecular crystal shows its molecules whole, or the atoms as they lie in the cell", async () => {
    await show();
    await openFile("mol.cif");
    expect(pressed("Pack")).toBe("true");
    const apart = () => Math.abs(drawn()[0]!.x - drawn()[1]!.x);
    expect(apart()).toBeCloseTo(0.88);
    expect(drawn().map((a) => a.bonds)).toEqual([[1], [0]]);
    await click(button("Pack"));
    expect(apart()).toBeCloseTo(7.12);
    expect(drawn().map((a) => a.bonds)).toEqual([[], []]);
    await click(button("Pack"));
    expect(drawn().map((a) => a.bonds)).toEqual([[1], [0]]);
  });

  it("files of VASP, LAMMPS, GROMACS and ASE, by their names too; one without atoms says so", async () => {
    await show();
    for (const [name, seen, frames] of [
      ["POSCAR", "S H", ""],
      ["XDATCAR", "S H", "2 / 2"],
      ["npt.lammpstrj", "C", "2 / 2"],
      ["box.gro", "O", ""],
      ["md.extxyz", "Si", ""],
    ] as const) {
      await openFile(name);
      expect([elements(), $(".pane.ref .frames") ? text(".frames span:last-child") : ""], name).toEqual([seen, frames]);
      expect(pressed("Cell"), name).toBe("true");
    }
    await openFile("empty.xyz");
    expect(text(".pane.ref .error")).toContain("原子が見つかりません");
    expect(button("この向きを図として挿入").disabled).toBe(true);
  });

  it("a cube shows both signs of its orbital in blue and yellow, at a level and for an orbital one picks", async () => {
    await show();
    await openFile("homo.cube");
    expect(elements()).toBe("O");
    const surfaces = () => calls("addIsosurface").map(([, , how]) => how);
    const lobes = (level: number) => [
      expect.objectContaining({ isoval: level, color: "#0041FF", opacity: 0.85 }),
      expect.objectContaining({ isoval: -level, color: "#FFF500", opacity: 0.85 }),
    ];
    expect(surfaces()).toEqual(lobes(0.02));
    await click(button("±0.05"));
    expect(surfaces().slice(2)).toEqual(lobes(0.05));
    expect(calls("removeShape")).toHaveLength(2);
    await pick("Orbital", "1"); // nothing of it is beyond ±0.05
    expect(calls("removeShape")).toHaveLength(4);
    expect(surfaces()).toHaveLength(4);
    await pick("Orbital", "0");
    await click(button("Off"));
    expect([surfaces().length, calls("removeShape").length]).toEqual([6, 6]);
  });

  it("a cube that has nothing beyond ±0.02 starts at a level that shows it, until one picks another", async () => {
    await show();
    const levels = () => [...document.querySelectorAll('[aria-label="Isosurface"] button')].map((b) => b.textContent);
    const on = () => $('[aria-label="Isosurface"] [aria-checked="true"]')!.textContent;
    const isovals = () => calls("addIsosurface").map(([, , how]) => (how as { isoval: number }).isoval);
    await openFile("homo.cube");
    expect([levels(), on()]).toEqual([["Off", "±0.002", "±0.02", "±0.05"], "±0.02"]);
    await openFile("weak.cube");
    expect([levels(), on()]).toEqual([["Off", "±0.002", "±0.02", "±0.05"], "±0.002"]);
    expect(isovals().slice(-2)).toEqual([0.002, -0.002]);
    await openFile("faint.cube");
    expect([levels(), on()]).toEqual([["Off", "±0.00014", "±0.002", "±0.02", "±0.05"], "±0.00014"]);
    expect(isovals().slice(-2)).toEqual([0.00014, -0.00014]);
    const drawnBefore = isovals().length;
    await click(button("±0.02"));
    expect([levels(), on(), isovals().length]).toEqual([
      ["Off", "±0.00014", "±0.002", "±0.02", "±0.05"],
      "±0.02",
      drawnBefore,
    ]);
  });

  it("a file whose atoms lie on each other says so in the viewer, and its card shows its text; the page goes on", async () => {
    const at = (x: number, n: number, head = "") => `${n}\n${head}\n${`C ${x} 0 0\nC ${x + 1} 0 0\n`.repeat(n / 2)}`;
    assets["exp/crowd.xyz"] = at(0, 2) + at(0, 2000);
    assets["exp/cellcrowd.extxyz"] = at(2, 800, 'Lattice="10 0 0 0 10 0 0 0 10" Properties=species:S:1:pos:R:3');
    disk = TEXT.replace("title: A", "title: A\nattachments: [crowd.xyz, cellcrowd.extxyz]");
    const local = [
      { relPath: "exp/crowd.xyz", sha256: "crowd", size: 9 },
      { relPath: "exp/cellcrowd.extxyz", sha256: "cc", size: 9 },
    ];
    const over = {
      "attachments.list": () => ({ local, remote: [] }),
      "asset.peek": () => ({ name: "crowd.xyz", size: 9, kind: "?", here: true, facts: [], excerpt: "C 0 0 0" }),
    };
    await withHandlers(over, async () => {
      localStorage.setItem("elabox.railView", '"card"');
      await reload();
      await settled();
      expect(text(".rcard .gist")).toBe("C 0 0 0");
      expect($(".rcard:first-child .mol-thumb")).toBeNull();
      await openFile("crowd.xyz");
      expect(text(".pane.ref .error")).toBe("原子が密集しすぎているため、結合を判定できません。");
      expect($(".pane.ref .mol-view")!.hidden).toBe(true);
      await click(button("前のフレーム")); // this one can be seen
      expect($(".pane.ref .error")).toBeNull();
      expect([$(".pane.ref .mol-view")!.hidden, elements()]).toEqual([false, "C C"]);
      expect(calls("setView")).toHaveLength(1);

      // repeating past MAX_CONTACTS keeps Repeat controls mounted so the user can step back to ×1
      await openFile("cellcrowd.extxyz");
      expect($(".pane.ref .error")).toBeNull();
      await pick("Repeat a", "2");
      expect(text(".pane.ref .error")).toBe("原子が密集しすぎているため、結合を判定できません。");
      expect($<HTMLSelectElement>('select[aria-label="Repeat a"]')).not.toBeNull();
      await pick("Repeat a", "1");
      expect($(".pane.ref .error")).toBeNull();
      expect($(".pane.ref .mol-view")!.hidden).toBe(false);
    });
  });

  it("another orbital is brought into view whole, from where one looks; another level leaves the view alone", async () => {
    await show();
    // the second one reaches much further
    assets["exp/homo.cube"] =
      `two\n\n-1 0 0 0\n9 1 0 0\n1 0 1 0\n2 0 0 1\n8 8 0 0 1\n2 5 6\n.1 .1 -.1 -.1 ${"0 0 ".repeat(14)}0 .1 0 -.1\n`;
    await openFile("homo.cube");
    const views = () => calls("setView").map(([, v]) => v as number[]);
    const before = views();
    await click(button("±0.05"));
    expect(views()).toHaveLength(before.length);
    await pick("Orbital", "1");
    expect(views()).toHaveLength(before.length + 1);
    const [first, second] = [before.at(-1)!, views().at(-1)!];
    expect(second[3]).toBeLessThan(first[3]! - 1); // from further away
    expect(second.slice(4)).toEqual([0, 0, 0, 1]);
    await pick("Orbital", "0");
    expect(views().at(-1)).toEqual(first);
  });

  it("the view becomes a figure of the note that names its file, and one ⌘Z takes it back", async () => {
    await show();
    await click(button("opt.xyz"));
    await settled();
    const before = $(".ProseMirror")!.innerHTML;
    await click(button("この向きを図として挿入"));
    await wait(50);
    expect(Math.max(...calls("setWidth").map(([, w]) => Number(w)))).toBe(1000); // drawn at twice that
    expect(uploads).toEqual([{ dir: "exp/assets", name: "opt.png" }]);
    await wait(AUTOSAVE_MS);
    expect(disk).toContain('<figure><img src="assets/opt.png"><figcaption><a href="opt.xyz">opt.xyz</a></figcaption>');
    await act(async () => {
      $(".ProseMirror")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    await wait(AUTOSAVE_MS);
    expect($(".ProseMirror figure")).toBeNull();
    expect($(".ProseMirror")!.textContent).toBe(new DOMParser().parseFromString(before, "text/html").body.textContent);
    expect(disk).toBe(withFiles);
  });

  it("a page of a PDF, a slide or a Word page becomes a figure that names its file; a reader is offered none", async () => {
    const sizes: number[][] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, done) {
      sizes.push([this.width, this.height]);
      done(new Blob(["png"]));
    });
    const office = ({ path, page }: { path: string; page?: number }) =>
      page
        ? { kind: "page", type: "image/png", base64: btoa("png"), width: 16, height: 9 }
        : { kind: "pages", unit: path.endsWith("pptx") ? "スライド" : "ページ", count: 2, ratio: 0.5625 };
    await withHandlers({ "asset.office": office }, async () => {
      await show();
      const pages = [
        ["paper.pdf", "2 ページを図として挿入", "paper-2.png"],
        ["talk.pptx", "スライド 1 を図として挿入", "talk-1.png"],
        ["doc.docx", "1 ページを図として挿入", "doc-1.png"],
      ] as const;
      for (const [file, label] of pages) {
        await openFile(file);
        await click(button(label));
        await wait(50);
      }
      expect(sizes).toEqual([[1500, 2000]]); // the host has drawn the others already
      expect(uploads).toEqual(pages.map(([, , name]) => ({ dir: "exp/assets", name })));
      await wait(AUTOSAVE_MS);
      for (const [file, , png] of pages)
        expect(disk).toContain(`<img src="assets/${png}"><figcaption><a href="${file}">${file}</a></figcaption>`);
      await mount("read");
      for (const [file, label] of pages) {
        await openFile(file);
        expect($(".pane.ref .pdf-page"), file).not.toBeNull();
        expect(button(label), file).toBeUndefined();
      }
    });
  });

  it("Markdown of the research folder is read as a page, with what lies beside it, or as it is written", async () => {
    assets["research:p/log.md"] = "# Log\n\n**done** ![](fig.png) [run](run.csv)\n";
    assets["research:p/run.csv"] = "t,x\n1,2\n";
    disk = withFiles.replace("Hello", "[log](research:p/log.md) Hello");
    await reload();
    await click($(".tiptap a")!);
    await settled();
    const page = () => $<HTMLIFrameElement>(".pane.ref iframe")!;
    expect(page().srcdoc).toContain("<strong>done</strong>");
    expect(page().srcdoc).toContain(encodeURIComponent("research:p/fig.png"));
    await click(button("Source"));
    expect(text(".pane.ref .source")).toContain("# Log");
    expect(page()).toBeNull();
    await click(button("Source"));
    act(() => void page().dispatchEvent(new Event("load")));
    const link = page().contentDocument!.createElement("a");
    link.href = /href="([^"]*run\.csv[^"]*)"/.exec(page().srcdoc)![1]!.replaceAll("&amp;", "&");
    page().contentDocument!.body.append(link);
    await click(link);
    await settled();
    expect(text(".pane.ref .csv table")).toContain("tx");
  });

  it("a PDF is read in ranges; with a mouse its text can be selected, on a touch screen after a tap", async () => {
    const over = { "asset.get": note("asset.get", handlers["asset.get"]!) };
    await withHandlers(over, async () => {
      await show();
      await click(button("paper.pdf"));
      await settled();
      const size = assets["exp/paper.pdf"]!.length;
      expect(asked.map(([, p]) => [p.offset, p.length, p.version])).toEqual([
        [0, 0, undefined],
        [size - 10, 10, "v"],
      ]);
      expect(pdf.ranges).toEqual([size - 10]);
      expect(document.querySelectorAll(".pdf-page")).toHaveLength(3);
      expect(pdf.drawn).toEqual([1, 2, 3]);
      expect(pdf.layers).toBe(3);
      expect(button("文字を選択")).toBeUndefined();
      await click(button("参照を閉じる"));
      await wait(400);
      expect(pdf.ended).toBe(1);

      vi.stubGlobal("matchMedia", (q: string) => ({
        matches: q === "(hover: none)",
        addEventListener() {},
        removeEventListener() {},
      }));
      await click(button("paper.pdf"));
      await settled();
      expect(pdf.drawn).toHaveLength(6);
      expect($(".text-layer")).toBeNull();
      expect(pdf.layers).toBe(3);
      await click(button("文字を選択"));
      await settled();
      expect(document.querySelectorAll(".text-layer")).toHaveLength(3);
    });
  });

  it("Office files as the host reads them: sheets in tabs, slides and Word pages as pictures, drawn again when written", async () => {
    const parts: Record<string, unknown> = {
      "exp/t.xlsx": {
        kind: "xlsx",
        sheets: [
          {
            name: "測定",
            rows: [
              ["日付", "x"],
              ["2026-12-08", "=A1*2"],
            ],
            more: false,
            uncalculated: 1,
          },
          { name: "二枚目", rows: [["", "y"]], more: true, uncalculated: 0 },
        ],
      },
      "exp/talk.pptx": { kind: "pages", unit: "スライド", count: 3, ratio: 0.5625, version: "v1" },
      "exp/doc.docx": { kind: "pages", unit: "ページ", count: 1, ratio: 1.414, version: "d1" },
    };
    let drawn = "QUJD";
    let talkVer = "v1";
    const office = ({ path, page }: { path: string; page?: number }) => {
      if (page === 3) throw new Error("描画できない内容が含まれています");
      const [width, height] = page === 2 ? [800, 1000] : [1600, 900];
      if (page) return { kind: "page", type: "image/png", base64: drawn, width, height };
      return path === "exp/talk.pptx" ? { ...(parts[path] as object), version: talkVer } : parts[path];
    };
    await withHandlers({ "asset.office": note("asset.office", office) }, async () => {
      await show();
      await click(button("t.xlsx"));
      expect(text(".pane.ref .csv table")).toBe("AB1日付x22026-12-08=A1*2");
      expect(text(".pane.ref .csv .faint")).toContain("未計算の数式 1 件");
      await click(button("二枚目"));
      expect(text(".pane.ref .csv table")).toBe("AB1y");
      expect(text(".pane.ref .csv .faint")).toBe("先頭 1 行、2 列まで");

      await click(button("talk.pptx"));
      expect(text(".pane.ref .view-tools")).toBe("3 スライド");
      const pages = () => [...document.querySelectorAll<HTMLElement>(".pane.ref .pdf-page")];
      expect(pages().map((p) => [p.getAttribute("aria-label"), p.style.aspectRatio, p.textContent])).toEqual([
        ["スライド 1", "1 / 0.5625", "図として挿入"],
        ["スライド 2", "1 / 1.25", "図として挿入"],
        ["スライド 3", "1 / 0.5625", "スライド 3 は表示できません"],
      ]);
      expect(asked.slice(-4).map(([, p]) => p)).toEqual([
        { path: "exp/talk.pptx" },
        ...[1, 2, 3].map((page) => ({ path: "exp/talk.pptx", page, version: "v1" })),
      ]);
      await click(button("スライド 1 を大きく表示"));
      expect($<HTMLImageElement>(".modal.preview img")!.src).toBe("data:image/png;base64,QUJD");
      expect(text(".modal.preview h2")).toBe("talk.pptx — 1");
      act(() => emit({ type: "file.changed", path: "exp/talk.pptx" }));
      await wait(100);
      expect($(".modal.preview")).toBeNull();

      // over the window its pages are large already
      await click(button("大きく表示"));
      expect(document.querySelectorAll(".modal.preview .pdf-page img")).toHaveLength(2);
      expect($(".modal.preview .pdf-page button:not(.insert-page)")).toBeNull();
      await click(button("閉じる"));

      drawn = "REVG";
      talkVer = "v2";
      act(() => emit({ type: "file.changed", path: "exp/other.pptx" }));
      await wait(100);
      expect(pages()[0]!.querySelector("img")!.src).toBe("data:image/png;base64,QUJD");
      act(() => emit({ type: "file.changed", path: "exp/talk.pptx" }));
      await wait(100);
      expect(pages()[0]!.querySelector("img")!.src).toBe("data:image/png;base64,REVG");

      await click(button("doc.docx"));
      expect(text(".pane.ref .view-tools")).toBe("1 ページ");
      expect(pages().map((p) => p.getAttribute("aria-label"))).toEqual(["1 ページ"]);
      expect(asked.every(([m]) => m === "asset.office")).toBe(true); // never the files themselves
    });
  });

  it("an attachment of an entry opens beside it too, and its history goes back to the entry", async () => {
    const over = {
      "remote.list": ({ entityType }: { entityType: string }) =>
        entityType === "items" ? [] : [remoteRow(9, "On the Web")],
      "remote.view": (p: { id: number }) => ({
        ...view(p),
        entity: { ...view(p).entity, uploads: [{ id: 5, real_name: "job.log", long_name: "l", filesize: 9 }] },
      }),
      "asset.get": note("asset.get", () => ({ type: "text/plain", base64: btoa("done"), size: 4, version: "v" })),
    };
    disk = "[E](experiments/9)\n";
    await withHandlers(over, async () => {
      await reload();
      await click($(".tiptap a")!);
      await click(button("job.log"));
      expect(text(".pane.ref .source")).toBe("done");
      expect(asked[0]![1]).toMatchObject({ entityType: "experiments", id: 9, uploadId: 5 });
      expect(button("ファイルのパスをコピー")).toBeUndefined();
      await click(button("前の参照に戻る"));
      expect(text(".pane.ref .bar b")).toBe("#9");
    });
  });

  it("resting on a file says what is in it, asking only for the glance", async () => {
    const card = {
      name: "job.out",
      size: 2048,
      kind: "ログ",
      here: true,
      facts: [["原子数", "5 原子"]],
      excerpt: "a\nNormal termination",
    };
    const over = {
      "asset.peek": note("asset.peek", () => card),
      "asset.get": note("asset.get", handlers["asset.get"]!),
    };
    disk = withFiles.replace("Hello", "[log](research:p/job.out) Hello");
    await withHandlers(over, async () => {
      await reload();
      const rest = async (el: Element) => {
        act(() => void el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
        await wait(300);
        const shown = text(".peek-card");
        act(() => void el.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
        await wait(300);
        return shown;
      };
      expect(await rest($(".tiptap a")!)).toBe("job.outログ · 2.0 KB原子数5 原子a\nNormal termination");
      expect($(".peek-card")).toBeNull();
      expect(await rest(button("job.out"))).toContain("Normal termination");
      // an image that is only in eLabFTW is named, not fetched
      Object.assign(card, { name: "far.png", kind: "画像", here: false, facts: [], excerpt: "" });
      await rest(button("t.xlsx"));
      expect(await rest(button("t.xlsx"))).toBe("far.png画像 · 2.0 KB");
      expect($(".peek-card img")).toBeNull();
      expect(asked.map(([m, p]) => [m, p.path])).toEqual([
        ["asset.peek", "research:p/job.out"],
        ["asset.peek", "exp/job.out"],
        ["asset.peek", "exp/t.xlsx"],
        ["asset.peek", "exp/t.xlsx"],
      ]);
    });
  });

  it("resting on a presentation draws nothing; entering its card shows the slides, to scroll through", async () => {
    const card = {
      name: "talk.pptx",
      size: 9,
      kind: "PowerPoint",
      here: true,
      facts: [["スライド", "2 枚"]],
      excerpt: "題",
    };
    const over = {
      "asset.peek": note("asset.peek", () => card),
      "asset.office": note("asset.office", ({ page }: { page?: number }) =>
        page
          ? { kind: "page", type: "image/png", base64: "QUJD", width: 16, height: 9 }
          : { kind: "pages", unit: "スライド", count: 2, ratio: 0.5625 },
      ),
    };
    disk = withFiles.replace("Hello", "[talk](research:p/talk.pptx) Hello");
    await withHandlers(over, async () => {
      await reload();
      const link = $(".tiptap a")!;
      act(() => void link.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
      await wait(300);
      expect(text(".peek-card")).toContain("スライド2 枚題");
      expect(asked.map(([m]) => m)).toEqual(["asset.peek"]);
      const peek = $(".peek-card")!;
      await act(async () => {
        link.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: peek }));
        peek.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: link }));
      });
      await wait(200);
      expect(text(".peek-body .view-tools")).toBe("2 スライド");
      expect(document.querySelectorAll(".peek-body .pdf-page img")).toHaveLength(2);
      act(() => void $(".peek-body")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true })));
      expect($(".peek-card.interactive")).not.toBeNull();
      await click(button("スライド 2 を大きく表示"));
      expect($(".peek-card")).toBeNull();
      expect(text(".modal.preview h2")).toBe("talk.pptx — 2");
      await click(button("閉じる"));
    });
  });

  it("the cards beside the text show a structure to turn in place, and a click opens it; one that only eLabFTW has is not fetched for it", async () => {
    const up = (id: number, real_name: string) => ({ id, real_name, filesize: 10, hash: `h${id}` });
    const uploads = [up(5, "far.xyz"), up(6, "near.xyz")];
    const local = ["opt.xyz", "mol.cif", "homo.cube", "empty.xyz", "big.xyz"].map((f) => ({
      relPath: `exp/${f}`,
      sha256: f,
      size: f === "big.xyz" ? 6 * 1024 * 1024 : 2048,
    }));
    const published = summary({ entityId: 7, status: "published" });
    const get = handlers["asset.get"]!;
    disk = TEXT.replace("title: A", `title: A\nattachments: [${local.map((f) => f.relPath.slice(4)).join(", ")}]`);
    const over = {
      "notes.list": () => [published],
      "notes.open": () => ({ path: PATH, text: disk, sha256: sha(disk), meta: {}, assets: [], summary: published }),
      "remote.view": () => ({ ...view({ id: 7 }), entity: { ...view({ id: 7 }).entity, uploads } }),
      "attachments.list": () => ({ local, remote: uploads }),
      "asset.peek": (p: { path?: string; uploadId?: number }) => ({
        name: "x",
        size: 9,
        kind: "?",
        here: p.uploadId !== 5,
        facts: [
          ["組成式", "C2 H6"],
          ["原子数", "8 原子"],
        ],
        excerpt: "C 0 0 0",
      }),
      "asset.get": note("asset.get", (p: { path?: string; uploadId?: number }) =>
        get((p.uploadId ? { ...p, path: "exp/opt.xyz" } : p) as never),
      ),
    };
    await withHandlers(over, async () => {
      localStorage.setItem("elabox.railView", '"card"');
      await reload();
      await settled();
      const cards = () =>
        [...document.querySelectorAll(".note-editor .rcard")].map((c) => [
          c.querySelector(".nm")!.textContent,
          c.querySelectorAll(".rcard-box > .mol-thumb canvas").length,
          c.querySelector(".gist")?.textContent ?? null,
        ]);
      const drawnOnes = [
        ["opt.xyz", 1, null],
        ["mol.cif", 1, null],
        ["homo.cube", 1, null],
        ["empty.xyz", 0, "C 0 0 0"], // it cannot be drawn
        ["big.xyz", 0, "C 0 0 0"],
        ["far.xyz", 0, "C 0 0 0"],
        ["near.xyz", 1, null],
      ];
      expect(cards()).toEqual(drawnOnes);
      expect(text(".note-editor .rcard p")).toBe("C2 H6 · 2.0 KB");
      const files = () => asked.map(([, p]) => p.path ?? p.uploadId);
      expect(files()).toEqual(["exp/opt.xyz", "exp/mol.cif", "exp/homo.cube", "exp/empty.xyz", 6]);
      const viewers = () => document.querySelectorAll("canvas").length;
      expect([viewers(), calls("destroy").length, calls("pngURI").length]).toEqual([4, 0, 0]);
      expect((calls("addAtoms")[0]![1] as unknown[]).length).toBe(3); // the last frame only
      expect(calls("addIsosurface")).toHaveLength(2);

      // each file is read once; another version is read and drawn again
      await click(button("一覧"));
      expect([viewers(), calls("destroy").length]).toEqual([0, 4]);
      await click(button("カード"));
      await settled();
      expect(cards()).toEqual(drawnOnes);
      expect(files().filter((f) => f !== "exp/empty.xyz")).toHaveLength(4);
      local[0]!.sha256 = "new";
      emit({ type: "notes.changed", path: PATH });
      await wait(400);
      await settled();
      expect([viewers(), calls("destroy").length]).toEqual([4, 5]);
      expect(files().filter((f) => f === "exp/opt.xyz")).toHaveLength(2);

      // a drag turns it where it is, as far as the viewer is asked; a click opens it
      const canvas = $(".rcard .mol-thumb canvas")!;
      const turned = vi.fn();
      canvas.addEventListener("mousedown", turned);
      const mouse = (type: string, x: number, y: number, buttons: number, keys: MouseEventInit = {}) =>
        act(
          () =>
            void canvas.dispatchEvent(
              new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, buttons, ...keys }),
            ),
        );
      const drag = (to: [number, number], keys?: MouseEventInit) => {
        mouse("mousedown", 10, 10, 1, keys);
        mouse("mousemove", 30, 25, 1, keys);
        mouse("mousemove", ...to, 1, keys);
        mouse("mouseup", ...to, 0, keys);
      };
      drag([30, 25]);
      drag([10, 10]); // and back to where it was
      expect(turned).toHaveBeenCalledTimes(2);
      drag([30, 25], { shiftKey: true });
      drag([30, 25], { metaKey: true });
      expect(turned).toHaveBeenCalledTimes(2);
      expect([calls("rotate"), calls("translateScene")]).toEqual([
        [
          ["rotate", -9, "vz"],
          ["rotate", 0, "vz"],
        ],
        [
          ["translateScene", 20, 15],
          ["translateScene", 0, 0],
        ],
      ]);
      mouse("mousedown", 10, 10, 2, { button: 2 });
      mouse("mouseup", 10, 10, 0, { button: 2 });
      await settled();
      expect($(".pane.ref .bar")).toBeNull();

      // the wheel is the page's until it is taken hold of, and a finger always scrolls past
      const reaches = (e: Event) => {
        const seen = vi.fn();
        canvas.addEventListener(e.type, seen, { once: true });
        act(() => void canvas.dispatchEvent(e));
        canvas.removeEventListener(e.type, seen);
        return seen.mock.calls.length;
      };
      const wheel = () => reaches(new WheelEvent("wheel", { bubbles: true, cancelable: true }));
      expect(wheel()).toBe(1);
      act(() => void canvas.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
      expect(wheel()).toBe(0);
      expect(["touchstart", "touchmove"].map((t) => reaches(new Event(t, { bubbles: true })))).toEqual([0, 0]);

      mouse("mousedown", 10, 10, 1);
      mouse("mouseup", 11, 10, 0);
      await settled();
      expect(text(".pane.ref .bar b")).toBe("opt.xyz");
      expect($(".pane.ref .mol-view canvas")).not.toBeNull();
      expect(calls("destroy")).toHaveLength(5); // the small ones go on
      expect(files()).not.toContain(5);
      await click($(".rcard:nth-child(2) .nm")!);
      await settled();
      expect(text(".pane.ref .bar b")).toBe("mol.cif");

      // a card says what it is by itself; a line in the list says more when one rests on it
      const rest = async () => {
        act(() => void $(".note-editor .sec.rail .nm")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
        await wait(400);
        return $(".peek-card") !== null;
      };
      expect(await rest()).toBe(false);
      await click(button("一覧"));
      expect(await rest()).toBe(true);
      await click(button("カード"));
      expect($(".peek-card")).toBeNull();
      await click(button("参照を閉じる"));
      await wait(400);

      // another host: nothing on its way from the old host is drawn, while the new session draws afresh
      await click(button("一覧"));
      act(() => setTransport(null));
      let oldDone = () => {};
      let newDone = () => {};
      const oldGate = new Promise<void>((ok) => (oldDone = ok));
      const newGate = new Promise<void>((ok) => (newDone = ok));
      let switched = false;
      await withHandlers(
        {
          "asset.get": async (p: never) => {
            await (switched ? newGate : oldGate);
            return over["asset.get"](p);
          },
        },
        async () => {
          await click(button("カード"));
          await wait();
          mol.calls = [];
          switched = true;
          act(() => setTransport(null));
          oldDone();
          await settled();
          expect(calls("addAtoms")).toHaveLength(0); // the old host's in-flight answers are discarded
          newDone();
          await settled();
          expect(cards()).toEqual(drawnOnes);
          expect(calls("addAtoms")).toHaveLength(4); // the new session draws its 4 valid structures cleanly
        },
      );
      await click(button("一覧"));
      act(() => setTransport(null));
      let offline = true;
      await withHandlers(
        {
          "asset.get": (p: never) => {
            if (offline) throw new Disconnected("接続が切れました");
            return over["asset.get"](p);
          },
        },
        async () => {
          await click(button("カード"));
          await settled();
          expect($(".note-editor .mol-thumb canvas")).toBeNull();
          offline = false;
          act(() => emit({ type: "resync" }));
          await settled();
          expect(cards()).toEqual(drawnOnes);

          // access is taken back: what was read before is let go, and read and drawn anew
          mol.calls = [];
          const before = asked.length;
          act(forgetStructures);
          await settled();
          expect([calls("destroy").length, viewers(), asked.length - before]).toEqual([4, 4, 4]);
          expect(cards()).toEqual(drawnOnes);
          await act(async () => root.render(null));
          expect([calls("destroy").length, viewers()]).toEqual([8, 0]);
        },
      );
    });
  });

  it("one file on two cards is read once, from what the host has of it; one of them may go meanwhile", async () => {
    let done = () => {};
    const gate = new Promise<void>((ok) => (done = ok));
    const get = handlers["asset.get"]!;
    const slow = note("asset.get", async (p: never) => {
      await gate;
      return get({ ...(p as object), path: "exp/opt.xyz" } as never);
    });
    forgetStructures();
    await withHandlers({ "asset.get": slow }, async () => {
      const of = { entityType: "experiments", id: 7, uploadId: 6 } as const;
      const failed = vi.fn();
      const tile = (key: string) => (
        <StructureThumb key={key} of={of} name="opt.xyz" version="h6" onOpen={() => {}} onFail={failed} />
      );
      await act(async () => root.render([tile("a"), tile("b"), tile("c")]));
      await settled();
      await act(async () => root.render([tile("b"), tile("c")])); // the one that began it
      done();
      await settled();
      expect(asked.map(([, p]) => p)).toEqual([{ ...of, offset: 0, length: expect.any(Number), localOnly: true }]);
      expect([calls("addAtoms").length, document.querySelectorAll(".mol-thumb canvas").length]).toEqual([2, 2]);
      expect(failed).not.toHaveBeenCalled();
    });
  });

  it("an attachment that gets here while its card is shown is drawn then; one that is gone again is only named", async () => {
    const uploads = [{ id: 6, real_name: "near.xyz", filesize: 10, hash: "h6" }];
    const published = summary({ entityId: 7, status: "published" });
    const get = handlers["asset.get"]!;
    let [here, there] = [false, false];
    disk = TEXT;
    const over = {
      "notes.list": () => [published],
      "notes.open": () => ({ path: PATH, text: disk, sha256: sha(disk), meta: {}, assets: [], summary: published }),
      "attachments.list": () => ({ local: [], remote: uploads }),
      "asset.peek": note("asset.peek", () => ({ name: "near.xyz", size: 10, kind: "?", here, facts: [], excerpt: "" })),
      "asset.get": note("asset.get", (p: never) => {
        if (!there) throw new Error("この添付ファイルは手元に保存されていません。");
        return get({ ...(p as object), path: "exp/opt.xyz" } as never);
      }),
    };
    forgetStructures();
    await withHandlers(over, async () => {
      localStorage.setItem("elabox.railView", '"card"');
      await reload();
      await settled();
      const drawn = () => document.querySelectorAll(".note-editor .mol-thumb canvas").length;
      const news = async (id?: number) => {
        act(() => emit({ type: "remote.changed", ...(id !== undefined && { entityType: "experiments", id }) }));
        await wait(400);
        await settled();
      };
      const peeks = () => asked.filter(([m]) => m === "asset.peek").length;
      expect([drawn(), asked.map(([m]) => m)]).toEqual([0, ["asset.peek"]]);
      [here, there] = [true, true];
      await news(8); // another entry
      expect([drawn(), peeks()]).toEqual([0, 1]);
      await news(7);
      expect([drawn(), peeks()]).toEqual([1, 2]);

      // let go by the host, which the card does not know yet: it is refused, not fetched, and drawn once it is back
      there = false;
      act(forgetStructures);
      await settled();
      expect(drawn()).toBe(0);
      expect($(".note-editor .rcard .mol-thumb")).toBeNull();
      expect(asked.filter(([m]) => m === "asset.get").every(([, p]) => p.localOnly === true)).toBe(true);
      // cached during a disconnect: `resync` refreshes `here: false -> true` too
      [here, there] = [false, false];
      await news(7);
      expect(drawn()).toBe(0);
      [here, there] = [true, true];
      act(() => emit({ type: "resync" }));
      await wait(400);
      await settled();
      expect(drawn()).toBe(1);
    });
  });

  it("a device whose access is taken back is left with none of the files it had open; a reader inserts nothing", async () => {
    disk = withFiles;
    await mount("operate");
    await reload();
    await mount("operate");
    await click(button("opt.xyz"));
    await settled();
    expect(button("この向きを図として挿入")).toBeDefined();
    expect(button("ファイルのパスをコピー")).toBeUndefined();
    await click(button("大きく表示"));
    await settled();
    expect($(".modal .mol")).not.toBeNull();
    await mount("read");
    await wait(400);
    expect([$(".mol"), $(".modal.preview")]).toEqual([null, null]);
    expect(calls("destroy")).toHaveLength(2);
    await click(button("opt.xyz"));
    await settled();
    expect($(".mol")).not.toBeNull();
    expect(button("この向きを図として挿入")).toBeUndefined();
  });
});

describe("in English", () => {
  /** Whatever Japanese is on the screen, in its text or in a label; the name of the other language is meant to be. */
  const stray = () =>
    [
      ...[...document.body.querySelectorAll("*")].flatMap((el) =>
        ["title", "aria-label", "placeholder", "data-placeholder", "alt"].map((name) => el.getAttribute(name) ?? ""),
      ),
      ...[...document.body.querySelectorAll("*")].flatMap((el) =>
        [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent!),
      ),
    ].filter((s) => /[\u3040-\u30ff\u3400-\u9fff]/.test(s) && s !== "日本語");
  const press = (el: Element, init: KeyboardEventInit) =>
    act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
  const undo = () => press($(".ProseMirror")!, { key: "z", ctrlKey: true });
  /** The editor behind the open note, to type as a keyboard would. */
  const write = async (words: string) => {
    const { editor } = $(".ProseMirror") as HTMLElement & { editor: Editor };
    await act(async () => editor.view.dispatch(editor.state.tr.insertText(words)));
    await wait(50);
  };
  const speak = async (label: string) => {
    await key({ key: ",", metaKey: true });
    await click(button(label));
    await key({ key: ",", metaKey: true });
  };
  beforeEach(() => {
    localStorage.setItem("elabox.locale", '"en"');
    act(() => toast("")); // takes the place of what another test left on the screen
  });

  it("the note, its menus, the slash menu and what is beside the text", async () => {
    disk = TEXT.replace("title: A", "title: A\nattachments: [run.csv]").replace("Hello", "[B](experiments/7) Hello");
    await reload();
    expect(document.documentElement.lang).toBe("en");
    expect(button("Publish to eLabFTW")).toBeTruthy();
    for (const label of ["List", "Cards"]) expect(button(label).getAttribute("aria-label")).toBe(label);
    expect(stray()).toEqual([]);
    await click(button("More"));
    expect(button("Duplicate as a new draft")).toBeTruthy();
    expect(stray()).toEqual([]);
    await click(button("More"));
    await click(button("Cards"));
    expect(stray()).toEqual([]);

    const menu = () => [...document.querySelectorAll(".popv .mi")].map((i) => i.textContent);
    const { editor } = $(".ProseMirror") as HTMLElement & { editor: Editor };
    await act(async () => void editor.commands.focus("start"));
    await write("/");
    expect(menu()).toHaveLength(15);
    expect(menu().join()).toContain("Figure or file");
    expect(stray()).toEqual([]);
    await write("table");
    expect(menu()).toHaveLength(1);
    await act(async () => void editor.commands.undo());
    await write("/見出し"); // the words of the other language find it too
    expect(menu().join()).toContain("Heading");
    await act(async () => void editor.commands.clearContent());
    await wait(50);
    expect($("[data-placeholder]")!.dataset.placeholder).toContain("Start writing");
  });

  it("the list, its menus and the overview", async () => {
    const lists = {
      "notes.list": () => [summary(), summary({ path: "exp/b.md", title: "B", entityId: 7, status: "conflict" })],
      "remote.list": ({ entityType }: { entityType: string }) =>
        entityType === "items" ? [] : [remoteRow(9, "On the Web", { fullname: "Peer", userid: 2, locked: true })],
      "remote.view": view,
    };
    await withHandlers(lists, async () => {
      await reload();
      for (const label of ["My notes", "All notes", "Resources"]) {
        await click(button(label));
        expect(stray(), label).toEqual([]);
      }
      await click(button("All notes"));
      for (const label of ["Sort", "Filter"]) {
        await click(button(label));
        expect($(".popv"), label).not.toBeNull();
        expect(stray(), label).toEqual([]);
        await click(button(label));
      }
      await click(row("On the Web"));
      expect(text(".pane.main")).toContain("Entry 9");
      expect(stray()).toEqual([]);
      await click(button("Widen list (Ctrl+Shift+\\)"));
      expect(text(".list thead")).toContain("Title");
      expect(stray()).toEqual([]);
    });
  });

  it("the settings, the publish sheet and the bookings", async () => {
    const RIG = remoteRow(7, "Rigaku", { entityType: "items", bookable: { maxMinutes: 0 } });
    const lab = {
      "remote.list": ({ entityType }: { entityType: string }) => (entityType === "items" ? [RIG] : []),
      "bookings.list": () => ({ at: "2026-12-29 14:00:00", bookings: [] }),
      "relay.status": () => ({
        workerUrl: null,
        connected: false,
        error: null,
        fingerprint: "f".repeat(43),
        pairingUrl: null,
        pairing: { open: false, expiresAt: null, pending: [] },
        devices: [],
        spa: { hash: null, gen: null },
      }),
    };
    await withHandlers(lab, async () => {
      await reload();
      await key({ key: ",", metaKey: true });
      expect(text(".modal h2")).toBe("Settings");
      expect(text(".settings-main h3")).toBe("Language");
      const tabs = [...document.querySelectorAll(".settings-nav button")];
      expect(tabs.map((b) => b.textContent)).toEqual(["Appearance", "eLabFTW and apps", "Other devices"]);
      for (const tab of tabs) {
        await click(tab);
        expect(stray(), tab.textContent!).toEqual([]);
      }
      await key({ key: ",", metaKey: true });
      await click(button("Publish to eLabFTW"));
      expect($(".modal.pub")).not.toBeNull();
      expect(stray()).toEqual([]);
      await key({ key: "Escape" });
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
      await click(button("Bookings"));
      expect($(".day")).not.toBeNull();
      expect(stray()).toEqual([]);
    });
  });

  it("what the host says: the glance at a file, an error, and the title of a copy", async () => {
    const duplicated: object[] = [];
    const copy = { path: "exp/copy.md", text: "x\n", sha256: "s", meta: { title: "A copy" }, assets: [] };
    const openA = handlers["notes.open"]!;
    disk = TEXT.replace("Hello", "[log](research:p/job.out) Hello");
    await withHandlers(
      {
        "asset.peek": () => ({
          name: "job.out",
          size: 2048,
          kind: "ログ",
          here: true,
          facts: [["原子数", "5 原子"]],
          excerpt: "a",
        }),
        "notes.duplicate": (p: object) => {
          duplicated.push(p);
          return copy;
        },
        "notes.open": (p: { path: string }) =>
          p.path === copy.path ? { ...copy, meta: {}, summary: summary({ path: copy.path }) } : openA(p as never),
      },
      async () => {
        await reload();
        act(() => void $(".tiptap a")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
        await wait(300);
        expect(text(".peek-card")).toBe("job.outLog · 2.0 KBAtoms5 atomsa");
        act(() => toast("接続されていません"));
        await wait();
        expect(document.body.textContent).toContain("Not connected");
        expect(stray()).toEqual([]);
        await click(button("More"));
        await click(button("Duplicate as a new draft"));
        await wait(20);
        expect(duplicated).toEqual([{ path: PATH, suffix: " copy" }]);
      },
    );
  });

  it("changes at once and back, with a note half written: the same editor, its text, its cursor and its ⌘Z", async () => {
    await reload();
    const pm = $(".ProseMirror") as HTMLElement & { editor: Editor };
    await act(async () => void pm.editor.commands.focus(3));
    await write("half ");
    const [half, at] = [pm.textContent, pm.editor.state.selection.from];
    expect(half).toContain("half ");
    await speak("日本語");
    expect(document.documentElement.lang).toBe("ja");
    expect(button("eLabFTW に反映")).toBeTruthy();
    await write("written ");
    await speak("English");
    expect(button("Publish to eLabFTW")).toBeTruthy();
    expect(stray()).toEqual([]);
    await speak("日本語");
    await speak("English");
    expect($(".ProseMirror")).toBe(pm);
    expect(pm.editor.state.selection.from).toBe(at + "written ".length);
    expect(pm.textContent).toBe(half!.replace("half ", "half written "));
    await undo();
    expect(text(".ProseMirror p")).toBe("Hello 2 world");
    await press(pm, { key: "z", ctrlKey: true, shiftKey: true });
    expect(pm.textContent).toContain("half written ");
    await wait(AUTOSAVE_MS * 2);
    expect(disk).toContain("half written ");
    expect(JSON.parse(localStorage.getItem("elabox.locale")!)).toBe("en");
  });

  it("the bar under a change from outside speaks the language as well", async () => {
    await reload();
    await external(TEXT.replace("world", "earth"));
    expect(text(".agent span")).toBe("Changed outside");
    await speak("日本語");
    expect(text(".agent span")).toBe("外部で更新");
  });
});
