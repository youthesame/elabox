import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import type { ServerEvent } from "@elabox/protocol";
import type { FakeElabServer } from "@elabox/testkit";
import type { App } from "../src/app.ts";
import { fetchHandler } from "../src/http.ts";
import { cellNumber, office as read } from "../src/office.ts";
import { officePages } from "../src/officePages.ts";
import { peekFile } from "../src/peek.ts";
import { openZip } from "../src/zip.ts";
import { docxOf, OWNER_KEY, PNG, pptxOf, setup, tempWorkspace, xlsxOf, zipOf } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const pages = officePages();
afterAll(() => pages.close());
const office = (name: string, file: Buffer, page?: number, version?: string) => read(pages, name, file, page, version);

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const dead = (pid: number) => vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });

describe("Office files", () => {
  test.each([
    ["発表.pptx", (text?: string) => pptxOf(text), "slide", 2, 9 / 16, 1600],
    ["手順.docx", (text = "") => docxOf(`<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`), "page", 1, 11 / 8.5, 1632],
  ] as const)("%s: how many pages, and each as a sharp picture", async (name, make, unit, count, ratio, width) => {
    const file = make("日本語");
    const all = await office(name, file);
    if (all.kind !== "pages") throw new Error(all.kind);
    expect(all).toEqual({
      kind: "pages",
      unit,
      count,
      ratio: expect.closeTo(ratio, 2),
      version: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await expect(office(name, file, 1, "stale")).rejects.toThrow(/changed while it was read/);
    const draw = async (from: Buffer, page = 1) => {
      const v = await office(name, from, page);
      if (v.kind !== "page") throw new Error(v.kind);
      const png = Buffer.from(v.base64, "base64");
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([v.width, v.height]);
      expect([v.type, v.width]).toEqual(["image/png", width]);
      return v.base64;
    };
    const rendered = await Promise.all(Array.from({ length: count }, (_, i) => draw(file, i + 1)));
    if (count > 1) expect(new Set(rendered).size).toBe(count);
    // the same number of other characters: boxes in place of glyphs would look the same
    expect(await draw(make("漢字体"))).not.toBe(await draw(file));
    for (const page of [0, -1, 1.5, NaN, "1" as unknown as number])
      await expect(office(name, file, page)).rejects.toThrow(/positive integer/);
    await expect(office(name, file, count + 1)).rejects.toThrow("そのページはありません");
  });

  test("a picture the engine cannot read costs its slide, not the presentation", async () => {
    const file = pptxOf("題", PNG); // no more than the beginning of one
    expect(await office("a.pptx", file)).toMatchObject({ kind: "pages", count: 2 });
    await expect(office("a.pptx", file, 1)).rejects.toThrow("描画できない内容が含まれています");
    expect(await office("a.pptx", file, 2)).toMatchObject({ kind: "page" });
  });

  test("the drawing process: only for pages, without the API key, killed when late or idle, back with the next page", async () => {
    vi.stubEnv("ELAB_API_KEY", OWNER_KEY);
    cleanups.push(() => void vi.unstubAllEnvs());
    const own = officePages({ idleMs: 300 });
    cleanups.push(() => own.close());
    await read(own, "a.xlsx", xlsxOf());
    const doctype = docxOf("<!DOCTYPE x>");
    await expect(read(own, "a.xlsx", xlsxOf(), 1)).rejects.toThrow();
    expect(own.pid).toBeUndefined();

    await expect(read(own, "a.docx", doctype)).rejects.toThrow(/壊れている/);
    const first = own.pid!;
    if (process.platform === "linux")
      expect(readFileSync(`/proc/${first}/environ`, "utf8")).not.toContain("ELAB_API_KEY");
    if (process.platform === "darwin") {
      const env = execFileSync("ps", ["eww", "-o", "command=", "-p", String(first)], { encoding: "utf8" });
      expect(env).toContain("ELECTRON_RUN_AS_NODE=1");
      expect(env).not.toContain("ELAB_API_KEY");
    }
    await dead(first);
    expect(own.pid).toBeUndefined();
    expect(await read(own, "a.docx", docxOf())).toMatchObject({ kind: "pages", count: 1 });

    process.kill(own.pid!, "SIGKILL");
    await expect(read(own, "a.docx", docxOf(), 1)).rejects.toThrow(/途中で止まった/);
    expect(await read(own, "a.docx", docxOf(), 1)).toMatchObject({ kind: "page" });

    const hasty = officePages({ timeoutMs: 1 });
    cleanups.push(() => hasty.close());
    await expect(read(hasty, "a.docx", docxOf())).rejects.toThrow(/途中で止まった/);
    expect(hasty.pid).toBeUndefined();

    const last = own.pid!;
    own.close();
    await dead(last);
    await expect(read(own, "a.docx", docxOf())).rejects.toThrow();
    expect(own.pid).toBeUndefined();
  });

  test("Excel: visible sheets in order, dates as dates, strings without readings, formulas nobody calculated", async () => {
    expect(await office("表.xlsx", xlsxOf())).toEqual({
      kind: "xlsx",
      sheets: [
        {
          name: "測定",
          rows: [["日付", "温度"], ["2026-12-08", "298.15"], [], ["2026-12-08 12:00:00", "", "=B2*2", "TRUE"]],
          more: false,
          uncalculated: 1,
        },
        { name: "二枚目", rows: [["x"]], more: false, uncalculated: 0 },
      ],
    });
  });

  test("Excel: a sheet is cut at 500 rows and 100 columns, and says so", async () => {
    const row = (r: number) => `<row r="${r}"><c r="A${r}"><v>${r}</v></c><c r="ZZ${r}"><v>9</v></c></row>`;
    const many = Array.from({ length: 700 }, (_, i) => row(i + 1)).join("");
    const v = await office(
      "a.xlsx",
      xlsxOf({ "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${many}</sheetData></worksheet>` }),
    );
    if (v.kind !== "xlsx") throw new Error(v.kind);
    expect(v.sheets[0]).toMatchObject({ more: true });
    expect([v.sheets[0]!.rows.length, v.sheets[0]!.rows[499]]).toEqual([500, ["500"]]);
  });

  test.each([
    ["0.5", "0%", false, "0.5"],
    ["46364", "yyyy/mm/dd", false, "2026-12-08"],
    ["59", "y", false, "1900-02-28"],
    ["60", "y", false, "1900-02-29"],
    ["0", "y", true, "1904-01-01"],
    ["1.25", "[h]:mm", false, "30:00:00"],
    ["0.5", '0.0 "days"', false, "0.5"],
    ["-1", "y", false, "-1"],
    ["1234.5", "[Red]#,##0", false, "1234.5"],
  ])("a number %s under %s is %s", (raw, code, d1904, shown) => {
    expect(cellNumber(raw, code, d1904)).toBe(shown);
  });

  test("a zip bomb is refused by its index, before a byte of it is unpacked", () => {
    const zeros = Buffer.alloc(17 * 1024 * 1024);
    const bomb = zipOf({ "word/document.xml": zeros });
    expect(bomb.length).toBeLessThan(50_000);
    expect(() => openZip(bomb)).toThrow(/大きすぎる/);
    // many small ones, too many of them, and one that is no XML
    const parts = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`xl/${i}.xml`, zeros.subarray(0, 4 << 20)]));
    expect(() => openZip(zipOf(parts))).toThrow(/大きすぎる/);
    expect(() => openZip(zipOf(Object.fromEntries(Array.from({ length: 10_001 }, (_, i) => [`${i}`, ""]))))).toThrow(
      /大きすぎる/,
    );
    expect(() => openZip(zipOf({ "word/media/a.png": "" }, () => 65 * 1024 * 1024))).toThrow(/大きすぎる/);
    // one that lies about its size (including zero-byte claims, XML or media), duplicates normalized names, or has bad CRC / BOM-less UTF-16 DTD is rejected
    const liar = openZip(zipOf({ "word/document.xml": zeros }, () => 1000));
    expect(() => liar.xml("word/document.xml")).toThrow(/壊れている/);
    expect(() => liar.checkAll()).toThrow(/壊れている/);
    const zeroLiar = openZip(zipOf({ "word/document.xml": "<w/>" }, () => 0));
    expect(() => zeroLiar.checkAll()).toThrow(/壊れている/);
    const mediaLiar = openZip(
      zipOf({ "word/document.xml": "<w/>", "word/media/a.png": zeros }, (n, s) => (n.endsWith(".png") ? 32 : s)),
    );
    expect(() => mediaLiar.checkAll()).toThrow(/壊れている/);
    expect(() => openZip(zipOf({ "word/document.xml": "<w/>", "/word/document.xml": "<w/>" }))).toThrow(/壊れている/);
    const utf16Dtd = Buffer.from('<?xml version="1.0"?><!DOCTYPE x><w/>', "utf16le");
    expect(() => openZip(zipOf({ "word/document.xml": utf16Dtd })).checkAll()).toThrow(/壊れている/);
    const badCrc = zipOf({ "word/document.xml": "<w/>" });
    badCrc.writeUInt8((badCrc[14] ?? 0) ^ 0xff, 14);
    expect(() => openZip(badCrc).checkAll()).toThrow(/壊れている/);
  });

  test("entities, encrypted or old files and damaged ones are refused in words", async () => {
    const doctype = zipOf({ "xl/workbook.xml": '<!DOCTYPE x [<!ENTITY a "aaaa">]><workbook>&a;</workbook>' });
    await expect(office("a.xlsx", doctype)).rejects.toThrow(/壊れている/);
    const ole = Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(600)]);
    await expect(office("a.docx", ole)).rejects.toThrow(/パスワード/);
    for (const bytes of [Buffer.alloc(0), Buffer.from("PK"), Buffer.alloc(5000), xlsxOf().subarray(0, 900)])
      await expect(office("a.xlsx", bytes)).rejects.toThrow(/壊れている/);
    await expect(office("a.xlsx", docxOf())).rejects.toThrow(/壊れている/);
    // none of these gets as far as the drawing process
    const own = officePages();
    cleanups.push(() => own.close());
    const bomb = zipOf({ "word/document.xml": Buffer.alloc(17 * 1024 * 1024) });
    await expect(read(own, "a.docx", bomb)).rejects.toThrow(/大きすぎる/);
    for (const name of ["a.docx", "a.pptx"]) {
      await expect(read(own, name, ole)).rejects.toThrow(/パスワード/);
      await expect(read(own, name, xlsxOf())).rejects.toThrow(/壊れている/);
      await expect(read(own, name, Buffer.from("PK"))).rejects.toThrow(/壊れている/);
    }
    expect(own.pid).toBeUndefined();
  });
});

