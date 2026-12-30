import { READERS, cartesian, type Frame, type Vec } from "@elabox/notemd";
import { expect, test } from "vitest";
import * as lib from "3dmol/build/3Dmol.es6-min.js";
import {
  AXIS_COLORS,
  atomsOf,
  cellLines,
  corners,
  firstLevelOf,
  fit,
  flatten,
  lookAlong,
  packed,
  readWithLib,
  repeated,
  volumeBounds,
  type Extent,
} from "../src/crystal.ts";
import { addLobes } from "../src/Molecule.tsx";

const cell = (n: number): Frame["cell"] => ({
  vectors: [
    [n, 0, 0],
    [1, n, 0],
    [0, 0, n],
  ],
  periodic: [true, true, true],
});
const at = (f: Frame, i: number) => [...f.xyz.subarray(i * 3, i * 3 + 3)] as Vec;
const apart = (f: Frame, i: number, j: number) => Math.hypot(...at(f, i).map((x, k) => x - at(f, j)[k]!));

test("a molecule cut by the faces of its cell is whole again, with its centre inside; ions stay where they are", () => {
  const { vectors } = cell(8)!;
  // water about the corner of the cell, and an ion
  const water: Frame = {
    elements: ["O", "H", "H", "Na"],
    xyz: Float64Array.from([
      ...cartesian(vectors, [0.99, 0.99, 0]),
      ...cartesian(vectors, [0.1, 0.99, 0]),
      ...cartesian(vectors, [0.99, 0.1, 0]),
      ...cartesian(vectors, [0.9, 0.95, 0.02]),
    ]),
    cell: cell(8)!,
  };
  expect(repeated(water, [1, 1, 1]).bonds).toEqual([]);
  const whole = packed(water)!;
  expect([apart(whole, 0, 1), apart(whole, 0, 2)].every((d) => d < 1)).toBe(true);
  expect(repeated(whole, [1, 1, 1]).bonds).toHaveLength(2);
  expect(at(whole, 3)).toEqual(at(water, 3));
  const eight = repeated(whole, [2, 2, 2]);
  expect([eight.elements.length, eight.bonds.length]).toEqual([32, 16]);
});

test("a network without end is no molecule, and stays as it is around one", () => {
  const silicon: Frame = { elements: ["Si"], xyz: new Float64Array(3), cell: { ...cell(2.3)! } };
  expect(packed(silicon)).toBeNull();
  const degenerate: Frame = {
    elements: ["C"],
    xyz: new Float64Array(3),
    cell: {
      vectors: [
        [1e-6, 0, 0],
        [0, 10, 0],
        [0, 0, 10],
      ],
      periodic: [true, true, true],
    },
  };
  expect(packed(degenerate)).toBeNull();
  expect(repeated(silicon, [2, 1, 1]).bonds).toHaveLength(1);
  // a carbon chain along a, which has no end, and a methane cut by a face
  const vectors: Vec[] = [
    [2.55, 0, 0],
    [0, 12, 0],
    [0, 0, 12],
  ];
  const chain: Frame = {
    elements: ["C", "C", "C", "H"],
    xyz: Float64Array.from([0.6, 2, 2, 1.875, 2.85, 2, 1, 11.8, 6, 1, 0.8, 6]),
    cell: { vectors: vectors as [Vec, Vec, Vec], periodic: [true, true, true] },
  };
  const whole = packed(chain)!;
  expect([0, 1, 2].map((i) => at(whole, i).map((x) => +x.toFixed(6)))).toEqual([
    [0.6, 2, 2],
    [1.875, 2.85, 2],
    [1, 11.8 - 12, 6].map((x) => +x.toFixed(6)),
  ]);
  expect(apart(whole, 2, 3)).toBeCloseTo(1);
});

