// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "vite";
import { describe, expect, test, vi } from "vitest";
import type { FilePeek } from "@elabox/protocol";
import {
  dayText,
  detectLocale,
  dot,
  getLocale,
  monthText,
  plural,
  setLocale,
  tr,
  trError,
  trKind,
  trPeek,
  trUnit,
} from "../src/i18n.ts";

const REPO = join(import.meta.dirname, "../../..");
const JA = /[\u3040-\u30ff\u3400-\u9fff]/;

interface Node {
  type: string;
  start: number;
  [key: string]: any;
}
const textOf = (n: Node): unknown =>
  n.type === "TemplateLiteral"
    ? n.quasis.map((q: Node) => q.value.cooked).join("1")
    : n.type === "Literal" || n.type === "JSXText"
      ? n.value
      : n.type === "Identifier"
        ? n.name
        : null;
/** Every Japanese string in the code below `dir`, a template with 1 in its gaps, with its node and those around it. */
function japanese(dir: string) {
  const found: { at: string; text: string; path: Node[] }[] = [];
  for (const file of readdirSync(join(REPO, dir), { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = readFileSync(join(REPO, dir, file), "utf8");
    const visit = (value: any, above: Node[]): void => {
      if (Array.isArray(value)) return value.forEach((v) => visit(v, above));
      if (typeof value?.type !== "string") return;
      const path = [...above, value as Node];
      const text = textOf(value);
      if (typeof text === "string" && JA.test(text))
        found.push({ at: `${file}:${source.slice(0, value.start).split("\n").length}`, text: text.trim(), path });
      for (const child of Object.values(value)) visit(child, path);
    };
    visit(parseSync(file, source).program, []);
  }
  return found;
}
/** Whether it is the Japanese half of `tr(ja, en)` or of a pair of `Words`. */
const paired = (path: Node[]) =>
  path.some((n, i) => {
    const [ja, en] = n.type === "ArrayExpression" ? n.elements : n.callee?.name === "tr" ? n.arguments : [];
    return en && ja === path[i + 1] && !JA.test(String(textOf(en)));
  });

test("Japanese on a Japanese system, English on every other", () => {
  expect(["ja", "ja-JP", "JA-jp"].map(detectLocale)).toEqual(["ja", "ja", "ja"]);
  expect(["en-US", "fr-FR", "jam", "", undefined].map(detectLocale)).toEqual(["en", "en", "en", "en", "en"]);
});

describe("in English", () => {
  const spoken = <T>(say: () => T): [ja: T, en: T] => {
    vi.stubGlobal("document", { documentElement: {} });
    const ja = say();
    setLocale("en");
    try {
      expect(document.documentElement.lang).toBe("en");
      return [ja, say()];
    } finally {
      setLocale("ja");
      vi.unstubAllGlobals();
    }
  };

  test("dates, counts and kinds of files", () => {
    expect(getLocale()).toBe("ja");
    expect(spoken(() => tr("予約", "Bookings"))).toEqual(["予約", "Bookings"]);
    expect(spoken(() => dayText(29, 12))).toEqual(["12月29日", "Dec 29"]);
    expect(spoken(() => dayText(1, 5, 2026))).toEqual(["2026年5月1日", "May 1, 2026"]);
    expect(spoken(() => monthText(12, 2026))).toEqual(["2026年12月", "December 2026"]);
    expect(spoken(dot)).toEqual(["・", " · "]);
    expect([plural(1, "note"), plural(2, "note"), plural(0, "entry", "entries")]).toEqual([
      "1 note",
      "2 notes",
      "0 entries",
    ]);
    expect(spoken(() => trKind("crystal"))).toEqual(["結晶構造", "Crystal structure"]);
    expect(spoken(() => [trUnit("page"), trUnit("slide", 3)])).toEqual([
      ["ページ", "スライド"],
      ["Page", "Slides"],
    ]);
  });

  test("the glance at a file, whose sheets keep their own names", () => {
    const peek = { name: "a", size: 1, here: true, excerpt: "原子" };
    const cif: FilePeek = {
      ...peek,
      kind: "crystal",
      facts: [
        { kind: "atoms", count: 1 },
        { kind: "spaceGroup", value: "P 21/a" },
      ],
    };
    const xlsx: FilePeek = { ...peek, kind: "xlsx", facts: [{ kind: "sheetRows", sheet: "測定", rows: 12 }] };
    const [ja, en] = spoken(() => [trPeek(cif), trPeek(xlsx)]);
    expect(ja).toEqual([
      {
        ...peek,
        kind: "結晶構造",
        facts: [
          ["原子数", "1 原子"],
          ["空間群", "P 21/a"],
        ],
      },
      { ...peek, kind: "Excel ブック", facts: [["測定", "12 行"]] },
    ]);
    expect(en).toEqual([
      {
        ...peek,
        kind: "Crystal structure",
        facts: [
          ["Atoms", "1 atom"],
          ["Space group", "P 21/a"],
        ],
      },
      { ...peek, kind: "Excel workbook", facts: [["測定", "12 rows"]] },
    ]);
  });

  test("an error keeps what it names; one nobody translated is shown as it came", () => {
    const say = (message: string) => spoken(() => trError(message));
    expect(say("接続されていません")).toEqual(["接続されていません", "Not connected"]);
    expect(say("図.png は 100 MB を超えているため取り込めません")[1]).toBe("図.png is over 100 MB and cannot be added");
    expect(say("frontmatter YAML is invalid: x")[1]).toBe("frontmatter YAML is invalid: x");
    expect(say("constructor")[1]).toBe("constructor");
  });

  test("no Japanese in the source is left without its English", () => {
    const known = (text: string) => spoken(() => !JA.test(trError(text)))[1];
    const left = [
      "apps/web/src",
      "apps/desktop/src",
      "apps/server/src",
      "packages/notemd/src",
      "packages/protocol/src",
    ].flatMap((dir) =>
      japanese(dir)
        .filter(({ at, path, text }) => !at.startsWith("i18n.ts:") && !paired(path) && !known(text))
        .map(({ text }) => text),
    );
    expect([...new Set(left)].sort()).toEqual(
      [
        "のコピー", // default suffix of `notes.duplicate` when none is passed
        "mention link リソース", // what the slash menu is searched for
        "step todo チェックリスト",
        "母艦と切断中です。手元の控えを表示しています", // `OFFLINE_BANNER`
      ].sort(),
    );
  });
});
