// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { compile, refMarkdown, renderTemplate, researchFolders, resolveRef } from "../src/compile.ts";
import { parseFrontmatter, readMeta, setMeta, splitFrontmatter } from "../src/frontmatter.ts";
import { joinPieces, segment, blockSource } from "../src/blocks.ts";

describe("compile → content_type:1 HTML", () => {
  test("math is protected before Markdown and TeX gets & < > escaped", () => {
    const { template } = compile(
      "Yield $a*b*c$ and $a < b$ costs \\$100, `$x$` code.\n\n$$\nx &= 1 \\\\ y < 2\n$$\n",
      "",
    );
    expect(template).toContain("$a*b*c$");
    expect(template).toContain("$a &lt; b$");
    expect(template).toContain("costs \\$100");
    expect(template).toContain("<code>$x$</code>");
    expect(template).toContain("$$x &amp;= 1 \\\\ y &lt; 2$$");
    expect(template).not.toContain("<em>");
  });
  test("$100 and $200 is not math (closing $ followed by digit)", () => {
    expect(compile("pay $100 and $200 now\n", "").template).toBe("<p>pay \\$100 and \\$200 now</p>\n");
  });
  test("Filter::body()-friendly constructs", () => {
    const md =
      '~~old~~ H<sub>2</sub>O x<sup>2</sup>\n\n| a | b |\n|:--|--:|\n| 1<br>2 | 3 |\n\n```python\nx = "$5"\n```\n';
    const { template } = compile(md, "");
    expect(template).toContain("<s>old</s>");
    expect(template).toContain('<th style="text-align:left">a</th>');
    expect(template).toContain('<td style="text-align:left">1<br>2</td>');
    expect(template).not.toMatch(/thead|tbody/);
    expect(template).toContain('<pre class="language-python"><code>x = &quot;$5&quot;\n</code></pre>');
  });
  test("attachments become typed slots; reuse of the same path shares a slot; CSV is reported", () => {
    const md =
      '<figure><img src="assets/図 1 (試料).png" width="60%"><figcaption>図 1 H<sub>2</sub>O</figcaption></figure>\n\n![x](<assets/図 1 (試料).png>) [data](../data/run.csv) [web](https://x.org)\n';
    const r = compile(md, "notes/n1");
    expect(r.slots).toEqual([
      { slotId: 1, relPath: "notes/n1/assets/図 1 (試料).png", realName: "図 1 (試料).png" },
      { slotId: 2, relPath: "notes/data/run.csv", realName: "run.csv" },
    ]);
    expect(r.csv).toEqual(["notes/data/run.csv"]);
    expect(r.template).toContain(
      '<figure><img src="elabox-slot:1" width="60%"><figcaption>図 1 H<sub>2</sub>O</figcaption></figure>',
    );
    const html = renderTemplate(
      r.template,
      r.slots.map((s) => ({ ...s, sha256: "h" })),
      [
        { slotId: 1, uploadId: 3, longName: "95/x.png", storage: 1, sha256: "h" },
        { slotId: 2, uploadId: 4, longName: "ab/y.csv", storage: 1, sha256: "h" },
      ],
    );
    expect(html).toContain(
      'src="app/download.php?f=95%2Fx.png&amp;name=%E5%9B%B3%201%20(%E8%A9%A6%E6%96%99).png&amp;storage=1"',
    );
    expect(html).toContain('href="https://x.org"');
  });
  test("resolveRef", () => expect(resolveRef("a/b", "../c/%E5%9B%B3.png")).toBe("a/c/図.png"));
  test("resolveRef keeps workspace-escaping .. segments instead of aliasing a root file", () => {
    expect(resolveRef("", "../specimen.png")).toBe("../specimen.png");
    expect(resolveRef("a", "../../x/../y.png")).toBe("../y.png");
    expect(resolveRef("a/b", "../../c.png")).toBe("c.png");
  });
  test("preserved non-canonical HTML figures (e.g. duplicated with server-added alt) still bind local src/href slots", () => {
    const html =
      '<figure><img src="copy.assets/%E5%9B%B3%201.png" width="60%" alt="図 1.png"><figcaption>Cap</figcaption></figure>\n<p><a href="copy.assets/raw.csv">csv</a></p>\n';
    const r = compile(html, "exp");
    expect(r.slots).toEqual([
      { slotId: 1, relPath: "exp/copy.assets/図 1.png", realName: "図 1.png" },
      { slotId: 2, relPath: "exp/copy.assets/raw.csv", realName: "raw.csv" },
    ]);
    expect(r.csv).toEqual(["exp/copy.assets/raw.csv"]);
    expect(r.template).toContain('src="elabox-slot:1" width="60%" alt="図 1.png"');
    expect(r.template).toContain('href="elabox-slot:2"');
  });
  test("quote-aware HTML binder handles '>' inside quoted attributes, figcaption links, and ignores data-src", () => {
    const md = [
      '<figure><img src="assets/a.png" width="50%"><figcaption>See <a href="assets/data.csv">raw</a></figcaption></figure>',
      '<div data-src="assets/phantom.png" data-href="assets/phantom.csv"><img alt="x > y" src="assets/b.png"></div>',
      "",
    ].join("\n\n");
    const r = compile(md, "notes");
    expect(r.slots).toEqual([
      { slotId: 1, relPath: "notes/assets/a.png", realName: "a.png" },
      { slotId: 2, relPath: "notes/assets/data.csv", realName: "data.csv" },
      { slotId: 3, relPath: "notes/assets/b.png", realName: "b.png" },
    ]);
    expect(r.csv).toEqual(["notes/assets/data.csv"]);
    expect(r.template).toContain('<figcaption>See <a href="elabox-slot:2">raw</a></figcaption>');
    expect(r.template).toContain('<img alt="x > y" src="elabox-slot:3">');
    expect(r.template).toContain('data-src="assets/phantom.png"');
    expect(r.template).toContain('data-href="assets/phantom.csv"');
  });
});

