import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NoteSummary, NoteVersion } from "@elabox/protocol";
import { AUTOSAVE_MS } from "../src/saveQueue.ts";
import {
  $,
  BODY,
  DEFAULT_COMPANION,
  PATH,
  TEXT,
  as,
  box,
  button,
  click,
  env,
  external,
  handlers,
  key,
  pointerClick,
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
  undo,
  view,
  wait,
  withHandlers,
} from "./harness.tsx";

setupApp();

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
    expect(env.saves).toEqual([]);
    expect(env.reviews).toBe(1);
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
    expect(env.saves).toEqual([]);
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
    expect(env.saves).toEqual([]);
    await wait(1);
    expect(env.saves).toEqual([{ text: TEXT.replace("title: A", "title: A2"), openSha256: sha(TEXT) }]);
    env.emit({ type: "notes.changed", path: PATH }); // the echo of our own save
    await wait(AUTOSAVE_MS * 2);
    expect(saveState()).toBe("");
    expect(env.saves).toHaveLength(1);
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
    expect(env.saves).toEqual([]);
    expect(button("eLabFTW に反映").disabled).toBe(true);
    await click(button("差分を見る"));
    expect(text(".banner pre")).toContain("Hallo");
    await click(button("こちらの内容で上書き"));
    expect(env.saves).toEqual([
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
    expect(env.disk).toBe(TEXT);

    await external(TEXT.replace("world", "again"));
    await click(button("確認"));
    await wait(AUTOSAVE_MS);
    expect($(".agent")).toBeNull();
    expect(env.disk).toContain("again");
    expect(env.saves).toHaveLength(1); // only the undo wrote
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
    expect(env.reports.at(-1)?.note?.selection).toMatchObject({ text: "three", fromLine: 3, toLine: 3 });
    await external(`${env.disk}more\r\n`);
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
    expect(env.disk).toMatch(/category: Synthesis\nstatus: Running/);
    expect(env.disk).toMatch(/read: team\nwrite: team/);
    expect(env.disk).toMatch(/tags:\s*(\[ ?Pd ?\]|\n\s*- Pd)/);
    expect(env.disk).toContain("# keep me");
    expect(env.disk.endsWith(BODY)).toBe(true);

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
    env.disk = `${TEXT}\n[eight](experiments/8)\n`;
    await withHandlers(lists, async () => {
      await reload();
      expect(lines("リンク")).toEqual(["Eight"]);
      expect(section("リンク")!.textContent).toContain("本文中");
      expect(button("Eight へのリンクを外す")).toBeUndefined();
      await pointerClick(button("リンクを追加"));
      await type($<HTMLInputElement>('[aria-label="リンクする記録を検索"]')!, "reag");
      await click([...document.querySelectorAll(".popv .mi")].find((b) => b.textContent?.includes("Reagent"))!);
      await wait(AUTOSAVE_MS);
      expect(env.disk).toMatch(/links:\s*(\[ ?|\n\s*- )items\/3/);
      expect(lines("リンク")).toEqual(["Reagent", "Eight"]);
      await click([...section("リンク")!.querySelectorAll(".nm")][0]!);
      expect(text(".pane.ref h1.title")).toBe("Entry 3");
      await click(button("Reagent へのリンクを外す"));
      await wait(AUTOSAVE_MS);
      expect(env.disk).not.toContain("items/3");
      await pointerClick(button("リンクを追加"));
      await click([...document.querySelectorAll(".popv .mi")].find((b) => b.textContent?.includes("Nine"))!);
      await wait(AUTOSAVE_MS);
      expect(env.disk).toContain("experiments/9");
      await click($(".toast button")!);
      await wait(AUTOSAVE_MS);
      expect(env.disk).toContain("items/3");
      expect(env.disk).toContain("experiments/9");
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

  it("shows status dots and experiment dates in リンク and 参照元, with 参照元 ordered newest-first", async () => {
    env.disk = `---\ntitle: A\nlinks:\n  - experiments/8\n---\n\nSee [nine](experiments/9)\n`;
    const bound = summary({ entityId: 7, status: "published" });
    const draft = summary({
      path: "d.md",
      title: "Draft",
      refs: ["experiments/7"],
      meta: { date: "2026-12-18" },
      modifiedAt: "2026-12-18T00:00:00Z",
    });
    const openA = handlers["notes.open"]!;
    await withHandlers(
      {
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items"
            ? []
            : [
                remoteRow(7, "A"),
                remoteRow(8, "Eight", {
                  date: "2026-12-10",
                  modifiedAt: "2026-12-10 10:00:00",
                  statusTitle: "Running",
                }),
                remoteRow(9, "Nine", { date: "2026-12-24", modifiedAt: "2026-12-24 10:00:00" }),
              ],
        "remote.view": (p: { id: number }) => ({
          ...view(p),
          entity: {
            ...view(p).entity,
            related_experiments_links: [
              { entityid: 8, title: "Eight" },
              { entityid: 99, title: "Ghost" },
              { entityid: 9, title: "Nine" },
            ],
          },
        }),
        "notes.list": () => [bound, draft],
        "notes.open": (p) => ({ ...(openA(p) as object), summary: bound }),
      },
      async () => {
        await reload();
        // リンク preserves explicit-first order, shows StatusDot and shortDate
        expect(lines("リンク")).toEqual(["Eight", "Nine"]);
        const linkRows = [...section("リンク")!.querySelectorAll(".line")];
        expect(linkRows[0]!.querySelector(".st-dot")?.getAttribute("aria-label")).toBe("状態: Running");
        expect(linkRows[0]!.querySelector(".m")?.textContent).toBe("#8 · 12月10日");
        expect(linkRows[1]!.querySelector(".st-dot")).toBeNull();
        expect(linkRows[1]!.querySelector(".m")?.textContent).toBe("#9 · 12月24日 · 本文中");
        // 参照元 is ordered newest-first, with unmatched rows after matched ones
        expect(lines("参照元")).toEqual(["Nine", "Draft", "Eight", "Ghost"]);
        const backRows = [...section("参照元")!.querySelectorAll(".line")];
        expect(backRows[0]!.querySelector(".m")?.textContent).toBe("#9 · 12月24日");
        expect(backRows[1]!.querySelector(".m")?.textContent).toBe("下書き · 12月18日");
        expect(backRows[2]!.querySelector(".st-dot")?.getAttribute("aria-label")).toBe("状態: Running");
        expect(backRows[2]!.querySelector(".m")?.textContent).toBe("#8 · 12月10日");
        expect(backRows[3]!.querySelector(".m")?.textContent).toBe("#99");
      },
    );
  });

  it("keeps showing リンク and 参照元 on a local note in the reference sheet so trail traversal continues", async () => {
    env.disk = `${TEXT}\n[B](experiments/10)\n`;
    const noteBText = "---\ntitle: Note B\nlinks:\n  - items/3\n---\n\nDetails of B\n";
    const noteB = summary({ path: "exp/b.md", title: "Note B", entityId: 10, status: "published", refs: ["items/3"] });
    const openA = handlers["notes.open"]!;
    await withHandlers(
      {
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items"
            ? [remoteRow(3, "Reagent", { entityType: "items" })]
            : [remoteRow(10, "Note B"), remoteRow(9, "Nine")],
        "remote.view": (p: { id: number }) => ({
          ...view(p),
          entity: {
            ...view(p).entity,
            ...(p.id === 10 ? { related_experiments_links: [{ entityid: 9, title: "Nine" }] } : {}),
          },
        }),
        "notes.list": () => [summary(), noteB],
        "notes.open": (p: { path: string }) =>
          p.path === noteB.path
            ? { path: noteB.path, text: noteBText, sha256: sha(noteBText), meta: {}, summary: noteB, assets: [] }
            : openA(p as never),
      },
      async () => {
        await reload();
        const refSec = (t: string) =>
          [...document.querySelectorAll<HTMLElement>(".pane.ref .sec")].find(
            (s) => s.querySelector("h3")?.textContent === t,
          );
        const link = [...$(".ProseMirror")!.querySelectorAll("a")].find((a) => a.textContent === "B")!;
        await click(link);
        expect($(".frame")!.classList.contains("wide")).toBe(false);
        expect(text(".pane.ref h1.title")).toBe("Note B");
        expect([...refSec("リンク")!.querySelectorAll(".nm")].map((e) => e.textContent)).toEqual(["Reagent"]);
        expect([...refSec("参照元")!.querySelectorAll(".nm")].map((e) => e.textContent)).toEqual(["Nine"]);
        // Hop further from the local note's リンク section, then step back one hop
        await click(refSec("リンク")!.querySelector(".nm")!);
        expect(text(".pane.ref h1.title")).toBe("Entry 3");
        await click(button("前の参照に戻る"));
        expect(text(".pane.ref h1.title")).toBe("Note B");
        expect(refSec("参照元")).toBeDefined();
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
          seen.push(env.disk.includes("Edited"));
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
        env.disk = `${TEXT}\nexternal change\n`;
        env.emit({ type: "notes.changed", path: PATH });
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
          env.disk = TEXT.replace("Hello", "From the Web");
          env.emit({ type: "notes.changed", path: PATH });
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
        expect(env.disk).toBe(TEXT);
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
          return { ok: true, sha256: sha(env.disk) };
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
    env.saves = [];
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
    expect(env.disk).toMatch(/\| a \| +b \| +\|/);
    expect(document.querySelectorAll(".ProseMirror th")).toHaveLength(3);
  });

  it("a drag shows how many it adds, and is one save and one step of undo", async () => {
    await table("| a | b |\n|---|---|\n| 1 | 2 |");
    const before = env.disk;
    expect(await drag("行を追加", 28 * 3)).toEqual({ ghost: "+3", during: [2, 2] });
    expect(size()).toEqual([5, 2]);
    await wait(AUTOSAVE_MS);
    expect(env.saves).toHaveLength(1);
    expect((await drag("列を追加", 56 * 2)).ghost).toBe("+2");
    expect(size()).toEqual([5, 4]);
    expect(document.querySelectorAll(".ProseMirror th")).toHaveLength(4);
    expect($(".ProseMirror .tableWrapper")).not.toBeNull();
    await undo();
    expect(size()).toEqual([5, 2]);
    await undo();
    expect(size()).toEqual([2, 2]);
    await wait(AUTOSAVE_MS);
    expect(env.disk).toBe(before);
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
    expect(env.disk).toContain("CRITICAL");
    expect(env.disk).toMatch(/\| Header \| +\|/);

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
    expect(env.disk).not.toContain("|");
  });

  it("a figure opens at full size from its menu and from the text of an entry", async () => {
    env.disk = "![plot](research:x/fig.svg)\n";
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
        expect(env.saves).toHaveLength(1);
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
        env.saves = [];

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
          seen.push(env.disk.includes("title: Linked"));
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
    expect(env.reports.at(-1)).toMatchObject({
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
    expect(env.reports.at(-1)!.note?.selection?.blockMarkdown).toBe("Hello <sub>2</sub> world");

    await click(button("その他"));
    await click(button("Markdown のまま編集"));
    const raw = $<HTMLTextAreaElement>("textarea.raw")!;
    const at = raw.value.indexOf("Hello");
    raw.setSelectionRange(at, at + 5);
    act(() => void raw.dispatchEvent(new Event("select", { bubbles: true })));
    await wait(120);
    expect(env.reports.at(-1)!.note).toMatchObject({
      mode: "raw",
      selection: { text: "Hello", fromLine: 7, toLine: 7 },
    });

    for (const state of ["hidden", "visible"]) {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
      await wait();
      expect(env.reports.at(-1)?.visible).toBe(state === "visible");
    }

    act(() => env.emit({ type: "ui.openReview", path: PATH, viewId: "other-tab-id" }));
    await wait(60);
    expect(env.reviews).toBe(0);
    await key({ key: ",", metaKey: true });
    act(() => env.emit({ type: "ui.openReview", path: PATH }));
    await wait(100);
    expect($(".modal.set")).toBeNull();
    expect($(".modal.pub")).not.toBeNull();
    expect(env.reviews).toBe(1);
  });
});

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
    env.disk = NOTE;
    await reload();
  });

  it("dropped on its middle it keeps the caption, the width and the place, and one ⌘Z brings the old one back", async () => {
    await drag("dragover", [image()], 150);
    expect(lit()).toBe(true);
    await drag("drop", [image()], 150);
    expect(lit()).toBe(false);
    await wait(AUTOSAVE_MS);
    expect(env.uploads).toEqual([{ dir: "exp/assets", name: "new.png" }]);
    expect(env.disk).toBe(REPLACED);
    await undo();
    expect(env.disk).toBe(NOTE);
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
    expect(env.disk).toContain(FIG); // the figure is as it was, the new image next to it
    expect(env.disk).toContain('<img src="assets/new.png">');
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
    expect(env.disk).toBe(`zero ${REPLACED}`);

    await drag("drop", [image("third.png")], 150);
    await act(async () => {
      const { state, view } = editor();
      state.doc.descendants((n, pos) => {
        if (n.type.name === "figure") view.dispatch(state.tr.setNodeAttribute(pos, "src", "assets/else.png"));
      });
    });
    await act(async () => arrive());
    await wait(AUTOSAVE_MS);
    expect(env.disk).toContain("assets/else.png");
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
        expect(env.disk).toBe(NOTE.replace("assets/old.png", "../assets/best.png"));
        expect(env.saves).toHaveLength(1);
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
    env.disk = NOW;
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
      expect(env.saves).toEqual([]);
    });
  });

  it("puts back the body byte-for-byte even when frontmatter lacks a trailing newline, and one ⌘Z undoes it to the byte", async () => {
    const prev = texts["external:1"]!;
    const gapBody = 'first\n\n\nsecond\n\n<figure><img src="f.png"><figcaption>c</figcaption></figure>\n';
    const bareFront = "---\nid: 12\ntitle: Now\nread: team\ntags: [a]\n---";
    texts["external:1"] = { text: gapBody };
    try {
      await withHandlers(history, async () => {
        env.disk = bareFront;
        await reload();
        await click(button("その他"));
        await click(button("履歴"));
        await pickVersion("外部");
        await click(button("この時点に戻す"));
        await wait(AUTOSAVE_MS);
        expect(env.disk).toBe(`${bareFront}\n${gapBody}`);
        await undo();
        await wait(AUTOSAVE_MS);
        expect(env.disk).toBe(bareFront);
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
      expect(env.saves.map((s) => s.text)).toEqual([kept]); // saved and sealed before anything is replaced
      expect(sealed).toBe(1);
      await wait(AUTOSAVE_MS);
      expect(env.disk).toContain("title: Typed just now\nread: team\ntags: [a]\n---\n");
      expect(env.disk).toContain("id: 12");
      expect(env.disk).toContain("\nthe text then\n\n<figure>");
      expect(env.disk).not.toContain("the  text   now");
      await undo();
      expect(env.disk).toBe(kept);
    });
  });

  it("a text the editor cannot show goes back as Markdown, and the button of the message undoes it", async () => {
    texts["external:1"] = { text: "<div>\n\nopen\n" };
    await withHandlers(history, async () => {
      await open();
      await pickVersion("外部");
      await click(button("この時点に戻す"));
      await wait(AUTOSAVE_MS);
      expect(env.disk).toBe(`${FRONT}<div>\n\nopen\n`);
      await click($(".toast button")!);
      await wait(AUTOSAVE_MS);
      expect(env.disk).toBe(NOW);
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
