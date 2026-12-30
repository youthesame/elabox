/**
 * Model Context Protocol server for AI agents: newline-delimited JSON-RPC 2.0 on stdin/stdout (stdout
 * carries protocol messages only). It speaks through an `RpcCaller` — the running owner's socket or an
 * in-process App — and exposes a deliberately narrow tool set:
 *
 *   AI edits stay local drafts. No tool approves or resolves a Publish, toggles a published Step, or adds a
 *   Step upstream, so no tool call can make elabox send POST / PATCH / DELETE to eLabFTW. Publishing is a
 *   human decision in the GUI or CLI (`elabox review` → `elabox publish --approve`).
 */
import { posix, sep } from "node:path";
import { createInterface } from "node:readline";
import { VISIBILITY, type EntityType, type NoteMeta } from "@elabox/protocol";
import type { RpcCaller } from "./client.ts";
import { refFile } from "./ref.ts";

type Args = Record<string, any>;
interface Tool {
  name: string;
  description: string;
  inputSchema: object;
  run: (a: Args, call: RpcCaller) => Promise<unknown>;
}

const PATH = { type: "string", description: "Note path relative to the notes folder, e.g. 2026/pcr.md" };
const ENTITY = { type: "string", enum: ["experiments", "items"] };
const SHA = {
  type: "string",
  description: "sha256 from notes_read / the last save: the version your edit is based on",
};
const META = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: { type: "string" },
    category: { type: "string" },
    status: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    links: { type: "array", items: { type: "string" } },
    date: { type: "string", description: "YYYY-MM-DD" },
    read: { type: "string", enum: Object.keys(VISIBILITY) },
    write: { type: "string", enum: Object.keys(VISIBILITY) },
    attachments: {
      type: "array",
      items: { type: "string" },
      description: "files uploaded with the entry but not shown in the body: relative to the note, or research:<path>",
    },
  },
};

const tool = (
  name: string,
  description: string,
  properties: Record<string, object>,
  required: string[],
  run: Tool["run"],
): Tool => ({
  name,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
  run,
});

/** A failed compare-and-swap is an error the agent must act on (re-read, merge), never a silent overwrite. */
const conflict = (diskSha256: string) =>
  new Error(
    `conflict: the note changed since openSha256 (now ${diskSha256}). Re-read it with notes_read, merge, and save again.`,
  );
async function cas<R extends { ok: true; sha256: string } | { ok: false; conflict: { diskSha256: string } }>(
  r: Promise<R>,
): Promise<Extract<R, { ok: true }>> {
  const res = await r;
  if (!res.ok) throw conflict(res.conflict.diskSha256);
  return res as Extract<R, { ok: true }>;
}

/** `path` must name a visible `.md` file of the notes folder (no dotfiles, `.elabox`, symlinks or directories). */
async function visibleNote(call: RpcCaller, path: unknown): Promise<string> {
  if (typeof path !== "string") throw new Error("path must be a string");
  const clean = posix.normalize(path.split(sep).join("/")); // `./pub.md` names `pub.md`; anything escaping or hidden stays unmatched
  if (!(await call("notes.list", {})).some((n) => n.path === clean)) throw new Error(`not a visible .md note: ${path}`);
  return clean;
}