describe("research:<path>", () => {
  const paths = [
    "research:261224_acene/plots/fig.svg",
    "research:261224_acene/図 1 (試料) #2 100%?.png",
    "research:261124_frd/a%20b (1).csv",
    'research:261124_frd/x&y "q" [z].txt',
  ];
  test("what is pasted into a note, in any folder, names exactly that file", () => {
    for (const p of paths)
      for (const dir of ["", "exp/deep"])
        expect(
          compile(`${refMarkdown(dir, p)}\n`, dir).slots.map((s) => s.relPath),
          p,
        ).toEqual([p]);
  });
  test("every way to refer to a file shares its slot, and none reaches eLabFTW", () => {
    const [fig, odd, csv] = paths as [string, string, string, string];
    const enc = "research:261224_acene/%E5%9B%B3%201%20(%E8%A9%A6%E6%96%99)%20%232%20100%25%3F.png";
    const md = `![図](<${enc}>)\n\n<figure><img src="${enc}"><figcaption>c</figcaption></figure>\n\n[odd](<${enc}>)\n\n![](${fig})\n`;
    const r = compile(md, "exp", [csv, odd]); // attachments: are plain strings, not URLs
    expect(r.slots.map((s) => [s.relPath, s.realName])).toEqual([
      [odd, "図 1 (試料) #2 100%?.png"],
      [fig, "fig.svg"],
      [csv, "a%20b (1).csv"],
    ]);
    const html = renderTemplate(
      r.template,
      r.slots.map((s) => ({ ...s, sha256: "h" })),
      r.slots.map((s) => ({ slotId: s.slotId, uploadId: s.slotId, longName: `l${s.slotId}`, storage: 1, sha256: "h" })),
    );
    expect(html).not.toContain("research:");
    expect(html.match(/app\/download\.php\?f=l1/g)).toHaveLength(3);
  });
  test("folders are the top level ones; a file lying directly in the research folder names none", () => {
    const { slots } = compile(
      "[a](research:summary.csv) [b](research:x/1.csv) [c](research:y/z/2.csv) [d](research:x/3.csv) [e](n/l.csv)\n",
      "",
    );
    expect(researchFolders(slots)).toEqual(["x", "y"]);
    expect(researchFolders(compile("[a](research:summary.csv)\n", "").slots)).toEqual([]);
  });
});

