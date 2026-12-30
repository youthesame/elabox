import { describe, expect, it } from "vitest";
import type { ElabEntity, NoteSummary, RemoteSummary } from "@elabox/protocol";
import { textChanges } from "../src/diff.ts";
import {
  PLACES,
  backlinks,
  buildLibrary,
  facetCounts,
  groupItems,
  noteLinks,
  noteTitle,
  passes,
  toggleFilter,
  unsynced,
  visibilityText,
  type Facet,
  type Item,
  type Place,
  type SortId,
} from "../src/library.ts";

const note = (path: string, over: Partial<NoteSummary> = {}): NoteSummary => ({
  path,
  title: path,
  status: "unpublished",
  entityType: "experiments",
  entityId: null,
  modifiedAt: "2026-12-01T03:00:00Z",
  meta: {},
  folders: [],
  refs: [],
  ...over,
});
const entry = (id: number, over: Partial<RemoteSummary> = {}): RemoteSummary => ({
  entityType: "experiments",
  id,
  title: `E${id}`,
  modifiedAt: "2026-12-02 10:00:00",
  locked: false,
  fullname: "Peer",
  userid: 2,
  canWrite: false,
  categoryTitle: null,
  statusTitle: null,
  tags: [],
  pinned: false,
  ...over,
});

const within = (items: Item[], place: Place) => items.filter(PLACES.find((p) => p.id === place)!.has);

