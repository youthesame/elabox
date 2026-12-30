import { contacts, periodicContacts } from "./bonds.ts";
import {
  ELEMENTS,
  PERIODIC,
  cartesian,
  cellOf,
  cellVectors,
  dot,
  isElement,
  reciprocal,
  volumeOf,
  type Cell,
  type Frame,
  type Vec,
} from "./cell.ts";

export interface Volume {
  /** Points along each of the three steps; the last index runs fastest. */
  size: Vec;
  origin: Vec;
  steps: [Vec, Vec, Vec];
  /** Numbers of the orbitals, or one unnamed field. */
  orbitals: number[];
}

/** The element in `Na+`, `CL1`, `Fe_pv` or `26`; what names none is given back as it is. */
export function elementOf(label: string): string {
  if (/^\d+$/.test(label)) return ELEMENTS[Number(label) - 1] ?? label;
  const [first = "", second = ""] = /^[A-Za-z]{1,2}/.exec(label)?.[0] ?? "";
  const one = first.toUpperCase();
  if (isElement(one + second.toLowerCase())) return one + second.toLowerCase();
  return one === "D" ? "H" : isElement(one) ? one : label;
}
const IONS: Record<string, string> = { SOD: "Na", POT: "K", CLA: "Cl", CAL: "Ca", CES: "Cs", LIT: "Li" };
/** The element of an atom of a force field: `CA` is a carbon, unless its residue is the ion itself. */
function elementOfName(name: string, residue = ""): string {
  const letters = name.replace(/^\d+/, "");
  const bare = letters.replace(/[^A-Za-z]/g, "").toUpperCase();
  const ion = bare !== "" && bare === residue.replace(/[^A-Za-z]/g, "").toUpperCase();
  if (ion || /^([A-Z][a-z]|CL|BR)/.test(letters)) return IONS[bare] ?? elementOf(letters);
  return elementOf(letters.slice(0, 1));
}

const words = (line: string | undefined) => line?.trim().split(/\s+/) ?? [];
/** Fortran writes 1.0D-3 too. */
const num = (s: string | undefined) => Number(s?.replace(/d/i, "e") || Number.NaN);
const vec = (w: string[]): Vec => [num(w[0]), num(w[1]), num(w[2])];
const finite = (v: ArrayLike<number>) => Array.from(v).every(Number.isFinite);
const MAX_PARSED_ATOMS = 250_000;
const MAX_SYMOPS = 512;
const MAX_CUBE_ORBITALS = 256;
const MAX_CUBE_POINTS = 16_000_000;

/** `null` when a number is missing: the file is still being written. */
function frameOf(elements: string[], positions: ArrayLike<number>[], cell?: Cell): Frame | null {
  const xyz = new Float64Array(elements.length * 3);
  positions.forEach((p, i) => xyz.set(p, i * 3));
  return elements.length > 0 && positions.length === elements.length && finite(xyz)
    ? { elements, xyz, ...(cell && { cell }) }
    : null;
}

const linesOf = (text: string) => text.split(/\r?\n|\r/);

function readXyz(text: string): Frame[] {
  const lines = linesOf(text);
  const frames: Frame[] = [];
  for (let at = 0; ;) {
    while (lines[at]?.trim() === "") at++;
    const n = Number(lines[at]?.trim() || Number.NaN);
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_PARSED_ATOMS || at + 2 + n > lines.length) break;
    const note = lines[at + 1] ?? "";
    // where ASE says the columns are
    let kind = 0;
    let hasSpecies = false;
    let pos = 1;
    let column = 0;
    const layout = (/\bProperties=(\S+)/i.exec(note)?.[1] ?? "").split(":");
    for (let i = 0; i + 2 < layout.length; i += 3) {
      if (/^(species|elements?)$/i.test(layout[i]!)) {
        kind = column;
        hasSpecies = true;
      } else if (!hasSpecies && /^(z|atomic_numbers?)$/i.test(layout[i]!)) kind = column;
      if (/^(pos|positions)$/i.test(layout[i]!)) pos = column;
      column += Number(layout[i + 2]);
    }
    const box = words(/\bLattice\s*=\s*["{]([^"}]*)["}]/i.exec(note)?.[1]).map(num);
    const pbc = /\bpbc\s*=\s*(?:["{]([^"}]*)["}]|(\S+))/i.exec(note);
    const repeats = pbc && (pbc[1] ?? pbc[2]!).match(/[TF1]|0/gi)?.map((x) => /[T1]/i.test(x));
    const rows = lines.slice(at + 2, at + 2 + n).map(words);
    const frame = frameOf(
      rows.map((r) => elementOf(r[kind] ?? "")),
      rows.map((r) => vec(r.slice(pos))),
      box.length === 9 && finite(box)
        ? cellOf(
            [box.slice(0, 3), box.slice(3, 6), box.slice(6)] as Cell["vectors"],
            repeats?.length === 3 ? (repeats as Cell["periodic"]) : PERIODIC,
          )
        : undefined,
    );
    if (rows.length < n || !frame) break;
    frames.push({ ...frame, title: note.trim() });
    at += n + 2;
  }
  return frames;
}

