import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { OfficeView } from "@elabox/protocol";
import { sha256 } from "./util.ts";

const TIMEOUT_MS = 15_000;
const IDLE_MS = 60_000;
/** All the drawing process gets of the environment: what programs need to start, and no credentials. */
const ENV = ["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot", "NODE_ENV"];

export type PagedExt = ".pptx" | ".docx";
/** Asks for page `page` of the file `key`, or without one for how many it has. */
export interface DrawRequest {
  id: number;
  key: string;
  page?: number;
  /** Goes along once the process says that it does not have the file open. */
  file?: { ext: PagedExt; bytes: Uint8Array };
}
export type DrawBody =
  | { kind: "pages"; count: number; ratio: number }
  | { kind: "page"; png: Uint8Array; width: number; height: number }
  /** It does not have that file open. */
  | { kind: "unknown" }
  /** The file has no such page. */
  | { kind: "none" }
  | { kind: "failed"; why: string };
export type DrawReply = DrawBody & { id: number };

function workerEntry(): URL {
  // in the packaged app: unpacked, because native code cannot read its fonts out of an archive
  const localJs = new URL("./office-worker.mjs", import.meta.url.replace("/app.asar/", "/app.asar.unpacked/"));
  if (existsSync(fileURLToPath(localJs))) return localJs;
  const localTs = new URL("./officeWorker.ts", import.meta.url);
  if (existsSync(fileURLToPath(localTs))) return localTs;
  return new URL(import.meta.resolve("@elabox/server/office-worker"));
}

/**
 * Draws slides and Word pages in a process of its own: native code reads the files of others there, so it holds no
 * API key, is killed when it takes too long, and starts again with the next page. Serializes requests one at a time.
 */
export function officePages({ timeoutMs = TIMEOUT_MS, idleMs = IDLE_MS } = {}) {
  let child: ChildProcess | null = null;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let nextId = 1;
  let pending = 0;
  let queue: Promise<void> = Promise.resolve();

  function start() {
    const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: "1" }; // no second window from Electron
    for (const k of ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
    const c = fork(workerEntry(), {
      env,
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "ignore", "inherit", "ipc"], // stdout is the protocol of `elabox mcp`
    });
    const gone = () => {
      if (child === c) child = null;
    };
    c.on("exit", gone);
    c.on("error", gone);
    return c;
  }
  function stop() {
    clearTimeout(idle);
    idle = undefined;
    child?.kill("SIGKILL");
    child = null;
  }
  async function ask(m: Omit<DrawRequest, "id">): Promise<DrawBody> {
    if (closed) throw new Error("closed");
    const id = nextId++;
    const c = (child ??= start());
    const over = new AbortController();
    try {
      const reply = new Promise<DrawReply>((resolve) => {
        const onMsg = (msg: DrawReply) => {
          if (msg && msg.id === id) {
            c.off("message", onMsg);
            resolve(msg);
          }
        };
        c.on("message", onMsg);
        over.signal.addEventListener("abort", () => c.off("message", onMsg), { once: true });
      });
      const exit = once(c, "exit", { signal: over.signal }).then(() => {
        throw new Error("描画が途中で止まったため、プレビューできません");
      });
      c.send({ ...m, id }, () => {}); // one that is gone says so by `exit`
      return await Promise.race([reply, exit]);
    } finally {
      over.abort();
    }
  }

  async function runOne(
    ext: PagedExt,
    bytes: Buffer,
    page: number | undefined,
    check: () => void,
    version = sha256(bytes),
  ): Promise<OfficeView> {
    if (closed) throw new Error("closed");
    const key = ext + version;
    const timer = setTimeout(stop, timeoutMs);
    let r: DrawBody;
    try {
      r = await ask({ key, page });
      if (r.kind === "unknown") {
        check();
        r = await ask({ key, page, file: { ext, bytes } });
      }
    } finally {
      clearTimeout(timer);
    }
    if (r.kind === "pages")
      return {
        kind: "pages",
        count: r.count,
        ratio: r.ratio,
        version,
        unit: ext === ".pptx" ? "slide" : "page",
      };
    if (r.kind === "page") {
      const { kind, png, width, height } = r;
      return { kind, type: "image/png", base64: Buffer.from(png).toString("base64"), width, height };
    }
    if (r.kind === "none") throw new Error("そのページはありません");
    throw new Error("描画できない内容が含まれています", { cause: r });
  }

  return {
    /** `check` throws for what must not reach native code; it runs before the bytes are handed over. */
    draw(
      ext: PagedExt,
      bytes: Buffer,
      page: number | undefined,
      check: () => void,
      version?: string,
    ): Promise<OfficeView> {
      if (closed) return Promise.reject(new Error("closed"));
      clearTimeout(idle);
      idle = undefined;
      pending++;
      const job = queue.then(() => runOne(ext, bytes, page, check, version));
      queue = job.then(
        () => {},
        () => {},
      );
      return job.finally(() => {
        if (--pending === 0 && !closed && child) {
          idle = setTimeout(stop, idleMs);
          idle.unref();
        }
      });
    },
    /** The process id while one is running. */
    get pid() {
      return child?.pid;
    },
    close() {
      closed = true;
      stop();
    },
  };
}
export type OfficePages = ReturnType<typeof officePages>;
