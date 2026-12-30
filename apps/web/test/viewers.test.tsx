import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import { StructureThumb, forgetStructures } from "../src/Molecule.tsx";
import { Disconnected, setTransport } from "../src/rpc.ts";
import { AUTOSAVE_MS } from "../src/saveQueue.ts";
import { AccessCtx } from "../src/ui.tsx";
import {
  $,
  PATH,
  TEXT,
  button,
  click,
  env,
  handlers,
  mol,
  pdf,
  reload,
  remoteRow,
  setupApp,
  sha,
  summary,
  text,
  view,
  wait,
  withHandlers,
} from "./harness.tsx";

setupApp();

describe("what is in a file", () => {
  const FILES = `attachments: [${"opt.xyz NaCl.cif mol.cif POSCAR XDATCAR npt.lammpstrj box.gro md.extxyz homo.cube weak.cube faint.cube empty.xyz paper.pdf t.xlsx talk.pptx doc.docx job.out".replaceAll(" ", ", ")}]`;
  const withFiles = TEXT.replace("title: A", `title: A\n${FILES}`);
  const HEAD = "S\n1\n6 0 0\n0 6 0\n0 0 6\nS H\n1 1\n";
  const step = (n: number) => `Direct configuration= ${n}\n0 0 0\n.${n} .5 .5\n`;
  const dump = (n: number) =>
    `ITEM: TIMESTEP\n${n}\nITEM: NUMBER OF ATOMS\n1\nITEM: BOX BOUNDS pp pp pp\n0 5\n0 5\n0 5\nITEM: ATOMS id type element x y z\n1 1 C ${n} 0 0\n`;
  const STRUCTURES: Record<string, string> = {
    "opt.xyz": Array.from({ length: 12 }, (_, i) => `3\nstep ${i + 1}\nC 0 0 0\nH 1 0 0\nH 0 1 ${i / 100}\n`).join(""),
    "NaCl.cif":
      "data_x\n_cell_length_a 5\n_cell_length_b 6\n_cell_length_c 7\nloop_\n_symmetry_equiv_pos_as_xyz\nx,y,z\n-x,-y,-z\nloop_\n_atom_site_label\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\nNa1 0 0 0\nCl1 .3 .3 .3\n",
    // a molecule across a face of its cell
    "mol.cif":
      "data_x\n_cell_length_a 8\n_cell_length_b 8\n_cell_length_c 8\nloop_\n_atom_site_label\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\nO1 .99 .5 .5\nH1 .1 .5 .5\n",
    POSCAR: `${HEAD}Direct\n0 0 0\n.5 .5 .5\n`,
    XDATCAR: HEAD + step(1) + step(2),
    "npt.lammpstrj": dump(1) + dump(2),
    "box.gro": "t\n    1\n    1SOL     OW    1   0.100   0.100   0.100\n   1.00000   1.00000   1.00000\n",
    "md.extxyz": '1\nLattice="4 0 0 0 4 0 0 0 4" Properties=species:S:1:pos:R:3\nSi 0 0 0\n',
    "homo.cube": "homo\n\n-1 0 0 0\n2 1 0 0\n1 0 1 0\n2 0 0 1\n8 8 0 0 1\n2 5 6\n.1 0 -.1 0 .01 0 .1 0\n",
    "weak.cube": "weak\n\n1 0 0 0\n2 1 0 0\n1 0 1 0\n2 0 0 1\n8 8 0 0 1\n.01 0 -.01 0\n",
    "faint.cube": "faint\n\n1 0 0 0\n2 1 0 0\n1 0 1 0\n2 0 0 1\n8 8 0 0 1\n.0004 0 -.0004 0\n",
    "empty.xyz": "0\n\n",
  };
  const calls = (name: string) => mol.calls.filter(([n]) => n === name);
  /** The atoms as they were drawn last. */
  const drawn = () => calls("addAtoms").at(-1)![1] as { elem: string; x: number; bonds: number[]; color: string }[];
  const elements = () =>
    drawn()
      .map((a) => a.elem)
      .join(" ");
  const cylinders = () => calls("addCylinder").map(([, l]) => l as { color: string; radius: number });
  const pressed = (label: string) => button(label)?.getAttribute("aria-pressed");
  const select = (label: string) => $<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  const pick = (label: string, value: string) =>
    act(async () => {
      select(label).value = value;
      select(label).dispatchEvent(new Event("change", { bubbles: true }));
    });
  const openFile = async (name: string) => {
    await click(button(name));
    await settled();
  };
  /** Every request that named a file, by method. */
  let asked: [string, Record<string, unknown>][] = [];
  const note = (method: string, f: (p: never) => unknown) => (p: never) => {
    asked.push([method, p]);
    return f(p);
  };
  beforeEach(() => {
    asked = [];
    mol.calls = [];
    Object.assign(pdf, { ranges: [], layers: 0, drawn: [], ended: 0 });
    env.assets["exp/paper.pdf"] = "paper.pdf".repeat(9);
    Object.assign(env.assets, Object.fromEntries(Object.entries(STRUCTURES).map(([f, text]) => [`exp/${f}`, text])));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  });
  afterEach(() => vi.restoreAllMocks());
  const show = async () => {
    env.disk = withFiles;
    await reload();
  };
  /** Dynamic imports settle outside the fake clock. */
  const settled = async () => {
    for (let i = 0; i < 8; i++) {
      await act(() => vi.dynamicImportSettled());
      await wait();
    }
  };
  const mount = async (access: "read" | "operate" | "host") => {
    await act(async () =>
      env.root.render(
        <AccessCtx value={access}>
          <App />
        </AccessCtx>,
      ),
    );
    await wait();
  };

  it("a trajectory shows its last frame, steps through the others and plays; closing it lets the viewer go", async () => {
    await show();
    expect(mol.calls).toEqual([]);
    await openFile("opt.xyz");
    expect(calls("addAtoms")).toHaveLength(1);
    expect(drawn().map((a) => a.bonds)).toEqual([[1, 2], [0], [0]]);
    const at = () => text(".frames span:last-child");
    expect(at()).toBe("12 / 12");
    expect(button("次のフレーム").disabled).toBe(true);
    await click(button("前のフレーム"));
    expect(at()).toBe("11 / 12");
    await click(button("再生"));
    await wait(80);
    expect(at()).toBe("12 / 12");
    // at its end it stops, and plays from the start again
    await click(button("再生"));
    expect(at()).toBe("1 / 12");
    await wait(80);
    await wait(80);
    expect(at()).toBe("3 / 12");
    await click(button("一時停止"));
    await wait(500);
    expect(at()).toBe("3 / 12");
    expect([button("Cell"), button("Pack"), button("View along a")]).toEqual([undefined, undefined, undefined]);
    await click(button("Text"));
    expect(text(".mol .source")).toContain("step 1");
    expect(calls("destroy")).toEqual([]);
    await click(button("参照を閉じる"));
    await wait(400);
    expect(calls("destroy")).toHaveLength(1);
  });

  it("as in Mercury: ball & stick, stick or spacefill, on white and without fog, hydrogens with or without", async () => {
    await show();
    await openFile("opt.xyz");
    expect(calls("setProjection")).toEqual([["setProjection", "orthographic"]]);
    expect(elements()).toBe("C H H");
    expect(drawn().map((a) => a.color)).toEqual(["#8F9297", "#E8ECF0", "#E8ECF0"]);
    expect(pressed("H")).toBe("true");
    expect(calls("setStyle").at(-1)![2]).toEqual({
      stick: { radius: 0.11, doubleBondScaling: 0.65, tripleBondScaling: 0.42 },
      sphere: { scale: 0.27 },
    });
    await click(button("H"));
    expect(elements()).toBe("C");
    expect(pressed("H")).toBe("false");
    await click(button("Spacefill"));
    expect(calls("setStyle").at(-1)!.slice(1)).toEqual([{}, { sphere: { scale: 1 } }]);
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "Stick")!);
    expect(
      calls("setStyle")
        .slice(-2)
        .map((c) => c.slice(1)),
    ).toMatchObject([
      [{}, { stick: { radius: 0.16 } }],
      [{ bonds: 0 }, { sphere: { scale: 0.27 } }],
    ]);
    await click(button("H"));
    expect(elements()).toBe("C H H");
  });

  it("Shift turns the picture in its plane, ⌘ or Ctrl moves it, and any other drag is the viewer's", async () => {
    await show();
    await openFile("opt.xyz");
    const canvas = $(".pane.ref .mol-view canvas")!;
    const seen = vi.fn();
    canvas.addEventListener("mousedown", seen);
    const drag = (keys: MouseEventInit) => {
      const at = (type: string, on: EventTarget, x: number, y: number, buttons: number) =>
        act(
          () =>
            void on.dispatchEvent(
              new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, buttons, ...keys }),
            ),
        );
      at("mousedown", canvas, 100, 100, 1);
      at("mousemove", window, 120, 90, 1);
      at("mouseup", window, 120, 90, 0);
      at("mousemove", window, 300, 300, 0);
    };
    drag({ shiftKey: true });
    expect(calls("rotate")).toEqual([["rotate", -9, "vz"]]);
    drag({ metaKey: true });
    drag({ ctrlKey: true });
    expect(calls("translateScene")).toEqual([
      ["translateScene", 20, -10],
      ["translateScene", 20, -10],
    ]);
    expect(seen).not.toHaveBeenCalled();
    drag({});
    expect(seen).toHaveBeenCalledOnce();
    expect(mol.calls.filter(([n]) => n === "rotate" || n === "translateScene")).toHaveLength(3);
  });

  it("the wheel scrolls the page until the viewer is clicked; over the window it zooms at once", async () => {
    await show();
    await click(button("opt.xyz"));
    await settled();
    const canvas = (sel: string) => {
      const c = $(`${sel} .mol-view canvas`)!;
      const seen = vi.fn();
      c.addEventListener("wheel", seen);
      const turn = () => {
        seen.mockClear();
        act(() => void c.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true })));
        return seen.mock.calls.length;
      };
      return { c, turn };
    };
    const { c, turn } = canvas(".pane.ref");
    expect(turn()).toBe(0);
    act(() => void c.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(turn()).toBe(1);
    act(() => void c.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
    expect(turn()).toBe(0);
    await click(button("大きく表示"));
    await settled();
    expect(canvas(".modal").turn()).toBe(1);
    await click(button("閉じる"));
  });

  it("a crystal is filled by its symmetry, framed in grey with coloured axes, seen along a, b or c and repeated", async () => {
    await show();
    await openFile("NaCl.cif");
    expect(elements()).toBe("Na Cl Cl");
    expect(button("Pack")).toBeUndefined(); // ions are no molecule
    expect(cylinders()).toHaveLength(12 + 3);
    expect(cylinders().slice(-3)).toMatchObject([
      { color: "#D1495B", radius: 0.055 },
      { color: "#2A9D67", radius: 0.055 },
      { color: "#3778BF", radius: 0.055 },
    ]);
    expect(cylinders()[0]).toMatchObject({ radius: 0.025, fromCap: 1, toCap: 1 });
    await click(button("Cell"));
    expect(calls("removeShape")).toHaveLength(15);
    expect(cylinders()).toHaveLength(15);
    await click(button("Cell"));

    const turn = () => (calls("setView").at(-1)![1] as number[]).slice(4).map((x) => Math.abs(+x.toFixed(3)));
    expect(turn()).toEqual([0, 0, 0, 1]);
    await click(button("View along a"));
    expect(turn()).toEqual([0.5, 0.5, 0.5, 0.5]);
    await click(button("View along b"));
    expect(turn()).toEqual([0, 0.707, 0.707, 0]);
    await click(button("視点をリセット"));
    expect(turn()).toEqual([0, 0, 0, 1]);
    await pick("Repeat a", "3");
    expect(drawn()).toHaveLength(9);
    await pick("Repeat c", "2");
    expect(drawn()).toHaveLength(18);
    expect($(".pane.ref .mol p")).toBeNull(); // nothing is written under the picture

    // written again, it is drawn again from where one looked
    const before = handlers["asset.get"]!;
    const again = (p: never) => ({ ...(before(p) as object), version: "v2" });
    await withHandlers({ "asset.get": again }, async () => {
      act(() => env.emit({ type: "file.changed", path: "exp/NaCl.cif" }));
      await wait(100);
      await settled();
    });
    expect(calls("destroy")).toHaveLength(1);
    expect(calls("setView").at(-1)).toEqual(["setView", [1, 2, 3, 4, 0, 0, 0, 1]]);
  });

  it("a molecular crystal shows its molecules whole, or the atoms as they lie in the cell", async () => {
    await show();
    await openFile("mol.cif");
    expect(pressed("Pack")).toBe("true");
    const apart = () => Math.abs(drawn()[0]!.x - drawn()[1]!.x);
    expect(apart()).toBeCloseTo(0.88);
    expect(drawn().map((a) => a.bonds)).toEqual([[1], [0]]);
    await click(button("Pack"));
    expect(apart()).toBeCloseTo(7.12);
    expect(drawn().map((a) => a.bonds)).toEqual([[], []]);
    await click(button("Pack"));
    expect(drawn().map((a) => a.bonds)).toEqual([[1], [0]]);
  });

  it("files of VASP, LAMMPS, GROMACS and ASE, by their names too; one without atoms says so", async () => {
    await show();
    for (const [name, seen, frames] of [
      ["POSCAR", "S H", ""],
      ["XDATCAR", "S H", "2 / 2"],
      ["npt.lammpstrj", "C", "2 / 2"],
      ["box.gro", "O", ""],
      ["md.extxyz", "Si", ""],
    ] as const) {
      await openFile(name);
      expect([elements(), $(".pane.ref .frames") ? text(".frames span:last-child") : ""], name).toEqual([seen, frames]);
      expect(pressed("Cell"), name).toBe("true");
    }
    await openFile("empty.xyz");
    expect(text(".pane.ref .error")).toContain("原子が見つかりません");
    expect(button("この向きを図として挿入").disabled).toBe(true);
  });

  it("a cube shows both signs of its orbital in blue and yellow, at a level and for an orbital one picks", async () => {
    await show();
    await openFile("homo.cube");
    expect(elements()).toBe("O");
    const surfaces = () => calls("addIsosurface").map(([, , how]) => how);
    const lobes = (level: number) => [
      expect.objectContaining({ isoval: level, color: "#0041FF", opacity: 0.85 }),
      expect.objectContaining({ isoval: -level, color: "#FFF500", opacity: 0.85 }),
    ];
    expect(surfaces()).toEqual(lobes(0.02));
    await click(button("±0.05"));
    expect(surfaces().slice(2)).toEqual(lobes(0.05));
    expect(calls("removeShape")).toHaveLength(2);
    await pick("Orbital", "1"); // nothing of it is beyond ±0.05
    expect(calls("removeShape")).toHaveLength(4);
    expect(surfaces()).toHaveLength(4);
    await pick("Orbital", "0");
    await click(button("Off"));
    expect([surfaces().length, calls("removeShape").length]).toEqual([6, 6]);
  });

  it("a cube that has nothing beyond ±0.02 starts at a level that shows it, until one picks another", async () => {
    await show();
    const levels = () => [...document.querySelectorAll('[aria-label="Isosurface"] button')].map((b) => b.textContent);
    const on = () => $('[aria-label="Isosurface"] [aria-checked="true"]')!.textContent;
    const isovals = () => calls("addIsosurface").map(([, , how]) => (how as { isoval: number }).isoval);
    await openFile("homo.cube");
    expect([levels(), on()]).toEqual([["Off", "±0.002", "±0.02", "±0.05"], "±0.02"]);
    await openFile("weak.cube");
    expect([levels(), on()]).toEqual([["Off", "±0.002", "±0.02", "±0.05"], "±0.002"]);
    expect(isovals().slice(-2)).toEqual([0.002, -0.002]);
    await openFile("faint.cube");
    expect([levels(), on()]).toEqual([["Off", "±0.00014", "±0.002", "±0.02", "±0.05"], "±0.00014"]);
    expect(isovals().slice(-2)).toEqual([0.00014, -0.00014]);
    const drawnBefore = isovals().length;
    await click(button("±0.02"));
    expect([levels(), on(), isovals().length]).toEqual([
      ["Off", "±0.00014", "±0.002", "±0.02", "±0.05"],
      "±0.02",
      drawnBefore,
    ]);
  });

  it("a file whose atoms lie on each other says so in the viewer, and its card shows its text; the page goes on", async () => {
    const at = (x: number, n: number, head = "") => `${n}\n${head}\n${`C ${x} 0 0\nC ${x + 1} 0 0\n`.repeat(n / 2)}`;
    env.assets["exp/crowd.xyz"] = at(0, 2) + at(0, 2000);
    env.assets["exp/cellcrowd.extxyz"] = at(2, 800, 'Lattice="10 0 0 0 10 0 0 0 10" Properties=species:S:1:pos:R:3');
    env.disk = TEXT.replace("title: A", "title: A\nattachments: [crowd.xyz, cellcrowd.extxyz]");
    const local = [
      { relPath: "exp/crowd.xyz", sha256: "crowd", size: 9 },
      { relPath: "exp/cellcrowd.extxyz", sha256: "cc", size: 9 },
    ];
    const over = {
      "attachments.list": () => ({ local, remote: [] }),
      "asset.peek": () => ({ name: "crowd.xyz", size: 9, kind: "molecule", here: true, facts: [], excerpt: "C 0 0 0" }),
    };
    await withHandlers(over, async () => {
      localStorage.setItem("elabox.railView", '"card"');
      await reload();
      await settled();
      expect(text(".rcard .gist")).toBe("C 0 0 0");
      expect($(".rcard:first-child .mol-thumb")).toBeNull();
      await openFile("crowd.xyz");
      expect(text(".pane.ref .error")).toBe("原子が密集しすぎているため、結合を判定できません。");
      expect($(".pane.ref .mol-view")!.hidden).toBe(true);
      await click(button("前のフレーム")); // this one can be seen
      expect($(".pane.ref .error")).toBeNull();
      expect([$(".pane.ref .mol-view")!.hidden, elements()]).toEqual([false, "C C"]);
      expect(calls("setView")).toHaveLength(1);

      // repeating past MAX_CONTACTS keeps Repeat controls mounted so the user can step back to ×1
      await openFile("cellcrowd.extxyz");
      expect($(".pane.ref .error")).toBeNull();
      await pick("Repeat a", "2");
      expect(text(".pane.ref .error")).toBe("原子が密集しすぎているため、結合を判定できません。");
      expect($<HTMLSelectElement>('select[aria-label="Repeat a"]')).not.toBeNull();
      await pick("Repeat a", "1");
      expect($(".pane.ref .error")).toBeNull();
      expect($(".pane.ref .mol-view")!.hidden).toBe(false);
    });
  });

  it("another orbital is brought into view whole, from where one looks; another level leaves the view alone", async () => {
    await show();
    // the second one reaches much further
    env.assets["exp/homo.cube"] =
      `two\n\n-1 0 0 0\n9 1 0 0\n1 0 1 0\n2 0 0 1\n8 8 0 0 1\n2 5 6\n.1 .1 -.1 -.1 ${"0 0 ".repeat(14)}0 .1 0 -.1\n`;
    await openFile("homo.cube");
    const views = () => calls("setView").map(([, v]) => v as number[]);
    const before = views();
    await click(button("±0.05"));
    expect(views()).toHaveLength(before.length);
    await pick("Orbital", "1");
    expect(views()).toHaveLength(before.length + 1);
    const [first, second] = [before.at(-1)!, views().at(-1)!];
    expect(second[3]).toBeLessThan(first[3]! - 1); // from further away
    expect(second.slice(4)).toEqual([0, 0, 0, 1]);
    await pick("Orbital", "0");
    expect(views().at(-1)).toEqual(first);
  });

  it("the view becomes a figure of the note that names its file, and one ⌘Z takes it back", async () => {
    await show();
    await click(button("opt.xyz"));
    await settled();
    const before = $(".ProseMirror")!.innerHTML;
    await click(button("この向きを図として挿入"));
    await wait(50);
    expect(Math.max(...calls("setWidth").map(([, w]) => Number(w)))).toBe(1000); // drawn at twice that
    expect(env.uploads).toEqual([{ dir: "exp/assets", name: "opt.png" }]);
    await wait(AUTOSAVE_MS);
    expect(env.disk).toContain(
      '<figure><img src="assets/opt.png"><figcaption><a href="opt.xyz">opt.xyz</a></figcaption>',
    );
    await act(async () => {
      $(".ProseMirror")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    await wait(AUTOSAVE_MS);
    expect($(".ProseMirror figure")).toBeNull();
    expect($(".ProseMirror")!.textContent).toBe(new DOMParser().parseFromString(before, "text/html").body.textContent);
    expect(env.disk).toBe(withFiles);
  });

  it("a page of a PDF, a slide or a Word page becomes a figure that names its file; a reader is offered none", async () => {
    const sizes: number[][] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, done) {
      sizes.push([this.width, this.height]);
      done(new Blob(["png"]));
    });
    const office = ({ path, page }: { path: string; page?: number }) =>
      page
        ? { kind: "page", type: "image/png", base64: btoa("png"), width: 16, height: 9 }
        : { kind: "pages", unit: path.endsWith("pptx") ? "slide" : "page", count: 2, ratio: 0.5625 };
    await withHandlers({ "asset.office": office }, async () => {
      await show();
      const pages = [
        ["paper.pdf", "2 ページを図として挿入", "paper-2.png"],
        ["talk.pptx", "スライド 1 を図として挿入", "talk-1.png"],
        ["doc.docx", "1 ページを図として挿入", "doc-1.png"],
      ] as const;
      for (const [file, label] of pages) {
        await openFile(file);
        await click(button(label));
        await wait(50);
      }
      expect(sizes).toEqual([[1500, 2000]]); // the host has drawn the others already
      expect(env.uploads).toEqual(pages.map(([, , name]) => ({ dir: "exp/assets", name })));
      await wait(AUTOSAVE_MS);
      for (const [file, , png] of pages)
        expect(env.disk).toContain(`<img src="assets/${png}"><figcaption><a href="${file}">${file}</a></figcaption>`);
      await mount("read");
      for (const [file, label] of pages) {
        await openFile(file);
        expect($(".pane.ref .pdf-page"), file).not.toBeNull();
        expect(button(label), file).toBeUndefined();
      }
    });
  });

  it("Markdown of the research folder is read as a page, with what lies beside it, or as it is written", async () => {
    env.assets["research:p/log.md"] = "# Log\n\n**done** ![](fig.png) [run](run.csv)\n";
    env.assets["research:p/run.csv"] = "t,x\n1,2\n";
    env.disk = withFiles.replace("Hello", "[log](research:p/log.md) Hello");
    await reload();
    await click($(".tiptap a")!);
    await settled();
    const page = () => $<HTMLIFrameElement>(".pane.ref iframe")!;
    expect(page().srcdoc).toContain("<strong>done</strong>");
    expect(page().srcdoc).toContain(encodeURIComponent("research:p/fig.png"));
    await click(button("Source"));
    expect(text(".pane.ref .source")).toContain("# Log");
    expect(page()).toBeNull();
    await click(button("Source"));
    act(() => void page().dispatchEvent(new Event("load")));
    const link = page().contentDocument!.createElement("a");
    link.href = /href="([^"]*run\.csv[^"]*)"/.exec(page().srcdoc)![1]!.replaceAll("&amp;", "&");
    page().contentDocument!.body.append(link);
    await click(link);
    await settled();
    expect(text(".pane.ref .csv table")).toContain("tx");
  });

  it("a PDF is read in ranges; with a mouse its text can be selected, on a touch screen after a tap", async () => {
    const over = { "asset.get": note("asset.get", handlers["asset.get"]!) };
    await withHandlers(over, async () => {
      await show();
      await click(button("paper.pdf"));
      await settled();
      const size = env.assets["exp/paper.pdf"]!.length;
      expect(asked.map(([, p]) => [p.offset, p.length, p.version])).toEqual([
        [0, 0, undefined],
        [size - 10, 10, "v"],
      ]);
      expect(pdf.ranges).toEqual([size - 10]);
      expect(document.querySelectorAll(".pdf-page")).toHaveLength(3);
      expect(pdf.drawn).toEqual([1, 2, 3]);
      expect(pdf.layers).toBe(3);
      expect(button("文字を選択")).toBeUndefined();
      await click(button("参照を閉じる"));
      await wait(400);
      expect(pdf.ended).toBe(1);

      vi.stubGlobal("matchMedia", (q: string) => ({
        matches: q === "(hover: none)",
        addEventListener() {},
        removeEventListener() {},
      }));
      await click(button("paper.pdf"));
      await settled();
      expect(pdf.drawn).toHaveLength(6);
      expect($(".text-layer")).toBeNull();
      expect(pdf.layers).toBe(3);
      await click(button("文字を選択"));
      await settled();
      expect(document.querySelectorAll(".text-layer")).toHaveLength(3);
    });
  });

  it("Office files as the host reads them: sheets in tabs, slides and Word pages as pictures, drawn again when written", async () => {
    const parts: Record<string, unknown> = {
      "exp/t.xlsx": {
        kind: "xlsx",
        sheets: [
          {
            name: "測定",
            rows: [
              ["日付", "x"],
              ["2026-12-08", "=A1*2"],
            ],
            more: false,
            uncalculated: 1,
          },
          { name: "二枚目", rows: [["", "y"]], more: true, uncalculated: 0 },
        ],
      },
      "exp/talk.pptx": { kind: "pages", unit: "slide", count: 3, ratio: 0.5625, version: "v1" },
      "exp/doc.docx": { kind: "pages", unit: "page", count: 1, ratio: 1.414, version: "d1" },
    };
    let drawn = "QUJD";
    let talkVer = "v1";
    const office = ({ path, page }: { path: string; page?: number }) => {
      if (page === 3) throw new Error("描画できない内容が含まれています");
      const [width, height] = page === 2 ? [800, 1000] : [1600, 900];
      if (page) return { kind: "page", type: "image/png", base64: drawn, width, height };
      return path === "exp/talk.pptx" ? { ...(parts[path] as object), version: talkVer } : parts[path];
    };
    await withHandlers({ "asset.office": note("asset.office", office) }, async () => {
      await show();
      await click(button("t.xlsx"));
      expect(text(".pane.ref .csv table")).toBe("AB1日付x22026-12-08=A1*2");
      expect(text(".pane.ref .csv .faint")).toContain("未計算の数式 1 件");
      await click(button("二枚目"));
      expect(text(".pane.ref .csv table")).toBe("AB1y");
      expect(text(".pane.ref .csv .faint")).toBe("先頭 1 行、2 列まで");

      await click(button("talk.pptx"));
      expect(text(".pane.ref .view-tools")).toBe("3 スライド");
      const pages = () => [...document.querySelectorAll<HTMLElement>(".pane.ref .pdf-page")];
      expect(pages().map((p) => [p.getAttribute("aria-label"), p.style.aspectRatio, p.textContent])).toEqual([
        ["スライド 1", "1 / 0.5625", "図として挿入"],
        ["スライド 2", "1 / 1.25", "図として挿入"],
        ["スライド 3", "1 / 0.5625", "スライド 3 は表示できません"],
      ]);
      expect(asked.slice(-4).map(([, p]) => p)).toEqual([
        { path: "exp/talk.pptx" },
        ...[1, 2, 3].map((page) => ({ path: "exp/talk.pptx", page, version: "v1" })),
      ]);
      await click(button("スライド 1 を大きく表示"));
      expect($<HTMLImageElement>(".modal.preview img")!.src).toBe("data:image/png;base64,QUJD");
      expect(text(".modal.preview h2")).toBe("talk.pptx — 1");
      act(() => env.emit({ type: "file.changed", path: "exp/talk.pptx" }));
      await wait(100);
      expect($(".modal.preview")).toBeNull();

      // over the window its pages are large already
      await click(button("大きく表示"));
      expect(document.querySelectorAll(".modal.preview .pdf-page img")).toHaveLength(2);
      expect($(".modal.preview .pdf-page button:not(.insert-page)")).toBeNull();
      await click(button("閉じる"));

      drawn = "REVG";
      talkVer = "v2";
      act(() => env.emit({ type: "file.changed", path: "exp/other.pptx" }));
      await wait(100);
      expect(pages()[0]!.querySelector("img")!.src).toBe("data:image/png;base64,QUJD");
      act(() => env.emit({ type: "file.changed", path: "exp/talk.pptx" }));
      await wait(100);
      expect(pages()[0]!.querySelector("img")!.src).toBe("data:image/png;base64,REVG");

      await click(button("doc.docx"));
      expect(text(".pane.ref .view-tools")).toBe("1 ページ");
      expect(pages().map((p) => p.getAttribute("aria-label"))).toEqual(["1 ページ"]);
      expect(asked.every(([m]) => m === "asset.office")).toBe(true); // never the files themselves
    });
  });

  it("an attachment of an entry opens beside it too, and its history goes back to the entry", async () => {
    const over = {
      "remote.list": ({ entityType }: { entityType: string }) =>
        entityType === "items" ? [] : [remoteRow(9, "On the Web")],
      "remote.view": (p: { id: number }) => ({
        ...view(p),
        entity: { ...view(p).entity, uploads: [{ id: 5, real_name: "job.log", long_name: "l", filesize: 9 }] },
      }),
      "asset.get": note("asset.get", () => ({ type: "text/plain", base64: btoa("done"), size: 4, version: "v" })),
    };
    env.disk = "[E](experiments/9)\n";
    await withHandlers(over, async () => {
      await reload();
      await click($(".tiptap a")!);
      await click(button("job.log"));
      expect(text(".pane.ref .source")).toBe("done");
      expect(asked[0]![1]).toMatchObject({ entityType: "experiments", id: 9, uploadId: 5 });
      expect(button("ファイルのパスをコピー")).toBeUndefined();
      await click(button("前の参照に戻る"));
      expect(text(".pane.ref .bar b")).toBe("#9");
    });
  });

  it("resting on a file says what is in it, asking only for the glance", async () => {
    const card = {
      name: "job.out",
      size: 2048,
      kind: "log",
      here: true,
      facts: [{ kind: "atoms", count: 5 }],
      excerpt: "a\nNormal termination",
    };
    const over = {
      "asset.peek": note("asset.peek", () => card),
      "asset.get": note("asset.get", handlers["asset.get"]!),
    };
    env.disk = withFiles.replace("Hello", "[log](research:p/job.out) Hello");
    await withHandlers(over, async () => {
      await reload();
      const rest = async (el: Element) => {
        act(() => void el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
        await wait(300);
        const shown = text(".peek-card");
        act(() => void el.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
        await wait(300);
        return shown;
      };
      expect(await rest($(".tiptap a")!)).toBe("job.outログ · 2.0 KB原子数5 原子a\nNormal termination");
      expect($(".peek-card")).toBeNull();
      expect(await rest(button("job.out"))).toContain("Normal termination");
      // an image that is only in eLabFTW is named, not fetched
      Object.assign(card, { name: "far.png", kind: "image", here: false, facts: [], excerpt: "" });
      await rest(button("t.xlsx"));
      expect(await rest(button("t.xlsx"))).toBe("far.png画像 · 2.0 KB");
      expect($(".peek-card img")).toBeNull();
      expect(asked.map(([m, p]) => [m, p.path])).toEqual([
        ["asset.peek", "research:p/job.out"],
        ["asset.peek", "exp/job.out"],
        ["asset.peek", "exp/t.xlsx"],
        ["asset.peek", "exp/t.xlsx"],
      ]);
    });
  });

  it("resting on a presentation draws nothing; entering its card shows the slides, to scroll through", async () => {
    const card = {
      name: "talk.pptx",
      size: 9,
      kind: "pptx",
      here: true,
      facts: [{ kind: "slides", count: 2 }],
      excerpt: "題",
    };
    const over = {
      "asset.peek": note("asset.peek", () => card),
      "asset.office": note("asset.office", ({ page }: { page?: number }) =>
        page
          ? { kind: "page", type: "image/png", base64: "QUJD", width: 16, height: 9 }
          : { kind: "pages", unit: "slide", count: 2, ratio: 0.5625 },
      ),
    };
    env.disk = withFiles.replace("Hello", "[talk](research:p/talk.pptx) Hello");
    await withHandlers(over, async () => {
      await reload();
      const link = $(".tiptap a")!;
      act(() => void link.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
      await wait(300);
      expect(text(".peek-card")).toContain("スライド2 枚題");
      expect(asked.map(([m]) => m)).toEqual(["asset.peek"]);
      const peek = $(".peek-card")!;
      await act(async () => {
        link.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: peek }));
        peek.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: link }));
      });
      await wait(200);
      expect(text(".peek-body .view-tools")).toBe("2 スライド");
      expect(document.querySelectorAll(".peek-body .pdf-page img")).toHaveLength(2);
      act(() => void $(".peek-body")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true })));
      expect($(".peek-card.interactive")).not.toBeNull();
      await click(button("スライド 2 を大きく表示"));
      expect($(".peek-card")).toBeNull();
      expect(text(".modal.preview h2")).toBe("talk.pptx — 2");
      await click(button("閉じる"));
    });
  });

  it("the cards beside the text show a structure to turn in place, and a click opens it; one that only eLabFTW has is not fetched for it", async () => {
    const up = (id: number, real_name: string) => ({ id, real_name, filesize: 10, hash: `h${id}` });
    const uploads = [up(5, "far.xyz"), up(6, "near.xyz")];
    const local = ["opt.xyz", "mol.cif", "homo.cube", "empty.xyz", "big.xyz"].map((f) => ({
      relPath: `exp/${f}`,
      sha256: f,
      size: f === "big.xyz" ? 6 * 1024 * 1024 : 2048,
    }));
    const published = summary({ entityId: 7, status: "published" });
    const get = handlers["asset.get"]!;
    env.disk = TEXT.replace("title: A", `title: A\nattachments: [${local.map((f) => f.relPath.slice(4)).join(", ")}]`);
    const over = {
      "notes.list": () => [published],
      "notes.open": () => ({
        path: PATH,
        text: env.disk,
        sha256: sha(env.disk),
        meta: {},
        assets: [],
        summary: published,
      }),
      "remote.view": () => ({ ...view({ id: 7 }), entity: { ...view({ id: 7 }).entity, uploads } }),
      "attachments.list": () => ({ local, remote: uploads }),
      "asset.peek": (p: { path?: string; uploadId?: number }) => ({
        name: "x",
        size: 9,
        kind: "molecule",
        here: p.uploadId !== 5,
        facts: [
          { kind: "formula", value: "C2 H6" },
          { kind: "atoms", count: 8 },
        ],
        excerpt: "C 0 0 0",
      }),
      "asset.get": note("asset.get", (p: { path?: string; uploadId?: number }) =>
        get((p.uploadId ? { ...p, path: "exp/opt.xyz" } : p) as never),
      ),
    };
    await withHandlers(over, async () => {
      localStorage.setItem("elabox.railView", '"card"');
      await reload();
      await settled();
      const cards = () =>
        [...document.querySelectorAll(".note-editor .rcard")].map((c) => [
          c.querySelector(".nm")!.textContent,
          c.querySelectorAll(".rcard-box > .mol-thumb canvas").length,
          c.querySelector(".gist")?.textContent ?? null,
        ]);
      const drawnOnes = [
        ["opt.xyz", 1, null],
        ["mol.cif", 1, null],
        ["homo.cube", 1, null],
        ["empty.xyz", 0, "C 0 0 0"], // it cannot be drawn
        ["big.xyz", 0, "C 0 0 0"],
        ["far.xyz", 0, "C 0 0 0"],
        ["near.xyz", 1, null],
      ];
      expect(cards()).toEqual(drawnOnes);
      expect(text(".note-editor .rcard p")).toBe("C2 H6 · 2.0 KB");
      const files = () => asked.map(([, p]) => p.path ?? p.uploadId);
      expect(files()).toEqual(["exp/opt.xyz", "exp/mol.cif", "exp/homo.cube", "exp/empty.xyz", 6]);
      const viewers = () => document.querySelectorAll("canvas").length;
      expect([viewers(), calls("destroy").length, calls("pngURI").length]).toEqual([4, 0, 0]);
      expect((calls("addAtoms")[0]![1] as unknown[]).length).toBe(3); // the last frame only
      expect(calls("addIsosurface")).toHaveLength(2);

      // each file is read once; another version is read and drawn again
      await click(button("一覧"));
      expect([viewers(), calls("destroy").length]).toEqual([0, 4]);
      await click(button("カード"));
      await settled();
      expect(cards()).toEqual(drawnOnes);
      expect(files().filter((f) => f !== "exp/empty.xyz")).toHaveLength(4);
      local[0]!.sha256 = "new";
      env.emit({ type: "notes.changed", path: PATH });
      await wait(400);
      await settled();
      expect([viewers(), calls("destroy").length]).toEqual([4, 5]);
      expect(files().filter((f) => f === "exp/opt.xyz")).toHaveLength(2);

      // a drag turns it where it is, as far as the viewer is asked; a click opens it
      const canvas = $(".rcard .mol-thumb canvas")!;
      const turned = vi.fn();
      canvas.addEventListener("mousedown", turned);
      const mouse = (type: string, x: number, y: number, buttons: number, keys: MouseEventInit = {}) =>
        act(
          () =>
            void canvas.dispatchEvent(
              new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, buttons, ...keys }),
            ),
        );
      const drag = (to: [number, number], keys?: MouseEventInit) => {
        mouse("mousedown", 10, 10, 1, keys);
        mouse("mousemove", 30, 25, 1, keys);
        mouse("mousemove", ...to, 1, keys);
        mouse("mouseup", ...to, 0, keys);
      };
      drag([30, 25]);
      drag([10, 10]); // and back to where it was
      expect(turned).toHaveBeenCalledTimes(2);
      drag([30, 25], { shiftKey: true });
      drag([30, 25], { metaKey: true });
      expect(turned).toHaveBeenCalledTimes(2);
      expect([calls("rotate"), calls("translateScene")]).toEqual([
        [
          ["rotate", -9, "vz"],
          ["rotate", 0, "vz"],
        ],
        [
          ["translateScene", 20, 15],
          ["translateScene", 0, 0],
        ],
      ]);
      mouse("mousedown", 10, 10, 2, { button: 2 });
      mouse("mouseup", 10, 10, 0, { button: 2 });
      await settled();
      expect($(".pane.ref .bar")).toBeNull();

      // the wheel is the page's until it is taken hold of, and a finger always scrolls past
      const reaches = (e: Event) => {
        const seen = vi.fn();
        canvas.addEventListener(e.type, seen, { once: true });
        act(() => void canvas.dispatchEvent(e));
        canvas.removeEventListener(e.type, seen);
        return seen.mock.calls.length;
      };
      const wheel = () => reaches(new WheelEvent("wheel", { bubbles: true, cancelable: true }));
      expect(wheel()).toBe(1);
      act(() => void canvas.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
      expect(wheel()).toBe(0);
      expect(["touchstart", "touchmove"].map((t) => reaches(new Event(t, { bubbles: true })))).toEqual([0, 0]);

      mouse("mousedown", 10, 10, 1);
      mouse("mouseup", 11, 10, 0);
      await settled();
      expect(text(".pane.ref .bar b")).toBe("opt.xyz");
      expect($(".pane.ref .mol-view canvas")).not.toBeNull();
      expect(calls("destroy")).toHaveLength(5); // the small ones go on
      expect(files()).not.toContain(5);
      await click($(".rcard:nth-child(2) .nm")!);
      await settled();
      expect(text(".pane.ref .bar b")).toBe("mol.cif");

      // a card says what it is by itself; a line in the list says more when one rests on it
      const rest = async () => {
        act(() => void $(".note-editor .sec.rail .nm")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
        await wait(400);
        return $(".peek-card") !== null;
      };
      expect(await rest()).toBe(false);
      await click(button("一覧"));
      expect(await rest()).toBe(true);
      await click(button("カード"));
      expect($(".peek-card")).toBeNull();
      await click(button("参照を閉じる"));
      await wait(400);

      // another host: nothing on its way from the old host is drawn, while the new session draws afresh
      await click(button("一覧"));
      act(() => setTransport(null));
      let oldDone = () => {};
      let newDone = () => {};
      const oldGate = new Promise<void>((ok) => (oldDone = ok));
      const newGate = new Promise<void>((ok) => (newDone = ok));
      let switched = false;
      await withHandlers(
        {
          "asset.get": async (p: never) => {
            await (switched ? newGate : oldGate);
            return over["asset.get"](p);
          },
        },
        async () => {
          await click(button("カード"));
          await wait();
          mol.calls = [];
          switched = true;
          act(() => setTransport(null));
          oldDone();
          await settled();
          expect(calls("addAtoms")).toHaveLength(0); // the old host's in-flight answers are discarded
          newDone();
          await settled();
          expect(cards()).toEqual(drawnOnes);
          expect(calls("addAtoms")).toHaveLength(4); // the new session draws its 4 valid structures cleanly
        },
      );
      await click(button("一覧"));
      act(() => setTransport(null));
      let offline = true;
      await withHandlers(
        {
          "asset.get": (p: never) => {
            if (offline) throw new Disconnected("接続が切れました");
            return over["asset.get"](p);
          },
        },
        async () => {
          await click(button("カード"));
          await settled();
          expect($(".note-editor .mol-thumb canvas")).toBeNull();
          offline = false;
          act(() => env.emit({ type: "resync" }));
          await settled();
          expect(cards()).toEqual(drawnOnes);

          // access is taken back: what was read before is let go, and read and drawn anew
          mol.calls = [];
          const before = asked.length;
          act(forgetStructures);
          await settled();
          expect([calls("destroy").length, viewers(), asked.length - before]).toEqual([4, 4, 4]);
          expect(cards()).toEqual(drawnOnes);
          await act(async () => env.root.render(null));
          expect([calls("destroy").length, viewers()]).toEqual([8, 0]);
        },
      );
    });
  });

  it("one file on two cards is read once, from what the host has of it; one of them may go meanwhile", async () => {
    let done = () => {};
    const gate = new Promise<void>((ok) => (done = ok));
    const get = handlers["asset.get"]!;
    const slow = note("asset.get", async (p: never) => {
      await gate;
      return get({ ...(p as object), path: "exp/opt.xyz" } as never);
    });
    forgetStructures();
    await withHandlers({ "asset.get": slow }, async () => {
      const of = { entityType: "experiments", id: 7, uploadId: 6 } as const;
      const failed = vi.fn();
      const tile = (key: string) => (
        <StructureThumb key={key} of={of} name="opt.xyz" version="h6" onOpen={() => {}} onFail={failed} />
      );
      await act(async () => env.root.render([tile("a"), tile("b"), tile("c")]));
      await settled();
      await act(async () => env.root.render([tile("b"), tile("c")])); // the one that began it
      done();
      await settled();
      expect(asked.map(([, p]) => p)).toEqual([{ ...of, offset: 0, length: expect.any(Number), localOnly: true }]);
      expect([calls("addAtoms").length, document.querySelectorAll(".mol-thumb canvas").length]).toEqual([2, 2]);
      expect(failed).not.toHaveBeenCalled();
    });
  });

  it("an attachment that gets here while its card is shown is drawn then; one that is gone again is only named", async () => {
    const uploads = [{ id: 6, real_name: "near.xyz", filesize: 10, hash: "h6" }];
    const published = summary({ entityId: 7, status: "published" });
    const get = handlers["asset.get"]!;
    let [here, there] = [false, false];
    env.disk = TEXT;
    const over = {
      "notes.list": () => [published],
      "notes.open": () => ({
        path: PATH,
        text: env.disk,
        sha256: sha(env.disk),
        meta: {},
        assets: [],
        summary: published,
      }),
      "attachments.list": () => ({ local: [], remote: uploads }),
      "asset.peek": note("asset.peek", () => ({
        name: "near.xyz",
        size: 10,
        kind: "molecule",
        here,
        facts: [],
        excerpt: "",
      })),
      "asset.get": note("asset.get", (p: never) => {
        if (!there) throw new Error("この添付ファイルは手元に保存されていません。");
        return get({ ...(p as object), path: "exp/opt.xyz" } as never);
      }),
    };
    forgetStructures();
    await withHandlers(over, async () => {
      localStorage.setItem("elabox.railView", '"card"');
      await reload();
      await settled();
      const drawn = () => document.querySelectorAll(".note-editor .mol-thumb canvas").length;
      const news = async (id?: number) => {
        act(() => env.emit({ type: "remote.changed", ...(id !== undefined && { entityType: "experiments", id }) }));
        await wait(400);
        await settled();
      };
      const peeks = () => asked.filter(([m]) => m === "asset.peek").length;
      expect([drawn(), asked.map(([m]) => m)]).toEqual([0, ["asset.peek"]]);
      [here, there] = [true, true];
      await news(8); // another entry
      expect([drawn(), peeks()]).toEqual([0, 1]);
      await news(7);
      expect([drawn(), peeks()]).toEqual([1, 2]);

      // let go by the host, which the card does not know yet: it is refused, not fetched, and drawn once it is back
      there = false;
      act(forgetStructures);
      await settled();
      expect(drawn()).toBe(0);
      expect($(".note-editor .rcard .mol-thumb")).toBeNull();
      expect(asked.filter(([m]) => m === "asset.get").every(([, p]) => p.localOnly === true)).toBe(true);
      // cached during a disconnect: `resync` refreshes `here: false -> true` too
      [here, there] = [false, false];
      await news(7);
      expect(drawn()).toBe(0);
      [here, there] = [true, true];
      act(() => env.emit({ type: "resync" }));
      await wait(400);
      await settled();
      expect(drawn()).toBe(1);
    });
  });

  it("a device whose access is taken back is left with none of the files it had open; a reader inserts nothing", async () => {
    env.disk = withFiles;
    await mount("operate");
    await reload();
    await mount("operate");
    await click(button("opt.xyz"));
    await settled();
    expect(button("この向きを図として挿入")).toBeDefined();
    expect(button("ファイルのパスをコピー")).toBeUndefined();
    await click(button("大きく表示"));
    await settled();
    expect($(".modal .mol")).not.toBeNull();
    await mount("read");
    await wait(400);
    expect([$(".mol"), $(".modal.preview")]).toEqual([null, null]);
    expect(calls("destroy")).toHaveLength(2);
    await click(button("opt.xyz"));
    await settled();
    expect($(".mol")).not.toBeNull();
    expect(button("この向きを図として挿入")).toBeUndefined();
  });
});
