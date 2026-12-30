import {
  baseName,
  cellParameters,
  cifBlocks,
  CSV_RE,
  cubeHead,
  isElement,
  kindOf,
  LOG_RE,
  OFFICE_RE,
  PDF_RE,
  READERS,
  structureFormat,
  TEXT_RE,
  type Frame,
  type StructureFormat,
} from "@elabox/notemd";
import type { FilePeek, PeekFact } from "@elabox/protocol";
import { officeGist } from "./office.ts";

type Read = (offset: number, length: number) => Promise<Buffer>;
/** A larger file is only named: a glance is not worth reading it whole. */
export const MAX_PEEK = 20 * 1024 * 1024;
const MAX_CUBE_HEAD = 1024 * 1024;
const MAX_PART = 8 * 1024;
const MAX_LINES = 8;
const MAX_LINE = 160;

/** UTF-8, or else Shift_JIS as instruments write it; `null` for what is no text. A character cut in two at the end is left out. */
function decode(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
  } catch {
    return new TextDecoder("shift_jis").decode(bytes);
  }
}
const linesOf = (text: string) => text.split(/\r?\n|\r/);
const excerpt = (lines: string[]) => lines.map((l) => l.trimEnd().slice(0, MAX_LINE)).join("\n");

/** Hill order: carbon, hydrogen, then the alphabet. `null` when an atom has no element. */
function formula(elements: (string | undefined)[]): string | null {
  const count = new Map<string, number>();
  for (const e of elements) {
    const m = /^([A-Za-z])([A-Za-z]?)(?![A-Za-z])/.exec(e ?? "");
    if (!m) return null;
    const el = m[1]!.toUpperCase() + m[2]!.toLowerCase();
    count.set(el, (count.get(el) ?? 0) + 1);
  }
  const rank = (e: string) => (count.has("C") ? (e === "C" ? "0" : e === "H" ? "1" : e) : e);
  return [...count]
    .sort(([a], [b]) => (rank(a) < rank(b) ? -1 : 1))
    .map(([e, n]) => (n > 1 ? `${e}${n}` : e))
    .join(" ");
}

interface Structure {
  elements: (string | undefined)[];
  frames?: number;
  cell?: string[];
  /** As the file itself states it. */
  formula?: string;
  note?: string;
  facts?: PeekFact[];
}

/** Sums up what the viewer shows first: how a calculation ended. */
function last(frames: Frame[]): Structure {
  const { elements = [], cell, title } = frames.at(-1) ?? {};
  return {
    elements: elements.map((e) => (isElement(e) ? e : undefined)),
    frames: frames.length,
    ...(cell && { cell: cellParameters(cell.vectors).map((x) => String(+x.toFixed(4))) }),
    ...(title && { note: title }),
  };
}

function cube(text: string): Structure {
  const { frame, volume } = cubeHead(text);
  const facts: PeekFact[] = [{ kind: "grid", size: volume.size }];
  if (volume.orbitals.length > 1) facts.push({ kind: "orbitals", count: volume.orbitals.length });
  return { ...last([frame]), facts };
}

function cif(text: string): Structure {
  const block = cifBlocks(text).find((b) => [...b.keys()].some((k) => k.startsWith("_atom_site_")));
  const value = (...names: string[]) => names.map((n) => block?.get(n)?.[0]).find(Boolean) ?? "";
  const parts = (kind: string, ...of: string[]) => of.map((x) => value(`_cell_${kind}_${x}`).replace(/\(\d+\)$/, ""));
  const [a, b, c] = parts("length", "a", "b", "c");
  return {
    elements: block?.get("_atom_site_type_symbol") ?? block?.get("_atom_site_label") ?? [],
    formula: value("_chemical_formula_sum"),
    ...(a && b && c && { cell: [a, b, c, ...parts("angle", "alpha", "beta", "gamma")] }),
    note: value("_space_group_name_h-m_alt", "_symmetry_space_group_name_h-m"),
  };
}

function pdb(lines: string[]): Structure {
  const end = lines.findIndex((l) => l.startsWith("ENDMDL"));
  const atoms = lines.slice(0, end < 0 ? undefined : end).filter((l) => /^(ATOM  |HETATM)/.test(l));
  const crystal = lines.find((l) => l.startsWith("CRYST1"));
  const cell = crystal?.slice(6, 54).trim().split(/\s+/);
  return {
    elements: atoms.map((l) => l.slice(76, 78).trim() || l.slice(12, 14).replace(/\d/g, "").trim()),
    frames: lines.filter((l) => /^MODEL\s/.test(l)).length,
    ...(cell?.length === 6 && { cell }),
  };
}

