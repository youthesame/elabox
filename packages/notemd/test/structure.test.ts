import { describe, expect, test } from "vitest";
import {
  MAX_CONTACTS,
  READERS,
  cellParameters,
  contacts,
  covalentBonds,
  cubeHead,
  cubeValues,
  elementOf,
  periodicBonds,
  periodicContacts,
  resolveRef,
  structureFormat,
  type Frame,
} from "../src/index.ts";

const round = (v: ArrayLike<number>) => Array.from(v, (x) => +x.toFixed(3) + 0);
const cellOf = (f: Frame | undefined) => f?.cell && round(cellParameters(f.cell.vectors));
const CUBIC = "_cell_length_a 4.00(1)\n_cell_length_b 4\n_cell_length_c 4\n";

test("a structure is known by its extension or by the name VASP gives it, a file of another kind is none", () => {
  for (const [name, format] of Object.entries({
    "a.CIF": "cif",
    "m.mcif": "cif",
    POSCAR: "vasp",
    "research:POSCAR": "vasp",
    "research:p/CONTCAR": "vasp",
    "run/POSCAR_300K": "vasp",
    "CONTCAR.relaxed": "vasp",
    XDATCAR_2: "vasp",
    "si.vasp": "vasp",
    "a.poscar": "vasp",
    "a.xdatcar": "vasp",
    "md.extxyz": "xyz",
    "npt.lammpstrj": "lammps",
    "homo.cub": "cube",
    "a.mol": "sdf",
    "a.pdbqt": "pdbqt",
    "POSCAR.png": null,
    "POSCAR_notes.md": null,
    myPOSCAR: null,
    "a.constructor": null,
  }))
    expect(structureFormat(name), name).toBe(format);
  expect(["Na+", "CL1", "Fe_pv", "26", "D", "C_R", "T2"].map(elementOf)).toEqual([
    "Na",
    "Cl",
    "Fe",
    "Fe",
    "H",
    "C",
    "T2",
  ]);
});

test("a file beside a Markdown file of the research folder is in the research folder", () => {
  expect(resolveRef("research:p", "fig.png")).toBe("research:p/fig.png");
  expect(resolveRef("research:p/q", "../fig.png")).toBe("research:p/fig.png");
  expect(resolveRef("research:", "p/fig.png")).toBe("research:p/fig.png");
  expect(resolveRef("research:p", "../../n.md")).toBe("research:../n.md");
});