const STEP = /^\s*(?:(direct|cartesian)\s+)?(configuration|konfig)\s*=/i;
/** POSCAR and CONTCAR, or every step of an XDATCAR, whose cell may be written again for each. */
function readVasp(text: string): Frame[] {
  const lines = linesOf(text);
  const frames: Frame[] = [];
  let elements: string[] = [];
  let vectors: Cell["vectors"] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  let scale: Vec = [1, 1, 1];
  let title = "";
  const head = (at: number): number => {
    title = lines[at]?.trim() ?? "";
    const factors = words(lines[at + 1]).map(num);
    vectors = [2, 3, 4].map((i) => vec(words(lines[at + i]))) as Cell["vectors"];
    const [s = 1] = factors;
    const uniform = s < 0 ? Math.cbrt(-s / Math.abs(volumeOf(vectors))) : s;
    scale =
      finite(factors.slice(0, 3)) && factors.length >= 3 ? (factors.slice(0, 3) as Vec) : [uniform, uniform, uniform];
    vectors = vectors.map((v) => v.map((x, k) => x * scale[k]!)) as Cell["vectors"];
    // before VASP 5 the elements were at best in the first line
    const named = !/^\s*\d/.test(lines[at + 5] ?? "");
    const counts: number[] = [];
    let total = 0;
    for (const w of words(lines[at + (named ? 6 : 5)])) {
      if (!/^\d+$/.test(w)) break;
      const c = Number(w);
      if (!Number.isSafeInteger(c) || c < 1 || total + c > MAX_PARSED_ATOMS) return -1;
      counts.push(c);
      total += c;
    }
    const next = at + (named ? 7 : 6);
    if (!counts.length || next + total > lines.length) return -1;
    const rawSymbols = words(lines[at + (named ? 5 : 0)]);
    const symbols = named ? rawSymbols.map(elementOf) : rawSymbols;
    const known = named || (symbols.length === counts.length && symbols.every(isElement));
    elements = counts.flatMap((n, i) => Array.from({ length: n }, () => (known ? symbols[i] : null) ?? `T${i + 1}`));
    return next;
  };
  for (let at = 0; at < lines.length;) {
    if (frames.length > 0 && !lines[at]!.trim()) {
      at++;
      continue;
    }
    if (frames.length === 0 || !STEP.test(lines[at]!)) {
      at = head(at);
      if (at < 0) break;
      if (/^\s*s/i.test(lines[at] ?? "")) at++; // Selective dynamics
      while (lines[at]?.trim() === "") at++;
    }
    const mode = lines[at++] ?? "";
    if (at + elements.length > lines.length) break;
    const stepMatch = STEP.exec(mode);
    const steps = stepMatch !== null;
    const isCart = steps ? /^c/i.test(stepMatch[1] ?? "") : /^\s*[ck]/i.test(mode);
    const positions = lines.slice(at, at + elements.length).map((l) => {
      const p = vec(words(l));
      return isCart ? p.map((x, k) => x * scale[k]!) : cartesian(vectors, p);
    });
    const frame = frameOf(elements, positions, cellOf(vectors));
    if (!frame) break;
    frames.push({ ...frame, title });
    if (!steps) break; // velocities may follow
    at += elements.length;
  }
  return frames;
}