describe("a glance at a file", () => {
  const peek = (name: string, text: string | Buffer) => {
    const b = Buffer.from(text as string);
    return peekFile(name, b.length, async (offset, length) => b.subarray(offset, offset + length));
  };

  test("molecules and crystals: formula, atoms, frames, cell", async () => {
    const frame = (e: number) => `5\nenergy=${e}\nC 0 0 0\nH 1 0 0\nH 0 1 0\nBr 0 0 1\nH 1 1 0\n`;
    expect(await peek("opt.xyz", frame(-1) + frame(-2))).toMatchObject({
      kind: "molecule",
      facts: [
        { kind: "formula", value: "C H3 Br" },
        { kind: "atoms", count: 5 },
        { kind: "frames", count: 2 },
      ],
      excerpt: "energy=-2",
    });
    const cif = `data_x\n_cell_length_a 5.64(1)\n_cell_length_b 5.64(1)\n_cell_length_c 5.64(1)\n_cell_angle_alpha 90\n_cell_angle_beta 90\n_cell_angle_gamma 90\n_symmetry_space_group_name_H-M 'F m -3 m'\n_chemical_formula_sum 'Cl Na'\nloop_\n_atom_site_label\n_atom_site_type_symbol\n_atom_site_fract_x\nNa1 Na+ 0\nCl1 Cl- 0.5\n`;
    expect(await peek("NaCl.cif", cif)).toMatchObject({
      kind: "crystal",
      facts: [
        { kind: "formula", value: "Cl Na" },
        { kind: "atoms", count: 2, asymmetric: true },
        { kind: "cellLengths", a: "5.64", b: "5.64", c: "5.64" },
        { kind: "cellAngles", alpha: "90", beta: "90", gamma: "90" },
        { kind: "spaceGroup", value: "F m -3 m" },
      ],
    });
    expect((await peek("empty.xyz", "0\n\n")).facts).toEqual([]);
    // no bond is looked for: 20,000 atoms in two places are counted, and what is broken is only named
    const dense = Array.from({ length: 20_000 }, (_, i) => `C ${i % 2 ? 0.1 : 0} 0 0 A${i % 9} ${i}`).join("\n");
    const columns = ["type_symbol", "fract_x", "fract_y", "fract_z", "disorder_assembly", "disorder_group"];
    const t0 = performance.now();
    const crowd = `data_x\n_cell_length_a 10\n_cell_length_b 10\n_cell_length_c 10\nloop_\n${columns.map((c) => `_atom_site_${c}\n`).join("")}${dense}\n`;
    expect((await peek("crowd.cif", crowd)).facts).toContainEqual({ kind: "atoms", count: 20000, asymmetric: true });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(await peek("bad.cube", "x\n\n1 0 0 0\n")).toMatchObject({ facts: [], excerpt: "" });
  });

  test("files of VASP, LAMMPS, GROMACS, ASE and Materials Studio, as the last step left them", async () => {
    const head = "slab\n1\n3 0 0\n0 4 0\n0 0 5\nTi O\n1 2\n";
    const at = "0 0 0\n.5 .5 .5\n.2 .2 .2\n";
    const cell = [
      { kind: "cellLengths", a: "3", b: "4", c: "5" },
      { kind: "cellAngles", alpha: "90", beta: "90", gamma: "90" },
    ];
    const atoms = [
      { kind: "formula", value: "O2 Ti" },
      { kind: "atoms", count: 3 },
    ];
    for (const name of ["POSCAR", "CONTCAR", "a.vasp", "a.poscar"])
      expect(await peek(name, `${head}Direct\n${at}`), name).toEqual({
        name,
        size: 65,
        kind: "crystal",
        here: true,
        facts: [...atoms, ...cell],
        excerpt: "slab",
      });
    const steps = [1, 2, 3].map((n) => `Direct configuration= ${n}\n${at}`).join("");
    expect(await peek("XDATCAR", head + steps)).toMatchObject({
      kind: "trajectory",
      facts: expect.arrayContaining([...atoms, ...cell, { kind: "frames", count: 3 }]),
    });
    // types without a name are counted, not made into elements
    const dump =
      "ITEM: TIMESTEP\n5\nITEM: NUMBER OF ATOMS\n1\nITEM: BOX BOUNDS pp pp pp\n0 3\n0 4\n0 5\nITEM: ATOMS id type x y z\n1 1 0 0 0\n";
    const lammps = await peek("a.lammpstrj", dump + dump);
    expect(lammps).toMatchObject({
      kind: "trajectory",
      facts: expect.arrayContaining([...cell, { kind: "frames", count: 2 }]),
    });
    expect(lammps.facts).toContainEqual({ kind: "atoms", count: 1 });
    expect(lammps.facts.some((f) => f.kind === "formula")).toBe(false);
    for (const [name, text] of [
      ["a.gro", "t\n    1\n    1SOL     OW    1   0.100   0.100   0.100\n   0.30000   0.40000   0.50000\n"],
      ["a.extxyz", '1\nLattice="3 0 0 0 4 0 0 0 5" Properties=species:S:1:pos:R:3\nO 0 0 0\n'],
      ["a.arc", "!BIOSYM archive 3\nPBC=ON\nt\n!DATE\nPBC 3 4 5 90 90 90 (P1)\nO1 1 1 1 CORE 1 o O 0\nend\nend\n"],
    ] as const)
      expect(await peek(name, text), name).toMatchObject({
        kind: "molecule",
        facts: expect.arrayContaining([{ kind: "formula", value: "O" }, { kind: "atoms", count: 1 }, ...cell]),
      });
  });

  test("a cube by its grid and orbitals, without reading its values", async () => {
    const head = "HOMO\n\n-1 0 0 0\n40 1 0 0\n50 0 1 0\n60 0 0 1\n8 8 0 0 1\n2 5 6\n";
    const b = Buffer.from(head + "0.00000E+00 ".repeat(200_000));
    const read: [number, number][] = [];
    const peeked = await peekFile("homo.cube", b.length, async (offset, length) => {
      read.push([offset, length]);
      return b.subarray(offset, offset + length);
    });
    expect(read).toEqual([[0, 1024 * 1024]]);
    expect(peeked).toMatchObject({
      kind: "orbital",
      facts: [
        { kind: "formula", value: "O" },
        { kind: "atoms", count: 1 },
        { kind: "grid", size: [40, 50, 60] },
        { kind: "orbitals", count: 2 },
      ],
      excerpt: "HOMO",
    });
  });

  test("a log by its last lines, a table by its first, Shift_JIS as text, bytes as nothing", async () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `step ${i}`);
    const log = await peek("job.out", `${lines.join("\n")}\nNormal termination\n`);
    expect(log.excerpt.split("\n").slice(-2)).toEqual(["step 4999", "Normal termination"]);
    expect(log.excerpt.split("\n")).toHaveLength(8);
    expect((await peek("d.csv", "x,y\n1,2\n")).excerpt).toBe("x,y\n1,2");
    expect((await peek("d.csv", Buffer.from("89b793780a", "hex"))).excerpt).toBe("温度");
    expect((await peek("d.dat", Buffer.from([1, 0, 2]))).excerpt).toBe("");
    expect(await peek("a.pdf", "%PDF")).toMatchObject({ kind: "pdf", facts: [], excerpt: "" });
  });

  test("Office files by their sheets, slides and first words", async () => {
    expect((await peek("a.xlsx", xlsxOf())).facts).toEqual([
      { kind: "sheetRows", sheet: "測定", rows: 4 },
      { kind: "sheetRows", sheet: "二枚目", rows: 1 },
    ]);
    expect(await peek("a.pptx", pptxOf())).toMatchObject({
      facts: [{ kind: "slides", count: 2 }],
      excerpt: "はじめの題",
    });
    expect((await peek("a.docx", docxOf())).excerpt).toBe("合成手順\nここは太字\n温度\n298 K");
  });
});