describe("CIF", () => {
  test("without labels, every operation fills the cell, and an atom on a special position is there once", () => {
    const [f] = READERS.cif(
      `data_x\n${CUBIC}loop_\n_space_group_symop_id\n_space_group_symop_operation_xyz\n1 'x, y, z'\n2 -x,-y,-z\n3 1/2+x,y+0.5,z\n4 '-x+1/2, -y+1/2, -z'\nloop_\n_atom_site_type_symbol\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\nNa+ 0 0 0\nCl- 0.1(2) 0.2 0.3 # one\n\nH ? . .\n`,
    );
    expect(f!.elements.join(" ")).toBe("Na Na Cl Cl Cl Cl");
    expect(round(f!.xyz)).toEqual([0, 0, 0, 2, 2, 0, 0.4, 0.8, 1.2, 3.6, 3.2, 2.8, 2.4, 2.8, 1.2, 1.6, 1.2, 2.8]);
    expect(cellOf(f)).toEqual([4, 4, 4, 90, 90, 90]);
  });
  test("a molecule the file completes by itself is not doubled; without operations the atoms are as listed", () => {
    const sites =
      "loop_\n_atom_site_label\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\nS1 .1 .1 .1\nS1B -.1 -.1 -.1\n";
    const inversion = "loop_\n_symmetry_equiv_pos_as_xyz\nx,y,z\n-x,-y,-z\n";
    expect(READERS.cif(`data_a\n${CUBIC}${inversion}${sites}`)[0]!.elements).toEqual(["S", "S"]);
    expect(READERS.cif(`data_a\n${CUBIC}${sites}`)[0]!.elements).toEqual(["S", "S"]);
  });
  test("magnetic operations and centerings, text fields, several blocks, disorder", () => {
    const site = (more = "", value = "") =>
      `loop_\n_atom_site_label\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\n${more}Fe1 0 0 0 ${value}\n`;
    const frames = READERS.cif(
      `data_none\n_note\n;\nloop_\n_atom_site_label\n;\ndata_m\n${CUBIC}loop_\n_space_group_symop_magn_operation_xyz\nx,y,z,+1\nloop_\n_space_group_symop_magn_centering_xyz\nx,y,z,+1\nx+1/2,y+1/2,z+1/2,-1\n${site()}data_d\n${CUBIC}${site("_atom_site_disorder_group\n", "2")}`,
    );
    expect(frames.map((f) => f.elements)).toEqual([["Fe", "Fe"], ["Fe"]]);
    // sites 0.07 Å apart are two; of the ways a part can be, one is there
    const [disordered] = READERS.cif(
      `data_dis\n_cell_length_a 10\n_cell_length_b 10\n_cell_length_c 10\nloop_\n_atom_site_type_symbol\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\n_atom_site_disorder_group\nC 0 0 0 1\nC .004 .004 .004 2\nC .004 .004 .004 1\n`,
    );
    expect(disordered!.elements).toEqual(["C", "C"]);
    expect(round(disordered!.xyz).slice(3)).toEqual([0.04, 0.04, 0.04]);
  });

  const SITES = ["label", "fract_x", "fract_y", "fract_z", "occupancy", "disorder_assembly", "disorder_group"];
  const crystal = (sites: string, ops = "x,y,z") =>
    READERS.cif(
      `data_x\n_cell_length_a 10\n_cell_length_b 10\n_cell_length_c 10\nloop_\n_symmetry_equiv_pos_as_xyz\n${ops}\nloop_\n${SITES.map((n) => `_atom_site_${n}\n`).join("")}${sites}\n`,
    )[0]!;
  const degrees = (f: Frame) => {
    const { bonds } = periodicBonds(f)!;
    return f.elements.map((_, i) => bonds.reduce((n, b) => n + Number(b.i === i) + Number(b.j === i), 0));
  };
  /** A CF3 on a carbon, turned by 60° in its second way. */
  const cf3 = (assembly: string, first: string, second: string, x = 0) =>
    `C1 ${x} 0 0 1 . .\nC2 ${x} 0 .152 1 . .\n${[
      [0.127, 0, first],
      [-0.0635, 0.11, first],
      [-0.0635, -0.11, first],
      [-0.127, 0, second],
      [0.0635, 0.11, second],
      [0.0635, -0.11, second],
    ]
      .map(([dx, y, way]) => `F ${x + Number(dx)} ${y} -.045 ${way}`)
      .join("\n")}`.replaceAll("ASM", assembly);

  test("of a part that is disordered only the major way is there, so its parent keeps its four bonds", () => {
    const fluorines = (f: Frame) =>
      [...f.xyz].filter((_, i) => i % 3 === 0 && f.elements[i / 3] === "F").map((x) => +x.toFixed(2));
    const minor = crystal(cf3("A", ".3(1) ASM 1", ".7(1) ASM 2"));
    expect(degrees(minor)).toEqual([4, 1, 1, 1, 1]);
    expect(fluorines(minor)).toEqual([8.73, 0.64, 0.64]);
    // as often as each other, or not said how often: the first by its name
    for (const how of [".5", "?"])
      expect(fluorines(crystal(cf3(".", `${how} . 2`, `${how} . 1`))), how).toEqual([8.73, 0.64, 0.64]);
    // every assembly for itself, and a group without another way is no choice
    const two = crystal(
      `${cf3("A", ".6 ASM 1", ".4 ASM 2")}\n${cf3("B", ".4 ASM 1", ".6 ASM 2", 0.5)}\nO .5 .5 .5 .1 C 2`,
    );
    expect(two.elements.join(" ")).toBe("C C F F F C C F F F O");
    expect(degrees(two)).toEqual([4, 1, 1, 1, 1, 4, 1, 1, 1, 1, 0]);
  });

  test("a molecule disordered about a symmetry element is there once for each place, whole, even when a site is shifted by a cell", () => {
    // chlorobenzene without its ring: C–C–Cl over an inversion centre at 0 and at 1/2
    const lying = "C .03 0 0 .5 . -1\nC -.12 0 0 .5 . -1\nCl .12 .14 0 .5 . -1";
    const f = crystal(`${lying}\nO .5 .25 0 1 . .`, "x,y,z\n-x,-y,-z\nx+1/2,y+1/2,z+1/2\n1/2-x,1/2-y,1/2-z");
    expect(f.elements.toSorted().join(" ")).toBe("C C C C Cl Cl O O O O");
    expect(degrees(f).toSorted((a, b) => a - b)).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 2, 2]);
    // shifting one atom of a PART -1 chain by ±1 or +2 cells keeps the fragment united (no orphan atom)
    for (const shift of [0, 1, -1, 2]) {
      const chain = crystal(
        `C1 .03 0 0 .5 . -1\nC2 ${shift - 0.12} 0 0 .5 . -1\nO1 ${0.12 + shift} .14 0 .5 . -1`,
        "x,y,z\n-x,-y,-z",
      );
      expect(chain.elements.toSorted().join(" "), `shift=${shift}`).toBe("C C O");
    }
    // distant unlabelled assemblies (PART 1/2, PART 3/4, and PART -1) keep each site's major part
    const independent = crystal("C .1 .1 .1 .7 . 1\nN .1 .1 .1 .3 . 2\nO .6 .6 .6 .6 . 3\nS .6 .6 .6 .4 . 4", "x,y,z");
    expect(independent.elements).toEqual(["C", "O"]);
    const withNegative = crystal("C .4 .4 .4 .4 . 1\nN .4 .4 .4 .6 . 2\nO .02 0 0 .5 . -1", "x,y,z\n-x,-y,-z");
    expect(withNegative.elements.toSorted()).toEqual(["N", "N", "O"]);
    // copies that do not touch each other are all there
    expect(crystal("Br .2 .2 .2 .5 . -1", "x,y,z\n-x,-y,-z").elements).toEqual(["Br", "Br"]);
    expect(crystal("Na .01 0 0 .5 . -1", "x,y,z\n-x,-y,-z").elements).toEqual(["Na"]);
  });

  test("a named assembly is resolved by its name alone: a site without one that lies between two joins neither", () => {
    const major = crystal(
      "C1 .15 .50 .5 .7 A 1\nC2 .45 .50 .5 .6 B 2\nC3 .30 .50 .5 .5 . 3\nC4 .15 .55 .5 .3 A 2\nC5 .45 .55 .5 .4 B 1",
    );
    expect(round(major.xyz)).toEqual([1.5, 5, 5, 4.5, 5, 5, 3, 5, 5]);
    // nor is one that lies on a named part taken for another way of it
    const beside = crystal("C1 .1 .1 .1 .3 A 1\nC2 .1 .15 .1 .7 A 2\nN1 .1 .1 .1 .9 . 1\nN2 .1 .15 .1 .1 . 2");
    expect(beside.elements).toEqual(["C", "N"]);
  });

  test("in a large cell too, an atom on a special position of a part that is disordered about it is there once", () => {
    const at = (n: number) => (n * 0.05 + 0.0125).toFixed(4);
    const sites = Array.from(
      { length: 2300 },
      (_, i) => `C ${at(i % 20)} ${at(Math.floor(i / 20) % 20)} ${at(1 + Math.floor(i / 400))} .5 . -1`,
    );
    const [f] = READERS.cif(
      `data_x\n_cell_length_a 60\n_cell_length_b 60\n_cell_length_c 60\nloop_\n_symmetry_equiv_pos_as_xyz\nx,y,z\n-x,-y,-z\nloop_\n${SITES.map((n) => `_atom_site_${n}\n`).join("")}O 0 0 0 .5 . -1\n${sites.join("\n")}\n`,
    );
    expect(f!.elements.filter((e) => e === "O")).toHaveLength(1);
    expect(f!.elements).toHaveLength(4601);
    // it is the atoms near its faces that make a cell too large, not the cells around it
    expect(periodicContacts(f!)).not.toBeNull();
  });

  test("atoms that lie on each other are given up on at once, not paired without end", () => {
    const n = 20_000;
    const xyz = Float64Array.from(Array.from({ length: n }, (_, i) => [5 + (i % 2), 5, 5]).flat());
    const dense = { elements: Array<string>(n).fill("C"), xyz };
    const t0 = performance.now();
    for (const clashes of [false, true]) expect(() => contacts(dense, clashes)).toThrow(/密集/);
    // all of them in one place are no bonds, and as many to look at
    expect(() => contacts({ ...dense, xyz: new Float64Array(n * 3) })).toThrow(/密集/);
    const cell = {
      vectors: [
        [10, 0, 0],
        [0, 10, 0],
        [0, 0, 10],
      ],
      periodic: [true, true, true],
    } as Frame["cell"];
    expect(() => periodicContacts({ ...dense, cell }, true)).toThrow(/密集/);
    // listed one after the other, no two of them are the same site
    expect(() =>
      crystal(Array.from({ length: n }, (_, i) => `C ${(i * 1e-6).toFixed(6)} 0 0 .5 A${i} 1`).join("\n")),
    ).toThrow(/密集/);
    expect(performance.now() - t0).toBeLessThan(5000);
    // a close-packed metal, which has the most neighbours of all, is far from it
    const fcc = Array.from({ length: 40_000 }, (_, i) => [i % 40, Math.floor(i / 40) % 40, Math.floor(i / 1600)]);
    const gold = fcc.map(([a, b, c]) => [a! + b!, b! + c!, c! + a!].map((x) => x * 2.04));
    const near = contacts({ elements: gold.map(() => "Au"), xyz: Float64Array.from(gold.flat()) });
    expect(near.length).toBeGreaterThan(200_000);
    expect(near.length).toBeLessThan(MAX_CONTACTS / 2);
  });

  test("bonds by covalent radii: one for a hydrogen, none for an ion, and those over the faces of a cell", () => {
    const pairs = (xyz: string) =>
      covalentBonds(READERS.xyz(`${xyz.split("\n").length}\n\n${xyz}`)[0]!).map((b) => [b.i, b.j]);
    expect(pairs("C 0 0 0\nH 1.09 0 0\nC 2.25 0 0")).toEqual([[0, 1]]); // the nearer of two
    expect(pairs("H 0 0 0\nH .74 0 0\nH 1.6 0 0")).toEqual([[0, 1]]);
    expect(pairs("C 0 0 0\nH 2.1 0 0\nK 0 2.6 0\nT1 0 0 1\nC .3 0 0")).toEqual([]);
    expect(pairs("Fe 0 0 0\nC 2.05 0 0\nI 0 2.6 0\nC 0 4.7 0")).toEqual([
      [0, 1],
      [0, 2],
      [2, 3],
    ]);
    const fcc = [
      [0, 0, 0],
      [0, 0.5, 0.5],
      [0.5, 0, 0.5],
      [0.5, 0.5, 0],
    ];
    const diamond = [...fcc, ...fcc.map((p) => p.map((x) => x + 0.25))].map((p) => p.join(" ")).join("\n");
    expect(degrees(READERS.vasp(`Si\n5.43\n1 0 0\n0 1 0\n0 0 1\nSi\n8\nDirect\n${diamond}\n`)[0]!)).toEqual(
      Array(8).fill(4),
    );
    // two atoms to a cell: each is bonded to its neighbour in three cells
    const graphene = "C\n1\n2.46 0 0\n-1.23 2.1304 0\n0 0 15\nC\n2\nDirect\n.3333 .6667 .5\n.6667 .3333 .5\n";
    expect(degrees(READERS.vasp(graphene)[0]!)).toEqual([3, 3]);
  });
});