/** A dump of LAMMPS. Its box may lie anywhere: atoms are given from its corner. */
function readLammps(text: string): Frame[] {
  const lines = linesOf(text);
  const frames: Frame[] = [];
  let count = 0;
  let origin: Vec = [0, 0, 0];
  let boxVectors: Cell["vectors"] | undefined;
  let cell: Cell | undefined;
  for (let at = 0; at < lines.length; at++) {
    const item = lines[at]!;
    if (item.startsWith("ITEM: NUMBER OF ATOMS")) count = Number(lines[at + 1]);
    else if (item.startsWith("ITEM: BOX BOUNDS")) {
      const rows = [1, 2, 3].map((i) => words(lines[at + i]).map(num));
      const flags = item.match(/\b[pfsm]{2}\b/g) ?? [];
      const periodic = flags.length === 3 ? (flags.map((f) => f === "pp") as Cell["periodic"]) : PERIODIC;
      if (/abc origin/.test(item)) {
        origin = rows.map((r) => r[3]) as Vec;
        boxVectors = rows.map((r) => r.slice(0, 3)) as Cell["vectors"];
      } else {
        const [xy = 0, xz = 0, yz = 0] = rows.map((r) => r[2]);
        const [[x0 = 0, x1 = 0], [y0 = 0, y1 = 0], [z0 = 0, z1 = 0]] = rows as [number[], number[], number[]];
        // the bounds enclose the tilted box
        origin = [x0 - Math.min(0, xy, xz, xy + xz), y0 - Math.min(0, yz), z0];
        const right = x1 - Math.max(0, xy, xz, xy + xz);
        boxVectors = [
          [right - origin[0], 0, 0],
          [xy, y1 - Math.max(0, yz) - origin[1], 0],
          [xz, yz, z1 - z0],
        ];
      }
      cell = cellOf(boxVectors, periodic);
    } else if (item.startsWith("ITEM: ATOMS")) {
      if (!Number.isSafeInteger(count) || count < 1 || count > MAX_PARSED_ATOMS || at + 1 + count > lines.length) break;
      const columns = words(item).slice(2);
      const axes = ["x", "y", "z"].map((a) => columns.findIndex((c) => new RegExp(`^${a}(s|u|su)?$`).test(c)));
      if (axes.some((idx) => idx < 0)) break;
      const scaled = axes.map((idx) => Boolean(columns[idx]?.includes("s")));
      const rows = lines.slice(at + 1, at + 1 + count).map(words);
      const element = columns.indexOf("element");
      const type = columns.indexOf("type");
      const frame = frameOf(
        rows.map((r) => {
          const t = r[type] ?? "";
          return element >= 0 ? elementOf(r[element] ?? "") : /^\d+$/.test(t) ? `T${t}` : elementOf(t);
        }),
        rows.map((r) => {
          const raw: Vec = [num(r[axes[0]!]), num(r[axes[1]!]), num(r[axes[2]!])];
          if (scaled.some(Boolean) && boxVectors && finite(boxVectors.flat())) {
            if (scaled.every(Boolean)) return cartesian(boxVectors, raw);
            const mixed = raw.map((v, k) => (scaled[k] ? v : Number.NaN));
            const fromScaled = cartesian(
              boxVectors,
              raw.map((v, k) => (scaled[k] ? v : 0)),
            );
            return mixed.map((_, k) => (scaled[k] ? fromScaled[k]! : raw[k]! - origin[k]!)) as Vec;
          }
          return raw.map((x, k) => x - origin[k]!) as Vec;
        }),
        cell,
      );
      if (rows.length < count || !frame) break;
      frames.push(frame);
      at += count;
    }
  }
  return frames;
}

/** GROMACS, in nm. */
function readGro(text: string): Frame[] {
  const lines = linesOf(text);
  const frames: Frame[] = [];
  for (let at = 0; ;) {
    const n = Number(lines[at + 1]?.trim() || Number.NaN);
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_PARSED_ATOMS || at + 2 + n >= lines.length) break;
    // the width of a column follows from its decimals
    const line = lines[at + 2]!;
    const point = line.indexOf(".", 20);
    const width = line.indexOf(".", point + 1) - point;
    // massless sites of a water model are no atoms
    const rows = lines.slice(at + 2, at + 2 + n).filter((l) => !/^(MW|LP\d*)$/.test(l.slice(10, 15).trim()));
    const box = words(lines[at + 2 + n]).map((w) => num(w) * 10);
    const [ax, by, cz, ay = 0, az = 0, bx = 0, bz = 0, cx = 0, cy = 0] = box as [number, number, number];
    const frame = frameOf(
      rows.map((l) => elementOfName(l.slice(10, 15).trim(), l.slice(5, 10).trim())),
      rows.map((l) => [0, 1, 2].map((k) => num(l.slice(20 + k * width, 20 + (k + 1) * width).trim()) * 10)),
      box.length >= 3 && finite(box)
        ? cellOf([
            [ax, ay, az],
            [bx, by, bz],
            [cx, cy, cz],
          ])
        : undefined,
    );
    if (!frame) break;
    frames.push({ ...frame, title: lines[at]!.trim() });
    at += n + 3;
  }
  return frames;
}

