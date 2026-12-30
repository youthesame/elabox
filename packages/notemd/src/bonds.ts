import { ELEMENTS, cartesian, reciprocal, type Frame, type Vec } from "./cell.ts";

/** Covalent radii in Å from hydrogen to curium: Cordero et al., Dalton Trans. 2008, 2832. */
const RADII = [
  0.31, 0.28, 1.28, 0.96, 0.84, 0.76, 0.71, 0.66, 0.57, 0.58, 1.66, 1.41, 1.21, 1.11, 1.07, 1.05, 1.02, 1.06, 2.03,
  1.76, 1.7, 1.6, 1.53, 1.39, 1.39, 1.32, 1.26, 1.24, 1.32, 1.22, 1.22, 1.2, 1.19, 1.2, 1.2, 1.16, 2.2, 1.95, 1.9, 1.75,
  1.64, 1.54, 1.47, 1.46, 1.42, 1.39, 1.45, 1.44, 1.42, 1.39, 1.39, 1.38, 1.39, 1.4, 2.44, 2.15, 2.07, 2.04, 2.03, 2.01,
  1.99, 1.98, 1.98, 1.96, 1.94, 1.92, 1.92, 1.89, 1.9, 1.87, 1.87, 1.75, 1.7, 1.62, 1.51, 1.44, 1.41, 1.36, 1.36, 1.32,
  1.45, 1.46, 1.48, 1.4, 1.5, 1.5, 2.6, 2.21, 2.15, 2.06, 2, 1.96, 1.9, 1.87, 1.8, 1.69,
];
/** Ions, which hold no molecule together. */
const IONIC = new Set("Li Na K Rb Cs Fr Be Mg Ca Sr Ba Ra".split(" "));
const RADIUS = new Map(RADII.map((r, i) => [ELEMENTS[i]!, IONIC.has(ELEMENTS[i]!) ? 0 : r]));
const radiiOf = (elements: string[]) => elements.map((e) => RADIUS.get(e) ?? 0);

const TOLERANCE = 1.18;
/** Two atoms this near, in Å, are one and the same; no bond is shorter or longer than these. */
const [SAME, SHORT, CLASH, LONG] = [0.4, 0.8, 1.35, 3.6];
const limit = (radii: number, clashes = false) => Math.min(LONG, Math.max(clashes ? CLASH : SHORT, radii * TOLERANCE));

/** Many more than the atoms of any real structure have; atoms that lie on each other would have them without end. */
export const MAX_CONTACTS = 500_000;
/** Atoms near enough to be bonded, `i < j`, and how far they are apart in Å. */
export interface Contact {
  i: number;
  j: number;
  d: number;
}
/** `clashes`: also those that can only be there one at a time, and ions. Throws when there are over `MAX_CONTACTS`. */
export function contacts({ elements, xyz }: Pick<Frame, "elements" | "xyz">, clashes = false): Contact[] {
  const radii = radiiOf(elements);
  const size = limit(2 * radii.reduce((a, b) => Math.max(a, b), 0), clashes);
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  xyz.forEach((x, n) => {
    low[n % 3] = Math.min(low[n % 3]!, x);
    high[n % 3] = Math.max(high[n % 3]!, x);
  });
  const [nx, ny] = low.map((x, k) => Math.floor((high[k]! - x) / size) + 3) as [number, number];
  const bins = new Map<number, number[]>();
  const found: Contact[] = [];
  let near = 0;
  radii.forEach((r, j) => {
    if (!r && !clashes) return;
    const [x, y, z] = [xyz[j * 3]!, xyz[j * 3 + 1]!, xyz[j * 3 + 2]!];
    const bin = [x, y, z].map((v, k) => Math.floor((v - low[k]!) / size) + 1) as Vec;
    const at = (a: number, b: number, c: number) => bin[0] + a + nx * (bin[1] + b + ny * (bin[2] + c));
    for (const a of [-1, 0, 1])
      for (const b of [-1, 0, 1])
        for (const c of [-1, 0, 1])
          for (const i of bins.get(at(a, b, c)) ?? []) {
            const d = Math.hypot(xyz[i * 3]! - x, xyz[i * 3 + 1]! - y, xyz[i * 3 + 2]! - z);
            if (d > limit(radii[i]! + r, clashes)) continue;
            if (++near > MAX_CONTACTS) throw new Error("原子が密集しすぎているため、結合を判定できません。");
            if (clashes || d > SAME) found.push({ i, j, d });
          }
    const own = bins.get(at(0, 0, 0));
    if (own) own.push(j);
    else bins.set(at(0, 0, 0), [j]);
  });
  return found;
}

