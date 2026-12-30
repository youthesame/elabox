/**
 * Leading YAML frontmatter. It is split off before the body parser; body edits re-attach the original
 * bytes untouched, and `setMeta` edits only the known keys (unknown keys and comments survive).
 */
import { isAlias, isMap, isNode, isScalar, isSeq, parseDocument, visit } from "yaml";
import { VISIBILITY, type NoteMeta } from "@elabox/protocol";

const FRONT_RE = /^---[ \t]*\r?\n([\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;
export const META_KEYS = [
  "id",
  "entity",
  "title",
  "date",
  "category",
  "status",
  "tags",
  "links",
  "read",
  "write",
  "attachments",
] as const;

export function splitFrontmatter(text: string): { front: string; body: string } {
  const m = FRONT_RE.exec(text);
  return m ? { front: m[0], body: text.slice(m[0].length) } : { front: "", body: text };
}

const isPrimitive = (x: unknown): x is string | number | boolean =>
  typeof x === "string" || typeof x === "number" || typeof x === "boolean";

const yamlOf = (front: string) => front.replace(/^---[^\n]*\n/, "").replace(/---[ \t]*\r?\n?$/, "");

/**
 * The frontmatter as plain data, validated BEFORE `toJS()` (which throws on e.g. an unresolved alias):
 * no YAML diagnostics, no explicit tags, no aliases (they hide duplicate keys and can be circular), and
 * every mapping key a distinct plain string, so `toJS()` loses nothing. Invalid → `{ raw: {}, meta: {}, error }`.
 */
export function parseFrontmatter(text: string): { raw: Record<string, unknown>; meta: NoteMeta; error: string | null } {
  const invalid = (error: string | null) => ({ raw: {}, meta: {}, error });
  const { front } = splitFrontmatter(text);
  if (!front) return invalid(null);
  const doc = parseDocument(yamlOf(front));
  const diag = doc.errors[0] ?? doc.warnings[0]; // a warning (e.g. an unresolved tag) silently changes the data
  if (diag) return invalid(diag.message);
  if (doc.contents === null) return invalid(null); // empty or comment-only (an explicit `null` is a Scalar)
  let error: string | null = null;
  visit(doc, (_, node) => {
    if (isAlias(node)) error = `aliases are not allowed: *${node.source}`;
    else if (isNode(node) && node.tag) error = `explicit tags are not allowed: ${node.tag}`;
    else if (isMap(node)) {
      const seen = new Set<string>();
      for (const { key } of node.items) {
        if (!isScalar(key) || typeof key.value !== "string" || key.value === "<<")
          error = `mapping keys must be plain strings: ${String(key)}`;
        else if (seen.has(key.value)) error = `duplicate key: ${key.value}`;
        else seen.add(key.value);
        if (error) break;
      }
    }
    return error ? visit.BREAK : undefined;
  });
  if (error) return invalid(error);
  if (!isMap(doc.contents)) return invalid("frontmatter must be a YAML mapping");
  const raw = doc.toJS() as Record<string, unknown>;
  const meta: NoteMeta = {};
  if (typeof raw.title === "string") meta.title = raw.title;
  if (typeof raw.category === "string") meta.category = raw.category;
  if (typeof raw.status === "string") meta.status = raw.status;
  // These decide which entry is written and who can see it: a typo must stop Publish, never be ignored.
  const checked = (k: keyof NoteMeta, ok: (v: unknown) => boolean, want: string) => {
    if (raw[k] === null || raw[k] === undefined) return;
    if (ok(raw[k])) Object.assign(meta, { [k]: raw[k] });
    else error ??= `${k} must be ${want}`;
  };
  const level = (v: unknown) => typeof v === "string" && Object.hasOwn(VISIBILITY, v);
  const levels = Object.keys(VISIBILITY).join(" | ");
  checked("id", (v) => Number.isSafeInteger(v) && (v as number) > 0, "an eLabFTW entry number");
  checked("entity", (v) => v === "experiments" || v === "items", "experiments or items");
  checked("date", (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v), "YYYY-MM-DD");
  checked("read", level, levels);
  checked("write", level, levels);
  if (error) return invalid(error);
  for (const k of ["tags", "links", "attachments"] as const) {
    const v = raw[k];
    if (v === null || v === undefined) continue;
    // `String({ toString: 1 })` throws, so a nested mapping/sequence must be rejected, not coerced
    if (!Array.isArray(v) || !v.every(isPrimitive)) return invalid(`${k} must be a list of scalars`);
    meta[k] = v.map(String);
  }
  return { raw, meta, error: null };
}

/** Known keys of a valid frontmatter; `{}` when absent or invalid (never throws on half-typed YAML). */
export const readMeta = (text: string): NoteMeta => parseFrontmatter(text).meta;

/** Update known keys of the frontmatter; `undefined` leaves a key alone, empty (or the default `entity`) removes it. */
export function setMeta(text: string, meta: NoteMeta): string {
  const { front, body } = splitFrontmatter(text);
  const doc = parseDocument(front ? yamlOf(front) : "");
  if (doc.contents === null) doc.contents = doc.createNode({}) as never;
  for (const k of META_KEYS) {
    const v = meta[k];
    if (v === undefined) continue;
    if (v === "" || (k === "entity" && v === "experiments") || (Array.isArray(v) && v.length === 0)) doc.delete(k);
    else {
      const node = doc.createNode(v);
      if (isSeq(node)) node.flow = true; // `tags: [a, b]`, one line like a hand-written header
      doc.set(k, node);
    }
  }
  const yaml = doc.toString({ flowCollectionPadding: false }); // keep `{a: 1}` / `[x]` of untouched keys as written
  return (yaml.trim() === "{}" || yaml.trim() === "" ? "" : `---\n${yaml}---\n`) + body;
}
