import fc from "fast-check";
import { describe, expect, test } from "vitest";
import fixtures from "../../testkit/fixtures/filter-body.json" with { type: "json" };
import { segment } from "../src/blocks.ts";
import { compile, entryRef } from "../src/compile.ts";
import { parseFrontmatter, setMeta } from "../src/frontmatter.ts";
import { htmlToMarkdown } from "../src/reverse.ts";

const again = (html: string) => compile(htmlToMarkdown(html), "").template;

describe("htmlToMarkdown", () => {
  test.each([
    ["<h1>Synthesis</h1><h3>3 <sub>x</sub></h3>", "# Synthesis\n\n### 3 <sub>x</sub>\n"],
    ["<p>a <b>b</b> <i>c</i> <del>d</del><br>e</p>", "a **b** *c* ~~d~~<br>e\n"],
    ["<p>&nbsp;</p><p>x&nbsp;y &amp; R&amp;D</p>", "x\u00a0y & R&D\n"],
    ["<p><a href='https://x.org/a?b=1&amp;c=2'>x</a></p>", "[x](https://x.org/a?b=1&c=2)\n"],
    ["<p>1. a</p><p># b</p><p>- c</p><p>-5 °C, 2.4 g</p>", "1\\. a\n\n\\# b\n\n\\- c\n\n-5 °C, 2.4 g\n"],
    ['<pre class="language-python"><code>a\n\nb &lt; c\n</code></pre>', "```python\na\n\nb < c\n```\n"],
    ["<ul>\n<li>a\n<ul>\n<li>b</li>\n</ul>\n</li>\n<li>c</li>\n</ul>", "- a\n  - b\n- c\n"],
    ['<ol start="3"><li><p>a</p><p>b</p></li><li><p>c</p></li></ol>', "3. a\n\n   b\n\n4. c\n"],
    ["<ul><li>a</li></ul><ul><li>b</li></ul>", "- a\n\n* b\n"],
    ["<blockquote><p>a</p><p>b</p></blockquote><hr>", "> a\n>\n> b\n\n---\n"],
    ["<p>$$x &lt; 1$$</p><p>$a &lt; b$ costs \\$5</p>", "$$\nx < 1\n$$\n\n$a < b$ costs \\$5\n"],
  ])("%s", (html, md) => expect(htmlToMarkdown(html)).toBe(md));

  test("bold next to Japanese brackets stays bold", () => {
    const html = "<p><strong>「条件A」</strong>は<strong>収率 88%</strong>だった</p>";
    expect(again(html).trim()).toBe(html);
    expect(htmlToMarkdown("<p><b>重要</b>です</p>")).toBe("**重要**です\n");
  });

  test("tables: plain ones become GFM, merged cells stay raw HTML", () => {
    const gfm = htmlToMarkdown(
      '<table style="width:100%"><tbody><tr><td><p>a</p></td><td style="text-align:right">b</td></tr><tr><td><p>1</p><p>2</p></td><td>$|x|$</td></tr></tbody></table>',
    );
    expect(gfm).toBe("| a | b |\n| --- | --: |\n| 1<br>2 | $\\|x\\|$ |\n");
    const merged = '<table><tr><td colspan="2">c</td></tr>\n\n<tr><td>e</td><td>f</td></tr></table>';
    const md = htmlToMarkdown(`<p>before</p>${merged}<p>after</p>`);
    expect(md).toContain('<td colspan="2">c</td>');
    expect(segment(md).blocks).toHaveLength(3);
    expect(segment(md).rawFallback).toBeNull();
  });

  test("figures and links: known uploads become files, others keep their eLabFTW URL, entries become refs", () => {
    const files = new Map([["ab/x.png", "n.assets/図 1.png"]]);
    const dl = (f: string) => `app/download.php?f=${encodeURIComponent(f)}&amp;name=q.png&amp;storage=1`;
    const html =
      `<figure class="image"><img src="${dl("ab/x.png")}" width="60%" alt="download.php?f=1"><figcaption>図 1 H<sub>2</sub>O</figcaption></figure>` +
      `<p><img src="${dl("ab/x.png")}"></p><p><a href="${dl("cd/y.csv")}">data</a> <a href="database.php?mode=view&amp;id=12">Pd</a></p>`;
    const md = htmlToMarkdown(html, { files });
    expect(md).toBe(
      '<figure><img src="n.assets/図 1.png" width="60%"><figcaption>図 1 H<sub>2</sub>O</figcaption></figure>\n\n' +
        '<figure><img src="n.assets/図 1.png"><figcaption></figcaption></figure>\n\n' +
        "[data](app/download.php?f=cd%2Fy.csv&name=q.png&storage=1) [Pd](items/12)\n",
    );
    const c = compile(md, "");
    expect(c.slots.map((s) => s.relPath)).toEqual(["n.assets/図 1.png"]);
    expect(c.refs).toEqual(["items/12"]);
    expect(c.template).toContain('href="database.php?mode=view&amp;id=12"');
    expect(entryRef("https://elsewhere.org/experiments.php?id=3")).toBeNull();
  });

  test("every body measured on eLabFTW 6.0.9 survives the round trip", () => {
    for (const { stored } of fixtures) {
      const norm = (h: string) =>
        h
          .trim()
          .replace(/ alt="[^"]*"/g, "")
          .replace(/(style="text-align:\w+);"/g, '$1"')
          .replace(/<td style="[^"]*"/g, "<td") // GFM aligns the whole column
          .replace(/>\s+/g, ">")
          .replace(/\s+</g, "<")
          .replace(/<a>j<\/a>/, "j"); // the sanitizer's dead link
      expect(norm(again(stored).replaceAll("&quot;", '"'))).toBe(norm(stored));
    }
  });

  test("a run of underscores stays one", () => {
    expect(again("<p>a____</p>")).toBe("<p>a____</p>\n");
  });

  test("any plain text means the same after the round trip", () => {
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const char = fc.constantFrom(...Array.from("ab1. -+#>*_~`[]()<&;|\\!=「」は°/"));
    fc.assert(
      fc.property(fc.string({ unit: char, maxLength: 24 }), (s) => {
        const text = s.trim().replace(/ +/g, " ");
        fc.pre(text !== "");
        expect(again(`<p>${esc(text)}</p>`)).toBe(`<p>${esc(text)}</p>\n`);
      }),
      { numRuns: 3000 },
    );
  });
});

describe("frontmatter: entry binding, visibility, attachments", () => {
  const front = "---\nid: 12\nentity: items\ndate: 2026-12-27\nread: team\nwrite: owner\nattachments: [a b.zip]\n---\n";
  test("reads the typed keys and writes them back", () => {
    const { meta, error } = parseFrontmatter(front);
    expect(error).toBeNull();
    expect(meta).toEqual({
      id: 12,
      entity: "items",
      date: "2026-12-27",
      read: "team",
      write: "owner",
      attachments: ["a b.zip"],
    });
    expect(parseFrontmatter(setMeta("", meta)).meta).toEqual(meta);
  });
  test.each(["id: x", "id: 0", "entity: notes", "date: 2026/12/27", "read: everyone", "write: 30"])(
    "%s is an error, never ignored",
    (line) => expect(parseFrontmatter(`---\n${line}\n---\n`).error).toBeTruthy(),
  );
  test("attachments get slots after the body's, as literal file names", () => {
    const r = compile("[d](a.csv)\n", "exp", ["../raw/run#1.zip", "a.csv"]);
    expect(r.slots.map((s) => s.relPath)).toEqual(["exp/a.csv", "raw/run#1.zip"]);
    expect(r.template).not.toContain("elabox-slot:2");
  });
});
