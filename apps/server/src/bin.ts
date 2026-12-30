#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type {
  ElabComment,
  EntityType,
  NoteMeta,
  PublishReview,
  PublishStatus,
  RemoteView,
  StepView,
  UiHere,
} from "@elabox/protocol";
import { createApp, type App } from "./app.ts";
import { attach, type RpcCaller } from "./client.ts";
import { configFile, defaultNotesDir, readUserConfig } from "./config.ts";
import { listen, resolveSocketPath } from "./http.ts";
import { serveMcp } from "./mcp.ts";
import { refFile, type FileRef } from "./ref.ts";
import { installSkills, listSkills, refreshInstalledSkills, SKILL_MD } from "./skills.ts";
import { undiciNet } from "./transport.ts";

const USAGE = `elabox — local-first eLabFTW 6.x workbench CLI
Note <path> arguments are relative to the notes folder (e.g. 2026/pcr.md).

GUI & Context:
  here [--json]                                             Live open note, its research folders, selection, and visible eLabFTW entry
  review <path> [--open] [--json]                           3-way Publish review (--open shows it in the GUI)
  publish <path> --approve <reviewId> [--json]              Approve a review (standalone headless mode only)

Local Notes:
  status [path] [--json]                                    List notes and statuses, or one note's Publish status
  read <path> [--json]                                      Read a local note (text, sha256, meta, summary, assets)
  new <path> [--title T] [--type experiments|items] [--text TEXT | --stdin] [--json]
  save <path> --if-sha <sha> [--text TEXT | --stdin] [--json]
  append <path> --if-sha <sha> [--text TEXT | --stdin] [--json]
  meta <path> --if-sha <sha> [--title T] [--category C] [--status S] [--tags a,b] [--links ref,...] [--clear-category] [--clear-status] [--json]
  ref <file...> [--copy] [--note PATH] [--json]             Markdown that shows or links files (--copy: files outside both folders)
  attachments <path> [--json]                               List local and remote attachments of a note
  steps <path> [--add TEXT | --check N | --uncheck N] [--json]
  comments <path> [--json]                                  Read-only eLabFTW comments on the note's entry

eLabFTW & Offline Pins:
  list [--type experiments|items] [--refresh] [--json]      Cached eLabFTW entries
  view <experiments|items>/<id> [--refresh] [--json]        Inspect an eLabFTW entry
  attachment <experiments|items>/<id> <uploadId> [--json]   Verified read-only (0444) local attachment path
  pin [<experiments|items>/<id> [--upload ID] | --note <path>] [--json]
  unpin <experiments|items>/<id> [--json]
  duplicate <experiments|items>/<id> <dest.md> [--json]     Copy a remote entry into a new local draft
  search <query> [--json]                                   Full-text search across local notes & remote cache

Daemon, MCP & Skills:
  serve [--port N] [--no-tcp]                               Run local browser UI + 0600 RPC socket
  drain                                                     Recover and drain Outbox, then exit
  mcp [--attach-only]                                       MCP stdio server for AI agents (local drafts only)
  skills [install [--project] [--replace] | list | get]     Install or inspect the bundled elabox SKILL.md
  help                                                      Show this help (--help, -h, --skill)

Common options:
  --workspace DIR    Notes folder (default: notesDir of ~/.config/elabox/config.json, else ~/elab-notes)
  --research-root DIR  Folder that notes refer into as research:<path> (default: researchRoot of the same file)
  --base-url URL     eLabFTW URL (or ELAB_BASE_URL; API key from ELAB_API_KEY) for headless mode
  --attach-only      Require a running elabox owner on the socket instead of falling back to headless
  --json             Machine-readable JSON output`;

function fail(msg: string): never {
  throw new Error(msg);
}

function entityType(t: string): EntityType {
  if (t !== "experiments" && t !== "items") fail(`--type must be experiments or items, not ${t}`);
  return t;
}

function parseRef(raw: string): { entityType: EntityType; id: number } {
  const m = /^(experiments|items)\/(\d+)$/.exec(raw);
  if (!m) fail(`expected experiments/<id> or items/<id>, not ${raw}`);
  return { entityType: m[1] as EntityType, id: Number(m[2]) };
}

