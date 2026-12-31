import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { docxOf, pptxOf } from "../../server/test/helpers.ts";
import { drive, fake, launch, workspace } from "./harness.ts";

/** `text` in a font every PDF reader has to know by itself, in an encoding it has to look up. */
function pdfOf(text: string) {
  const hex = Buffer.from(text, "utf16le").swap16().toString("hex");
  const draw = `BT /F 24 Tf 40 120 Td <${hex}> Tj ET`;
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F 5 0 R>>>>>>",
    `<</Length ${draw.length}>>stream\n${draw}\nendstream`,
    "<</Type/Font/Subtype/Type0/BaseFont/HeiseiMin-W3/Encoding/UniJIS-UCS2-H/DescendantFonts[6 0 R]>>",
    "<</Type/Font/Subtype/CIDFontType0/BaseFont/HeiseiMin-W3/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 2>>/FontDescriptor 7 0 R>>",
    "<</Type/FontDescriptor/FontName/HeiseiMin-W3/Flags 4/FontBBox[0 -200 1000 900]/ItalicAngle 0/Ascent 800/Descent -200/CapHeight 700/StemV 80>>",
  ];
  let out = "%PDF-1.4\n";
  const at = objects.map((o, i) => {
    const start = out.length;
    out += `${i + 1} 0 obj${o}endobj\n`;
    return start;
  });
  const xref = `xref\n0 8\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${out}${xref}trailer<</Size 8/Root 1 0 R>>startxref\n${out.length}\n%%EOF`;
}

/** Naphthalene, P 21/a: two molecules in herringbone, and bonds across the faces of the cell. */
const HERRINGBONE = `data_beta
_chemical_formula_sum 'C10 H8'
_cell_length_a 8.24
_cell_length_b 6.00
_cell_length_c 8.66
_cell_angle_alpha 90
_cell_angle_beta 122.9
_cell_angle_gamma 90
loop_
_symmetry_equiv_pos_as_xyz
x,y,z
-x,-y,-z
1/2+x,1/2-y,z
1/2-x,1/2+y,-z
loop_
_atom_site_label
_atom_site_fract_x
_atom_site_fract_y
_atom_site_fract_z
C1 .0856 .0186 .3251
C2 .1148 .1588 .2200
C3 .0472 .1025 .0351
C4 .0749 .2471 -.0784
C5 .0116 .1869 -.2541
H1 .1394 .0702 .4644
H2 .1905 .3126 .2824
H4 .1458 .4066 -.0300
H5 .0379 .2997 -.3354
`;