describe("VASP", () => {
  const head = (scale: string) => `NaCl\n${scale}\n2 0 0\n0 2 0\n0 0 2\nNa Cl\n1 1\n`;
  test("Direct and Cartesian, Selective dynamics, a volume or three factors for a scale", () => {
    const [direct] = READERS.vasp(`${head("2.0")}Selective dynamics\nDirect\n0 0 0 T T F\n.5 .5 .5 F F F\n\n0 0 0\n`);
    expect(direct).toMatchObject({ elements: ["Na", "Cl"], title: "NaCl" });
    expect(round(direct!.xyz)).toEqual([0, 0, 0, 2, 2, 2]);
    const [volume] = READERS.vasp(`${head("-64")}Cartesian\n0 0 0\n1 1 1\n`);
    expect(cellOf(volume)).toEqual([4, 4, 4, 90, 90, 90]);
    expect(round(volume!.xyz)).toEqual([0, 0, 0, 2, 2, 2]);
    expect(cellOf(READERS.vasp(`${head("1 2 3")}Direct\n0 0 0\n1 1 1\n`)[0])).toEqual([2, 4, 6, 90, 90, 90]);
  });
  test("without a line of elements they are in the first line, or only numbered", () => {
    const old = (title: string) =>
      READERS.vasp(`${title}\n1\n2 0 0\n0 2 0\n0 0 2\n1 2\nDirect\n0 0 0\n0 0 .5\n.5 0 0\n`)[0]!;
    expect(old("Ti O").elements).toEqual(["Ti", "O", "O"]);
    expect(old("my crystal").elements).toEqual(["T1", "T2", "T2"]);
    expect(READERS.vasp("Test\n1\n2 0 0\n0 2 0\n0 0 2\n1\nDirect\n0 0 0\n")[0]!.elements).toEqual(["T1"]);
    // Truncated huge atom count header does not allocate
    expect(READERS.vasp("Bad\n1\n2 0 0\n0 2 0\n0 0 2\nC\n999999999\nDirect\n0 0 0\n")).toEqual([]);
  });
  test("XDATCAR with one cell for all steps or one for each, Direct or Cartesian; a step still being written is left out", () => {
    const step = (n: number, x: string) => `Direct configuration=     ${n}\n${x} 0 0\n.5 .5 .5\n`;
    const fixed = READERS.vasp(`${head("1")}${step(1, "0")}${step(2, ".25")}Direct configuration= 3\n0 0`);
    expect(fixed.map((f) => f.xyz[0])).toEqual([0, 0.5]);
    const free = READERS.vasp(`${head("1")}${step(1, "0")}${head("2")}${step(2, ".25")}`);
    expect(free.map((f) => [f.xyz[0], cellOf(f)![0]])).toEqual([
      [0, 2],
      [1, 4],
    ]);
    const cartStep = READERS.vasp(`NaCl\n2\n3 0 0\n0 3 0\n0 0 3\nNa\n1\nCartesian configuration= 1\n1 0 0\n`);
    expect(round(cartStep[0]!.xyz)).toEqual([2, 0, 0]);
  });
});

