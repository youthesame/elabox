import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadKatex } from "../src/katex.ts";
import type { SaveResult } from "@elabox/protocol";
import { compile, resolveRef } from "@elabox/notemd";
import { activeCandidates, buildLibrary } from "../src/library.ts";
import { parseCsv, relRef } from "../src/files.ts";
import { INTER_FACE, MONO_FONT, PALETTE, previewDoc, renderMath, SRCDOC_CSP, UI_FONT } from "../src/preview.ts";
import { reviewFresh } from "../src/review.ts";
import { decodeText, forgetThumbs, refOfUrl, setTransport, thumbReady, thumbSrc, urlOfRef } from "../src/rpc.ts";
import { AUTOSAVE_MS, createSaveQueue, type Disk, type SaveState } from "../src/saveQueue.ts";
import { shortcut } from "../src/ui.tsx";

const SRC = join(import.meta.dirname, "../src");
const sources = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => /\.tsx?$/.test(f))
  .map((f) => [f, readFileSync(join(SRC, f), "utf8")] as const);

describe("workspace paths", () => {
  it("references a file relative to the note that embeds it, round-tripping #, ? and % filenames cleanly", () => {
    expect(relRef("2026", "2026/assets/fig 1.png")).toBe("assets/fig 1.png");
    expect(relRef("2026/run", "2026/shared/a.csv")).toBe("../shared/a.csv");
    expect(relRef("", "assets/a.png")).toBe("assets/a.png");
    expect(relRef("2026", "2026")).toBe("../2026");
    for (const f of ["2026/assets/scan#2.png", "2026/assets/scan?v=1.png", "2026/assets/scan%20raw.png"]) {
      const ref = relRef("2026", f);
      expect(resolveRef("2026", ref)).toBe(f);
    }
    expect(resolveRef("2026", "assets/fig.png?raw=1#top")).toBe("2026/assets/fig.png");
  });

  it("an asset URL and its reference are the same thing, whatever the file is called", () => {
    for (const ref of [
      { path: "research:261224_acene/図 1 (a+b)#2%20?&=.svg" },
      { entityType: "items" as const, id: 3, uploadId: 9 },
      { reviewId: "0a-1f", slotId: 2 },
    ])
      expect(refOfUrl(urlOfRef(ref))).toEqual(ref);
    expect(refOfUrl(`${urlOfRef({ path: "a.png" })}&max=5&at=2`)).toEqual({ path: "a.png" });
    for (const url of ["https://x.org/asset?path=a", "app/download.php?f=1", "#h", "/remote-upload/users/1/2"])
      expect(refOfUrl(url), url).toBeNull();
  });

  it("reads UTF-8 cut inside a character, and Shift_JIS as instruments write it", () => {
    const utf8 = new TextEncoder().encode("温度,収率");
    expect(decodeText(utf8)).toBe("温度,収率");
    expect(decodeText(utf8.subarray(0, 8), true)).toBe("温度,"); // the tail of 収 is still to come
    expect(decodeText(Uint8Array.of(0x89, 0xb7, 0x93, 0x78, 0x2c, 0x31))).toBe("温度,1");
  });

  it("reads quoted CSV cells for the read-only preview", () => {
    expect(parseCsv('a,"b,""c"""\r\n1,2\n')).toEqual([
      ["a", 'b,"c"'],
      ["1", "2"],
    ]);
    expect(parseCsv("a\n1\n2\n3", 2)).toHaveLength(2);
  });
});