test("the page draws a structure with WebGL, a PDF with its worker and Japanese encoding, and slides and Word pages drawn by the host, all from elabox://app", async () => {
  const elab = await fake();
  // acetylene, stretched step by step
  const frame = (_: unknown, i: number) =>
    `4\nstep ${i}\nC -.6 0 0\nC .6 0 0\nH ${-1.56 - i / 100} 0 0\nH ${1.56 + i / 100} 0 0\n`;
  const grid = Array.from({ length: 21 ** 3 }, (_, i) => {
    const [x, y, z] = [Math.floor(i / 441) - 10, (Math.floor(i / 21) % 21) - 10, (i % 21) - 10].map((n) => n * 0.4);
    return (x! * Math.exp(-Math.hypot(x!, y!, z!)) * 0.5).toExponential(4);
  });
  const ws = workspace({
    "n.md":
      "---\ntitle: N\nattachments: [w.xyz, POSCAR, p.cube, beta_herringbone.cif, a.pdf, t.pptx, d.docx]\n---\n\nx\n",
    "w.xyz": Array.from({ length: 12 }, frame).join(""),
    POSCAR: "C\n1\n5 0 0\n0 5 0\n0 0 5\nC\n1\nDirect\n.5 .5 .5\n",
    "p.cube": `p\n\n1 -4 -4 -4\n21 .4 0 0\n21 0 .4 0\n21 0 0 .4\n6 6 0 0 0\n${grid.join(" ")}\n`,
    "beta_herringbone.cif": HERRINGBONE,
    "a.pdf": pdfOf("日本語の表"),
    "t.pptx": pptxOf(),
    "d.docx": docxOf(),
  });
  const app = launch(ws, elab.url, ["--remote-debugging-port=0"]);
  await app.smoke;
  const { ask, run, open, soon } = await drive(app);

  await run(
    `localStorage.setItem("elabox.locale", '"ja"'), localStorage.setItem("elabox.note", '"n.md"'), location.reload()`,
  );
  await open("w.xyz");
  const step = `document.querySelector(".frames")?.innerText.trim()`;
  await soon(step, "12 / 12");
  interface Seen {
    width: number;
    height: number;
    transparent: number;
    sides: number;
    corner: number[];
    ratio: number;
    free: number;
    strong: { red: number; green: number; blue: number; yellow: number };
    lost: boolean | null;
    viewZ: number | null;
  }
  /** What is drawn on the white: how much longer than high it is, how near it comes to an edge, how much of its height its left and right borders have, and which colours are strong in it. */
  const seen = (of = `document.querySelector(".mol-view canvas")`): Promise<Seen> =>
    run(`(() => {
      const i = ${of};
      if (!i || !i.width || !i.height) return { width: i?.width ?? 0, height: i?.height ?? 0, transparent: 0, sides: 0, corner: [0, 0, 0, 0], ratio: 0, free: 0, strong: { red: 0, green: 0, blue: 0, yellow: 0 }, lost: null, viewZ: null };
      const o = new OffscreenCanvas(i.width, i.height).getContext("2d", { willReadFrequently: true });
      o.drawImage(i, 0, 0);
      const { data } = o.getImageData(0, 0, i.width, i.height);
      const [xs, ys] = [new Set(), new Set()];
      const strong = { red: 0, green: 0, blue: 0, yellow: 0 };
      let transparent = 0;
      for (let n = 0; n < data.length; n += 4) {
        const [r, g, b, a] = data.subarray(n, n + 4);
        if (a === 0) transparent++;
        if (Math.min(r, g, b) > 235) continue;
        xs.add((n / 4) % i.width), ys.add(Math.floor(n / 4 / i.width));
        if (r > g + 60 && r > b + 60) strong.red++;
        if (g > r + 60 && g > b + 30) strong.green++;
        if (b > r + 60 && b > g + 30) strong.blue++;
        if (r > b + 90 && g > b + 90) strong.yellow++;
      }
      const free = Math.min(...[[xs, i.width], [ys, i.height]].map(([at, n]) => Math.min(Math.min(...at), n - 1 - Math.max(...at)) / n));
      const [left, right] = [Math.min(...xs), Math.max(...xs)];
      const border = (from) => {
        let n = 0;
        for (const y of ys) n += [0, 1, 2, 3].some((k) => Math.min(...data.subarray((y * i.width + from + k) * 4, (y * i.width + from + k) * 4 + 3)) <= 235);
        return n / ys.size;
      };
      const sides = Math.min(border(left), border(right - 3));
      const gl = i._3dmol_viewer?.getRenderer?.()?.getContext?.();
      const viewZ = i._3dmol_viewer?.getView?.()?.[3] ?? null;
      return { width: i.width, height: i.height, transparent, sides, corner: [...data.subarray(0, 4)], ratio: xs.size / ys.size, free, strong, lost: gl?.isContextLost?.() ?? null, viewZ };
    })()`);
  const diag = (label: string, s: Seen) =>
    `${label} ${JSON.stringify({ width: s.width, height: s.height, corner: s.corner, transparent: s.transparent, lost: s.lost, viewZ: s.viewZ, free: s.free, strong: s.strong })}`;
  const waitSeen = (label: string, check: (s: Seen, d: string) => void, of?: string) =>
    vi.waitFor(
      async () => {
        const s = await seen(of);
        const d = diag(label, s);
        expect(s.corner, d).toEqual([255, 255, 255, 255]);
        check(s, d);
        return s;
      },
      { timeout: 10_000 },
    );
  // two carbons and the bond between them, and no half of a bond where a hydrogen was
  const [ball, stick, bond] = [1.7 * 0.27, 0.16, 1.2];
  await open("H");
  await waitSeen("w.xyz -H", (s, d) => expect(s.ratio, d).toBeCloseTo((bond + 2 * ball) / (2 * ball), 1));
  await open("Stick");
  await waitSeen("w.xyz stick", (s, d) => {
    expect(s.ratio, d).toBeGreaterThan(bond / (2 * stick));
    expect(s.ratio, d).toBeLessThan((bond + 2 * stick) / (2 * stick) + 0.4);
  });
  await open("H");
  await waitSeen("w.xyz +H", (s, d) => expect(s.ratio, d).toBeGreaterThan(8));
  await open("再生");
  expect(await run(step)).not.toBe("12 / 12");
  await soon(step, "12 / 12");
  await soon(`!!document.querySelector('[aria-label="再生"]')`, true);

  await open("POSCAR");
  await soon(`document.querySelector('[aria-label="View along a"]') !== null`, true);
  await waitSeen("POSCAR c", (s, d) => expect(Math.min(s.strong.red, s.strong.green), d).toBeGreaterThan(100)); // c points at the eye
  await open("View along a");
  await waitSeen("POSCAR a", (s, d) => expect(Math.min(s.strong.green, s.strong.blue), d).toBeGreaterThan(100));
  await open("Cell");
  await waitSeen("POSCAR no cell", (s, d) => expect(s.strong, d).toEqual({ red: 0, green: 0, blue: 0, yellow: 0 }));

  await open("p.cube");
  await soon(`!!document.querySelector('[aria-label="Isosurface"]')`, true);
  await waitSeen("p.cube", (s, d) => expect(Math.min(s.strong.blue, s.strong.yellow), d).toBeGreaterThan(1000));
  // however wide or high the viewer is, nothing is cut off, and nothing is smaller than it has to be
  for (const [name, most] of [
    ["w.xyz", 0.3],
    ["beta_herringbone.cif", 0.2],
  ] as const) {
    await open(name);
    await soon(`document.querySelector(".pane.ref .bar b")?.textContent`, name);
    await soon(`!!document.querySelector(".mol-view canvas")`, true);
    for (const [w, h] of [
      [360, 120],
      [240, 240],
      [120, 360],
    ]) {
      await run(`(() => {
        const ref = document.querySelector(".pane.ref");
        const box = ref?.querySelector(".mol-view") ?? document.querySelector(".mol-view");
        const can = box?.querySelector("canvas");
        const v = can?._3dmol_viewer;
        const gl = v?.getRenderer?.()?.getContext?.();
        const btns = [...document.querySelectorAll("button")].filter((x) => [x.textContent.trim(), x.ariaLabel].includes("視点をリセット"));
        const refBtns = [...(ref?.querySelectorAll("button") ?? [])].filter((x) => [x.textContent.trim(), x.ariaLabel].includes("視点をリセット"));
        const trace = (window.__resetTrace = {
          counts: { allMol: document.querySelectorAll(".mol-view").length, refMol: ref?.querySelectorAll(".mol-view").length ?? 0, allBtns: btns.length, refBtns: refBtns.length },
          beforeStyle: box ? { cw: box.clientWidth, ch: box.clientHeight, ow: box.offsetWidth, oh: box.offsetHeight, disabled: refBtns[0]?.disabled ?? null, viewZ: v?.getView?.()?.[3] ?? null } : null,
          afterStyle: null,
          clicks: [],
          views: [],
          lostEvents: 0,
          origViewer: v,
          origGl: gl,
        });
        if (v) v.setViewChangeCallback?.((vw) => trace.views.push(+vw[3].toFixed(3)));
        gl?.canvas?.addEventListener?.("webglcontextlost", () => trace.lostEvents++);
        for (const b of btns) {
          b.addEventListener("click", () => {
            const curCan = document.querySelector(".pane.ref .mol-view canvas");
            const curBox = document.querySelector(".pane.ref .mol-view");
            trace.clicks.push({
              inRef: !!ref?.contains(b),
              disabled: b.disabled,
              cw: curBox?.clientWidth ?? null,
              ch: curBox?.clientHeight ?? null,
              sameViewer: curCan?._3dmol_viewer === trace.origViewer,
              viewZBefore: curCan?._3dmol_viewer?.getView?.()?.[3] ?? null,
            });
          }, { capture: true });
        }
        if (box) Object.assign(box.style, { width: "${w! + 2}px", height: "${h! + 2}px" });
        trace.afterStyle = box ? { cw: box.clientWidth, ch: box.clientHeight, ow: box.offsetWidth, oh: box.offsetHeight, disabled: refBtns[0]?.disabled ?? null, viewZ: v?.getView?.()?.[3] ?? null } : null;
      })()`);
      await open("視点をリセット");
      await vi.waitFor(
        async () => {
          const s = await seen();
          const t = await run(`(() => {
            const tr = window.__resetTrace;
            const curCan = document.querySelector(".pane.ref .mol-view canvas");
            const curV = curCan?._3dmol_viewer;
            const curGl = curV?.getRenderer?.()?.getContext?.();
            return tr ? { counts: tr.counts, beforeStyle: tr.beforeStyle, afterStyle: tr.afterStyle, clicks: tr.clicks, views: tr.views.slice(0, 12), viewCount: tr.views.length, lostEvents: tr.lostEvents, sameViewer: curV === tr.origViewer, sameGl: curGl === tr.origGl } : null;
          })()`);
          const d = `${diag(`${name} in ${w} × ${h}`, s)} trace=${JSON.stringify(t)}`;
          expect(s.corner, d).toEqual([255, 255, 255, 255]);
          expect(s.free, d).toBeGreaterThan(0.02);
          expect(s.free, d).toBeLessThan(most);
        },
        { timeout: 10_000 },
      );
      await run(`window.__resetTrace?.origViewer?.setViewChangeCallback?.(null)`);
    }
  }
  await open("p.cube");
  await soon(`!!document.querySelector('[aria-label="Isosurface"]')`, true);
  // the cards beside the text: small viewers of their own, all of each structure in its square
  await open("カード");
  const tiles = `[...document.querySelectorAll(".rcard-box .mol-thumb canvas")]`;
  await soon(`${tiles}.length`, 4);
  const names = ["w.xyz", "POSCAR", "p.cube", "beta_herringbone.cif"];
  /** Of the cells, both sides as well: a line thinner than a pixel is lost. */
  const whole = () =>
    vi.waitFor(
      async () => {
        for (const [n, name] of names.entries()) {
          const s = await seen(`${tiles}[${n}]`);
          const d = diag(name, s);
          expect(s.corner, d).toEqual([255, 255, 255, 255]);
          expect(s.free, d).toBeGreaterThan(0.02);
          expect(s.free, d).toBeLessThan(0.36);
          if (n % 2) expect(s.sides, d).toBeGreaterThan(0.5);
        }
      },
      { timeout: 10_000 },
    );
  await whole();
  const boxes = await run(
    `${tiles}.map((c) => { const [a, b] = [c, c.closest(".rcard-box")].map((e) => e.getBoundingClientRect()); return [Math.abs(b.width - b.height) < 1, Math.abs(a.left - b.left) < 1, Math.abs(a.top - b.top) < 1, Math.abs(a.width - b.width) < 1, Math.abs(a.height - b.height) < 1]; })`,
  );
  expect(boxes.flat().every(Boolean), JSON.stringify(boxes)).toBe(true);
  const chain = await waitSeen("tile w.xyz", (s, d) => expect(s.ratio, d).toBeGreaterThan(4), `${tiles}[0]`);
  await waitSeen(
    "tile POSCAR",
    (s, d) => expect(Math.min(s.strong.red, s.strong.green), d).toBeGreaterThan(20),
    `${tiles}[1]`,
  );
  await waitSeen(
    "tile p.cube",
    (s, d) => expect(Math.min(s.strong.blue, s.strong.yellow), d).toBeGreaterThan(1000),
    `${tiles}[2]`,
  );
  expect(await run(`document.querySelectorAll("canvas").length`)).toBe(5);
  await waitSeen("beside p.cube", (s, d) => expect(Math.min(s.strong.blue, s.strong.yellow), d).toBeGreaterThan(1000));
  // losing the shared WebGL context recovers both the main viewer and all structure cards without user action
  await run(
    `window.__preCrashGl = document.querySelector(".mol-view canvas")._3dmol_viewer.getRenderer().getContext()`,
  );
  await ask("Browser.crashGpuProcess", {});
  await vi.waitFor(async () => expect(await run(`window.__preCrashGl.isContextLost()`)).toBe(true), {
    timeout: 10_000,
  });
  await waitSeen("recovered p.cube", (s, d) =>
    expect(Math.min(s.strong.blue, s.strong.yellow), d).toBeGreaterThan(1000),
  );
  await whole();
  // it is turned where it is, by a mouse as real as Chromium's own; only a click opens it
  const mouse = async (moves: [x: number, y: number][]) => {
    const [x, y] = await run(
      `(() => { const r = ${tiles}[0].getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`,
    );
    const at = (type: string, [dx, dy]: [number, number], buttons: number) =>
      ask("Input.dispatchMouseEvent", { type, x: x + dx, y: y + dy, button: "left", buttons, clickCount: 1 });
    await at("mousePressed", [0, 0], 1);
    for (const m of moves) await at("mouseMoved", m, 1);
    await at("mouseReleased", moves.at(-1) ?? [0, 0], 0);
  };
  const shown = `document.querySelector(".pane.ref .bar b")?.textContent`;
  await run(`${tiles}[0].scrollIntoView({ block: "center" })`);
  await mouse([
    [15, 0],
    [30, 0],
  ]);
  await vi.waitFor(async () => expect((await seen(`${tiles}[0]`)).ratio).toBeLessThan(chain.ratio - 0.5), {
    timeout: 10_000,
  });
  expect(await run(shown)).toBe("p.cube");
  await mouse([]);
  await soon(shown, "w.xyz");
  // beside the text there are two tiles in a row
  await open("参照を閉じる");
  await soon(
    `(() => { const s = document.querySelector(".secs"), tops = [...s.querySelectorAll(".rcard")].map((c) => c.getBoundingClientRect().top); return [s.offsetWidth, tops.filter((t) => t === tops[0]).length]; })()`,
    [280, 2],
  );
  await whole();
  await open("p.cube");
  await soon(`!!document.querySelector('[aria-label="Isosurface"]')`, true);
  await open("一覧");
  await open("Off");
  await waitSeen("p.cube off", (s, d) => expect(s.strong, d).toMatchObject({ blue: 0, yellow: 0 }));

  /** A page put into the note is a file beside it, as large as a figure in print. */
  const inserted = async (label: string, name: string, size: number[]) => {
    await open(label);
    await vi.waitFor(
      () => {
        expect(readFileSync(join(ws, "n.md"), "utf8")).toContain(`<img src="assets/${name}">`);
        const png = readFileSync(join(ws, "assets", name));
        expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual(size);
      },
      { timeout: 20_000 },
    );
  };
  await open("a.pdf");
  await soon(`document.querySelector(".text-layer")?.textContent`, "日本語の表");
  await soon(
    `(() => { const c = document.querySelector(".pdf-page canvas"); return c.width > 0 && c.getContext("2d").getImageData(0, 0, c.width, c.height).data.some((v, n) => n % 4 !== 3 && v < 90); })()`,
    true,
  );
  await inserted("1 ページを図として挿入", "a-1.png", [2000, 1333]);
  for (const [name, size, label, png] of [
    ["t.pptx", [1600, 900], "スライド 1 を図として挿入", "t-1.png"],
    ["d.docx", [1632, 2112], "1 ページを図として挿入", "d-1.png"],
  ] as const) {
    await open(name);
    await soon(
      `(async () => { const i = document.querySelector(".pdf-page img"); if (!i) return null; await i.decode(); const o = new OffscreenCanvas(i.naturalWidth, i.naturalHeight).getContext("2d"); o.drawImage(i, 0, 0); return [i.naturalWidth, i.naturalHeight, o.getImageData(0, 0, i.naturalWidth, i.naturalHeight).data.some((v, n) => n % 4 !== 3 && v < 90)]; })()`,
      [...size, true],
    );
    await inserted(label, png, [...size]);
  }
  expect(await app.quit()).toBe(0);
});