/** An archive of Materials Studio or GULP, also of a slab (`PBC=2D`); or one of Tinker, which has the same extension. */
function readArc(text: string): Frame[] {
  const lines = linesOf(text);
  if (!text.trimStart().startsWith("!BIOSYM")) return readTinker(lines);
  const frames: Frame[] = [];
  let elements: string[] = [];
  let positions: Vec[] = [];
  let cell: Cell | undefined;
  let ended = false;
  const flush = () => {
    const frame = ended && frameOf(elements, positions, cell);
    if (frame) frames.push(frame);
    elements = [];
    positions = [];
    ended = false;
  };
  for (const line of lines) {
    const w = words(line);
    if (line.startsWith("!DATE")) {
      flush();
      cell = undefined;
    } else if (w[0] === "PBC") {
      flush();
      const n = w.slice(1).map(num);
      const slab = !Number.isFinite(n[3]);
      cell = slab
        ? cellOf(cellVectors(n[0]!, n[1]!, 1, 90, 90, n[2]!), [true, true, false])
        : cellOf(cellVectors(...(n.slice(0, 6) as [number, number, number, number, number, number])));
    } else if (/^end$/i.test(w[0]!)) ended = true;
    else if (w.length >= 8 && !line.startsWith("!") && w[4] !== "SHEL" && finite(vec(w.slice(1)))) {
      elements.push(elementOf(w[7]!));
      positions.push(vec(w.slice(1)));
      ended = false;
    }
  }
  flush();
  return frames;
}
function readTinker(lines: string[]): Frame[] {
  const frames: Frame[] = [];
  for (let at = 0; ;) {
    while (lines[at]?.trim() === "") at++;
    const n = Number(words(lines[at])[0] || Number.NaN);
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_PARSED_ATOMS) break;
    const box = words(lines[at + 1]).map(num);
    const boxed = box.length === 6 && finite(box);
    const cell = boxed ? cellOf(cellVectors(...(box as [number, number, number, number, number, number]))) : undefined;
    // its box is centred on the origin
    const middle = cell ? cartesian(cell.vectors, [0.5, 0.5, 0.5]) : [0, 0, 0];
    at += boxed ? 2 : 1;
    if (at + n > lines.length) break;
    const rows = lines.slice(at, at + n).map(words);
    const frame = frameOf(
      rows.map((r) => elementOfName(r[1] ?? "")),
      rows.map((r) => vec(r.slice(2)).map((x, k) => x + middle[k]!)),
      cell,
    );
    if (rows.length < n || !frame) break;
    frames.push(frame);
    at += n;
  }
  return frames;
}

/** Name → values, one for a plain item and one per row for a column of a loop. mmCIF writes `_cell.x` for `_cell_x`: here it is the same. */
export type CifBlock = Map<string, string[]>;
const CIF_TOKEN =
  /(?:^|\n);([\s\S]*?)\n;|'((?:[^'\n]|'(?=\S))*)'(?=\s|$)|"((?:[^"\n]|"(?=\S))*)"(?=\s|$)|#[^\n]*|(\S+)/g;
export function cifBlocks(text: string): CifBlock[] {
  const blocks: CifBlock[] = [];
  let block: CifBlock = new Map();
  let loop: string[] = [];
  let filled = 0;
  let key: string | null = null;
  for (const m of text.replace(/\r\n?/g, "\n").matchAll(CIF_TOKEN)) {
    const word = m[4];
    const value = m[1] ?? m[2] ?? m[3] ?? word;
    if (value === undefined) continue;
    if (word && /^(data_|save_|global_|stop_)/i.test(word)) {
      if (/^data_/i.test(word)) blocks.push((block = new Map()));
      loop = [];
      key = null;
    } else if (word?.toLowerCase() === "loop_") {
      loop = [];
      filled = 0;
      key = "";
    } else if (word?.startsWith("_")) {
      const name = word.toLowerCase().replace(".", "_");
      if (key === "" && filled === 0) loop.push(name);
      else {
        loop = [];
        key = name;
      }
      block.set(name, []);
    } else if (loop.length > 0) block.get(loop[filled++ % loop.length]!)!.push(value);
    else if (key) {
      block.get(key)!.push(value);
      key = null;
    }
  }
  return blocks;
}