function parseIntArg(raw: string, name: string): number {
  if (!/^\d+$/.test(raw)) fail(`${name} must be a positive integer, not ${raw}`);
  return Number(raw);
}

/** The folders to work in: the flags, or else the user's config. A given `--workspace` does not take its research root. */
export function folders(
  flags: { workspace?: string; "research-root"?: string },
  env: NodeJS.ProcessEnv,
  cwd: string,
): { notesDir: string; researchRoot: string | null } {
  const stored = flags.workspace === undefined ? readUserConfig(configFile(env)) : null;
  return {
    notesDir:
      flags.workspace === undefined ? (stored?.notesDir ?? defaultNotesDir(env)) : resolve(cwd, flags.workspace),
    researchRoot:
      flags["research-root"] === undefined ? (stored?.researchRoot ?? null) : resolve(cwd, flags["research-root"]),
  };
}

async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(typeof c === "string" ? Buffer.from(c) : Buffer.from(c as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

type Out = (line: string) => void;

function printStatus(out: Out, s: PublishStatus) {
  out(
    `phase: ${s.phase}${s.inflight ? ` (sending ${s.inflight})` : ""}${s.pending.length ? `, pending: ${s.pending.join(", ")}` : ""}`,
  );
  out(`entity: ${s.entityId ?? "(not yet created)"}${s.localChanged ? " — the note changed after approval" : ""}`);
}

const printSteps = (out: Out, steps: StepView[]) =>
  steps.forEach((s, i) =>
    out(
      `${i + 1}. [${s.finished ? "x" : " "}] ${s.body}  (${s.id !== null ? `step ${s.id}` : "local draft"}${s.pending ? `, ${s.phase}` : ""})`,
    ),
  );

/** One line per comment: newlines inside a field are flattened so the output stays line-oriented. */
const flat = (s: string) => s.replace(/\s*[\r\n]+\s*/g, " ").trim();
const printComments = (out: Out, cs: ElabComment[]) =>
  cs.forEach((c) => out(`${flat(c.created_at)}\t${flat(c.fullname)}\t${flat(c.comment) || "(empty)"}`));

function printReview(out: Out, r: PublishReview, attached: boolean) {
  out(`review ${r.reviewId}`);
  out(
    `dest: ${r.dest.entityId === null ? `new ${r.dest.entityType}` : `${r.dest.entityType}/${r.dest.entityId}`}${r.locked ? " (locked)" : ""}`,
  );
  for (const f of r.fields) {
    if (f.local !== f.remote || f.conflict)
      out(
        `  ${f.conflict ? "!" : "~"} ${f.field}: ${f.remote ?? "∅"} → ${f.local ?? "∅"}${f.base !== null && f.base !== f.remote ? ` (base ${f.base})` : ""}`,
      );
  }
  for (const a of r.attachments) out(`  ${a.action.padEnd(7)} ${a.relPath}`);
  for (const s of r.steps) out(`  step [${s.finished ? "x" : " "}] ${s.body}`);
  if (r.tagsToAdd.length) out(`  + tags: ${r.tagsToAdd.join(", ")}`);
  if (r.linksToAdd.length) out(`  + links: ${r.linksToAdd.join(", ")}`);
  for (const n of r.csvNotice) out(`  note: ${n}`);
  if (r.blockers.length) for (const b of r.blockers) out(`BLOCKED: ${b}`);
  else if (attached) out(`approve in elabox GUI: elabox review ${r.path} --open`);
  else out(`approve: elabox publish ${r.path} --approve ${r.reviewId}`);
}

function printHere(out: Out, h: UiHere) {
  if (!h.available) {
    out("no visible elabox window");
    return;
  }
  out(`window: ${h.focused ? "focused" : "visible"} (${h.observedAt})`);
  if (h.note) {
    out(
      `note: ${h.note.path} [${h.note.mode}, ${h.note.status}${h.note.dirty ? ", dirty" : ""}] sha256=${h.note.sha256}`,
    );
    if (h.note.selection) {
      const sel = h.note.selection;
      const loc = sel.fromLine != null ? ` (lines ${sel.fromLine}-${sel.toLine})` : "";
      out(`selection${loc}: ${flat(sel.text).slice(0, 120)}${sel.truncated ? "…" : ""}`);
    }
  } else {
    out("note: (none)");
  }
  if (h.remote) out(`remote: ${h.remote.entityType}/${h.remote.id}`);
  if (h.folders.length) out(`folders: ${h.folders.join(", ")} (in ${h.researchRoot})`);
}

function printRemoteView(out: Out, v: RemoteView) {
  const e = v.entity;
  out(`${e.title}${e.locked ? " (locked)" : ""}`);
  out(`source: ${v.source}${v.pinnedAt ? ` (pinned ${v.pinnedAt})` : ""} · modified: ${e.modified_at}`);
  const uploads = e.uploads ?? [];
  if (uploads.length) {
    out("uploads:");
    for (const u of uploads) {
      const saved = v.savedUploadIds.includes(u.id) ? " [pinned]" : "";
      out(`  ${u.id}\t${u.real_name}\t${u.filesize} B${saved}`);
    }
  }
  const plain = v.html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (plain) out(`\n${plain}`);
}

export interface CliIo {
  env?: NodeJS.ProcessEnv;
  out?: Out;
  err?: (text: string) => void;
  stdin?: NodeJS.ReadableStream;
  cwd?: string;
}

/** Runs one CLI invocation; resolves to its exit code. */
export async function runCli(
  argv: string[],
  {
    env = process.env,
    out = (line) => void process.stdout.write(`${line}\n`),
    err = (text) => void process.stderr.write(text),
    stdin = process.stdin,
    cwd = process.cwd(),
  }: CliIo = {},
): Promise<number> {
  try {
    await run(argv, env, out, err, stdin, cwd);
    return 0;
  } catch (e) {
    err(`elabox: ${(e as Error).message}\n`);
    return 1;
  }
}

const CLI_OPTIONS = {
  help: { type: "boolean", short: "h" },
  skill: { type: "boolean" },
  workspace: { type: "string" },
  "research-root": { type: "string" },
  copy: { type: "boolean" },
  "base-url": { type: "string" },
  port: { type: "string" },
  "web-dir": { type: "string" },
  tcp: { type: "boolean", default: true },
  type: { type: "string", default: "experiments" },
  refresh: { type: "boolean" },
  title: { type: "string" },
  text: { type: "string" },
  stdin: { type: "boolean" },
  "if-sha": { type: "string" },
  category: { type: "string" },
  status: { type: "string" },
  tags: { type: "string" },
  links: { type: "string" },
  "clear-category": { type: "boolean" },
  "clear-status": { type: "boolean" },
  upload: { type: "string" },
  note: { type: "string" },
  add: { type: "string" },
  check: { type: "string" },
  uncheck: { type: "string" },
  open: { type: "boolean" },
  json: { type: "boolean" },
  approve: { type: "string" },
  "attach-only": { type: "boolean" },
  project: { type: "boolean" },
  replace: { type: "boolean" },
} as const;

const KNOWN_FLAG_NAMES = new Set<string>([
  "-h",
  "--no-tcp",
  ...Object.keys(CLI_OPTIONS).flatMap((k) => [`--${k}`, `--no-${k}`]),
]);
const isKnownFlag = (arg: string) => arg === "--" || KNOWN_FLAG_NAMES.has(arg.split("=", 1)[0]!);

const VALUE_FLAGS = new Set(["--text", "--title", "--add"]);

function normalizeDashValues(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i]!;
    if (cur === "--") {
      out.push(...argv.slice(i));
      break;
    }
    const next = argv[i + 1];
    if (VALUE_FLAGS.has(cur) && next !== undefined && next.startsWith("-") && !isKnownFlag(next)) {
      out.push(`${cur}=${next}`);
      i++;
    } else {
      out.push(cur);
    }
  }
  return out;
}