export const TOOLS: Tool[] = [
  tool(
    "here",
    "Inspect the live elabox GUI state: currently open note (path, sha256, dirty, status, mode, selection with Rich blockMarkdown or Raw lines), the folders under researchRoot its figures and data come from (`folders`), and any visible remote eLabFTW entry.",
    {},
    [],
    (_a, call) => call("ui.here", {}),
  ),
  tool(
    "file_ref",
    "Markdown that shows (images) or links a file on this machine in a note. A file under the research root is referred to where it is, as research:<path>, and is not copied: redraw it in place and the note follows. A file outside both folders is refused unless copy is true, which copies it into the notes.",
    {
      path: { type: "string", description: "Absolute path of the file" },
      note: { ...PATH, description: "The note the Markdown is for (default: one at the root of the notes folder)" },
      copy: { type: "boolean" },
    },
    ["path"],
    (a, call) => refFile(call, String(a.path), { note: a.note, copy: a.copy === true }),
  ),
  tool("notes_list", "List the workspace's local .md notes with their Publish status.", {}, [], (_a, call) =>
    call("notes.list", {}),
  ),
  tool(
    "notes_read",
    "Read a local note: text, sha256 (pass it back as openSha256 when saving), frontmatter meta, status summary and referenced assets.",
    { path: PATH },
    ["path"],
    async (a, call) => call("notes.open", { path: await visibleNote(call, a.path) }),
  ),
  tool(
    "notes_create",
    "Create a new local .md draft note (optionally with an initial Markdown body). It is never published by this tool.",
    { path: PATH, title: { type: "string" }, entityType: ENTITY, body: { type: "string" } },
    ["path", "title"],
    async (a, call) => {
      const o = await call("notes.create", {
        path: a.path,
        title: a.title,
        entityType: (a.entityType ?? "experiments") as EntityType,
      });
      if (!a.body) return o;
      await cas(call("notes.save", { path: o.path, text: o.text + a.body, openSha256: o.sha256 }));
      return call("notes.open", { path: o.path });
    },
  ),
  tool(
    "notes_save",
    "Replace a note's full text. Compare-and-swap: refused when the file no longer matches openSha256 (e.g. a concurrent GUI edit).",
    { path: PATH, text: { type: "string" }, openSha256: SHA },
    ["path", "text", "openSha256"],
    async (a, call) => {
      if (typeof a.text !== "string") throw new Error("text must be a string");
      if (typeof a.openSha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.openSha256))
        throw new Error("openSha256 must be a 64-char hex sha256");
      return cas(call("notes.save", { path: await visibleNote(call, a.path), text: a.text, openSha256: a.openSha256 }));
    },
  ),
  tool(
    "notes_append",
    "Append text to the end of a local note; frontmatter and existing text are kept byte-for-byte (a newline is inserted first only when the note does not already end with one). Compare-and-swap like notes_save; returns the new sha256.",
    { path: PATH, text: { type: "string" }, openSha256: SHA },
    ["path", "text", "openSha256"],
    async (a, call) => {
      const { path, sha256 } = await cas(
        call("notes.append", { path: a.path, text: a.text, openSha256: a.openSha256 }),
      );
      return { path, sha256 };
    },
  ),
  tool(
    "notes_set_meta",
    "Update known frontmatter keys (title, date, category, status, tags, links, read, write, attachments); unknown keys and the body are kept. Compare-and-swap like notes_save.",
    { path: PATH, meta: META, openSha256: SHA },
    ["path", "meta", "openSha256"],
    async (a, call) => {
      if (typeof a.openSha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.openSha256))
        throw new Error("openSha256 must be a 64-char hex sha256");
      return cas(
        call("notes.setMeta", {
          path: await visibleNote(call, a.path),
          meta: a.meta as NoteMeta,
          openSha256: a.openSha256,
        }),
      );
    },
  ),
  tool(
    "search",
    "Full-text search across local notes and cached eLabFTW entries.",
    { query: { type: "string" } },
    ["query"],
    async (a, call) => (await call("search", { q: a.query })).slice(0, 50),
  ),
  tool(
    "remote_list",
    "List cached eLabFTW experiments or items; refresh: true re-reads them from eLabFTW first (read-only).",
    { entityType: ENTITY, refresh: { type: "boolean" } },
    ["entityType"],
    async (a, call) => {
      if (a.refresh) await call("remote.refresh", { entityType: a.entityType });
      return call("remote.list", { entityType: a.entityType });
    },
  ),
  tool(
    "remote_view",
    "Read one eLabFTW entry: entity metadata and rendered HTML body; refresh: true re-reads it live from eLabFTW first.",
    { entityType: ENTITY, id: { type: "integer" }, refresh: { type: "boolean" } },
    ["entityType", "id"],
    (a, call) =>
      call("remote.view", {
        entityType: a.entityType,
        id: a.id,
        ...(typeof a.refresh === "boolean" && { refresh: a.refresh }),
      }),
  ),
  tool(
    "remote_get_attachment",
    "Get one attachment (upload) of an eLabFTW entry as a local file, read-only. `path` is an absolute, read-only (0444) file named `attachment` + the original extension, so PDFs, .xlsx, .cif, .xyz, .mol, .zip, images, CSVs, … can be opened directly with your own tools; files of at most 64 KiB of UTF-8 text also come inline as `textPreview`. Served from the entry's offline pin or cache when present (works offline), else downloaded once into the cache; the SHA-256 is verified either way. Upload ids are listed in remote_view's entity.uploads.",
    { entityType: ENTITY, id: { type: "integer" }, uploadId: { type: "integer" } },
    ["entityType", "id", "uploadId"],
    (a, call) => call("remote.attachment", { entityType: a.entityType, id: a.id, uploadId: a.uploadId }),
  ),
  tool(
    "remote_duplicate",
    "Copy an eLabFTW entry and its attachments into a new local .md draft at path (reads eLabFTW only).",
    { entityType: ENTITY, id: { type: "integer" }, path: PATH },
    ["entityType", "id", "path"],
    (a, call) => call("remote.duplicate", { entityType: a.entityType, id: a.id, path: a.path }),
  ),
  tool(
    "remote_pin",
    "Pin an eLabFTW entry (and uploads up to 20 MiB, or a specific uploadId of any size) for read-only offline access.",
    { entityType: ENTITY, id: { type: "integer" }, uploadId: { type: "integer" } },
    ["entityType", "id"],
    (a, call) =>
      call("remote.pin", {
        entityType: a.entityType,
        id: a.id,
        ...(a.uploadId !== undefined && { uploadId: a.uploadId }),
      }),
  ),
  tool(
    "remote_unpin",
    "Remove the local offline pin for an eLabFTW entry.",
    { entityType: ENTITY, id: { type: "integer" } },
    ["entityType", "id"],
    (a, call) => call("remote.unpin", { entityType: a.entityType, id: a.id }),
  ),
  tool(
    "remote_pin_note_links",
    "Pin the eLabFTW entry bound to a note and all entries listed in its frontmatter links for offline access.",
    { path: PATH },
    ["path"],
    async (a, call) => call("remote.pinNoteLinks", { path: await visibleNote(call, a.path) }),
  ),
  tool(
    "attachments_list",
    "List local referenced assets and remote eLabFTW uploads for a note.",
    { path: PATH },
    ["path"],
    async (a, call) => call("attachments.list", { path: await visibleNote(call, a.path) }),
  ),
  tool(
    "steps_list",
    "List a note's Steps: published ones (id) and local drafts (localIndex).",
    { path: PATH },
    ["path"],
    async (a, call) => call("steps.list", { path: await visibleNote(call, a.path) }),
  ),
  tool(
    "steps_add_local",
    "Propose a draft Step (body), or set `finished` on a local draft Step (localIndex). Drafts stay local until a human approves the next Publish. Published Steps (with an id) are checked by a human in the elabox window only.",
    {
      path: PATH,
      body: { type: "string" },
      localIndex: { type: "integer" },
      finished: { type: "boolean" },
      id: { type: "integer", description: "rejected: published Steps are human-only" },
    },
    ["path"],
    async (a, call) => {
      if (a.id != null)
        throw new Error(
          `Step ${a.id} is published on eLabFTW; toggling it changes the record, so a human must confirm it in the elabox window.`,
        );
      const path = await visibleNote(call, a.path);
      if (typeof a.body === "string") return call("steps.addLocal", { path, body: a.body, draft: true });
      if (typeof a.localIndex !== "number" || typeof a.finished !== "boolean")
        throw new Error("pass body (to add a draft Step) or localIndex + finished (to toggle one)");
      if (!(await call("steps.list", { path })).some((s) => s.id === null && s.localIndex === a.localIndex))
        throw new Error(`no local draft Step ${a.localIndex}`);
      return call("steps.set", { path, id: null, localIndex: a.localIndex, finished: a.finished });
    },
  ),
  tool(
    "comments_list",
    "List the eLabFTW comments on a note's entry (read-only; [] while the note is unpublished).",
    { path: PATH },
    ["path"],
    async (a, call) => call("comments.list", { path: await visibleNote(call, a.path) }),
  ),
  tool(
    "publish_status",
    "Read the Outbox / Publish status of a local note.",
    { path: PATH },
    ["path"],
    async (a, call) => call("publish.status", { path: await visibleNote(call, a.path) }),
  ),
  tool(
    "publish_dry_run",
    "Preflight what Publish would do, sending nothing: blockers, field diffs (local / base / remote), attachment actions, CSV notices, Steps. Approving is human-only in the elabox window.",
    { path: PATH },
    ["path"],
    async (a, call) => {
      const {
        reviewId: _id,
        bodyHtml: _html,
        ...dryRun
      } = await call("publish.review", {
        path: await visibleNote(call, a.path),
      });
      return dryRun;
    },
  ),
  tool(
    "publish_open_review",
    "Run Publish preflight and open Publish to eLabFTW in the elabox GUI for human approval. Returns the review summary without reviewId.",
    { path: PATH },
    ["path"],
    async (a, call) => {
      const { review, openedInGui } = await call("ui.openReview", { path: await visibleNote(call, a.path) });
      const { reviewId: _id, bodyHtml: _html, ...dryRun } = review;
      return { ...dryRun, openedInGui };
    },
  ),
];