/** `1/2+x,-y,z` as three rows of x, y, z and a shift. */
const operation = (s: string) =>
  s
    .toLowerCase()
    .split(",")
    .slice(0, 3)
    .map((part) => {
      const row = [0, 0, 0, 0];
      for (const [, sign, top, bottom = "1", axis] of part
        .replace(/\s/g, "")
        .matchAll(/([+-]?)(?:(\d*\.?\d+)(?:\/(\d+))?)?\*?([xyz])?/g)) {
        if (top === undefined && !axis) continue;
        row[axis ? "xyz".indexOf(axis) : 3]! += ((sign === "-" ? -1 : 1) * Number(top ?? 1)) / Number(bottom);
      }
      return row;
    });
/** Closer than this, in Å, two images are one atom: on a special position, or of a molecule that the file completes by itself. */
const SAME_SITE = 0.05;

/** A site of an asymmetric unit; `group` is empty when it is always there. */
interface Site {
  element: string;
  at: Vec;
  assembly: string;
  group: string;
  occupancy: number;
}

/**
 * Which disordered sites stay: each explicit `_atom_site_disorder_assembly` — and, among the sites that name none, each
 * local cluster of disordered parts that collide or compete on the same parent atom — keeps its highest-occupancy `group`.
 * Distance never joins a named assembly to anything: neither to another one nor to a site without a name.
 * Distant disorder sites (e.g. PART 1/2 here, PART 3/4 or PART -1 over there) never silence one another.
 */
function majorSites(sites: Site[], atoms: { site: number; at: Vec }[], cell?: Cell): Set<number> {
  const disordered = sites.flatMap((s, i) => (s.group ? [i] : []));
  if (disordered.length <= 1) return new Set(sites.map((_, i) => i));
  const parent = sites.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  const join = (a: number, b: number) => {
    if (!sites[a]!.assembly && !sites[b]!.assembly) parent[root(b)] = root(a);
  };
  const named = new Map<string, number>();
  for (const i of disordered) {
    const { assembly } = sites[i]!;
    if (!assembly) continue;
    if (!named.has(assembly)) named.set(assembly, i);
    parent[i] = named.get(assembly)!;
  }
  const frame = frameOf(
    atoms.map((a) => sites[a.site]!.element),
    atoms.map((a) => a.at),
    cell,
  );
  if (frame) {
    const near = (cell ? periodicContacts(frame, true)?.found : undefined) ?? contacts(frame, true);
    const onParent = new Map<number, { site: number; offset: Vec }[]>();
    for (const c of near) {
      const [ai, aj] = [atoms[c.i]!, atoms[c.j]!];
      const [si, sj] = [sites[ai.site]!, sites[aj.site]!];
      const by: Vec = "by" in c ? (c as { by: Vec }).by : [0, 0, 0];
      const shifted = cell
        ? (ai.at.map((_, k) => aj.at[k]! + cartesian(cell.vectors, by)[k]! - ai.at[k]!) as Vec)
        : (ai.at.map((_, k) => aj.at[k]! - ai.at[k]!) as Vec);
      if (si.group && sj.group) {
        join(ai.site, aj.site);
      } else if (!si.group && sj.group) {
        const list = onParent.get(c.i) ?? [];
        list.push({ site: aj.site, offset: shifted });
        onParent.set(c.i, list);
      } else if (si.group && !sj.group) {
        const list = onParent.get(c.j) ?? [];
        list.push({ site: ai.site, offset: shifted.map((x) => -x) as Vec });
        onParent.set(c.j, list);
      }
    }
    for (const list of onParent.values())
      for (let m = 0; m < list.length; m++)
        for (let n = m + 1; n < list.length; n++) {
          const [u, v] = [list[m]!, list[n]!];
          const [su, sv] = [sites[u.site]!, sites[v.site]!];
          if (su.group === sv.group) continue;
          const bothOcc = Number.isFinite(su.occupancy) && Number.isFinite(sv.occupancy);
          const apart = Math.hypot(...u.offset.map((x, k) => x - v.offset[k]!));
          if ((!bothOcc || su.occupancy + sv.occupancy <= 1.05) && apart < 2.45) join(u.site, v.site);
        }
  }
  const clusters = new Map<number, Map<string, number[]>>();
  for (const i of disordered) {
    const r = root(i);
    const s = sites[i]!;
    const ways = clusters.get(r) ?? new Map<string, number[]>();
    const occs = ways.get(s.group) ?? [];
    occs.push(s.occupancy);
    ways.set(s.group, occs);
    clusters.set(r, ways);
  }
  const winner = new Map(
    [...clusters].map(([r, ways]) => {
      const ranked = [...ways].map(([group, all]) => {
        const known = all.filter(Number.isFinite);
        const mean = known.reduce((sum, x) => sum + x, 0) / (known.length || 1);
        return { group, mean: +mean.toFixed(4), first: /^-?[1A]$/i.test(group) };
      });
      return [r, ranked.sort((a, b) => b.mean - a.mean || Number(b.first) - Number(a.first))[0]!.group];
    }),
  );
  return new Set(sites.flatMap((s, i) => (!s.group || winner.get(root(i)) === s.group ? [i] : [])));
}