async function run(
  argv: string[],
  env: NodeJS.ProcessEnv,
  out: Out,
  err: (text: string) => void,
  stdin: NodeJS.ReadableStream,
  cwd: string,
): Promise<void> {
  const { positionals, values } = parseArgs({
    args: normalizeDashValues(argv),
    allowPositionals: true,
    allowNegative: true,
    options: CLI_OPTIONS,
  });

  if (values.help || positionals[0] === "help") {
    out(USAGE);
    return;
  }
  if (values.skill) {
    out(SKILL_MD.trimEnd());
    return;
  }

  const [cmd = "serve", ...args] = positionals;
  const home = env.HOME || env.USERPROFILE || homedir();

  if (cmd === "skills") {
    const sub = args[0] ?? "list";
    const skillOpts = { home, cwd, project: values.project === true };
    if (sub === "get") {
      out(SKILL_MD.trimEnd());
      return;
    }
    if (sub === "list") {
      const targets = listSkills(skillOpts);
      if (values.json) out(JSON.stringify(targets, null, 2));
      else
        for (const t of targets)
          out(`${t.installed ? (t.managed ? "installed" : "custom   ") : "missing  "}\t${t.path}`);
      return;
    }
    if (sub === "install") {
      const res = installSkills({ ...skillOpts, replace: values.replace === true });
      if (values.json) {
        if (res.skipped.length > 0)
          fail(`refusing to overwrite unmanaged SKILL.md without --replace: ${res.skipped.join(", ")}`);
        out(JSON.stringify(res, null, 2));
        return;
      }
      for (const p of res.written) out(`installed ${p}`);
      if (res.skipped.length > 0) {
        fail(`refusing to overwrite unmanaged SKILL.md without --replace: ${res.skipped.join(", ")}`);
      }
      return;
    }
    fail(`unknown skills subcommand ${sub} (expected install, list, or get)`);
  }

  const { notesDir, researchRoot } = folders(values, env, cwd);
  const socketPath = resolveSocketPath(notesDir);
  const arg = (i: number, name: string) => args[i] ?? fail(`missing <${name}> (run \`elabox --help\`)`);

  async function readTextOption(): Promise<string | undefined> {
    if (values.text !== undefined && values.stdin) fail("pass either --text or --stdin, not both");
    if (values.text !== undefined) return values.text;
    if (values.stdin) return readStream(stdin);
    return undefined;
  }

  if (cmd === "here") {
    const attached = await attach(socketPath);
    if (!attached) {
      const empty: UiHere = {
        available: false,
        focused: false,
        observedAt: null,
        note: null,
        remote: null,
        folders: [],
        researchRoot,
      };
      if (values.json) out(JSON.stringify(empty, null, 2));
      else out("no running elabox GUI for this workspace");
      return;
    }
    const h = await attached("ui.here", {});
    if (values.json) out(JSON.stringify(h, null, 2));
    else printHere(out, h);
    return;
  }

  function openApp(): Promise<App> {
    const baseUrl = (values["base-url"] ?? env.ELAB_BASE_URL ?? "").replace(/\/$/, "");
    const apiKey = env.ELAB_API_KEY ?? "";
    if (!baseUrl || !apiKey)
      fail(
        "no running elabox for this workspace — open the workspace in elabox (or set ELAB_BASE_URL and ELAB_API_KEY for standalone headless mode)",
      );
    return createApp({
      notesDir,
      researchRoot,
      configFile: configFile(env),
      baseUrl,
      apiKey,
      ...(values["web-dir"] && { webDir: resolve(cwd, values["web-dir"]) }),
      ...undiciNet(),
    });
  }

  /** The workspace's running owner over its socket, else a headless in-process App (`app` set). */
  async function connect(): Promise<{ call: RpcCaller; app: App | null }> {
    const call = await attach(socketPath);
    if (call) return { call, app: null };
    if (values["attach-only"]) fail("no running elabox workspace owner to attach to");
    const app = await openApp();
    return { call: (m, p) => app.call(m, p), app };
  }

  if (cmd === "serve" || cmd === "drain") {
    if (await attach(socketPath)) fail(`another elabox already owns this workspace (${socketPath})`);
    const app = await openApp();
    if (cmd === "drain") {
      try {
        await app.verify();
        await app.outbox.recover();
      } finally {
        app.close();
      }
      return;
    }
    try {
      refreshInstalledSkills(home);
    } catch {
      /* read-only home or inaccessible skill dir never blocks serve */
    }
    const here = fileURLToPath(new URL(".", import.meta.url));
    const webDir = resolve(cwd, values["web-dir"] ?? join(here, "../../web/dist"));
    const server = await listen(app, {
      webDir,
      socketPath,
      port: values.port ? Number(values.port) : undefined,
      tcp: values.tcp,
    });
    await app.recover();
    const watcher = app.watch();
    await app.startRemote();
    out(`elabox: ${server.loginUrl ?? "(socket only)"}\n  socket: ${server.socketPath}`);
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      watcher.close();
      void server.close().finally(() => {
        app.close();
        process.exit(0);
      });
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }

  if (cmd === "mcp" && values["attach-only"]) {
    // agents start this whenever they like: each call looks for the owner afresh, so elabox may be opened later
    err("elabox mcp: attaches to the running elabox on each call\n");
    const lazy: RpcCaller = async (m, p) => {
      const owner = await attach(resolveSocketPath(folders(values, env, cwd).notesDir));
      return owner ? owner(m, p) : fail("elabox is not running — open it, then try again");
    };
    return serveMcp(lazy, stdin, process.stdout);
  }

  const { call, app } = await connect();
  try {
    switch (cmd) {
      case "status": {
        if (args[0]) {
          const st = await call("publish.status", { path: args[0] });
          if (values.json) out(JSON.stringify(st, null, 2));
          else printStatus(out, st);
          return;
        }
        const notes = await call("notes.list", {});
        if (values.json) out(JSON.stringify(notes, null, 2));
        else
          for (const n of notes)
            out(
              `${n.status.padEnd(12)} ${n.entityId === null ? "-" : `${n.entityType}/${n.entityId}`}\t${n.path}\t${n.title}`,
            );
        return;
      }
      case "read": {
        const o = await call("notes.open", { path: arg(0, "path") });
        if (values.json) out(JSON.stringify(o, null, 2));
        else out(o.text.endsWith("\n") ? o.text.slice(0, -1) : o.text);
        return;
      }
      case "new": {
        const path = arg(0, "path");
        const body = await readTextOption();
        let created = await call("notes.create", {
          path,
          title: values.title ?? path.replace(/^.*\//, "").replace(/\.md$/, ""),
          entityType: entityType(values.type!),
        });
        if (body) {
          const saved = await call("notes.save", {
            path: created.path,
            text: created.text + body,
            openSha256: created.sha256,
          });
          if (!saved.ok) fail(`conflict while writing initial body (now ${saved.conflict.diskSha256})`);
          created = await call("notes.open", { path: created.path });
        }
        if (values.json) out(JSON.stringify(created, null, 2));
        else out(created.path);
        return;
      }
      case "save": {
        const path = arg(0, "path");
        const openSha256 = values["if-sha"] ?? fail("save requires --if-sha <sha256>");
        const text = (await readTextOption()) ?? fail("save requires --text TEXT or --stdin");
        const r = await call("notes.save", { path, text, openSha256 });
        if (!r.ok) fail(`conflict: ${path} changed since --if-sha (now ${r.conflict.diskSha256})`);
        if (values.json) out(JSON.stringify({ path, sha256: r.sha256 }, null, 2));
        else out(r.sha256);
        return;
      }
      case "append": {
        const path = arg(0, "path");
        const openSha256 = values["if-sha"] ?? fail("append requires --if-sha <sha256>");
        const text = (await readTextOption()) ?? fail("append requires --text TEXT or --stdin");
        const r = await call("notes.append", { path, text, openSha256 });
        if (!r.ok) fail(`conflict: ${path} changed since --if-sha (now ${r.conflict.diskSha256})`);
        if (values.json) out(JSON.stringify({ path: r.path, sha256: r.sha256 }, null, 2));
        else out(r.sha256);
        return;
      }
      case "meta": {
        const path = arg(0, "path");
        const openSha256 = values["if-sha"] ?? fail("meta requires --if-sha <sha256>");
        if (values.category !== undefined && values["clear-category"])
          fail("cannot combine --category with --clear-category");
        if (values.status !== undefined && values["clear-status"]) fail("cannot combine --status with --clear-status");
        const meta: NoteMeta = {};
        if (values.title !== undefined) meta.title = values.title;
        if (values["clear-category"]) meta.category = "";
        else if (values.category !== undefined) meta.category = values.category;
        if (values["clear-status"]) meta.status = "";
        else if (values.status !== undefined) meta.status = values.status;
        if (values.tags !== undefined)
          meta.tags = values.tags
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        if (values.links !== undefined)
          meta.links = values.links
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        if (Object.keys(meta).length === 0)
          fail(
            "meta requires at least one of --title, --category, --status, --tags, --links, --clear-category, --clear-status",
          );
        const r = await call("notes.setMeta", { path, meta, openSha256 });
        if (!r.ok) fail(`conflict: ${path} changed since --if-sha (now ${r.conflict.diskSha256})`);
        if (values.json) out(JSON.stringify({ path, sha256: r.sha256 }, null, 2));
        else out(r.sha256);
        return;
      }
      case "list": {
        const t = entityType(values.type!);
        if (values.refresh) await call("remote.refresh", { entityType: t });
        const rows = await call("remote.list", { entityType: t });
        if (values.json) out(JSON.stringify(rows, null, 2));
        else for (const r of rows) out(`${t}/${r.id}\t${r.modifiedAt}\t${r.locked ? "🔒 " : ""}${r.title}`);
        return;
      }
      case "view": {
        const { entityType: t, id } = parseRef(arg(0, "experiments|items>/<id"));
        const v = await call("remote.view", { entityType: t, id, refresh: values.refresh });
        if (values.json) out(JSON.stringify(v, null, 2));
        else printRemoteView(out, v);
        return;
      }
      case "attachment": {
        const { entityType: t, id } = parseRef(arg(0, "experiments|items>/<id"));
        const uploadId = parseIntArg(arg(1, "uploadId"), "uploadId");
        const f = await call("remote.attachment", { entityType: t, id, uploadId });
        if (values.json) out(JSON.stringify(f, null, 2));
        else out(f.path);
        return;
      }
      case "ref": {
        arg(0, "file");
        const refs: FileRef[] = [];
        for (const f of args) refs.push(await refFile(call, resolve(cwd, f), { note: values.note, copy: values.copy }));
        if (values.json) out(JSON.stringify(refs, null, 2));
        else for (const r of refs) out(r.markdown);
        return;
      }
      case "attachments": {
        const list = await call("attachments.list", { path: arg(0, "path") });
        if (values.json) out(JSON.stringify(list, null, 2));
        else {
          for (const l of list.local) out(`local\t${l.relPath}\t${l.size} B\t${l.sha256.slice(0, 12)}`);
          for (const r of list.remote) out(`remote\t#${r.id}\t${r.real_name}\t${r.filesize} B`);
        }
        return;
      }
      case "pin": {
        if (values.note !== undefined) {
          if (args.length > 0 || values.upload !== undefined)
            fail("cannot combine --note with an entry ref or --upload");
          const r = await call("remote.pinNoteLinks", { path: values.note });
          if (values.json) out(JSON.stringify(r, null, 2));
          else out(`pinned ${r.targets.length} entries (${r.savedFiles} files saved, ${r.skippedFiles} skipped)`);
          return;
        }
        const { entityType: t, id } = parseRef(arg(0, "experiments|items>/<id"));
        const uploadId = values.upload !== undefined ? parseIntArg(values.upload, "--upload") : undefined;
        const r = await call("remote.pin", { entityType: t, id, ...(uploadId !== undefined && { uploadId }) });
        if (values.json) out(JSON.stringify(r, null, 2));
        else
          out(
            `pinned ${t}/${id} (${r.savedUploadIds.length} files saved${r.skippedUploads.length ? `, ${r.skippedUploads.length} skipped` : ""})`,
          );
        return;
      }
      case "unpin": {
        const { entityType: t, id } = parseRef(arg(0, "experiments|items>/<id"));
        const r = await call("remote.unpin", { entityType: t, id });
        if (values.json) out(JSON.stringify(r, null, 2));
        else out(`unpinned ${t}/${id}`);
        return;
      }
      case "search": {
        const hits = await call("search", { q: args.join(" ") || fail("missing <query>") });
        if (values.json) out(JSON.stringify(hits, null, 2));
        else for (const h of hits) out(`${h.ref}\t${h.title}\n  ${h.snippet}`);
        return;
      }
      case "duplicate": {
        const { entityType: t, id } = parseRef(arg(0, "experiments|items>/<id"));
        const note = await call("remote.duplicate", {
          entityType: t,
          id,
          path: arg(1, "dest-path"),
        });
        if (values.json) out(JSON.stringify(note, null, 2));
        else out(note.path);
        return;
      }
      case "steps": {
        const path = arg(0, "path");
        const stepActions = [values.add !== undefined, values.check !== undefined, values.uncheck !== undefined].filter(
          Boolean,
        ).length;
        if (stepActions > 1) fail("pass at most one of --add, --check, or --uncheck");
        let list: StepView[];
        if (values.add !== undefined) {
          list = await call("steps.addLocal", { path, body: values.add, draft: true });
        } else {
          const target = values.check ?? values.uncheck;
          if (target === undefined) {
            list = await call("steps.list", { path });
          } else {
            const idx = parseIntArg(target, values.check !== undefined ? "--check" : "--uncheck");
            const s =
              (await call("steps.list", { path }))[idx - 1] ?? fail(`no step #${idx} (see \`elabox steps ${path}\`)`);
            list = await call("steps.set", {
              path,
              id: s.id,
              localIndex: s.localIndex,
              body: s.body,
              finished: values.check !== undefined,
            });
          }
        }
        if (values.json) out(JSON.stringify(list, null, 2));
        else printSteps(out, list);
        return;
      }
      case "comments": {
        const cs = await call("comments.list", { path: arg(0, "path") });
        if (values.json) out(JSON.stringify(cs, null, 2));
        else printComments(out, cs);
        return;
      }
      case "review": {
        const path = arg(0, "path");
        if (values.open) {
          const res = await call("ui.openReview", { path });
          if (values.json) out(JSON.stringify(res, null, 2));
          else {
            printReview(out, res.review, app === null);
            out(res.openedInGui ? "requested review in elabox GUI" : "no GUI window connected — open elabox to review");
          }
          return;
        }
        const r = await call("publish.review", { path });
        if (values.json) out(JSON.stringify(r, null, 2));
        else printReview(out, r, app === null);
        return;
      }
      case "publish": {
        const path = arg(0, "path");
        if (app === null)
          fail(
            `publish approval is not allowed over the local socket — run \`elabox review ${path} --open\` to approve in the elabox GUI`,
          );
        const approve = values.approve ?? fail("publish needs --approve <reviewId> (run `elabox review` first)");
        // Reviews are content-addressed: re-reviewing yields the same id only if nothing changed since.
        const r = await call("publish.review", { path });
        if (r.reviewId !== approve)
          fail(
            "the note, its attachments, Steps or the remote entry changed since that review: run `elabox review` again",
          );
        await call("publish.approve", { reviewId: r.reviewId, approvalId: randomUUID() });
        await app.outbox.dispatch(app.binding(path)!.id, "tick"); // headless: drain before exiting
        const st = await call("publish.status", { path });
        if (values.json) out(JSON.stringify(st, null, 2));
        else printStatus(out, st);
        return;
      }
      case "mcp": {
        err(`elabox mcp: ${app ? "headless" : `attached to ${socketPath}`}\n`);
        const watcher = app?.watch();
        await serveMcp(call, stdin, process.stdout);
        watcher?.close();
        return;
      }
      default:
        fail(`unknown command ${cmd} (run \`elabox --help\`)`);
    }
  } finally {
    app?.close();
  }
}

/** Auto-run only as the entry script (`node bin.ts`, `dist/bin.mjs`), never when imported. */
function isMain(): boolean {
  try {
    return realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = await runCli(process.argv.slice(2));