const NOTE_URI = "elabox://notes/";
const PROTOCOL_VERSION = "2025-06-18";

interface Msg {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: any;
}

async function answer(call: RpcCaller, m: Msg): Promise<unknown> {
  const p = m.params ?? {};
  switch (m.method) {
    case "initialize":
      return {
        protocolVersion: typeof p.protocolVersion === "string" ? p.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "elabox", version: "0.2.0" },
        instructions:
          "Local eLabFTW notes for experiments and resources. Your edits stay local drafts; a human reviews and approves every Publish.",
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case "tools/call": {
      const t = TOOLS.find((x) => x.name === p.name);
      if (!t) throw Object.assign(new Error(`unknown tool ${p.name}`), { code: -32602 });
      try {
        return { content: [{ type: "text", text: JSON.stringify(await t.run(p.arguments ?? {}, call), null, 2) }] };
      } catch (e) {
        return { content: [{ type: "text", text: (e as Error).message }], isError: true };
      }
    }
    case "resources/list":
      return {
        resources: (await call("notes.list", {})).map((n) => ({
          uri: NOTE_URI + encodeURI(n.path),
          name: n.path,
          title: n.title,
          mimeType: "text/markdown",
        })),
      };
    case "resources/read": {
      const uri = String(p.uri ?? "");
      if (!uri.startsWith(NOTE_URI)) throw Object.assign(new Error(`unknown resource ${uri}`), { code: -32002 });
      const o = await call("notes.open", { path: decodeURI(uri.slice(NOTE_URI.length)) });
      return { contents: [{ uri, mimeType: "text/markdown", text: o.text }] };
    }
    default:
      throw Object.assign(new Error(`method not found: ${m.method}`), { code: -32601 });
  }
}

/** Serve until `input` ends. Requests run concurrently; notifications (no id) are never answered. */
export async function serveMcp(
  call: RpcCaller,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<void> {
  const send = (msg: object) => output.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const inflight = new Set<Promise<void>>();
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let m: Msg;
    try {
      m = JSON.parse(line) as Msg;
    } catch {
      send({ id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    if (m.id === undefined || m.id === null) continue; // notifications/initialized, notifications/cancelled, …
    const id = m.id;
    const job = answer(call, m)
      .then(
        (result) => {
          send({ id, result });
        },
        (e: Error & { code?: number }) => {
          send({ id, error: { code: e.code ?? -32603, message: e.message } });
        },
      )
      .finally(() => inflight.delete(job));
    inflight.add(job);
  }
  await Promise.all(inflight);
}
