import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NoteSummary } from "@elabox/protocol";
import { App } from "../src/App.tsx";
import { AUTOSAVE_MS } from "../src/saveQueue.ts";
import { AccessCtx } from "../src/ui.tsx";
import {
  $,
  PATH,
  TEXT,
  button,
  click,
  env,
  key,
  reload,
  remoteRow,
  row,
  saveState,
  setupApp,
  sha,
  summary,
  text,
  title,
  type,
  view,
  wait,
  withHandlers,
} from "./harness.tsx";

setupApp();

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
      env.disk = TEXT.replace("Hello", "[B](experiments/7) Hello");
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
    env.disk = TEXT.replace("title: A", "title: A\nattachments: [run.csv, fig.png]");
    env.assets["exp/run.csv"] = "t,x\n1,2\n";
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
    env.disk = "![plot](research:x/fig.svg)\n";
    await reload();
    const figure = $(".figure-block")!;
    const took = vi.spyOn(figure.classList, "remove");
    act(() => env.emit({ type: "resync" }));
    expect(figure.classList.contains("updated")).toBe(false);
    for (const n of [1, 2]) {
      act(() => env.emit({ type: "file.changed", path: "research:x/fig.svg" }));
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
      env.disk = TEXT.replace("Hello", "[t](items/3) [b](b.md) [x](https://x.org) [f](research:p/run.csv) Hello");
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
        act(() => env.emit({ type: "remote.changed" }));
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
      env.disk = TEXT.replace("Hello", "[t](items/3) [p](research:p/doc.pdf) Hello");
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
      env.disk = TEXT.replace("Hello", "[t](items/3) [my data](research:p/run.csv) [gone](items/8) Hello");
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
        act(() => env.emit({ type: "resync" }));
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
      env.disk = TEXT.replace("Hello", "[t](items/3) Hello");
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
        kind: "file",
        here: p.path !== undefined || p.uploadId === 6,
        facts: p.path === "exp/run.csv" ? [{ kind: "sheetRows", sheet: "Sheet1", rows: 3 }] : [],
        excerpt: "t,x",
      };
    };
    const up = (id: number, real_name: string) => ({ id, real_name, filesize: 10, hash: `h${id}` });
    const entity = {
      ...view({ id: 7 }).entity,
      uploads: [up(5, "far.png"), up(6, "near.png")],
      related_experiments_links: [{ entityid: 9, title: "Later" }],
    };
    env.disk = TEXT.replace("title: A", "title: A\nattachments: [run.csv, fig.png, bad.csv]\nlinks: [items/3]");
    const local = ["run.csv", "fig.png", "bad.csv"].map((f) => ({ relPath: `exp/${f}`, sha256: f, size: 2048 }));
    const over = {
      "notes.list": () => [summary({ entityId: 7, status: "published" })],
      "notes.open": () => ({
        path: PATH,
        text: env.disk,
        sha256: sha(env.disk),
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
          await act(async () => env.root.render(null));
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
      env.disk = `[${DOI}](https://doi.org/${DOI})\n\n[A page](https://www.example.org/a/b?c)\n\n[a](https://example.org/u) [b](https://example.org/u)\n\nsee [x](https://doi.org/10.1/x)\n\n[E](https://elab.example/experiments.php?mode=view&id=3)\n\n- [y](https://example.org/)\n`;
      const before = env.disk;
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
        expect([env.saves, env.disk]).toEqual([[], before]);
        // nothing went anywhere but to the host
        expect(new Set(calls.mock.calls.map(([url]) => url))).toEqual(new Set(["/rpc"]));
        // more words in the paragraph, and it is a line of text again
        await act(async () => void editor().commands.insertContentAt(1, "see "));
        await wait();
        expect(document.querySelectorAll(".ProseMirror .bookmark")).toHaveLength(1);
        await wait(AUTOSAVE_MS);
        expect(env.disk).toBe(before.replace("[", "see ["));
      });
    });

    it("its identifier becomes a link when pasted, and one ⌘Z takes it back; code and other text stay as they are", async () => {
      env.disk = "a\n\n```\ncode\n```\n";
      const before = env.disk;
      await withHandlers(over, async () => {
        await reload();
        const at = (pos: number) => act(async () => void editor().commands.setTextSelection(pos));
        await at(2);
        await paste(`  doi:${DOI}\n`);
        await wait(AUTOSAVE_MS);
        expect(env.disk).toBe(before.replace("a", `a[${DOI}](https://doi.org/${DOI})`));
        await undo();
        await wait(AUTOSAVE_MS);
        expect(env.disk).toBe(before);
        await at(2);
        await paste("arXiv:2401.12345v2");
        await wait(AUTOSAVE_MS);
        expect(env.disk).toContain("a[arXiv:2401.12345v2](https://arxiv.org/abs/2401.12345v2)");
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
      env.disk = `Read [this](https://doi.org/${DOI}) and [that](https://arxiv.org/abs/2401.12345) or [page](https://example.org/)\n`;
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
      env.disk = `Read [this](https://doi.org/${DOI}).\n`;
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
      env.disk = `[${DOI}](https://doi.org/${DOI})\n\n![](fig.png)\n\nafter\n`;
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
          env.emit({ type: "resync" });
          return config();
        },
        papers: (p: { keys: string[] }) =>
          on ? papers(p) : { papers: Object.fromEntries(p.keys.map((k) => [k, null])) },
      };
      env.disk = `[${DOI}](https://doi.org/${DOI})\n`;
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
      env.disk = `[${DOI}](https://doi.org/${DOI})\n\n[A page](https://www.example.org/a/b?c)\n`;
      const before = env.disk;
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
        expect([env.saves, env.disk, saveState()]).toEqual([[], before, ""]);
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
        expect(env.disk).not.toBe(before);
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
        act(() => env.emit({ type: "notes.changed", path: "exp/n1.md" }));
        await wait(100);
        expect(titles(section())).toEqual(["N2", "N3", "N1"]);

        list = Array.from({ length: 9 }, (_, i) => note(i, { meta: { date: `2026-12-1${i}` } }));
        act(() => env.emit({ type: "notes.changed", path: "" }));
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
      env.disk = NOTE;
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
        expect(env.disk).toBe(NOTE.replace("fig.svg)\n", `fig.svg)\n\n${IMG}\n`));
        expect(bar()).toBe("新しいファイル: run.csv添付に追加");
        await act(async () => {
          $(".ProseMirror")!.dispatchEvent(
            new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
          );
        });
        await wait(AUTOSAVE_MS);
        expect(env.disk).toBe(NOTE);
        expect(bar()).toContain("run.csv"); // the user took it back: it is not offered again
        await click(button("添付に追加"));
        await wait(AUTOSAVE_MS);
        expect(env.disk).toMatch(/attachments:.*research:p\/run\.csv/s);
        expect(bar()).toBeNull();
      });
    });

    it("with no figure of its folder it goes to the end, never to the start", async () => {
      env.disk = "one\n\ntwo\n";
      found = [fresh("new.png")];
      await withHandlers(lists, async () => {
        await reload();
        await click(button("本文に挿入"));
        await wait(AUTOSAVE_MS);
        expect(env.disk).toMatch(/^one\n\ntwo\n\n<figure><img src="research:p\/new\.png">/);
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
        act(() => env.emit({ type: "files.fresh", note: "exp/other.md" }));
        await wait(100);
        expect(bar()).toBeNull();
        act(() => env.emit({ type: "files.fresh", note: PATH }));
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
          env.root.render(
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