describe("math in a text being read", () => {
  beforeAll(() => loadKatex());
  const read = (md: string) => renderMath(compile(md, "").template);

  it("draws inline and display TeX as MathML, without a script", () => {
    const html = read("rate $k_{\\mathrm{obs}}$ < 1\n\n$$\n\\begin{aligned} x &= 1 \\\\ y &< 2 \\end{aligned}\n$$\n");
    const doc = new DOMParser().parseFromString(html, "text/html");
    const [inline, display] = doc.querySelectorAll("math");
    expect(inline!.querySelector("annotation")!.textContent).toBe("k_{\\mathrm{obs}}");
    expect(inline!.hasAttribute("display")).toBe(false);
    expect(display!.getAttribute("display")).toBe("block");
    expect(display!.querySelector("annotation")!.textContent).toContain("x &= 1");
    expect(html).not.toMatch(/\$|<script|katex-html/);
  });

  it("leaves code, attributes and escaped dollars alone", () => {
    const html = read('`$x$` costs \\$5 or \\$6\n\n```\n$$y$$\n```\n\n<img src="a.png" alt="$z$">\n');
    expect(html).not.toContain("<math");
    expect(html).toContain("<code>$x$</code> costs $5 or $6");
    expect(html).toContain("$$y$$");
    expect(html).toContain('alt="$z$"');
  });

  it("reads what the web editor writes: entities, line breaks, and TeX that is wrong", () => {
    const html = renderMath("<p>$$a &lt; b<br />c$$ and $\\frac{$ and $5</p>");
    expect(html).toContain("a &lt; b\nc</annotation>");
    expect(html).toContain("katex-error");
    expect(html).toContain("and $5</p>");
    expect(renderMath("<p>costs $50 and $100 per bottle</p>")).toBe("<p>costs $50 and $100 per bottle</p>");
    const nested = new DOMParser().parseFromString(renderMath("<p>$$\\text{for $x$}$$</p>"), "text/html");
    expect(nested.querySelectorAll("math")).toHaveLength(1);
    expect(nested.querySelector("math")!.getAttribute("display")).toBe("block");
    expect(renderMath('<p title="$a$">a</p><!-- $b$ -->')).not.toContain("<math");
  });

  it("invalidates in-flight remote thumbnail fetches on forgetThumbs, and keeps same-day active rows stable across autosaves", async () => {
    let resolveFetch!: (v: unknown) => void;
    setTransport({
      call: (() =>
        new Promise((r) => {
          resolveFetch = r;
        })) as never,
      subscribe: () => () => {},
    });
    const ref = { path: "research:p/fig.png" };
    const pending = thumbSrc(ref);
    forgetThumbs();
    resolveFetch({ type: "image/png", base64: "AAAA", size: 3, version: "1" });
    await expect(pending).rejects.toThrow(/invalidated/);
    expect(thumbReady(ref)).toBe(false);
    setTransport(null);

    const mk = (i: number, mtime: number) => ({
      path: `d${i}.md`,
      title: `D${i}`,
      status: "unpublished" as const,
      entityType: "experiments" as const,
      entityId: null,
      modifiedAt: new Date(mtime).toISOString(),
      meta: { date: "2026-12-28" },
      folders: [],
      refs: [],
    });
    const baseTime = Date.parse("2026-12-28T03:00:00Z");
    const orderOf = (items: ReturnType<typeof buildLibrary>) =>
      activeCandidates(items, new Date("2026-12-28T12:00:00Z"))
        .slice(0, 5)
        .toSorted((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title))
        .map((x) => x.title);
    const before = orderOf(
      buildLibrary(
        Array.from({ length: 6 }, (_, i) => mk(i, baseTime + i * 1000)),
        [],
        1,
      ),
    );
    const after = orderOf(
      buildLibrary(
        Array.from({ length: 6 }, (_, i) => mk(i, i === 5 ? baseTime + 99_000 : baseTime + i * 1000)),
        [],
        1,
      ),
    );
    expect(after).toEqual(before);
  });
});