describe("user-authored elabox-slot: text is never a slot", () => {
  const md = [
    "![real](a.png) prose elabox-slot:1 and elabox-slot:9, `elabox-slot:1` $elabox-slot:9$",
    "",
    "```",
    "elabox-slot:1 elabox-slot:9",
    "```",
    "",
    "    elabox-slot:9 indented",
    "",
    '![alt elabox-slot:9](https://x.org/elabox-slot:9.png) [u](elabox-slot:9) <span title="elabox-slot:1">h</span>',
    "",
    '<figure><img src="a.png"><figcaption>cap elabox-slot:9</figcaption></figure>',
    "",
    "<div>elabox-slot:1 <!-- elabox-slot:9 --></div>",
    "",
  ].join("\n");
  test("only allocated slots stay raw tokens; everything else is neutralized", () => {
    const r = compile(md, "");
    expect(r.slots).toEqual([{ slotId: 1, relPath: "a.png", realName: "a.png" }]);
    expect([...r.template.matchAll(/elabox-slot:\d+/g)].map((m) => m[0])).toEqual(["elabox-slot:1", "elabox-slot:1"]);
    expect(r.template).toContain('<img src="elabox-slot:1" alt="real">');
    expect(r.template).toContain('<figure><img src="elabox-slot:1"><figcaption>cap elabox&#45;slot:9</figcaption>');
    expect(r.template).toContain("<code>elabox&#45;slot:1</code>");
    expect(r.template).toContain("<pre><code>elabox&#45;slot:1 elabox&#45;slot:9\n</code></pre>");
    expect(r.template).toContain("$elabox&#45;slot:9$");
    expect(r.template).toContain('alt="alt elabox&#45;slot:9"');
    expect(r.template).toContain('href="elabox&#45;slot:9"');
    expect(r.template).toContain('title="elabox&#45;slot:1"');
    expect(compile('<span data-elabox-slot:caption="x">h</span>\n', "").template).toContain("data-elabox-slot:caption");
    const html = renderTemplate(
      r.template,
      [{ slotId: 1, relPath: "a.png", realName: "a.png", sha256: "h" }],
      [{ slotId: 1, uploadId: 3, longName: "95/x.png", storage: 1, sha256: "h" }],
    );
    expect(html.match(/app\/download\.php/g)).toHaveLength(2);
    // Browsers decode the reference: text, code and attributes read exactly as the user wrote them.
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.body.textContent).toContain("prose elabox-slot:1 and elabox-slot:9, elabox-slot:1 $elabox-slot:9$");
    expect(doc.querySelector("pre")!.textContent).toBe("elabox-slot:1 elabox-slot:9\n");
    expect(doc.querySelector("span")!.getAttribute("title")).toBe("elabox-slot:1");
  });
});

describe("frontmatter", () => {
  const text = "---\ntitle: T\nx-unknown: {keep: [1, 2]} # comment\ntags: [a]\n---\nBody\n";
  test("split and read", () => {
    expect(splitFrontmatter(text).body).toBe("Body\n");
    expect(readMeta(text)).toEqual({ title: "T", tags: ["a"] });
  });
  test("half-typed YAML reads as no metadata instead of throwing", () => {
    for (const front of ["title: T\nx: *missing\n", "!!omap\n- a: 1\n- a: 2\n", "tags: [a\n"])
      expect(parseFrontmatter(`---\n${front}---\nBody\n`)).toMatchObject({ meta: {}, error: expect.any(String) });
  });
  test("tags/links must be lists of scalars: nested values are an error, never a throw", () => {
    for (const front of ["tags: [{toString: nope}]\n", "links: [{toString: nope}]\n", "tags: [[a]]\n", "tags: PCR\n"])
      expect(parseFrontmatter(`---\n${front}---\nBody\n`), front).toEqual({
        raw: {},
        meta: {},
        error: expect.stringMatching(/must be a list of scalars/),
      });
    expect(readMeta("---\ntags: [PCR, 42, true]\nlinks: [x]\n---\n")).toEqual({
      tags: ["PCR", "42", "true"],
      links: ["x"],
    });
    expect(readMeta("---\ntitle: T\ntags:\n---\n")).toEqual({ title: "T" });
  });
  test("setMeta touches only known keys", () => {
    const out = setMeta(text, { title: "New", tags: ["a", "b"] });
    expect(out).toBe("---\ntitle: New\nx-unknown: {keep: [1, 2]} # comment\ntags: [a, b]\n---\nBody\n");
    expect(readMeta(out)).toEqual({ title: "New", tags: ["a", "b"] });
    expect(out.endsWith("---\nBody\n")).toBe(true);
  });
});

describe("segment + joinPieces", () => {
  const body =
    "\n# H\n\npara one\n\n<details>\n<summary>S</summary>\n\n| a |\n|---|\n| 1 |\n\n</details>\n\nafter\n\n\n- l1\n- l2\n";
  test("details with blank lines is merged into one opaque block", () => {
    const seg = segment(body);
    expect(seg.rawFallback).toBeNull();
    const d = seg.blocks.find((b) => b.opaque)!;
    expect(blockSource(seg, d)).toBe("<details>\n<summary>S</summary>\n\n| a |\n|---|\n| 1 |\n\n</details>");
  });
  test("all-original pieces rebuild the exact bytes", () => {
    const seg = segment(body);
    const pieces = seg.blocks.map((b, index) => ({
      text: blockSource(seg, b),
      orig: { index, start: b.start, end: b.end },
    }));
    expect(joinPieces(seg, body, pieces)).toBe(body);
  });
  test("unclosed block HTML forces raw fallback", () => {
    expect(segment("<div>\n\ntext\n").rawFallback).toMatch(/does not close/);
  });
});