test("extended XYZ: the cell, where it repeats, and the columns; plain XYZ has none", () => {
  const f = READERS.xyz(
    `1\nLattice="4 0 0 0 5 0 0 0 6" Properties=id:I:1:species:S:1:pos:R:3 pbc="T T F" energy=-1.5\n7 O 1 2 3\n\n1\nlast\nH 0 0 1\n2\ncut\nH 0 0 0\n`,
  );
  expect(f).toHaveLength(2);
  expect(f[0]).toMatchObject({ elements: ["O"], cell: { periodic: [true, true, false] } });
  expect(round(f[0]!.xyz)).toEqual([1, 2, 3]);
  expect(cellOf(f[0])).toEqual([4, 5, 6, 90, 90, 90]);
  expect(f[1]!.cell).toBeUndefined();
  expect(READERS.xyz(`1\nLattice="4 0 0 0 5 0 0 0 6" pbc="F F F"\nO 0 0 0\n`)[0]!.cell).toBeUndefined();
  expect(READERS.xyz(`1\nProperties=id:I:1:Z:I:1:pos:R:3\n1 8 0 0 0\n`)[0]!.elements).toEqual(["O"]);
});

test("LAMMPS: tilted boxes, nonperiodic scaled boxes, interleaved columns, elements or the number of a type", () => {
  const dump = (bounds: string, atoms: string) =>
    `ITEM: TIMESTEP\n0\nITEM: NUMBER OF ATOMS\n1\nITEM: BOX BOUNDS ${bounds}\nITEM: ATOMS ${atoms}\n`;
  const frames = READERS.lammps(
    dump("pp pp ff\n-2 2\n-2 2\n0 4", "id type element xu yu zu\n1 1 C 0 1 2") +
      dump("xy xz yz pp pp pp\n0 5 1\n0 4 0\n0 4 0", "id type xs ys zs\n1 2 0 .5 .5") +
      dump("ff ff ff\n-5 5\n-10 10\n-15 15", "id element xs vx ys vy zs vz\n1 O 0.5 99 0.5 88 0.5 77") +
      dump("pp pp pp\n0 4\n0 4\n0 4", "id type x y z"),
  );
  expect(frames.slice(0, 2).map((f) => [f.elements[0], round(f.xyz), f.cell!.periodic[2]])).toEqual([
    ["C", [2, 3, 2], false],
    ["T2", [0.5, 2, 2], true],
  ]);
  expect([frames[2]!.elements, round(frames[2]!.xyz), frames[2]!.cell]).toEqual([["O"], [5, 10, 15], undefined]);
  expect(frames[1]!.cell!.vectors).toEqual([
    [4, 0, 0],
    [1, 4, 0],
    [0, 0, 4],
  ]);
});