describe("Electron-ready shell", () => {
  it("never calls a native browser dialog", () => {
    const hits = sources
      .filter(([, text]) => /(^|[^\w.`])(window\.)?(prompt|confirm|alert)\(/m.test(text))
      .map(([f]) => f);
    expect(hits).toEqual([]);
  });

  it("previews remote HTML behind the strict srcdoc CSP in a script-less sandbox", () => {
    expect(SRCDOC_CSP).toBe(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: blob:; font-src 'self'; style-src 'unsafe-inline'">`,
    );
    expect(previewDoc("<p>x</p>", "dark").startsWith(`<!doctype html>${SRCDOC_CSP}`)).toBe(true);
    const frames = sources.flatMap(([, text]) => text.match(/<iframe[^>]*>/g) ?? []);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toContain('sandbox="allow-same-origin"');
  });
});

/** A note on a fake disk behind the save queue: `live` is what the editor shows, `disk` what the file holds. */
function note(text = "v0") {
  const n = {
    live: text,
    disk: { text, sha256: "sha:" + text } as Disk,
    writes: [] as { text: string; openSha256: string }[],
    states: [] as SaveState[],
    /** Hold `notes.save` answers back until released (an RPC in flight). */
    gate: null as Promise<void> | null,
    fail: null as string | null,
    release: () => {},
    hold() {
      n.gate = new Promise<void>((r) => {
        n.release = r;
      });
    },
    /** Another program rewrites the file. */
    external(t: string) {
      n.disk = { text: t, sha256: "sha:" + t };
    },
  };
  const q = createSaveQueue({
    live: () => n.live,
    write: async (t, openSha256): Promise<SaveResult> => {
      n.writes.push({ text: t, openSha256 });
      await n.gate;
      if (n.fail) throw new Error(n.fail);
      if (openSha256 !== n.disk.sha256)
        return { ok: false, conflict: { diskText: n.disk.text, diskSha256: n.disk.sha256 } };
      n.disk = { text: t, sha256: "sha:" + t };
      return { ok: true, sha256: n.disk.sha256 };
    },
    read: async () => n.disk,
    load: (t) => {
      n.live = t;
    },
    onChange: (st) => n.states.push(st),
  });
  q.adopt(n.disk);
  const type = (t: string) => {
    n.live = t;
    q.touch();
  };
  return { n, q, type };
}

describe("a save whose answer was lost with the connection", () => {
  const lose = async (reached: boolean) => {
    const { n, q, type } = note();
    type("mine");
    n.fail = "切断";
    await q.flush();
    expect(n.states.at(-1)!.status).toBe("error");
    if (reached) n.external("mine");
    n.fail = null;
    return { n, q, type };
  };

  it("is not a conflict with itself when it did reach the disk, and later edits follow it", async () => {
    const { n, q, type } = await lose(true);
    type("mine, longer");
    await q.resume();
    expect(n.disk.text).toBe("mine, longer");
    expect(n.states.at(-1)).toMatchObject({ status: "saved", conflict: null, dirty: false });
  });

  it("retried without looking first, it recognizes its own text in the refusal", async () => {
    const { n, q, type } = await lose(true);
    type("mine, longer");
    expect(await q.flush()).toBe(true);
    expect(n.disk.text).toBe("mine, longer");
  });

  it("is written again when it did not arrive, and still stops at somebody else's edit", async () => {
    const a = await lose(false);
    await a.q.resume();
    expect(a.n.disk.text).toBe("mine");
    const b = await lose(false);
    b.n.external("theirs");
    await b.q.resume();
    expect(b.n.states.at(-1)).toMatchObject({ status: "conflict", conflict: { text: "theirs" } });
    expect(b.n.disk.text).toBe("theirs");
  });
});

describe("unified save queue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never writes a clean note: open, ⌘S, a no-op edit and waiting all cost zero disk writes", async () => {
    const { n, q, type } = note();
    expect(await q.flush()).toBe(true);
    type("v0"); // e.g. Rich → Raw → Rich without a change
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 5);
    expect(await q.flush()).toBe(true);
    expect(n.writes).toEqual([]);
    expect(q.state()).toMatchObject({ dirty: false, status: "saved" });
  });

  it("auto-saves 600 ms after the last edit, and reports the edit as dirty at once", async () => {
    const { n, q, type } = note();
    type("v1");
    expect(q.state()).toMatchObject({ dirty: true, status: "saving" }); // before any timer ran
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS - 1);
    type("v2"); // typing on restarts the countdown
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS - 1);
    expect(n.writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(n.writes).toEqual([{ text: "v2", openSha256: "sha:v0" }]);
    expect(q.state()).toMatchObject({ sha256: "sha:v2", dirty: false, status: "saved" });
  });

  it("keeps one save in flight; flush resolves true only when the latest text is on disk, chaining off the returned sha256", async () => {
    const { n, q, type } = note();
    type("v1");
    n.hold();
    let done: boolean | null = null;
    void q.flush().then((ok) => {
      done = ok;
    });
    await vi.advanceTimersByTimeAsync(0);
    type("v2"); // typed while notes.save("v1") is in flight
    void q.flush();
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 2);
    expect(n.writes).toHaveLength(1); // nothing overlaps the write in flight
    expect(done).toBeNull();
    n.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    expect(n.writes).toEqual([
      { text: "v1", openSha256: "sha:v0" },
      { text: "v2", openSha256: "sha:v1" },
    ]);
    expect(n.disk.text).toBe("v2");
    expect(q.state().dirty).toBe(false);
  });

  it("pauses auto-save during an IME composition and resumes with the committed text", async () => {
    const { n, q, type } = note();
    q.compose(true);
    type("v0か");
    type("v0漢");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 3);
    expect(n.writes).toEqual([]);
    n.live = "v0漢字";
    q.compose(false);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS);
    expect(n.writes.map((w) => w.text)).toEqual(["v0漢字"]);
  });

  it("stops draining queued edits once paused while a save is in flight, then saves them on unpause", async () => {
    const { n, q, type } = note();
    type("v1");
    n.hold();
    const fl = q.flush();
    await vi.advanceTimersByTimeAsync(0);
    type("v2");
    q.pause(true);
    n.release();
    expect(await fl).toBe(false);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 2);
    expect(n.writes.map((w) => w.text)).toEqual(["v1"]);
    expect(q.state()).toMatchObject({ sha256: "sha:v1", dirty: true, status: "saved", error: null });
    q.pause(false);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS);
    expect(n.writes.map((w) => w.text)).toEqual(["v1", "v2"]);
    expect(q.state()).toMatchObject({ sha256: "sha:v2", dirty: false, status: "saved", error: null });
  });

  it("a CAS conflict stops auto-save; “keep mine” overwrites exactly the disk version shown, “discard mine” loads it", async () => {
    const a = note();
    a.n.external("theirs");
    a.type("mine");
    expect(await a.q.flush()).toBe(false);
    expect(a.q.state()).toMatchObject({ status: "conflict", conflict: { text: "theirs", sha256: "sha:theirs" } });
    a.type("mine!");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 3);
    expect(await a.q.flush()).toBe(false); // blocked until the user decides
    expect(a.n.writes).toHaveLength(1);
    expect(await a.q.overwrite()).toBe(true);
    expect(a.n.writes[1]).toEqual({ text: "mine!", openSha256: "sha:theirs" });
    expect(a.n.disk.text).toBe("mine!");

    const b = note();
    b.n.external("theirs");
    b.type("mine");
    await b.q.flush();
    b.q.discard();
    expect(b.n.live).toBe("theirs");
    expect(b.q.state()).toMatchObject({ sha256: "sha:theirs", dirty: false, status: "saved", conflict: null });
    expect(b.n.disk.text).toBe("theirs");
  });

  it("a failed save reports an error, resolves false, and the next flush retries", async () => {
    const { n, q, type } = note();
    n.fail = "disk full";
    type("v1");
    expect(await q.flush()).toBe(false);
    expect(q.state()).toMatchObject({ status: "error", error: "disk full", dirty: true });
    n.fail = null;
    expect(await q.flush()).toBe(true);
    expect(q.state()).toMatchObject({ status: "saved", error: null });
  });

  it("a change event: ignores the echo of its own save, reloads a clean editor, stops a dirty one, never interrupts a composition", async () => {
    const { n, q, type } = note();
    type("v1");
    n.hold();
    void q.flush();
    await vi.advanceTimersByTimeAsync(0);
    const echo = q.disk(); // the server announces our own write before the save call returns
    n.release();
    await echo;
    expect(q.state()).toMatchObject({ sha256: "sha:v1", status: "saved", conflict: null });
    expect(n.live).toBe("v1");

    n.external("cli edit");
    await q.disk();
    expect(n.live).toBe("cli edit"); // clean → silent reload
    expect(q.state()).toMatchObject({ sha256: "sha:cli edit", dirty: false });

    q.compose(true);
    n.live = "cli edit + かな";
    n.external("cli edit 2");
    await q.disk();
    expect(q.state().conflict).toBeNull(); // deferred while composing
    q.compose(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(q.state()).toMatchObject({ status: "conflict", conflict: { text: "cli edit 2" } });
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 3);
    expect(n.writes).toHaveLength(1); // only the very first save; the conflict wrote nothing
    expect(n.disk.text).toBe("cli edit 2");
  });
});

