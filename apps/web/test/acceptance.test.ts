/**
 * Lab Note Acceptance Test (rich editor side): opening and toggling never changes a byte, a 1-char
 * edit far away re-serializes only that paragraph, and a second rich save is identical.
 */
import { Editor, type JSONContent } from "@tiptap/core";
import { afterEach, describe, expect, test } from "vitest";
import { compile, splitFrontmatter } from "@elabox/notemd";
import { LAB_NOTE } from "@elabox/testkit/labnote";
import { load, remember, serialize } from "../src/editor/convert.ts";
import { extensions, renderSafeCaption } from "../src/editor/extensions.ts";

const editors: Editor[] = [];
/** Destroyed after its test: a timer of its view would outlive the document. */
function editorOf(content = "") {
  const editor = new Editor({ extensions: extensions(), content });
  editors.push(editor);
  return editor;
}
afterEach(() => editors.splice(0).forEach((e) => e.destroy()));

function open(text: string) {
  const { front, body } = splitFrontmatter(text);
  const editor = editorOf();
  const l = load(body, editor.schema);
  editor.commands.setContent(l.doc, { emitUpdate: false });
  remember(l, editor.state.doc);
  return { editor, current: () => front + serialize(l, editor.state.doc) };
}

const types = (d: JSONContent) => (d.content ?? []).map((n) => n.type);

describe("Lab Note Acceptance", () => {
  test("(1) open → serialize is byte-identical; Rich→Raw→Rich does not dirty", () => {
    const { editor, current } = open(LAB_NOTE);
    expect(types(editor.getJSON())).toEqual([
      "heading",
      "paragraph",
      "table",
      "codeBlock",
      "rawBlock",
      "paragraph",
      "figure",
      "paragraph",
    ]);
    expect(current()).toBe(LAB_NOTE);
    // Raw mode shows exactly the serialized text; returning to rich with unchanged text keeps it identical
    const raw = current();
    const again = open(raw);
    expect(again.current()).toBe(LAB_NOTE);
  });

  test("the traps are represented, not flattened", () => {
    const { editor } = open(LAB_NOTE);
    const json = JSON.stringify(editor.getJSON());
    expect(json).toContain('"type":"subscript"');
    expect(json).toContain('{"type":"mathInline","attrs":{"tex":"a*b*c","display":false}}');
    expect(json).toContain('"text":"O; budget $100 for "'); // `\$100` is literal text, not math
    expect(json).toContain('"marks":[{"type":"code"}],"text":"$PATH"');
    expect(json).toContain('{"type":"hardBreak"}'); // table cell <br>
    expect(json).toContain('"src":"assets/図 1 (試料).png"');
    expect(json).toContain("<details>\\n<summary>Raw log</summary>\\n\\nvoltage trace attached\\n\\n</details>");
  });

  test("(2) a 1-character edit in a distant paragraph preserves every other byte", () => {
    const { editor, current } = open(LAB_NOTE);
    let at = -1;
    editor.state.doc.descendants((n, pos) => {
      if (n.isText && n.text!.includes("87 %")) at = pos + n.text!.indexOf("87 %");
    });
    editor.commands.insertContentAt({ from: at + 1, to: at + 2 }, "8");
    expect(current()).toBe(LAB_NOTE.replace("87 %", "88 %"));
  });

  test("(2b) editing a block with traps re-serializes it to equivalent Markdown", () => {
    const { editor, current } = open(LAB_NOTE);
    let at = -1;
    editor.state.doc.descendants((n, pos) => {
      if (n.isText && n.text === " electrodes.") at = pos;
    });
    editor.commands.insertContentAt(at, " new");
    const text = current();
    expect(text).toBe(LAB_NOTE.replace("$a*b*c$ electrodes.", "$a*b*c$ new electrodes."));
  });

  test("(3) a second rich save of the saved text is identical", () => {
    const first = open(LAB_NOTE);
    first.editor.commands.insertContentAt(1, "X");
    const saved = first.current();
    expect(saved).not.toBe(LAB_NOTE);
    const second = open(saved);
    expect(second.current()).toBe(saved);
    expect(first.current()).toBe(saved);
  });

  test("typing a character and deleting it again restores the original bytes (a new but equal node)", () => {
    const { editor, current } = open("_abc_");
    const loaded = editor.state.doc.firstChild!;
    editor.commands.command(({ tr }) => !!tr.insertText("X", 2));
    expect(current()).not.toBe("_abc_");
    editor.commands.command(({ tr }) => !!tr.delete(2, 3));
    const restored = editor.state.doc.firstChild!;
    expect(restored).not.toBe(loaded);
    expect(restored.eq(loaded)).toBe(true);
    expect(current()).toBe("_abc_");
  });

  test("reference-link definitions in gaps survive editing an adjacent heading or paragraph", () => {
    const md =
      "[lead]: https://example.org/lead\n\n# Title\n\n[mid]: https://example.org/mid\n\nSee [lead] and [mid] and [tail].\n\n[tail]: https://example.org/tail\n";
    const { editor, current } = open(md);
    expect(current()).toBe(md);
    let headingPos = -1;
    editor.state.doc.descendants((n, pos) => {
      if (n.isText && n.text === "Title") headingPos = pos;
    });
    editor.commands.insertContentAt(headingPos, "New ");
    const out = current();
    expect(out).toContain("# New Title");
    expect(out).toContain("[lead]: https://example.org/lead");
    expect(out).toContain("[mid]: https://example.org/mid");
    expect(out).toContain("[tail]: https://example.org/tail");
  });

  test("figure captions preserve safe formatting (sub/sup/br) while stripping scripts and event attributes", () => {
    const el = document.createElement("figcaption");
    renderSafeCaption(
      el,
      '図 1 H<sub>2</sub>O<br><img src="x" onerror="window.__xss=1"><script>window.__xss=2</script><b onclick="evil()">ok</b>',
    );
    expect(el.innerHTML).toBe("図 1 H<sub>2</sub>O<br><b>ok</b>");
  });
});

