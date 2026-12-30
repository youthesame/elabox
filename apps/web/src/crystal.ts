import type { AtomSpec, CylinderSpec, GLViewer } from "3dmol";
import {
  cartesian,
  cellVectors,
  covalentBonds,
  elementOf,
  periodicBonds,
  type Cell,
  type Frame,
  type StructureFormat,
  type Vec,
  type Volume,
} from "@elabox/notemd";

export type Lib = typeof import("3dmol/build/3Dmol.es6-min.js");
type Bonds = NonNullable<Frame["bonds"]>;
export type Quaternion = [number, number, number, number];
const TAU = Math.PI * 2;

/** The elements as CCDC Mercury colours them; the others as Jmol does. */
const COLORS: Record<string, string> = {
  C: "#8F9297",
  H: "#E8ECF0",
  N: "#8090E6",
  O: "#E61E1E",
  S: "#F2C618",
  F: "#84D957",
  Cl: "#1CD01C",
  Br: "#A62929",
  I: "#940094",
  P: "#FF8000",
  B: "#FFB5B5",
  Si: "#D8B48A",
  Se: "#FFA100",
  Li: "#B578F0",
  Na: "#AB5CF2",
  K: "#8F40D4",
  Mg: "#8AFF00",
  Ca: "#3DFF00",
  Al: "#BFA6A6",
  Ti: "#BFC2C7",
  Fe: "#E06633",
  Co: "#F090A0",
  Ni: "#50D050",
  Cu: "#C88033",
  Zn: "#7D80B0",
  Pd: "#006985",
  Pt: "#D0D0E0",
  Au: "#FFD123",
};
/** Atoms of which only the number of their type is known: type 1, type 2 and so on. */
const TYPE_COLORS = ["#7A8CA8", "#C97B5A", "#5E9E82", "#B58BB8", "#C2A24A", "#5FA3B8"];
export const AXIS_COLORS = ["#D1495B", "#2A9D67", "#3778BF"] as const;
const EDGE_COLOR = "#94A3B8";

const shifted = (p: ArrayLike<number>, by: Vec, i: number): Vec => [
  p[i * 3]! + by[0],
  p[i * 3 + 1]! + by[1],
  p[i * 3 + 2]! + by[2],
];

const MAX_PACKED = 20_000;
/**
 * Every molecule in one piece, with its centre in the cell, however the faces of the cell cut it. Atoms of a
 * network without end stay in the cell. `null` when there is no molecule, or the file knows its bonds itself.
 */
export function packed(frame: Frame): Frame | null {
  const { cell, elements } = frame;
  const near = frame.bonds || elements.length > MAX_PACKED ? null : periodicBonds(frame);
  if (!cell || !near) return null;
  const { fractions, bonds } = near;
  const next: { to: number; by: Vec }[][] = elements.map(() => []);
  for (const { i, j, by } of bonds) {
    next[i]!.push({ to: j, by });
    next[j]!.push({ to: i, by: by.map((x) => 0 - x) as Vec });
  }

  const xyz = new Float64Array(elements.length * 3);
  const moved: (Vec | undefined)[] = elements.map(() => undefined);
  let whole = false;
  for (let start = 0; start < elements.length; start++) {
    if (moved[start]) continue;
    moved[start] = [0, 0, 0];
    const molecule = [start];
    let ends = true;
    for (const i of molecule)
      for (const { to, by } of next[i]!) {
        const at = by.map((x, k) => x + moved[i]![k]!) as Vec;
        const before = moved[to];
        // the same atom, but in another cell: this goes on without end
        if (before) ends &&= before.every((x, k) => x === at[k]);
        else {
          moved[to] = at;
          molecule.push(to);
        }
      }
    whole ||= ends && molecule.length > 1;
    const place = (i: number) => fractions[i]!.map((x, k) => (ends ? x + moved[i]![k]! : x));
    // a centre on a face, as of a molecule about an inversion, belongs to the lower side
    const home = cell.periodic.map((repeats, k) => {
      const mean = molecule.reduce((sum, i) => sum + place(i)[k]!, 0) / molecule.length;
      return repeats && ends ? Math.floor(mean + 1e-3) : 0;
    });
    for (const i of molecule) {
      const at = place(i).map((x, k) => x - home[k]!);
      xyz.set(cartesian(cell.vectors, at), i * 3);
    }
  }
  return whole ? { ...frame, xyz } : null;
}

