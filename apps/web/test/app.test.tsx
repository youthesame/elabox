import type { Editor } from "@tiptap/core";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Booking, NoteSummary, RemoteSummary } from "@elabox/protocol";
import { AUTOSAVE_MS } from "../src/saveQueue.ts";
import { toast } from "../src/ui.tsx";
import {
  $,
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
  reload,
  remoteRow,
  row,
  setupApp,
  sha,
  summary,
  text,
  type,
  view,
  wait,
  withHandlers,
} from "./harness.tsx";

setupApp();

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
      "notes.open": () => ({ path: PATH, text: env.disk, sha256: sha(env.disk), meta: {}, summary: s, assets: [] }),
    });
    beforeEach(() => {
      env.disk = NOTE;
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
          act(() => env.emit({ type: "remote.changed" }));
          expect(calls).toEqual([]); // not before the entry is there
          const { approval } = status as { approval: object };
          status = { ...status, phase: "idle", entityId: 12, approval: { ...approval, outcome: "published" } };
          act(() => env.emit({ type: "publish.changed", path: PATH }));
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
    env.disk = TEXT.replace("title: A", "title: A\nattachments: [run.csv]").replace(
      "Hello",
      "[B](experiments/7) Hello",
    );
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
      await speak("日本語");
      expect($('.list tbody [aria-label="ロック中"]')).not.toBeNull();
      await speak("English");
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
    env.disk = TEXT.replace("Hello", "[log](research:p/job.out) Hello");
    await withHandlers(
      {
        "asset.peek": () => ({
          name: "job.out",
          size: 2048,
          kind: "log",
          here: true,
          facts: [{ kind: "atoms", count: 5 }],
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
    expect(env.disk).toContain("half written ");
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