describe("research: references in the editor", () => {
  const enc = "research:261224_acene/%E5%9B%B3%201%20%281%29%20%232%20100%25%3F";
  const path = "research:261224_acene/図 1 (1) #2 100%?";
  const NOTE = `![a *figure*](${enc}.svg)\n\nSee [data](${enc}.csv) here.\n\n<figure><img src="${enc}.png"><figcaption>c</figcaption></figure>\n\nEnd.\n`;

  test("an image alone in its paragraph is a figure; opening and editing elsewhere keeps every byte of it", () => {
    const { editor, current } = open(NOTE);
    expect(types(editor.getJSON())).toEqual(["figure", "paragraph", "figure", "paragraph"]);
    expect(current()).toBe(NOTE);
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, "!");
    expect(current()).toBe(NOTE.replace("End.", "End.!"));
  });

  test("a link keeps its address in its paragraph, when that is edited and when it is copied as HTML", () => {
    const { editor, current } = open(NOTE);
    const before = compile(NOTE, "").slots;
    let at = -1;
    editor.state.doc.descendants((n, pos) => {
      if (n.isText && n.text === "See ") at = pos;
    });
    editor.commands.insertContentAt(at, "Now ");
    expect(compile(current(), "").slots).toEqual(before);
    expect(before.map((s) => s.relPath)).toEqual([`${path}.svg`, `${path}.csv`, `${path}.png`]);
    const pasted = editorOf(editor.getHTML());
    expect(JSON.stringify(pasted.getJSON())).toContain(`"href":${JSON.stringify(`${enc}.csv`)}`);
  });

  test("a figure whose caption is written anew still names the same file", () => {
    const { editor, current } = open(NOTE);
    editor.view.dispatch(editor.state.tr.setNodeAttribute(0, "caption", "new"));
    expect(current()).toContain("<figcaption>new</figcaption>");
    expect(compile(current(), "").slots[0]!.relPath).toBe(`${path}.svg`);
  });
});

describe("re-serialization of edited blocks", () => {
  const strip = (d: JSONContent): unknown => JSON.parse(JSON.stringify(d, (k, v) => (k === "orig" ? undefined : v)));
  function forceAll(text: string) {
    const editor = editorOf();
    const l = load(text, editor.schema);
    editor.commands.setContent(l.doc, { emitUpdate: false });
    return { json: editor.getJSON(), md: serialize(l, editor.state.doc) }; // originals empty → every block re-serialized
  }
  const samples = [
    LAB_NOTE.replace(/^---[\s\S]*?---\n/, ""),
    'a_b _c_ *d* **e** ~~f~~ `g` [h](http://x.org/a b "t") 1. 2) # > - + = | & < $ \\ \\$5 a$b',
    "- one\n- two\n  - nested\n\n1. a\n2. b\n\n> quote\n> more\n\n***\n\nx  \ny\\\nz",
    "| a \\| b | `c|d` |\n| --- | :-: |\n| <sub>1</sub> | <sup>2</sup> |",
    "$$\n\\int_0^1 x\\,dx\n$$\n\n````md\n```\nnested\n```\n````",
  ];
  test.each(samples.map((s, i) => [i, s]))(
    "sample %i: one normalization, then a fixpoint with the same document",
    (_i, s) => {
      const a = forceAll(s);
      const b = forceAll(a.md);
      expect(b.md).toBe(a.md);
      expect(strip(b.json)).toEqual(strip(a.json));
    },
  );
});
