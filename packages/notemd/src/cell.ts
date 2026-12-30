export type Vec = [number, number, number];
export interface Cell {
  /** a, b and c in Å. */
  vectors: [Vec, Vec, Vec];
  /** Along which of them the structure repeats. */
  periodic: [boolean, boolean, boolean];
}
export interface Frame {
  /** What the file says of it in free words, such as its energy. */
  title?: string;
  elements: string[];
  /** Three numbers per atom, in Å. */
  xyz: Float64Array;
  cell?: Cell;
  /** First atom, second atom, order; where the file itself says so. */
  bonds?: [number, number, number][];
}

/** By atomic number, from hydrogen on. */
export const ELEMENTS =
  "H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og".split(
    " ",
  );
const KNOWN = new Set(ELEMENTS);
export const isElement = (s: string) => KNOWN.has(s);

const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const volumeOf = ([a, b, c]: Cell["vectors"]) => dot(a, cross(b, c));
/** Rows that turn a position into fractions of the cell; the length of one is 1 / the distance of its faces. */
export function reciprocal(v: Cell["vectors"]): Cell["vectors"] {
  const [a, b, c] = v;
  return [cross(b, c), cross(c, a), cross(a, b)].map((r) => r.map((x) => x / volumeOf(v))) as Cell["vectors"];
}
export const cartesian = ([a, b, c]: Cell["vectors"], f: ArrayLike<number>): Vec =>
  [0, 1, 2].map((k) => f[0]! * a[k]! + f[1]! * b[k]! + f[2]! * c[k]!) as Vec;

const RAD = Math.PI / 180;
/** a along x, b in the xy plane. */
export function cellVectors(a: number, b: number, c: number, al: number, be: number, ga: number): Cell["vectors"] {
  // cos 90° is not quite 0
  const cos = (deg: number) => (deg === 90 ? 0 : Math.cos(deg * RAD));
  const sin = Math.sin(ga * RAD);
  const y = (cos(al) - cos(be) * cos(ga)) / sin;
  return [
    [a, 0, 0],
    [b * cos(ga), b * sin, 0],
    [c * cos(be), c * y, c * Math.sqrt(Math.max(0, 1 - cos(be) ** 2 - y ** 2))],
  ];
}
/** a, b, c and α, β, γ. */
export function cellParameters([a, b, c]: Cell["vectors"]): number[] {
  const angle = (u: Vec, v: Vec) => Math.acos(dot(u, v) / Math.sqrt(dot(u, u) * dot(v, v))) / RAD;
  return [...[a, b, c].map((v) => Math.sqrt(dot(v, v))), angle(b, c), angle(a, c), angle(a, b)];
}
export const PERIODIC: Cell["periodic"] = [true, true, true];
/** `undefined` for what encloses no space or repeats nowhere. */
export const cellOf = (vectors: Cell["vectors"], periodic = PERIODIC): Cell | undefined =>
  Math.abs(volumeOf(vectors)) > 1e-6 && periodic.includes(true) ? { vectors, periodic } : undefined;