/** `counts` cells of the structure along a, b and c, with the bonds between the atoms that are there. */
export function repeated(frame: Frame, counts: Vec): Frame & { bonds: Bonds } {
  const { cell, elements } = frame;
  const n = elements.length;
  const shifts: Vec[] = [];
  const along = (k: number) => (cell?.periodic[k] ? counts[k]! : 1);
  for (let a = 0; a < along(0); a++)
    for (let b = 0; b < along(1); b++)
      for (let c = 0; c < along(2); c++) shifts.push(cell ? cartesian(cell.vectors, [a, b, c]) : [0, 0, 0]);
  const all: Frame = {
    ...frame,
    elements: shifts.flatMap(() => elements),
    xyz: Float64Array.from(shifts.flatMap((by) => elements.flatMap((_, i) => shifted(frame.xyz, by, i)))),
  };
  const bonds = frame.bonds
    ? shifts.flatMap((_, s) => frame.bonds!.map(([i, j, order]): Bonds[number] => [i + s * n, j + s * n, order]))
    : covalentBonds(all).map(({ i, j }): Bonds[number] => [i, j, 1]);
  return { ...all, bonds };
}

/** Atoms for 3Dmol.js. A hydrogen left out takes its bonds along, so no half of one stays. */
export function atomsOf(lib: Lib, { elements, xyz, bonds }: Frame & { bonds: Bonds }, hydrogens: boolean): AtomSpec[] {
  const jmol = lib.elementColors.Jmol as Record<string, number>;
  const atoms = elements.map((elem, index): AtomSpec => {
    const [x, y, z] = shifted(xyz, [0, 0, 0], index);
    const type = /^T(\d+)$/.exec(elem);
    const color = COLORS[elem] ?? (type ? TYPE_COLORS[(Number(type[1]) - 1) % TYPE_COLORS.length] : jmol[elem]);
    return { elem, x, y, z, index, bonds: [], bondOrder: [], ...(color !== undefined && { color }) };
  });
  for (const [i, j, order] of bonds)
    for (const [from, to] of [
      [i, j],
      [j, i],
    ] as const) {
      atoms[from]!.bonds!.push(to);
      atoms[from]!.bondOrder!.push(order);
    }
  return hydrogens ? atoms : atoms.filter((a) => a.elem !== "H");
}

/** The corners of all cells shown. */
export function corners({ vectors, periodic }: Cell, counts: Vec): Vec[] {
  const ends = counts.map((n, k) => (periodic[k] ? [0, n] : [0]));
  return ends[0]!.flatMap((a) => ends[1]!.flatMap((b) => ends[2]!.map((c) => cartesian(vectors, [a, b, c]))));
}

/** The borders of all cells shown, thin and grey, and the axes from the origin in the colours of Mercury; `bold`: so much thicker. */
export function cellLines({ vectors, periodic }: Cell, counts: Vec, bold = 1): CylinderSpec[] {
  const point = ([x, y, z]: Vec) => ({ x, y, z });
  const line = (from: Vec, to: Vec, color: string, radius: number): CylinderSpec => ({
    start: point(cartesian(vectors, from)),
    end: point(cartesian(vectors, to)),
    color,
    radius: radius * bold,
    fromCap: 1,
    toCap: 1,
  });
  const lines: CylinderSpec[] = [];
  for (const k of [0, 1, 2]) {
    if (!periodic[k]) continue;
    const [u, v] = [(k + 1) % 3, (k + 2) % 3] as const;
    for (let i = 0; i <= (periodic[u] ? counts[u]! : 0); i++)
      for (let j = 0; j <= (periodic[v] ? counts[v]! : 0); j++) {
        const from: Vec = [0, 0, 0];
        from[u] = i;
        from[v] = j;
        const to: Vec = [...from];
        to[k] = counts[k]!;
        lines.push(line(from, to, EDGE_COLOR, 0.025));
      }
  }
  for (const k of [0, 1, 2]) {
    const end: Vec = [0, 0, 0];
    end[k] = 1;
    if (periodic[k]) lines.push(line([0, 0, 0], end, AXIS_COLORS[k]!, 0.055));
  }
  return lines;
}