/** Of the contacts, those that are bonds: a hydrogen has one, to the nearest atom that is free for it. */
function saturated<T extends Contact>(elements: string[], found: T[]): T[] {
  const taken = new Set<number>();
  return found
    .toSorted((a, b) => a.d - b.d)
    .filter(({ i, j }) => {
      const hydrogens = [i, j].filter((k) => elements[k] === "H");
      if (hydrogens.some((k) => taken.has(k))) return false;
      hydrogens.forEach((k) => taken.add(k));
      return true;
    })
    .sort((a, b) => a.i - b.i || a.j - b.j);
}

/** The covalent bonds within these atoms, by their distances. */
export const covalentBonds = (frame: Pick<Frame, "elements" | "xyz">) => saturated(frame.elements, contacts(frame));

const MAX_SPAN = 4;
const MAX_IMAGES = 120_000;
export interface PeriodicContact extends Contact {
  /** The cell atom `j` is in, seen from that of atom `i`. */
  by: Vec;
}
/**
 * `contacts` of a crystal, also across the faces of its cell, each once; `fractions`: the atoms brought into the cell.
 * `null` without a cell, or with more atoms around it than can be looked at.
 */
export function periodicContacts(
  { elements, xyz, cell }: Frame,
  clashes = false,
): { fractions: Vec[]; found: PeriodicContact[] } | null {
  const inverse = cell && reciprocal(cell.vectors);
  if (!cell || !inverse!.flat().every(Number.isFinite)) return null;
  const n = elements.length;
  const fractions = Array.from({ length: n }, (_, i) => {
    const p = xyz.subarray(i * 3, i * 3 + 3);
    return inverse!.map((r, k) => {
      const f = r[0] * p[0]! + r[1] * p[1]! + r[2] * p[2]!;
      return cell.periodic[k] ? f - Math.floor(f) : f;
    }) as Vec;
  });
  // with every atom of the cells around that is near enough to be bonded into this one
  const reach = limit(2 * radiiOf(elements).reduce((a, b) => Math.max(a, b), 0), clashes);
  const margin = inverse!.map((r) => reach * Math.hypot(...r));
  const span = margin.map((m, k) => (cell.periodic[k] ? Math.ceil(m) : 0)) as Vec;
  if (n > MAX_IMAGES || span.some((s) => s > MAX_SPAN)) return null;
  const images = fractions.map((at, of) => ({ of, at, by: [0, 0, 0] as Vec }));
  const range = (s: number) => Array.from({ length: 2 * s + 1 }, (_, k) => k - s);
  for (const a of range(span[0]))
    for (const b of range(span[1]))
      for (const c of range(span[2])) {
        const by: Vec = [a, b, c];
        if (!by.some(Boolean)) continue;
        for (const [of, f] of fractions.entries()) {
          const at = f.map((x, k) => x + by[k]!) as Vec;
          if (!at.every((x, k) => !by[k] || (x > -margin[k]! && x < 1 + margin[k]!))) continue;
          if (images.length >= MAX_IMAGES) return null;
          images.push({ of, at, by });
        }
      }
  const all = contacts(
    {
      elements: images.map(({ of }) => elements[of]!),
      xyz: Float64Array.from(images.flatMap(({ at }) => cartesian(cell.vectors, at))),
    },
    clashes,
  );
  // the same pair is met from either side of a face
  const once = new Map<string, PeriodicContact>();
  for (const { i, j, d } of all) {
    if (i >= n) continue;
    const { of, by } = images[j]!;
    const back = of < i || (of === i && by.find(Boolean)! < 0);
    const c = back ? { i: of, j: i, d, by: by.map((x) => 0 - x) as Vec } : { i, j: of, d, by };
    once.set(`${c.i} ${c.j} ${c.by.join()}`, c);
  }
  return { fractions, found: [...once.values()] };
}

/** The covalent bonds of a crystal. */
export function periodicBonds(frame: Frame) {
  const near = periodicContacts(frame);
  return near && { fractions: near.fractions, bonds: saturated(frame.elements, near.found) };
}