/** Which atoms belong together, across periodic cell faces too: the number of its molecule for each. */
function fragments(elements: string[], positions: Vec[], cell?: Cell): number[] {
  const of = elements.map((_, i) => i);
  const root = (i: number): number => (of[i] === i ? i : (of[i] = root(of[i]!)));
  const frame = frameOf(elements, positions, cell);
  const edges =
    (cell && frame ? periodicContacts(frame)?.found : undefined) ??
    contacts({ elements, xyz: Float64Array.from(positions.flat()) });
  for (const { i, j } of edges) of[root(j)] = root(i);
  return of.map((_, i) => root(i));
}

/** An atom of the cell; `image`: the copy of a part disordered about a symmetry element that it belongs to. */
interface Placed {
  element: string;
  at: Vec;
  image?: { of: string; op: number; key: string };
}
/** Without the copies of such a part that lie on one already there: only one of them can be. */
function withoutClashes(atoms: Placed[], cell: Cell): Placed[] {
  const copies = atoms.flatMap((a) => (a.image ? [a.image] : []));
  const frame = frameOf(
    atoms.flatMap((a) => (a.image ? [a.element] : [])),
    atoms.flatMap((a) => (a.image ? [a.at] : [])),
    cell,
  );
  if (!frame) return atoms;
  const against = new Map<string, Set<string>>();
  for (const { i, j } of periodicContacts(frame, true)?.found ?? contacts(frame, true)) {
    const [a, b] = [copies[i]!, copies[j]!];
    if (a.of !== b.of || a.op === b.op) continue;
    against.set(a.key, (against.get(a.key) ?? new Set()).add(b.key));
    against.set(b.key, (against.get(b.key) ?? new Set()).add(a.key));
  }
  const kept = new Set<string>();
  for (const { key } of copies.toSorted((a, b) => a.op - b.op))
    if (![...(against.get(key) ?? [])].some((k) => kept.has(k))) kept.add(key);
  return atoms.filter((a) => !a.image || kept.has(a.image.key));
}

