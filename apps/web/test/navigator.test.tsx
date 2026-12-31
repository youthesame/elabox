import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import type { DesktopUpdateState, NoteSummary, PublishReview } from "@elabox/protocol";
import { AUTOSAVE_MS } from "../src/saveQueue.ts";
import {
  $,
  PATH,
  TEXT,
  button,
  click,
  env,
  handlers,
  key,
  pointerClick,
  reload,
  remoteRow,
  row,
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
  const rows = () => [...env.host.querySelectorAll(".list .row")].map((r) => r.querySelector(".t")!.textContent);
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
        expect(env.reports.at(-1)?.remote).toEqual({ entityType: "experiments", id: 8 });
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
    env.disk = `${TEXT}\n[nine](experiments/9) [eight](experiments/8)\n`;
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
      expect(env.saves).toEqual([]);
      expect(button("前の参照に戻る")).toBeUndefined();
      await click(link("eight"));
      expect(text(".pane.ref h1.title")).toBe("Entry 8");
      await click(button("前の参照に戻る"));
      expect(text(".pane.ref h1.title")).toBe("Entry 9");
      await click(button("書いているノートにリンクを挿入"));
      await wait(AUTOSAVE_MS);
      expect(env.disk).toContain("[On the Web](experiments/9)");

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
  const rows = () => [...env.host.querySelectorAll(".list .row .t")].map((t) => t.textContent);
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
      expect([...env.host.querySelectorAll(".list h3")].map((h) => h.textContent)).toEqual([
        "Done",
        "Running",
        "その他",
      ]);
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
        expect([...env.host.querySelectorAll(".list h3")].map((h) => h.textContent)).toEqual([
          "リソース",
          "本文に含む",
        ]);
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
        act(() => env.emit({ type: "notes.changed", path: PATH }));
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

  it("参照元を一覧で開く opens the wide overview across places with a filter chip that composes and clears", async () => {
    env.disk = `${TEXT}\n[Reagent](items/3)\n`;
    const draft = summary({
      path: "exp/d.md",
      title: "Local Draft",
      refs: ["items/3"],
      meta: { status: "Failed", date: "2026-12-23" },
      modifiedAt: "2026-12-23T00:00:00Z",
    });
    const openA = handlers["notes.open"]!;
    await withHandlers(
      {
        "notes.list": () => [summary({ meta: { date: "2026-12-01" } }), draft],
        "notes.open": (p: { path: string }) =>
          p.path === draft.path
            ? {
                path: draft.path,
                text: "---\ntitle: Local Draft\n---\n",
                sha256: "d",
                meta: {},
                summary: draft,
                assets: [],
              }
            : openA(p as never),
        "remote.list": ({ entityType }: { entityType: string }) =>
          entityType === "items"
            ? [
                remoteRow(3, "Reagent", { entityType: "items", fullname: "Peer", userid: 2 }),
                remoteRow(4, "Stock", {
                  entityType: "items",
                  fullname: "Peer",
                  userid: 2,
                  statusTitle: "Running",
                  date: "2026-12-21",
                }),
              ]
            : [
                remoteRow(9, "Own Exp", { statusTitle: "Done", date: "2026-12-20" }),
                remoteRow(10, "Unrelated", { date: "2026-12-19" }),
                remoteRow(11, "Peer Exp", {
                  fullname: "Peer",
                  userid: 2,
                  statusTitle: "Failed",
                  date: "2026-12-22",
                }),
              ],
        "remote.view": (p: { entityType?: string; id: number }) => ({
          ...view(p),
          entity: {
            ...view(p).entity,
            ...(p.id === 3
              ? {
                  title: "Reagent",
                  related_experiments_links: [
                    { entityid: 9, title: "Own Exp" },
                    { entityid: 11, title: "Peer Exp" },
                  ],
                  related_items_links: [{ entityid: 4, title: "Stock" }],
                }
              : {}),
          },
        }),
      },
      async () => {
        await reload();
        const input = $<HTMLInputElement>(".find input")!;
        await type(input, "Reagent");
        // Open Reagent in the reference sheet from our note (while place is "own")
        const link = [...$(".ProseMirror")!.querySelectorAll("a")].find((a) => a.textContent === "Reagent")!;
        await click(link);
        expect(text(".pane.ref h1.title")).toBe("Reagent");
        await click(button("参照元を一覧で開く"));
        expect($(".frame")!.classList.contains("wide")).toBe(true);
        expect(input.value).toBe("");
        expect(chips()).toEqual(["参照元: Reagent #3"]);
        // Includes colleagues' experiments, resources, and local draft; excludes unrelated entries
        expect(rows().sort()).toEqual(["Local Draft", "Own Exp", "Peer Exp", "Stock"]);

        // Composes with facet filters including status and author
        await pointerClick(button("絞り込み"));
        expect(option("Failed")!.textContent).toBe("Failed2");
        expect(option("Peer")!.textContent).toBe("Peer2");
        await click(option("Failed")!);
        expect(rows().sort()).toEqual(["Local Draft", "Peer Exp"]);
        expect(chips()).toEqual(["参照元: Reagent #3", "Failed"]);
        await click(option("Peer")!);
        expect(rows()).toEqual(["Peer Exp"]);
        // Clear all removes both linkedFrom and facet filters
        await click($(".chips .clear")!);
        expect(chips()).toEqual([]);
        expect(rows().sort()).toEqual(["A", "Local Draft", "Own Exp", "Unrelated"]);

        // Re-open backlinks and clear via the chip's × button
        await click(button("参照元を一覧で開く"));
        expect(chips()).toEqual(["参照元: Reagent #3"]);
        await click(button("参照元: Reagent #3 の絞り込みを外す"));
        expect(chips()).toEqual([]);

        // Re-open backlinks and clear by switching place
        await click(button("参照元を一覧で開く"));
        expect(chips()).toEqual(["参照元: Reagent #3"]);
        await click(button("リソース"));
        expect(chips()).toEqual([]);
        expect(rows().sort()).toEqual(["Reagent", "Stock"]);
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
      text: path === PATH ? env.disk : "---\ntitle: B\n---\nbody of B\n",
      sha256: path === PATH ? sha(env.disk) : "sha:b",
      meta: {},
      summary: path === PATH ? summary() : summary({ path, title: "B", entityId: 7, status: "modified" }),
      assets: [],
    }),
    "steps.list": ({ path }: { path: string }) =>
      path === "b.md" ? [{ id: null, localIndex: 0, body: "weigh", finished: false, pending: false }] : [],
  };
  const rows = () => [...env.host.querySelectorAll(".list tbody .t")].map((t) => t.textContent);
  const wide = () => $(".frame")!.classList.contains("wide");
  const toggle = () => key({ key: "|", code: "Backslash", metaKey: true, shiftKey: true });
  const heading = (label: string) =>
    [...env.host.querySelectorAll<HTMLElement>(".list thead th")].find((h) => h.textContent === label)!;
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
      expect([...env.host.querySelectorAll(".list thead th")].map((h) => h.textContent)).toEqual([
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
      expect(env.host.querySelectorAll(".list .sel")).toHaveLength(1);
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
      expect(env.reports.at(-1)?.remote).toEqual({ entityType: "experiments", id: 8 });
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
        act: async () => void acts.push(env.disk),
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
    await act(async () => env.root.render(null));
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
    env.disk = TEXT.replace("world", "theirs");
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
    env.assets["research:261224_acene/run.csv"] = "t,x\n1,2\n";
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
      expect(env.disk).toMatch(/attachments:\s*(\[ ?|\n\s*- )"?research:261224_acene\/run\.csv/);
      expect(env.disk).toContain(
        '<figure><img src="research:261224_acene/fig 1%23a.svg"><figcaption></figcaption></figure>',
      );
      expect($<HTMLImageElement>(".figure-block img")!.getAttribute("src")).toContain(
        `path=${encodeURIComponent("research:261224_acene/fig 1#a.svg")}`,
      );
      expect(env.uploads).toEqual([]);
      expect(text(".sec")).toContain("run.csv");
      await click(button("添付から外す") ?? $(".sec .line .ib:last-of-type")!);
      await wait(AUTOSAVE_MS);
      expect(env.disk).not.toContain("run.csv");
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
    env.assets[csv] = "t,x\n1,2\n";
    env.disk = `[data](research:261224_acene/run%20%281%29.csv)\n\n![plot](research:261224_acene/fig.svg)\n`;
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
    act(() => env.emit({ type: "file.changed", path: "research:261224_acene/other.svg" }));
    await wait();
    expect(src()).toBe(before);
    act(() => env.emit({ type: "file.changed", path: "research:261224_acene/fig.svg" }));
    await wait();
    expect(src()).toMatch(/&at=\d+$/);
    await wait(AUTOSAVE_MS);
    expect(env.saves).toEqual([]);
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
      expect(env.uploads).toEqual([]);
      await drop([new File(["<SVG>"], "pasted.svg"), new File(["z"], "raw.zip")]);
      expect(env.uploads).toEqual([
        { dir: "exp/assets", name: "pasted.svg" },
        { dir: "exp/assets", name: "raw.zip" },
      ]);
      expect(asked).toEqual([paths["fig 1.svg"], paths["raw.zip"]]); // a file without a path is never asked about
      await wait(AUTOSAVE_MS);
      expect(env.disk).toContain('src="research:261224_acene/fig 1.svg"');
      expect(env.disk).toContain('src="assets/pasted.svg"');
      expect(env.disk).toMatch(/attachments:\s*(\[ ?|\n\s*- )assets\/raw\.zip/);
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
      act(() => env.emit({ type: "publish.changed", path: PATH }));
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
          blockers: [{ kind: "disconnectedAttachment", path: "research:x/a.png" }],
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
    expect(env.saves).toEqual([]);
    expect(approve().disabled).toBe(true);
    await click(button("もう一度確認"));
    expect(env.saves).toHaveLength(1);
    expect(env.reviews).toBe(2);
    expect(approve().disabled).toBe(false);
    act(() => env.emit({ type: "publish.changed", path: PATH })); // a Step added by the CLI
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
          env.disk = TEXT.replace("Hello", "From the Web");
          env.emit({ type: "notes.changed", path: PATH });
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
        expect(env.disk).toBe(TEXT);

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
          env.emit({ type: "publish.changed", path: PATH });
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