describe("files of an entry", () => {
  async function entry(fake: FakeElabServer, files: Record<string, string | Uint8Array>) {
    const headers = { Authorization: OWNER_KEY };
    const made = await fetch(`${fake.url}/api/v2/experiments`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ title: "E" }),
    });
    const id = Number(made.headers.get("location")!.split("/").pop());
    const ids: number[] = [];
    for (const [name, bytes] of Object.entries(files)) {
      const form = new FormData();
      form.append("file", new File([Buffer.from(bytes as string)], name));
      const r = await fetch(`${fake.url}/api/v2/experiments/${id}/uploads`, { method: "POST", headers, body: form });
      ids.push(Number(r.headers.get("location")!.split("/").pop()));
    }
    return { id, ids };
  }
  async function lab(files = {}, research: string | null = null) {
    const r = await setup(files, research);
    cleanups.push(
      () => r.fake.stop(),
      () => r.app.close(),
    );
    return r;
  }
  const peek = (app: App, id: number, uploadId: number) =>
    app.call("asset.peek", { entityType: "experiments", id, uploadId });

  test("hovering never asks eLabFTW: an attachment not kept here is only named, one that was opened is summed up", async () => {
    const { fake, app } = await lab();
    const { id, ids } = await entry(fake, { "job.log": "a\nend\n", "t.xlsx": xlsxOf() });
    await app.call("remote.refresh", { entityType: "experiments" });
    await app.client.entity("experiments", id).then((e) => app.index.putEntity("experiments", e));
    fake.requests.length = 0;
    expect(await peek(app, id, ids[0]!)).toEqual({
      name: "job.log",
      size: 6,
      kind: "log",
      here: false,
      facts: [],
      excerpt: "",
    });
    await expect(peek(app, id, 9999)).rejects.toThrow(/not known/);
    expect(fake.requests).toEqual([]);

    expect(await app.call("asset.office", { entityType: "experiments", id, uploadId: ids[1]! })).toMatchObject({
      kind: "xlsx",
    });
    await app.call("asset.get", { entityType: "experiments", id, uploadId: ids[0]! });
    fake.requests.length = 0;
    expect((await peek(app, id, ids[0]!)).excerpt).toBe("a\nend");
    expect((await peek(app, id, ids[1]!)).facts[0]).toEqual({ kind: "sheetRows", sheet: "測定", rows: 4 });
    expect(fake.requests).toEqual([]);
  });

  test("`localOnly` reads what is pinned or cached, in parts too, and asks eLabFTW for nothing, whoever asks", async () => {
    const { fake, app } = await lab();
    const { id, ids } = await entry(fake, { "a.xyz": Buffer.alloc(3000, 65) });
    const ref = { entityType: "experiments" as const, id, uploadId: ids[0]! };
    const get = (more = {}) => app.call("asset.get", { ...ref, localOnly: true, ...more });
    await expect(get()).rejects.toThrow(/not known here/);
    await app.client.entity("experiments", id).then((e) => app.index.putEntity("experiments", e));
    fake.requests.length = 0;
    await expect(get()).rejects.toThrow("この添付ファイルは手元に保存されていません。");
    await expect(get({ localOnly: "yes" })).rejects.toThrow(/boolean/);
    const http = fetchHandler(app, tempWorkspace());
    const localUrl = `http://app/remote-upload/experiments/${id}/${ids[0]}?local=1`;
    expect((await http(new Request(localUrl))).status).toBe(404);
    expect(fake.requests).toEqual([]);

    await app.call("asset.get", ref); // opened, it is fetched as ever
    expect(fake.requests.filter((r) => /format=binary/.test(r.query))).toHaveLength(1);
    fake.requests.length = 0;
    expect((await http(new Request(localUrl))).status).toBe(200);
    const { version, size } = await get({ length: 1000 });
    expect(size).toBe(3000);
    expect(Buffer.from((await get({ offset: 2000, version })).base64, "base64")).toHaveLength(1000);
    expect(fake.requests).toEqual([]);
  });

  test("once the attachments of an entry one looks at are kept here it is said, and only when there are new ones", async () => {
    const { fake, app } = await lab();
    const { id, ids } = await entry(fake, { "a.xyz": "1\n\nC 0 0 0\n", "b.log": "x\n" });
    const seen: ServerEvent[] = [];
    app.events.on("event", (e: ServerEvent) => seen.push(e));
    const view = () => app.call("remote.view", { entityType: "experiments", id, refresh: true });
    const news = () => seen.filter((e) => e.type === "remote.changed" && e.id !== undefined);
    await view();
    await vi.waitFor(() => expect(news()).toEqual([{ type: "remote.changed", entityType: "experiments", id }]));
    for (const uploadId of ids) expect((await peek(app, id, uploadId)).here).toBe(true);
    await view();
    await new Promise((ok) => setTimeout(ok, 50));
    expect(news()).toHaveLength(1);
  });

  test("a file read in parts, in any order, is downloaded once", async () => {
    const { fake, app } = await lab();
    const { id, ids } = await entry(fake, { "a.pdf": Buffer.alloc(3000, 7) });
    const ref = { entityType: "experiments" as const, id, uploadId: ids[0]! };
    const { version } = await app.call("asset.get", { ...ref, offset: 2000, length: 1000 });
    await app.call("asset.get", { ...ref, offset: 0, length: 1000, version });
    await app.call("asset.get", { ...ref, offset: 1000, length: 1000, version });
    expect(fake.requests.filter((r) => /format=binary/.test(r.query))).toHaveLength(1);
  });

  test("files of the notes folder and the research folder, never those outside", async () => {
    const research = tempWorkspace({ "p/a.xlsx": xlsxOf(), "p/job.out": "x\nNormal termination\n" });
    const { app, root } = await lab({ "assets/b.docx": docxOf() }, research);
    mkdirSync(join(root, ".elabox"), { recursive: true });
    writeFileSync(join(root, ".elabox", "s.xlsx"), xlsxOf());
    expect(await app.call("asset.office", { path: "research:p/a.xlsx" })).toMatchObject({ kind: "xlsx" });
    expect(await app.call("asset.office", { path: "assets/b.docx" })).toMatchObject({ kind: "pages", count: 1 });
    expect(await app.call("asset.office", { path: "assets/b.docx", page: 1 })).toMatchObject({ kind: "page" });
    await expect(app.call("asset.office", { path: "assets/b.docx", page: 2 })).rejects.toThrow(
      "そのページはありません",
    );
    expect((await app.call("asset.peek", { path: "research:p/job.out" })).excerpt).toMatch(/Normal termination$/);
    for (const path of [".elabox/s.xlsx", "../x.xlsx", "research:../x.xlsx"])
      for (const m of ["asset.office", "asset.peek"] as const) await expect(app.call(m, { path })).rejects.toThrow();
  });

  test("regressions: fresh detail overrides stale pins in peek, Excel bounds shared-string expansion & uncalculated str formulas, CIF allows blank/comment lines, and long UTF-8 log tails stay valid", async () => {
    const { fake, app } = await lab();
    const { id, ids } = await entry(fake, { "secret.log": "classified\n" });
    await app.call("remote.pin", { entityType: "experiments", id });
    // Remove upload upstream and refresh detail: peek must not disclose the removed attachment from the older pin
    fake.uploads.splice(
      fake.uploads.findIndex((u) => u.id === ids[0]),
      1,
    );
    await app.call("remote.view", { entityType: "experiments", id, refresh: true });
    await expect(peek(app, id, ids[0]!)).rejects.toThrow(/not known/);

    // Excel: shared-string amplification is capped by MAX_CELLS with more: true, and t="str" formula without <v> is counted uncalculated
    const big = "A".repeat(32_767);
    const cells = Array.from({ length: 100 }, () => `<c t="s"><v>0</v></c>`).join("");
    const rowsXml = Array.from({ length: 3 }, (_, r) => `<row r="${r + 1}">${cells}</row>`).join("");
    const bounded = await office(
      "big.xlsx",
      xlsxOf({
        "xl/sharedStrings.xml": `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>${big}</t></si></sst>`,
        "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`,
      }),
    );
    if (bounded.kind !== "xlsx") throw new Error(bounded.kind);
    const totalChars = bounded.sheets[0]!.rows.flat().reduce((n, s) => n + s.length, 0);
    expect(totalChars).toBeLessThanOrEqual(4.5 * 1024 * 1024);
    expect(bounded.sheets[0]!.more).toBe(true);

    const strFormula = await office(
      "f.xlsx",
      xlsxOf({
        "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="str"><f>A2&amp;B2</f></c><c r="B1"><f>1+1</f><v/></c></row></sheetData></worksheet>`,
      }),
    );
    if (strFormula.kind !== "xlsx") throw new Error(strFormula.kind);
    expect(strFormula.sheets[0]!.uncalculated).toBe(2);
    expect(strFormula.sheets[0]!.rows[0]).toEqual(["=A2&B2", "=1+1"]);

    // CIF with blank lines and comments inside loop_ keeps all atoms
    const cifBuf = Buffer.from(
      `data_nacl\n_cell_length_a 5.64\n_cell_length_b 5.64\n_cell_length_c 5.64\nloop_\n_atom_site_type_symbol\n_atom_site_fract_x\nNa 0.0\n\n# comment\nCl 0.5\n`,
    );
    const cifPeek = await peekFile("nacl.cif", cifBuf.length, async (o, l) => cifBuf.subarray(o, o + l));
    expect(cifPeek.facts).toContainEqual({ kind: "formula", value: "Cl Na" });
    expect(cifPeek.facts).toContainEqual({ kind: "atoms", count: 2, asymmetric: true });

    // Long single-line UTF-8 log (>8 KiB without newline) aligns to UTF-8 boundary without Shift_JIS mojibake
    const longLog = Buffer.from("あ".repeat(4000));
    const logPeek = await peekFile("calc.out", longLog.length, async (o, l) => longLog.subarray(o, o + l));
    expect(logPeek.excerpt).toMatch(/^あ+$/);
  });
});