/** The content of the whole cell: every site by every symmetry operation, each atom inside the cell. */
function readCif(text: string): Frame[] {
  return cifBlocks(text).flatMap((b) => {
    const site = (name: string) => b.get(`_atom_site_${name}`);
    const number = (s: string | undefined) => num(s?.replace(/\(\d+\)$/, ""));
    const one = (name: string, missing: string) => number(b.get(`_cell_${name}`)?.[0] ?? missing);
    const vectors = cellVectors(
      one("length_a", ""),
      one("length_b", ""),
      one("length_c", ""),
      one("angle_alpha", "90"),
      one("angle_beta", "90"),
      one("angle_gamma", "90"),
    );
    const cell = finite(vectors.flat()) ? cellOf(vectors) : undefined;
    const rows = cell && reciprocal(cell.vectors);
    const ops = (...names: string[]) => {
      const list = names.map((n) => b.get(n)).find((v) => v?.length) ?? ["x,y,z"];
      if (list.length > MAX_SYMOPS) throw new Error("対称操作が多すぎるため、表示できません。");
      return list.map(operation);
    };
    const centers = ops("_space_group_symop_magn_centering_xyz");
    const rawOps = ops(
      "_space_group_symop_operation_xyz",
      "_symmetry_equiv_pos_as_xyz",
      "_space_group_symop_magn_operation_xyz",
    );
    if (centers.length * rawOps.length > MAX_SYMOPS) throw new Error("対称操作が多すぎるため、表示できません。");
    const apply = (op: number[][], p: number[]) => op.map((r) => r[0]! * p[0]! + r[1]! * p[1]! + r[2]! * p[2]! + r[3]!);
    const all = rawOps.flatMap((op) => centers.map((c) => (p: number[]) => apply(c, apply(op, p))));
    const inside = (x: number) => {
      const f = x - Math.floor(x);
      return f > 1 - 1e-5 ? 0 : f;
    };

    const names = site("type_symbol") ?? site("label") ?? [];
    if (names.length > MAX_PARSED_ATOMS) throw new Error("原子数が多すぎるため、表示できません。");
    const word = (name: string, i: number) => site(name)?.[i]?.replace(/^[.?]$/, "") ?? "";
    const point = (kind: string, i: number) => ["x", "y", "z"].map((k) => number(site(`${kind}_${k}`)?.[i])) as Vec;
    const listed: Site[] = names.flatMap((name, i) => {
      const f = point("fract", i);
      const at = cell && finite(f) ? cartesian(cell.vectors, f) : point("cartn", i);
      if (!finite(at) || (cell && site("calc_flag")?.[i] === "dum")) return [];
      const [assembly, group] = [word("disorder_assembly", i), word("disorder_group", i)];
      return [{ element: elementOf(name), at, assembly, group, occupancy: number(site("occupancy")?.[i]) }];
    });
    if (!cell || !rows) {
      const keep = majorSites(
        listed,
        listed.map((s, site) => ({ site, at: s.at })),
      );
      const kept = listed.filter((_, i) => keep.has(i));
      const frame = frameOf(
        kept.map((s) => s.element),
        kept.map((s) => s.at),
      );
      return frame ? [frame] : [];
    }

    const reach = rows.map((r) => SAME_SITE * Math.hypot(...r));
    const bins = reach.map((r) => (r > 0 && r < 0.25 ? Math.max(4, Math.min(64, Math.floor(1 / r))) : 1));
    const makeGrid = () => {
      const grid = new Map<string, Vec[]>();
      /** Whether an atom is there already: on a special position every operation leads to the same few places. */
      return (kind: string, at: Vec) => {
        const [b0, b1, b2] = at.map((x, j) => Math.floor(x * bins[j]!) % bins[j]!) as Vec;
        const step = (n: number, m: number) => (m === 1 ? [0] : [(n - 1 + m) % m, n, (n + 1) % m]);
        for (const i0 of step(b0, bins[0]!))
          for (const i1 of step(b1, bins[1]!))
            for (const i2 of step(b2, bins[2]!))
              for (const o of grid.get(`${kind}|${i0},${i1},${i2}`) ?? []) {
                const df = at.map((x, j) => x - o[j]! - Math.round(x - o[j]!));
                if (df.some((d, j) => Math.abs(d) >= reach[j]!)) continue;
                const dc = cartesian(cell.vectors, df);
                if (dot(dc, dc) < SAME_SITE * SAME_SITE) return true;
              }
        const key = `${kind}|${b0},${b1},${b2}`;
        const bucket = grid.get(key);
        if (bucket) bucket.push(at);
        else grid.set(key, [at]);
        return false;
      };
    };
    let sites = listed;
    if (listed.some((s) => s.group)) {
      const probe: { site: number; at: Vec }[] = [];
      const seen = makeGrid();
      listed.forEach((s, idx) => {
        const f = rows.map((r) => dot(r, s.at));
        const of = `${s.assembly}|${s.group}`;
        for (const op of all) {
          const at = op(f).map(inside) as Vec;
          if (seen(`${s.element}|${of}`, at)) continue;
          if (probe.length >= MAX_PARSED_ATOMS) break;
          probe.push({ site: idx, at: cartesian(cell.vectors, at) });
        }
      });
      const keep = majorSites(listed, probe, cell);
      sites = listed.filter((_, i) => keep.has(i));
    }

    const placed: Placed[] = [];
    const again = makeGrid();
    const copied = sites.filter((s) => s.group.startsWith("-"));
    const pieces = fragments(
      copied.map((s) => s.element),
      copied.map((s) => s.at),
      cell,
    );
    const pieceOf = new Map(copied.map((s, i) => [s, pieces[i]!]));
    for (const s of sites) {
      const f = rows.map((r) => dot(r, s.at));
      const of = `${s.assembly}|${s.group}`;
      const piece = pieceOf.get(s);
      all.forEach((op, k) => {
        const at = op(f).map(inside) as Vec;
        if (piece === undefined && again(`${s.element}|${of}`, at)) return;
        if (placed.length >= MAX_PARSED_ATOMS) throw new Error("原子数が多すぎるため、表示できません。");
        placed.push({
          element: s.element,
          at: cartesian(cell.vectors, at),
          ...(piece !== undefined && { image: { of, op: k, key: `${of}|${piece}|${k}` } }),
        });
      });
    }
    // on a special position the images of one site are the same atom
    const there = withoutClashes(placed, cell).filter(
      ({ element, at, image }) =>
        !image || !again(`${element}|${image.of}`, rows.map((r) => inside(dot(r, at))) as Vec),
    );
    const frame = frameOf(
      there.map((a) => a.element),
      there.map((a) => a.at),
      cell,
    );
    return frame ? [frame] : [];
  });
}