/** Abrahams, Robertson & White (1949), with hydrogens at 1.08 Å: P 21/a, both molecules about an inversion centre. */
const NAPHTHALENE = `data_naphthalene
_cell_length_a 8.24
_cell_length_b 6.00
_cell_length_c 8.66
_cell_angle_beta 122.9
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
test("herringbone naphthalene: two whole molecules, and no bond between them", () => {
  const cut = READERS.cif(NAPHTHALENE)[0]!;
  const whole = packed(cut)!;
  /** The molecules by size, and how many bonds each element has. */
  const seen = (f: ReturnType<typeof repeated>) => {
    const next = f.elements.map((): number[] => []);
    for (const [i, j] of f.bonds) {
      next[i]!.push(j);
      next[j]!.push(i);
    }
    const met = new Set<number>();
    const sizes = f.elements.flatMap((_, start) => {
      if (met.has(start)) return [];
      const molecule = [start];
      met.add(start);
      for (const i of molecule)
        for (const j of next[i]!)
          if (!met.has(j)) {
            met.add(j);
            molecule.push(j);
          }
      return [molecule.length];
    });
    const degrees = (e: string) => [...new Set(next.flatMap((n, i) => (f.elements[i] === e ? [n.length] : [])))];
    return { sizes, C: degrees("C"), H: degrees("H") };
  };
  expect(seen(repeated(whole, [1, 1, 1]))).toEqual({ sizes: [18, 18], C: [3], H: [1] });
  expect(seen(repeated(whole, [2, 2, 2]))).toEqual({ sizes: Array(16).fill(18), C: [3], H: [1] });
  // as the atoms lie in the cell, molecules are cut, and still no atom has a bond too many
  const loose = seen(repeated(cut, [2, 2, 2]));
  expect(Math.max(...loose.sizes)).toBe(18);
  expect([Math.max(...loose.C), Math.max(...loose.H)]).toEqual([3, 1]);
  // what the viewer is given is what it draws
  const model = new lib.GLModel(0, {});
  const atoms = atomsOf(lib, repeated(whole, [1, 1, 1]), true);
  model.addAtoms(atoms);
  expect(model.selectedAtoms({}).map((a) => a.bonds)).toEqual(atoms.map((a) => a.bonds));
});

test("a hydrogen left out leaves no bond behind; colours of Mercury, of Jmol, and of types without a name", () => {
  const f = READERS.xyz("4\n\nC 0 0 0\nH 1 0 0\nU 9 0 0\nT1 20 0 0\n")[0]!;
  const scene = repeated(f, [3, 3, 3]); // it has no cell to repeat
  const atoms = atomsOf(lib, scene, true);
  expect(atoms.map((a) => [a.elem, a.bonds])).toEqual([
    ["C", [1]],
    ["H", [0]],
    ["U", []],
    ["T1", []],
  ]);
  expect(atoms.map((a) => a.color)).toEqual(["#8F9297", "#E8ECF0", lib.elementColors.Jmol.U, "#7A8CA8"]);
  const model = new lib.GLModel(0, {});
  model.addAtoms(atomsOf(lib, scene, false));
  expect(model.selectedAtoms({}).map((a) => [a.elem, a.bonds])).toEqual([
    ["C", []],
    ["U", []],
    ["T1", []],
  ]);
});

test("the cells are framed in grey with the axes in red, green and blue; a slab only where it repeats", () => {
  const lines = cellLines(cell(4)!, [2, 1, 1]);
  expect(lines).toHaveLength(4 + 6 + 6 + 3);
  expect(lines.slice(-3).map((l) => [l.color, l.radius])).toEqual(AXIS_COLORS.map((c) => [c, 0.055]));
  expect(lines[0]).toMatchObject({ start: { x: 0, y: 0, z: 0 }, end: { x: 8, y: 0, z: 0 }, radius: 0.025, toCap: 1 });
  expect(cellLines({ ...cell(4)!, periodic: [true, true, false] }, [1, 1, 3])).toHaveLength(4 + 2);
});

test("looking along an axis it points at the eye, with c up, or b along c", () => {
  const { vectors } = cell(4)!;
  const seen = (axis: number, v: Vec) => {
    const turn = new lib.Matrix4().setRotationFromQuaternion(new lib.Quaternion(...lookAlong(vectors, axis)));
    return new lib.Vector3(...v).applyMatrix4(turn);
  };
  for (const axis of [0, 1, 2]) {
    const eye = seen(axis, vectors[axis]!);
    expect([eye.x, eye.y].every((d) => Math.abs(d) < 1e-9) && eye.z > 0, `axis ${axis}`).toBe(true);
    const up = seen(axis, vectors[axis === 2 ? 1 : 2]!);
    expect(Math.abs(up.x) < 1e-9 && up.y > 0, `up of ${axis}`).toBe(true);
  }
});

test("all points stay in view, with a margin and no nearer than needed, in a wide, a square and a high viewer", () => {
  const { vectors, periodic } = cell(4)!;
  const shapes: Record<string, Vec[]> = {
    cell: corners({ vectors, periodic }, [3, 1, 1]),
    wide: [
      [-9, 0, 0],
      [9, 1, 0],
    ],
    high: [
      [5, -9, 2],
      [6, 9, 3],
    ],
  };
  for (const [shape, points] of Object.entries(shapes))
    for (const aspect of [2, 1, 0.5])
      for (const turn of [[0, 0, 0, 1] as const, lookAlong(vectors, 0)]) {
        // 3Dmol.js itself says what its camera sees, without a canvas
        const camera = { position: { z: 0 }, right: 0, top: 0, updateProjectionMatrix() {} };
        const v = Object.assign(Object.create(lib.GLViewer.prototype), {
          camera,
          ASPECT: aspect,
          slabNear: -50,
          slabFar: 50,
          config: {},
          scene: { fog: {} },
          rotationGroup: { position: { z: 0 } },
          zoomTo() {},
          setProjection() {},
          setView: (at: number[]) => (view = at),
        });
        let view: number[] = [];
        flatten(v);
        fit(v, { clientWidth: 100 * aspect, clientHeight: 100 } as HTMLElement, points, [...turn], 1.5);
        v.rotationGroup.position.z = view[3];
        v.setSlabAndFog();
        const rotation = new lib.Matrix4().setRotationFromQuaternion(new lib.Quaternion(...view.slice(4)));
        /** The margin that is left on the narrower side, in Å. */
        const left = (axis: "x" | "y", half: number) =>
          half -
          Math.max(
            ...points.map(([x, y, z]) =>
              Math.abs(new lib.Vector3(x + view[0]!, y + view[1]!, z + view[2]!).applyMatrix4(rotation)[axis]),
            ),
          );
        const free = Math.min(left("x", camera.right), left("y", camera.top));
        expect(free, `${shape} at ${aspect}`).toBeCloseTo(1.5);
      }
});

test("a grid is first shown at a level that runs through it, on the side its values lie, and nowhere else", () => {
  const volume = { size: [1, 1, 2] as Vec, origin: [0, 0, 0] as Vec, steps: cell(1)!.vectors, orbitals: [1] };
  /** The surfaces drawn of values from `low` to `high`. */
  const shown = (low: number, high: number, level?: string) => {
    const extent: Extent = [low, high];
    const drawn: number[] = [];
    const viewer = { addIsosurface: (_data: object, { isoval }: { isoval: number }) => drawn.push(isoval) };
    const first = level ?? firstLevelOf(extent);
    addLobes(lib, viewer as never, volume, Float32Array.of(low, high), extent, Number(first));
    return [first, drawn];
  };
  expect(shown(-0.1, 0.1)).toEqual(["0.02", [0.02, -0.02]]);
  expect(shown(0, 0.03)).toEqual(["0.02", [0.02]]);
  expect(shown(-0.008, 0.008)).toEqual(["0.002", [0.002, -0.002]]);
  expect(shown(-0.005, 0.005)).toEqual(["0.002", [0.002, -0.002]]);
  expect(shown(-0.0004, 0.0004)).toEqual(["0.00014", [0.00014, -0.00014]]);
  // all of one sign: neither usual level is between its values
  expect(shown(0.03, 0.04)).toEqual(["0.035", [0.035]]);
  expect(shown(-0.04, -0.03)).toEqual(["0.035", [-0.035]]);
  expect(shown(0.03, 0.0301)).toEqual(["0.03005", [0.03005]]); // not rounded out of them
  expect(shown(0.03, 0.04, "0.02")).toEqual(["0.02", []]);
  expect(shown(0.05, 0.05)).toEqual(["0.02", []]);
  expect(shown(0, 0)).toEqual(["0.02", []]);
});

test("bond orders, models and the crystal of a file that 3Dmol.js reads", () => {
  const sdf =
    "ethene\n\n\n  2  1  0  0  0  0  0  0  0  0999 V2000\n    0.0000    0.0000    0.0000 C   0  0\n    1.3000    0.0000    0.0000 C   0  0\n  1  2  2  0\nM  END\n$$$$\n";
  expect(readWithLib(lib, "sdf", sdf + sdf).map((f) => f.bonds)).toEqual([[[0, 1, 2]], [[0, 1, 2]]]);
  const atom = (n: number, x: number) =>
    `HETATM${String(n).padStart(5)}  C${n}  LIG A   1    ${x.toFixed(3).padStart(8)}   0.000   0.000  1.00  0.00           C`;
  const model = (n: number) => `MODEL        ${n}\n${atom(1, 0)}\n${atom(2, 1.4)}\nENDMDL\n`;
  const cryst = (a: number) =>
    `CRYST1${[a, a, a].map((x) => x.toFixed(3).padStart(9)).join("")}  90.00  90.00  90.00 P 1           1\n`;
  const frames = readWithLib(lib, "pdb", cryst(10) + model(1) + model(2));
  expect(frames.map((f) => [f.elements, f.bonds])).toEqual([
    [["C", "C"], [[0, 1, 1]]],
    [["C", "C"], [[0, 1, 1]]],
  ]);
  expect(frames[0]!.cell!.vectors[0]).toEqual([10, 0, 0]);
  expect(frames[1]!.cell!.vectors[0]).toEqual([10, 0, 0]);
  expect(readWithLib(lib, "pdb", cryst(1) + model(1))[0]!.cell).toBeUndefined();
  const bounds = volumeBounds(
    {
      size: [3, 1, 1],
      origin: [0, 0, 0],
      steps: [
        [5, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      orbitals: [1],
    },
    Float32Array.from([0, 0, 0.05]),
    0.02,
  );
  expect(Math.max(...bounds.map((p) => p[0]))).toBe(10);
});