function mol(lines: string[]): Structure {
  const records = lines.filter((l) => l.startsWith("$$$$")).length;
  const v3000 = lines.indexOf("M  V30 BEGIN ATOM");
  const count = Number(lines[3]?.slice(0, 3));
  const atoms =
    v3000 >= 0
      ? lines.slice(v3000 + 1, lines.indexOf("M  V30 END ATOM")).map((l) => l.trim().split(/\s+/)[3])
      : lines.slice(4, 4 + (Number.isInteger(count) ? count : 0)).map((l) => l.trim().split(/\s+/)[3]);
  return { elements: atoms, frames: records, note: lines[0]?.trim() };
}

function mol2(lines: string[]): Structure {
  const from = lines.findIndex((l) => l.startsWith("@<TRIPOS>ATOM"));
  const rest = from < 0 ? [] : lines.slice(from + 1);
  const to = rest.findIndex((l) => l.startsWith("@"));
  const atoms = rest.slice(0, to < 0 ? undefined : to).filter((l) => l.trim());
  return { elements: atoms.map((l) => l.trim().split(/\s+/)[5]?.split(".")[0]) };
}

const STRUCTURES: Record<StructureFormat, (text: string) => Structure> = {
  cif,
  cube,
  xyz: (text) => last(READERS.xyz(text)),
  vasp: (text) => last(READERS.vasp(text)),
  gro: (text) => last(READERS.gro(text)),
  arc: (text) => last(READERS.arc(text)),
  lammps: (text) => last(READERS.lammps(text)),
  pdb: (text) => pdb(linesOf(text)),
  pqr: (text) => pdb(linesOf(text)),
  pdbqt: (text) => pdb(linesOf(text)),
  sdf: (text) => mol(linesOf(text)),
  mol2: (text) => mol2(linesOf(text)),
};

function structure(format: StructureFormat, text: string): Pick<FilePeek, "facts" | "excerpt"> {
  const s = STRUCTURES[format](text);
  const made = s.formula || (s.elements.length ? formula(s.elements) : null);
  const [a, b, c, alpha, beta, gamma] = s.cell ?? [];
  const facts: PeekFact[] = [];
  if (made) facts.push({ kind: "formula", value: made });
  if (s.elements.length)
    facts.push({ kind: "atoms", count: s.elements.length, ...(format === "cif" && { asymmetric: true }) });
  if (s.frames && s.frames > 1)
    facts.push(format === "sdf" ? { kind: "molecules", count: s.frames } : { kind: "frames", count: s.frames });
  if (a && b && c) facts.push({ kind: "cellLengths", a, b, c });
  if (alpha && beta && gamma) facts.push({ kind: "cellAngles", alpha, beta, gamma });
  if (format === "cif" && s.note) facts.push({ kind: "spaceGroup", value: s.note });
  return { facts: [...facts, ...(s.facts ?? [])], excerpt: format === "cif" ? "" : (s.note ?? "").slice(0, MAX_LINE) };
}

/** A glance at a file; `null`: its bytes are not here, and only its name and size are known. */
export async function peekFile(name: string, size: number, source: Read | null): Promise<FilePeek> {
  const file = baseName(name);
  const out: FilePeek = { name: file, size, kind: kindOf(file), here: source !== null, facts: [], excerpt: "" };
  if (!source) return out;
  const whole = () => (size > MAX_PEEK ? null : source(0, size));
  const format = structureFormat(file);
  if (format) {
    // the values of a cube follow its atoms: a glance does without them
    const bytes = format === "cube" ? await source(0, Math.min(size, MAX_CUBE_HEAD)) : await whole();
    const text = decode(bytes ?? Buffer.alloc(0));
    if (!text) return out;
    try {
      return { ...out, ...structure(format, text) };
    } catch {
      return out;
    }
  }
  if (OFFICE_RE.test(file)) {
    const bytes = await whole();
    if (!bytes) return out;
    try {
      const { facts, lines } = officeGist(file, bytes);
      return { ...out, facts, excerpt: excerpt(lines) };
    } catch {
      return out;
    }
  }
  if (PDF_RE.test(file) || !(CSV_RE.test(file) || TEXT_RE.test(file))) return out;
  const tail = LOG_RE.test(file);
  const from = tail ? Math.max(0, size - MAX_PART) : 0;
  let bytes = await source(from, MAX_PART);
  if (from > 0) {
    const nl = bytes.indexOf(0x0a);
    if (nl >= 0) bytes = bytes.subarray(nl + 1);
    else {
      let skip = 0;
      while (skip < 3 && skip < bytes.length && (bytes[skip]! & 0xc0) === 0x80) skip++;
      bytes = bytes.subarray(skip);
    }
  }
  const lines = linesOf(decode(bytes) ?? "").filter((l) => l.trim());
  return { ...out, excerpt: excerpt(tail ? lines.slice(-MAX_LINES) : lines.slice(0, MAX_LINES)) };
}