const BOHR = 0.529177210903;
/** What stands before the values of a Gaussian cube, and where these begin. */
export function cubeHead(text: string): { frame: Frame; volume: Volume; at: number } {
  let at = 0;
  const line = () => {
    if (at >= text.length) return [];
    const end = text.indexOf("\n", at);
    const l = words(text.slice(at, end < 0 ? undefined : end));
    at = end < 0 ? text.length : end + 1;
    return l;
  };
  const title = line().join(" ");
  line();
  const first = line();
  const axes = [line(), line(), line()];
  // a negative number of points: Å, not Bohr
  const units = axes.map((a) => (num(a[0]) < 0 ? 1 : BOHR));
  const inA = (w: string[], unit: number) => vec(w).map((x) => x * unit) as Vec;
  const rawNatoms = num(first[0]);
  const natoms = Math.abs(rawNatoms);
  const size = axes.map((a) => Math.abs(num(a[0]))) as Vec;
  if (
    !Number.isSafeInteger(natoms) ||
    natoms < 1 ||
    natoms > MAX_PARSED_ATOMS ||
    !size.every((s) => Number.isSafeInteger(s) && s >= 1 && s <= 4096) ||
    size[0] * size[1] * size[2] > MAX_CUBE_POINTS
  )
    throw new Error("cube ファイルとして読み取れません。");
  const atoms: string[][] = [];
  for (let i = 0; i < natoms && at < text.length; i++) atoms.push(line());
  if (atoms.length < natoms) throw new Error("cube ファイルとして読み取れません。");
  const frame = frameOf(
    atoms.map((a) => elementOf(a[0] ?? "")),
    atoms.map((a) => inA(a.slice(2), units[0]!)),
  );
  if (!frame) throw new Error("cube ファイルとして読み取れません。");
  let orbitals: number[];
  if (rawNatoms < 0) {
    const [n = 0, ...ids] = line().map(Number);
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_CUBE_ORBITALS)
      throw new Error("cube ファイルとして読み取れません。");
    while (ids.length < n && at < text.length) ids.push(...line().map(Number));
    if (ids.length < n || !ids.slice(0, n).every(Number.isSafeInteger))
      throw new Error("cube ファイルとして読み取れません。");
    orbitals = ids.slice(0, n);
  } else {
    const n = first[4] !== undefined ? num(first[4]) : 1;
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_CUBE_ORBITALS)
      throw new Error("cube ファイルとして読み取れません。");
    orbitals = Array.from({ length: n }, (_, i) => i + 1);
  }
  if (size[0] * size[1] * size[2] * orbitals.length > MAX_CUBE_POINTS)
    throw new Error("cube ファイルのグリッドが大きすぎるため、表示できません。");
  const steps = axes.map((a, i) => inA(a.slice(1), units[i]!)) as Volume["steps"];
  return { frame: { ...frame, title }, volume: { size, origin: inA(first.slice(1), units[0]!), steps, orbitals }, at };
}
/** The values of each orbital in turn. */
export function cubeValues(text: string, { volume: { size, orbitals }, at }: ReturnType<typeof cubeHead>) {
  const points = size[0] * size[1] * size[2];
  if (points * orbitals.length > MAX_CUBE_POINTS)
    throw new Error("cube ファイルのグリッドが大きすぎるため、表示できません。");
  const each = orbitals.map(() => new Float32Array(points));
  const token = /\S+/g;
  token.lastIndex = at;
  for (let i = 0; i < points * each.length; i++) {
    const x = num(token.exec(text)?.[0]);
    if (!Number.isFinite(x)) throw new Error("cube ファイルの値が途中で終わっています。");
    each[i % each.length]![Math.floor(i / each.length)] = x;
  }
  return each;
}

/** The formats read here. The others are left to 3Dmol.js, which knows their bonds. */
export const READERS = {
  cif: readCif,
  vasp: readVasp,
  xyz: readXyz,
  lammps: readLammps,
  gro: readGro,
  arc: readArc,
  cube: (text: string) => [cubeHead(text).frame],
};