/** Turns the structure so that axis 0, 1 or 2 points at the eye: c is up, or b when one looks along c. */
export function lookAlong(vectors: Cell["vectors"], axis: number): Quaternion {
  const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const unit = (v: Vec) => v.map((x) => x / Math.hypot(...v)) as Vec;
  const eye = unit(vectors[axis]!);
  const other = vectors[axis === 2 ? 1 : 2]!;
  const up = unit(other.map((x, k) => x - eye[k]! * dot(other, eye)) as Vec);
  const right: Vec = [
    up[1] * eye[2] - up[2] * eye[1],
    up[2] * eye[0] - up[0] * eye[2],
    up[0] * eye[1] - up[1] * eye[0],
  ];
  // the rows of the rotation, as a quaternion by its largest part
  const [[a, b, c], [d, e, f], [g, h, i]] = [right, up, eye];
  const parts: Quaternion[] = [
    [1 + a - e - i, d + b, g + c, h - f],
    [d + b, 1 + e - a - i, h + f, c - g],
    [g + c, h + f, 1 + i - a - e, d - b],
    [h - f, c - g, d - b, 1 + a + e + i],
  ];
  const best = parts.reduce((p, q, k) => (q[k]! > p[parts.indexOf(p)]! ? q : p));
  return best.map((x) => x / Math.hypot(...best)) as Quaternion;
}
const turned = ([x, y, z, w]: Quaternion, [a, b, c]: Vec): Vec => {
  const [p, q, r] = [2 * (y * c - z * b), 2 * (z * a - x * c), 2 * (x * b - y * a)];
  return [a + w * p + y * r - z * q, b + w * q + z * p - x * r, c + w * r + x * q - y * p];
};

const FOV = 20;
const CAMERA = 150;
/** Parallel projection, so that the near and the far face of a cell lie on each other. */
export function flatten(v: GLViewer) {
  v.setCameraParameters({ fov: FOV, z: CAMERA });
  v.setProjection("orthographic");
}
/** Looks at `points` from `turn`, as near as they all stay in view with `margin` Å around them. */
export function fit(v: GLViewer, box: HTMLElement, points: Vec[], turn: Quaternion, margin: number) {
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  for (const p of points)
    turned(turn, p).forEach((x, k) => {
      low[k] = Math.min(low[k]!, x);
      high[k] = Math.max(high[k]!, x);
    });
  const half = low.map((x, k) => (high[k]! - x) / 2 + margin);
  const back: Quaternion = [-turn[0], -turn[1], -turn[2], turn[3]];
  const center = turned(back, low.map((x, k) => (x + high[k]!) / 2) as Vec);
  const aspect = box.clientWidth / box.clientHeight || 1;
  const distance = Math.max(half[0]!, half[1]! * aspect) / Math.tan((FOV / 360) * TAU);
  v.zoomTo(); // how deep the scene is
  v.setView([-center[0], -center[1], -center[2], CAMERA - distance, ...turn]);
}

