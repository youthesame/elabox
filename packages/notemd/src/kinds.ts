import type { FileKindId } from "@elabox/protocol";
import { IMAGE_RE } from "./compile.ts";

export const OFFICE_RE = /\.(docx|xlsx|pptx)$/i;
export const PDF_RE = /\.pdf$/i;
export const CSV_RE = /\.(csv|tsv)$/i;
/** What a calculation prints: how it ended is at the end. */
export const LOG_RE = /\.(log|out)$/i;
export const TEXT_RE = /\.(txt|log|json|ya?ml|toml|py|r|jl|sh|tex|bib|dat|xy|xvg|out|inp|md)$/i;

const STRUCTURES = {
  cif: "cif",
  mcif: "cif",
  vasp: "vasp",
  poscar: "vasp",
  contcar: "vasp",
  xdatcar: "vasp",
  xyz: "xyz",
  extxyz: "xyz",
  arc: "arc",
  lammpstrj: "lammps",
  gro: "gro",
  cube: "cube",
  cub: "cube",
  sdf: "sdf",
  mol: "sdf",
  mol2: "mol2",
  pdb: "pdb",
  pqr: "pqr",
  pdbqt: "pdbqt",
} as const;
export type StructureFormat = (typeof STRUCTURES)[keyof typeof STRUCTURES];

/** How to read a file as atoms, by its extension or by the names VASP gives (`POSCAR`, `CONTCAR_relaxed`); `null`: it has none. */
export function structureFormat(name: string): StructureFormat | null {
  const ext = /\.(\w+)$/.exec(name)?.[1]!.toLowerCase() ?? "";
  if (Object.hasOwn(STRUCTURES, ext)) return STRUCTURES[ext as keyof typeof STRUCTURES];
  const other = [IMAGE_RE, PDF_RE, OFFICE_RE, CSV_RE, TEXT_RE].some((r) => r.test(name));
  return !other && /(^|[/:])(POSCAR|CONTCAR|XDATCAR)([._-][^/]*)?$/i.test(name) ? "vasp" : null;
}

const KINDS: Record<string, FileKindId> = {
  cif: "crystal",
  vasp: "crystal",
  lammps: "trajectory",
  cube: "orbital",
  docx: "docx",
  xlsx: "xlsx",
  pptx: "pptx",
  pdf: "pdf",
};
/** What kind of file its name says it is. */
export function kindOf(name: string): FileKindId {
  const format = structureFormat(name);
  if (/xdatcar/i.test(name) && format) return "trajectory";
  return (
    KINDS[format ?? /\.(\w+)$/.exec(name)?.[1]!.toLowerCase() ?? ""] ??
    (format
      ? "molecule"
      : IMAGE_RE.test(name)
        ? "image"
        : LOG_RE.test(name)
          ? "log"
          : CSV_RE.test(name)
            ? "table"
            : TEXT_RE.test(name)
              ? "text"
              : "file")
  );
}