describe("Publish Review freshness", () => {
  const review = { path: "exp/a.md", sourceSha256: "s1" };
  it("holds only for the reviewed bytes of the open note with nothing unsaved", () => {
    expect(reviewFresh(review, "exp/a.md", { dirty: false, sha256: "s1" })).toBe(true);
    expect(reviewFresh(review, "exp/a.md", { dirty: true, sha256: "s1" })).toBe(false); // first keystroke, before auto-save
    expect(reviewFresh(review, "exp/a.md", { dirty: false, sha256: "s2" })).toBe(false); // saved or reloaded since
    expect(reviewFresh(review, "exp/b.md", { dirty: false, sha256: "s1" })).toBe(false); // another note
    expect(reviewFresh(review, "exp/a.md", null)).toBe(false);
  });
});

describe("shortcut labels", () => {
  it("say ⌘ on Apple platforms and Ctrl+ on Windows / Linux", () => {
    expect(["K", "P", "/", "Enter", "Shift+\\"].map((k) => shortcut(k, true))).toEqual([
      "⌘K",
      "⌘P",
      "⌘/",
      "⌘↵",
      "⌘⇧\\",
    ]);
    expect(["K", "P", "/", "Enter", "Shift+\\"].map((k) => shortcut(k, false))).toEqual([
      "Ctrl+K",
      "Ctrl+P",
      "Ctrl+/",
      "Ctrl+Enter",
      "Ctrl+Shift+\\",
    ]);
  });

  it("never hard-codes ⌘ in a label, and every ⌘/Ctrl key handler accepts both", () => {
    for (const [f, text] of sources) {
      const code = text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
      expect(code.replace(/apple \? `⌘|⌘\/Ctrl/g, ""), f).not.toContain("⌘");
      for (const m of code.matchAll(/\b(\w+)\.metaKey\b/g)) expect(code, f).toContain(`${m[1]}.ctrlKey`);
    }
  });
});

describe("palette", () => {
  const css = readFileSync(join(SRC, "styles.css"), "utf8");
  const norm = (v: string) => v.trim().replace(/#[0-9a-fA-F]{3,8}\b/g, (h) => h.toUpperCase());
  const styleEl = document.createElement("style");
  styleEl.textContent = css;
  document.head.append(styleEl);
  const styleRules = [...(styleEl.sheet?.cssRules ?? [])].filter((r): r is CSSStyleRule => r instanceof CSSStyleRule);
  styleEl.remove();

  const tokens = (sel: string) => {
    const rule = styleRules.find((r) => r.selectorText === sel);
    expect(rule, `missing ${sel} rule`).toBeDefined();
    return Object.fromEntries([...rule!.cssText.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, norm(m[2]!)]));
  };
  const light = tokens(":root");
  const dark = tokens(':root[data-theme="dark"]');

  it("uses neutral charcoal / paper surfaces, blue for the primary action and no brand color", () => {
    expect(dark).toMatchObject({
      side: "#191919",
      bg: "#1E1E1E",
      raised: "#2B2B2B",
      line: "#2E2E2E",
      fg: "#E8E8E8",
      muted: "#A3A3A3",
      accent: "#0C58AB",
      "on-accent": "#FFFFFF",
      "accent-bg": "#16283D",
      link: "#4C9EF0",
    });
    expect(light).toMatchObject({
      side: "#F2F2F2",
      bg: "#FFFFFF",
      raised: "#FFFFFF",
      line: "#E2E2E2",
      fg: "#222222",
      muted: "#5C5C5C",
      accent: "#0C58AB",
      "on-accent": "#FFFFFF",
      "accent-bg": "#E7F0FA",
      link: "#0C58AB",
    });
    expect(Object.keys({ ...light, ...dark }).filter((k) => k.startsWith("chrome") || k.startsWith("brand"))).toEqual(
      [],
    ); // top bars sit on their pane's own surface; no app brand color
  });

  it("marks selection with a quiet rounded fill, never a colored bar on the left", () => {
    const selRule = styleRules.find((r) => r.selectorText === ".row.sel");
    expect(selRule?.style.background || selRule?.cssText).toContain("var(--active)");
    for (const r of styleRules.filter((r) => /\.(row|row-item|pill|chip|mi|fr)\b/.test(r.selectorText))) {
      expect(r.cssText, r.selectorText).not.toMatch(/border-left|inset \d+px 0 0|text-transform/);
    }
    expect(css).not.toMatch(/inset [1-9]px 0 0/);
  });

  it("bundles official Inter 4.1 (cv05 + cv08 in the face, zero unslashed) for the UI and Figtree for the wordmark only", () => {
    const flat = (v: string) => v.replace(/\s+/g, " ").trim();
    expect(flat(light.ui!)).toBe(UI_FONT);
    expect(flat(light.mono!)).toBe(MONO_FONT);
    expect(UI_FONT).toMatch(/^"Elabox Inter", "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Noto Sans JP"/);
    const faces = Object.fromEntries(
      [...css.matchAll(/@font-face\s*{([^}]*)}/g)].map((m) => [
        /font-family:\s*"([^"]+)"/.exec(m[1]!)![1]!,
        flat(m[1]!),
      ]),
    );
    expect(Object.keys(faces)).toEqual(["Elabox Inter", "Elabox Figtree"]);
    expect(faces["Elabox Inter"]).toContain('src: url("./fonts/InterVariable.woff2") format("woff2");');
    expect(faces["Elabox Inter"]).toContain('font-feature-settings: "cv05" 1, "cv08" 1;');
    expect(faces["Elabox Figtree"]).toContain('src: url("./fonts/FigtreeVariable.woff2") format("woff2");');
    expect(faces["Elabox Figtree"]).not.toContain("font-feature-settings");
    expect(css).not.toMatch(/"zero"|font-feature-settings:[^;]*;[\s\S]*font-feature-settings/); // one place only
    expect(styleRules.filter((r) => r.cssText.includes("Elabox Figtree")).map((r) => r.selectorText)).toEqual([
      ".app-title",
    ]);
    for (const font of ["Inter", "Figtree"]) {
      expect(
        readFileSync(join(SRC, "fonts", `${font}Variable.woff2`))
          .subarray(0, 4)
          .toString(),
        font,
      ).toBe("wOF2");
      // `public/` is copied verbatim into `dist/`, so the SIL OFL notice ships next to the redistributed font
      expect(readFileSync(join(SRC, "../public/fonts", `OFL-${font}.txt`), "utf8"), font).toMatch(
        /SIL OPEN FONT LICENSE/,
      );
    }
    // the sandboxed previews (same-origin frames) load the same face under `font-src 'self'`
    expect(INTER_FACE).toMatch(/^@font-face{font-family:"Elabox Inter";src:url\(".+InterVariable\.woff2"\)/);
    expect(INTER_FACE).toContain('font-feature-settings:"cv05" 1,"cv08" 1}');
    for (const t of ["light", "dark"] as const) {
      const doc = previewDoc("<p>AlI<sub>3</sub></p>", t);
      expect(doc).toContain(INTER_FACE);
      expect(doc).toContain(`--ui:${UI_FONT};--mono:${MONO_FONT}}`);
      expect(doc).toContain(readFileSync(join(SRC, "prose.css"), "utf8"));
    }
    // served as font/woff2 by the local server and the relay; preloaded and immutable-cached; no global `lang`
    const server = join(SRC, "../../server/src");
    expect(readFileSync(join(server, "http.ts"), "utf8")).toMatch(/"\.woff2": "font\/woff2"/);
    const html = readFileSync(join(SRC, "../index.html"), "utf8");
    expect(html).toMatch(/<html>/);
    expect(html).toContain('<link rel="preload" href="./src/fonts/InterVariable.woff2" as="font" type="font/woff2"');
    expect(html).toContain('<link rel="preload" href="./src/fonts/FigtreeVariable.woff2" as="font" type="font/woff2"');
    expect(faces["Elabox Inter"]).toContain("font-display: block;");
    expect(INTER_FACE).toContain("font-display:block;");
  });

  it("themes the sandboxed previews with the same tokens", () => {
    for (const [t, theme] of [
      [dark, PALETTE.dark],
      [light, PALETTE.light],
    ] as const) {
      for (const [k, v] of Object.entries(theme)) expect(norm(v), k).toBe(t[k]);
    }
  });
});