const EVERYTHING = {
  multimodel: true,
  frames: true,
  keepH: true,
  doAssembly: true,
  duplicateAssemblyAtoms: true,
  normalizeAssembly: true,
};
/** Files whose bonds 3Dmol.js knows, or that are too rich to be read here: proteins. */
export function readWithLib(lib: Lib, format: StructureFormat, text: string): Frame[] {
  const models = lib.Parsers[format]!(text, EVERYTHING) as AtomSpec[][] & {
    modelData?: { cryst?: Record<"a" | "b" | "c" | "alpha" | "beta" | "gamma", number> }[];
  };
  let sharedCell: Cell | undefined;
  return models.flatMap((atoms, m) => {
    if (!atoms.length) return [];
    const at = new Map(atoms.map((a, i) => [a.index ?? i, i]));
    const cryst = models.modelData?.[m]?.cryst;
    // 1 Å: what stands in a PDB file for no crystal
    const ownCell: Cell | undefined =
      cryst && cryst.a > 1
        ? {
            vectors: cellVectors(cryst.a, cryst.b, cryst.c, cryst.alpha, cryst.beta, cryst.gamma),
            periodic: [true, true, true],
          }
        : undefined;
    sharedCell ??= ownCell;
    const cell = ownCell ?? sharedCell;
    return [
      {
        elements: atoms.map((a) => elementOf(a.elem ?? "")),
        xyz: Float64Array.from(atoms.flatMap((a) => [a.x!, a.y!, a.z!])),
        bonds: atoms.flatMap((a, i) =>
          (a.bonds ?? []).flatMap((b, k): Bonds => {
            const j = at.get(b);
            return j !== undefined && j > i ? [[i, j, a.bondOrder?.[k] ?? 1]] : [];
          }),
        ),
        ...(cell && { cell }),
      },
    ];
  });
}

export type Extent = readonly [low: number, high: number];
/** Whether a surface at `level` runs through values from `low` to `high`. */
export const crosses = ([low, high]: Extent, level: number) => low < level && high > level;
/** The level a grid is first shown at: 0.02, or lower where nothing would be seen of it, or else one between its values. */
export function firstLevelOf(extent: Extent): string {
  const [low, high] = extent;
  const seen = (level: number) => crosses(extent, level) || crosses(extent, -level);
  const usual = [0.02, 0.002].find(seen);
  if (usual || low === high) return String(usual ?? 0.02);
  const between = low < 0 && high > 0 ? Math.max(-low, high) * 0.35 : Math.abs(low + high) / 2;
  return String([2, 4, 8].map((digits) => Number(between.toPrecision(digits))).find(seen) ?? between);
}

/** Bounding corners in Å of voxels whose magnitude reaches `level` (or of the whole grid when none do). */
export function volumeBounds(
  { size: [nx, ny, nz], origin, steps: [a, b, c] }: Volume,
  values: Float32Array,
  level: number,
): Vec[] {
  let x0 = Infinity,
    y0 = Infinity,
    z0 = Infinity,
    x1 = -1,
    y1 = -1,
    z1 = -1;
  if (level > 0) {
    let idx = 0;
    for (let ix = 0; ix < nx; ix++)
      for (let iy = 0; iy < ny; iy++)
        for (let iz = 0; iz < nz; iz++, idx++)
          if (Math.abs(values[idx]!) >= level) {
            if (ix < x0) x0 = ix;
            if (ix > x1) x1 = ix;
            if (iy < y0) y0 = iy;
            if (iy > y1) y1 = iy;
            if (iz < z0) z0 = iz;
            if (iz > z1) z1 = iz;
          }
  }
  if (x1 < 0) return [];
  const xs = [Math.max(0, x0 - 1), Math.min(nx - 1, x1 + 1)];
  const ys = [Math.max(0, y0 - 1), Math.min(ny - 1, y1 + 1)];
  const zs = [Math.max(0, z0 - 1), Math.min(nz - 1, z1 + 1)];
  return xs.flatMap((ix) =>
    ys.flatMap((iy) =>
      zs.map((iz): Vec => [
        origin[0] + ix * a[0] + iy * b[0] + iz * c[0],
        origin[1] + ix * a[1] + iy * b[1] + iz * c[1],
        origin[2] + ix * a[2] + iy * b[2] + iz * c[2],
      ]),
    ),
  );
}

/** One orbital as 3Dmol.js draws its surfaces. */
export function volumeData(lib: Lib, { size, origin, steps: [a, b, c] }: Volume, values: Float32Array<ArrayBuffer>) {
  const data = new lib.VolumeData("", "");
  data.size = { x: size[0], y: size[1], z: size[2] };
  data.data = values;
  data.matrix = new lib.Matrix4(
    a[0],
    b[0],
    c[0],
    origin[0],
    a[1],
    b[1],
    c[1],
    origin[1],
    a[2],
    b[2],
    c[2],
    origin[2],
    0,
    0,
    0,
    1,
  );
  return data;
}