test("GROMACS: nm, elements by name, the tilted box, no massless sites, several frames", () => {
  const atom = (res: string, name: string, x: number) =>
    `    1${res.padEnd(5)}${name.padStart(5)}    1${[x, 0.1, 0].map((v) => v.toFixed(3).padStart(8)).join("")}`;
  const atoms = [
    atom("SOL", "OW", 0.1),
    atom("SOL", "MW", 0),
    atom("LIG", "CA", 0.2),
    atom("CA", "CA", 0.3),
    atom("LIG", "CL1", 0),
  ];
  const text = `t= 0.0\n    5\n${atoms.join("\n")}\n   1 2 3 0 0 0.5 0 0 0\n`;
  const [f, ...more] = READERS.gro(text + text);
  expect(more).toHaveLength(1);
  expect(f).toMatchObject({ elements: ["O", "C", "Ca", "Cl"], title: "t= 0.0" });
  expect(round(f!.xyz).slice(0, 3)).toEqual([1, 1, 0]);
  expect(f!.cell!.vectors).toEqual([
    [10, 0, 0],
    [5, 20, 0],
    [0, 0, 30],
  ]);
});

test("archives of Materials Studio and GULP, in three or two dimensions, and of Tinker", () => {
  const atom = "C1 1.0 2.0 3.0 CORE 1 c C 0.1\n";
  const biosym = (pbc: string) =>
    `!BIOSYM archive 3\nPBC=ON\n${`title -1.0\n!DATE\n${pbc}\n${atom}end\nend\n`.repeat(2)}`;
  const three = READERS.arc(biosym("PBC 4 5 6 90 90 120 (P1)"));
  expect(three.map(cellOf)).toEqual([
    [4, 5, 6, 90, 90, 120],
    [4, 5, 6, 90, 90, 120],
  ]);
  expect(three[0]!.elements).toEqual(["C"]);
  expect(READERS.arc(biosym("PBC 4 5 90 P 1"))[0]!.cell!.periodic).toEqual([true, true, false]);
  expect(READERS.arc(biosym(""))[0]!.cell).toBeUndefined();
  const tinker = "2 water\n 10 10 10 90 90 90\n 1 OW -5 0 0 1 2\n 2 HW 0 0 0 2 1\n";
  expect(READERS.arc(tinker + tinker)).toHaveLength(2);
  expect(round(READERS.arc(tinker)[0]!.xyz)).toEqual([0, 5, 5, 5, 5, 5]);
});