describe("the library", () => {
  it("lists a note and its entry once: own ones and local notes, then all that eLabFTW has, without drafts", () => {
    const items = buildLibrary(
      [
        note("a.md", { entityId: 1, status: "modified" }),
        note("b.md", { entityId: 2, status: "published" }),
        note("draft.md"),
      ],
      [entry(1, { userid: 1 }), entry(2), entry(3, { userid: 1 }), entry(4), entry(1, { entityType: "items" })],
      1,
    );
    const at = (place: Place) => within(items, place).map((i) => i.target);
    const [three, four] = [3, 4].map((id) => ({ entityType: "experiments", id }));
    expect(items).toHaveLength(6);
    expect(at("own")).toEqual([three, { path: "a.md" }, { path: "b.md" }, { path: "draft.md" }]);
    expect(at("team")).toEqual([three, four, { path: "a.md" }, { path: "b.md" }]);
    expect(at("res")).toEqual([{ entityType: "items", id: 1 }]); // same number, another entry
    expect(items.filter(unsynced).map((i) => i.target)).toEqual([{ path: "a.md" }]);
    expect(
      within(items, "own")
        .filter((i) => !i.local)
        .map((i) => i.entity?.id),
    ).toEqual([3]);
  });

  it("groups by today, this week and month", () => {
    const now = new Date(2026, 11, 24); // Thursday
    const dates = ["2026-12-24", "2026-12-21", "2026-12-20", "2025-03-01"];
    const items = buildLibrary(
      dates.map((date) => note(`${date}.md`, { meta: { date } })),
      [],
      1,
    );
    expect(groupItems(items, "date", now).map(([l]) => l)).toEqual(["今日", "今週", "12月", "2025年3月"]);
  });

  const now = new Date(2026, 11, 24);
  const rows = buildLibrary(
    [
      note("draft.md", {
        title: "B",
        modifiedAt: "2026-12-24T03:00:00Z",
        meta: { date: "2026-10-01", status: "Done", tags: ["Pd"] },
      }),
      note("edited.md", {
        title: "C",
        entityId: 5,
        status: "modified",
        meta: { date: "2026-12-24", category: "合成" },
      }),
    ],
    [
      entry(5, { userid: 1 }),
      entry(12, { userid: 1, title: "A", statusTitle: "Running", categoryTitle: "測定", tags: ["Pd", "xrd"] }),
    ],
    1,
    { experiments: [{ id: 1, title: "Running", color: "29AEB9" }] },
  );

  it("sorts by date, change, status, category, id and title; what has no value comes last", () => {
    const sorted = (sort: SortId) =>
      groupItems(rows, sort, now).map(([l, g]) => `${l}:${g.map((i) => i.title).join("")}`);
    expect(sorted("date")).toEqual(["今日:C", "12月:A", "10月:B"]);
    expect(sorted("dateAsc")).toEqual(["10月:B", "12月:A", "今日:C"]);
    expect(sorted("modified")).toEqual(["今日:B", "12月:AC"]);
    expect(sorted("modifiedAsc")).toEqual(["12月:CA", "今日:B"]);
    expect(sorted("status")).toEqual(["Done:B", "Running:A", "その他:C"]);
    expect(sorted("category").at(-1)).toBe("その他:B");
    expect(sorted("id")).toEqual([":ACB"]);
    expect(sorted("idAsc")).toEqual([":CAB"]);
    expect(sorted("title")).toEqual([":ABC"]);
    expect(sorted("titleDesc")).toEqual([":CBA"]);
    expect(sorted("statusDesc")).toEqual(["Running:A", "Done:B", "その他:C"]);
  });

  it("filters by status, category, tag and where a row is saved: any value of one, all of several", () => {
    const left = (...on: [Facet, string][]) =>
      rows
        .filter((i) =>
          passes(
            i,
            on.map(([facet, value]) => ({ facet, value })),
          ),
        )
        .map((i) => i.title)
        .toSorted()
        .join("");
    expect(left()).toBe("ABC");
    expect(left(["status", "Running"])).toBe("A");
    expect(left(["category", "合成"], ["category", "測定"])).toBe("AC");
    expect(left(["tag", "Pd"])).toBe("AB");
    expect(left(["tag", "Pd"], ["status", "Done"])).toBe("B");
    expect(left(["saved", "手元のノート"])).toBe("BC");
    expect(left(["saved", "未反映あり"])).toBe("BC");
    expect(left(["saved", "Webのみ"])).toBe("A");
    const one = toggleFilter([{ facet: "saved", value: "Webのみ" }], { facet: "saved", value: "未反映あり" });
    expect(one).toEqual([{ facet: "saved", value: "未反映あり" }]);
    expect(toggleFilter(one, one[0]!)).toEqual([]);
  });

  it("counts what each value would show next to the filters on the other facets, most first", () => {
    expect(facetCounts(rows, [], "tag")).toEqual([
      ["Pd", 2],
      ["xrd", 1],
    ]);
    const on = [
      { facet: "status", value: "Done" },
      { facet: "tag", value: "xrd" },
    ] as const;
    expect(facetCounts(rows, [...on], "tag")).toEqual([
      ["Pd", 1],
      ["xrd", 0], // chosen, so it can still be taken away
    ]);
    expect(facetCounts(rows, [...on], "status")).toEqual([
      ["Running", 1],
      ["Done", 0],
    ]);
  });

  it("takes the colour of a status from the catalog of its kind", () => {
    expect(rows.find((i) => i.title === "A")).toMatchObject({ statusTitle: "Running", statusColor: "29AEB9" });
    expect(rows.find((i) => i.title === "B")).toMatchObject({ statusTitle: "Done", statusColor: null });
  });

  it("lists each link once, and says which only the text has", () => {
    const links = noteLinks(["experiments/12", "items/3"], ["items/3", "experiments/5", "https://x.org"], rows);
    expect(links.map((l) => [l.title, l.explicit])).toEqual([
      ["A", true],
      ["#3", true],
      ["C", false],
    ]);
  });

  it("joins what eLabFTW knows to link here with local notes, each once", () => {
    const e = {
      related_experiments_links: [{ entityid: 5, title: "Five" }],
      related_items_links: [{ entityid: 8, title: "Eight" }],
    } as ElabEntity;
    const refs = ["experiments/1"];
    const found = backlinks({ entityType: "experiments", id: 1 }, e, [
      note("five.md", { entityId: 5, refs }),
      note("draft.md", { title: "Draft", refs }),
      note("self.md", { entityId: 1, refs }),
      note("other.md", { refs: ["items/1"] }),
    ]);
    expect(found.map((l) => l.title)).toEqual(["Five", "Eight", "Draft"]);
  });

  it("does not take a generated file name for a title", () => {
    expect(noteTitle(note("x/2026-12-27-2.md", { title: "2026-12-27-2" }))).toBe("");
    expect(noteTitle(note("a.md", { title: "2026-12-27" }))).toBe("2026-12-27");
  });

  it("uses eLabFTW date independently of modifiedAt and preserves own author for resource filtering", () => {
    const items = buildLibrary(
      [note("own-res.md", { title: "My Kit", entityType: "items" })],
      [
        entry(20, {
          title: "Old Exp Edited Today",
          date: "2025-04-10",
          modifiedAt: "2026-12-24 09:00:00",
        }),
        entry(21, {
          entityType: "items",
          title: "Own Reagent",
          userid: 1,
          fullname: "Owner",
        }),
        entry(22, {
          entityType: "items",
          title: "Peer Reagent",
          userid: 2,
          fullname: "Peer",
        }),
      ],
      1,
      {},
      "Owner",
    );
    expect(
      groupItems(
        items.filter((i) => i.entity?.id === 20),
        "date",
        now,
      ).map(([l]) => l),
    ).toEqual(["2025年4月"]);
    expect(
      groupItems(
        items.filter((i) => i.entity?.id === 20),
        "modified",
        now,
      ).map(([l]) => l),
    ).toEqual(["今日"]);
    const ownItems = within(items, "res")
      .filter((i) => passes(i, [{ facet: "author", value: "Owner" }]))
      .map((i) => [i.title, i.own]);
    expect(ownItems).toEqual([
      ["Own Reagent", true],
      ["My Kit", true],
    ]);
  });

  it("says who may read and edit", () => {
    expect(visibilityText("owner", "owner")).toBe("自分のみ");
    expect(visibilityText("team", "owner")).toBe("チーム閲覧・自分編集");
    expect(visibilityText("team", "team")).toBe("チーム共同編集");
  });
});

describe("readable changes", () => {
  it("lists only the paragraphs that differ, word by word, under their heading", () => {
    const changes = textChanges(
      "<h2>結果</h2><p>収率は 88% だった。</p><p>同じ段落。</p>",
      "<h2>結果</h2><p>収率は 92% だった。</p><p>同じ段落。</p>",
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]!.at).toBe("結果");
    const said = (k: number) =>
      changes[0]!.ops
        .filter(([o]) => o === k)
        .map(([, t]) => t)
        .join("");
    expect([said(-1), said(1)]).toEqual(["88", "92"]);
    expect(textChanges("<p>a</p>", "<p>a</p>")).toEqual([]);
  });
});