test("cubes: Bohr or Å, one field or several orbitals, and an end that is missing", () => {
  const cube = (atoms: number, unit: number, more: string) =>
    `HOMO\nmade\n${atoms} 0 0 0\n${unit * 2} 1 0 0\n${unit * 1} 0 1 0\n${unit * 2} 0 0 1\n8 8 0 0 1\n${more}`;
  const one = cube(1, 1, "1.0D-1 2 3\n4\n");
  const head = cubeHead(one);
  expect(head.frame).toMatchObject({ elements: ["O"], title: "HOMO" });
  expect(round(head.frame.xyz)).toEqual([0, 0, 0.529]);
  expect(head.volume).toMatchObject({ size: [2, 1, 2], orbitals: [1] });
  expect(cubeValues(one, head).map(round)).toEqual([[0.1, 2, 3, 4]]);
  const two = cube(-1, -1, "2 5 6\n1 -1 2 -2 3 -3 4 -4\n");
  expect(cubeHead(two).volume).toMatchObject({
    orbitals: [5, 6],
    steps: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  });
  expect(cubeValues(two, cubeHead(two)).map(round)).toEqual([
    [1, 2, 3, 4],
    [-1, -2, -3, -4],
  ]);
  const cut = cube(1, 1, "1 2 3");
  expect(() => cubeValues(cut, cubeHead(cut))).toThrow(/途中/);
  expect(() => cubeHead("H\n\n99999999 0 0 0\n1 1 0 0\n1 0 1 0\n1 0 0 1\n")).toThrow();
  expect(() => cubeHead("H\n\n1 0 0 0\n4000 1 0 0\n4000 0 1 0\n4000 0 0 1\n1 1 0 0 0\n")).toThrow(
    /大きすぎる|読み取れません/,
  );
});
