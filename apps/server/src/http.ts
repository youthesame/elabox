/**
 * Local RPC transport: one Web Fetch handler (`Request → Response`) reached three ways:
 *  - in-process, by the Electron shell's `elabox://app/` protocol handler (`handleFetch`);
 *  - a `0600` Unix domain socket / Windows Named Pipe (desktop, CLI, MCP) — filesystem permissions are the auth;
 *  - optionally `127.0.0.1:<random>` for `npx` browser use — a one-time startup token is exchanged for an
 *    HttpOnly SameSite=Strict session cookie, and `Host`/`Origin` must name exactly this loopback origin.
 * Routes: `POST /rpc`, `GET /events` (SSE), `GET /asset?path=&max=` (a file in the notes folder or `research:`; 413
 * over `max` bytes),
 * `POST /upload?dir=&name=` (raw bytes into a workspace directory; collision-free, never overwrites),
 * `GET /review-asset/:reviewId/:slotId` (pinned Publish Review bytes),
 * `GET /remote-upload/:type/:id/:upload` (the pinned or cached copy, else a `?format=binary` proxy; the API key
 * stays server-side), SPA.
 *
 * Attachment routes never serve active documents (`text/html`, `text/javascript`, top-level `image/svg+xml`)
 * inline on the authenticated RPC origin, and always emit `X-Content-Type-Options: nosniff` + sandbox CSP.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, extname, join, normalize, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MAX_FILE, type EntityType, type RpcMethod, type ServerEvent } from "@elabox/protocol";
import type { App } from "./app.ts";
import { attach } from "./client.ts";
import { HttpError } from "./elab.ts";
import { claimLock, sha256 } from "./util.ts";
import { DATA_DIR, TooLarge } from "./workspace.ts";

const PIPE = process.platform === "win32";

/**
 * Where the RPC socket lives. Windows: a Named Pipe named by a hash of the workspace path. POSIX:
 * `sockaddr_un.sun_path` holds 104 bytes on macOS (108 on Linux), so a deep workspace cannot host its own
 * socket: beyond 96 bytes it moves to a per-user `0700` directory under the OS temp dir, named by a hash of
 * the workspace path (stable across restarts, distinct per workspace).
 */
export function resolveSocketPath(workspace: string): string {
  const id = sha256(resolve(workspace)).slice(0, 16);
  if (PIPE) return `\\\\.\\pipe\\elabox-${id}`;
  const inWorkspace = join(workspace, DATA_DIR, "rpc.sock");
  if (Buffer.byteLength(inWorkspace) <= 96) return inWorkspace;
  const uid = process.getuid?.();
  const dir = join(tmpdir(), `elabox-${uid ?? "user"}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid))
    throw new Error(`refusing to place the RPC socket in ${dir}: not a directory owned by this user`);
  chmodSync(dir, 0o700);
  return join(dir, `${id}.sock`);
}

/** The whole request body, or `null` once it exceeds `limit` bytes. */
async function readBody(req: Request, limit: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of req.body ?? []) {
    size += c.length;
    if (size > limit) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** The files of the built app, wherever it is served from: a module worker does not start as anything but JavaScript. */
export const SPA_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

const SAFE_INLINE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".csv": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const ASSET_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox";

function attachment(req: Request, filename: string, bytes: Uint8Array, cacheControl: string): Response {
  const ext = extname(filename).toLowerCase();
  const base = basename(filename.replace(/\\/g, "/")) || "attachment";
  const ascii = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const isImageSubresource = req.headers.get("sec-fetch-dest") === "image";
  const inlineMime = SAFE_INLINE_MIME[ext] ?? (ext === ".svg" && isImageSubresource ? "image/svg+xml" : null);
  const headers: Record<string, string> = {
    "Content-Type": inlineMime ?? "application/octet-stream",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": ASSET_CSP,
  };
  if (!inlineMime) {
    headers["Content-Disposition"] = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
  }
  return new Response(bytes as Uint8Array<ArrayBuffer>, { headers });
}

const text = (status: number, msg: string) =>
  new Response(msg, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
const json = (body: unknown) => Response.json(body);

/** `GET /events`: server events as SSE until the client goes away (stream cancel or request abort). */
function events(app: App, req: Request, onOpen: () => void, onClose: () => void): Response {
  let off = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      onOpen();
      const enc = new TextEncoder();
      let closed = false;
      // Node's `new Request(url, { signal })` links its derived signal via a WeakRef to `req` itself:
      // `on` pins `req` until teardown so GC can never sever the abort link while the stream is open.
      let pin: Request | null = req;
      const on = (e: ServerEvent) => {
        if (pin && !pin.signal.aborted) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
      };
      off = () => {
        if (closed) return;
        closed = true;
        pin = null;
        app.events.off("event", on);
        onClose();
      };
      app.events.on("event", on);
      req.signal.addEventListener(
        "abort",
        () => {
          off();
          c.close();
        },
        { once: true },
      );
      c.enqueue(enc.encode(": connected\n\n"));
    },
    cancel: () => off(),
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

/** A file of the built web UI, or its page for any other path. */
export function serveSpa(webDir: string, url: URL): Response {
  const file = normalize(join(webDir, url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname)));
  const inside = file.startsWith(webDir + sep) && statSync(file, { throwIfNoEntry: false })?.isFile();
  const path = inside ? file : join(webDir, "index.html");
  if (!existsSync(path)) return text(404, "web UI not built (pnpm build)");
  const hashed = Boolean(inside && path.startsWith(join(webDir, "assets") + sep));
  return new Response(readFileSync(path), {
    headers: {
      "Content-Type": SPA_MIME[extname(path).toLowerCase()] ?? "application/octet-stream",
      "Cache-Control": hashed ? "private, max-age=31536000, immutable" : "no-cache",
    },
  });
}

export type FetchHandler = (req: Request) => Promise<Response>;

/** Every route, no session check: for trusted GUI callers authenticated by the transport (in-process Electron, cookie-gated loopback). */
export function fetchHandler(app: App, webDir: string): FetchHandler {
  return async (req) => {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/rpc" && req.method === "POST") {
        const { method, params } = (await req.json()) as { method: RpcMethod; params: never };
        try {
          return json({ ok: true, result: await app.call(method, params) });
        } catch (e) {
          return json({ ok: false, error: (e as Error).message });
        }
      }
      if (url.pathname === "/upload" && req.method === "POST") {
        const name = url.searchParams.get("name") ?? "";
        if (!name) return text(400, "missing name");
        const bytes = await readBody(req, MAX_FILE);
        if (!bytes) return text(413, "file too large");
        try {
          return json(await app.upload(url.searchParams.get("dir") ?? "", name, bytes));
        } catch (e) {
          return text(400, (e as Error).message);
        }
      }
      if (url.pathname === "/events") {
        let untrack = () => {};
        return events(
          app,
          req,
          () => {
            untrack = app.trackUiClient();
          },
          () => untrack(),
        );
      }
      if (url.pathname === "/asset") {
        const path = url.searchParams.get("path") ?? "";
        const max = url.searchParams.has("max") ? Number(url.searchParams.get("max")) : undefined;
        try {
          return attachment(req, path, await app.readVisibleAsset(path, max), "no-store");
        } catch (e) {
          if (e instanceof TooLarge) return text(413, e.message);
          throw e;
        }
      }
      const rev = /^\/review-asset\/([0-9a-f-]+)\/(\d+)$/.exec(url.pathname);
      if (rev) {
        const item = app.reviewAsset(rev[1]!, Number(rev[2]));
        if (!item) return text(404, "review asset expired");
        return attachment(req, item.realName, item.bytes, "no-store");
      }
      const up = /^\/remote-upload\/(experiments|items)\/(\d+)\/(\d+)$/.exec(url.pathname);
      if (up) {
        try {
          const [type, id, uploadId] = [up[1] as EntityType, Number(up[2]), Number(up[3])];
          if (url.searchParams.get("local") === "1") {
            const f = app.localUpload(type, id, uploadId);
            return f ? attachment(req, f.realName, f.bytes, "private, max-age=300") : text(404, "not cached");
          }
          const f = await app.uploadFile(type, id, uploadId);
          return attachment(req, f.realName, f.bytes, "private, max-age=300");
        } catch (e) {
          if (e instanceof HttpError) return text(e.status, e.message);
          throw e;
        }
      }
      return serveSpa(webDir, url);
    } catch (e) {
      return text(500, (e as Error).message);
    }
  };
}

/** Restricted handler for `.elabox/rpc.sock` / Named Pipe: `POST /rpc` only, gated by `app.socketCall`. */
function socketRpcHandler(app: App): FetchHandler {
  return async (req) => {
    const url = new URL(req.url);
    if (url.pathname !== "/rpc" || req.method !== "POST") return text(404, "not found");
    try {
      const { method, params } = (await req.json()) as { method: RpcMethod; params: never };
      try {
        return json({ ok: true, result: await app.socketCall(method, params) });
      } catch (e) {
        return json({ ok: false, error: (e as Error).message });
      }
    } catch (e) {
      return text(400, (e as Error).message);
    }
  };
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The loopback TCP gate: exact `Host`/`Origin`, then a one-time token → session cookie. */
function loopbackGate(
  handle: FetchHandler,
  origin: () => string,
  token: { value: string | null },
  session: string,
): FetchHandler {
  return async (req) => {
    const url = new URL(req.url);
    if (req.headers.get("host") !== origin().slice("http://".length)) return text(421, "bad host");
    const from = req.headers.get("origin");
    if (from !== null && from !== origin()) return text(403, "bad origin");
    if (url.pathname === "/" && url.searchParams.has("token")) {
      if (token.value === null || !same(url.searchParams.get("token")!, token.value))
        return text(403, "token already used or wrong");
      token.value = null; // one-time
      return new Response(null, {
        status: 303,
        headers: { "Set-Cookie": `elabox_session=${session}; HttpOnly; SameSite=Strict; Path=/`, Location: "/" },
      });
    }
    const cookie = /(?:^|;\s*)elabox_session=([0-9a-f]+)/.exec(req.headers.get("cookie") ?? "")?.[1] ?? "";
    if (!same(cookie, session)) return text(401, "open the login URL printed by the server");
    return handle(req);
  };
}

/** Serve a Fetch handler on a `node:http` server (bodies and SSE streamed both ways; client disconnect aborts). */
function nodeServer(handle: FetchHandler): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    void (async () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const r = await handle(
        new Request(new URL(req.url ?? "/", "http://local"), {
          method: req.method,
          headers,
          signal: ac.signal,
          ...(hasBody && { body: Readable.toWeb(req) as ReadableStream, duplex: "half" }),
        }),
      );
      res.writeHead(r.status, Object.fromEntries(r.headers));
      if (!r.body) {
        res.end();
        return;
      }
      await pipeline(Readable.fromWeb(r.body as never), res).catch(() => {});
    })().catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      if (!res.writableEnded) res.end(err instanceof Error ? err.message : "internal error");
    });
  });
}

export interface Listening {
  /** Loopback browser origin and its one-time login URL; `null` in socket-only mode. */
  url: string | null;
  loginUrl: string | null;
  socketPath: string;
  /** The trusted in-process handler (Electron's `elabox://app/`). */
  handleFetch: FetchHandler;
  close(): Promise<void>;
}

export async function listen(
  app: App,
  opts: { webDir: string; socketPath: string; port?: number; tcp?: boolean },
): Promise<Listening> {
  const sockLock = PIPE
    ? join(tmpdir(), `elabox-pipe-${sha256(opts.socketPath).slice(0, 16)}.lock`)
    : `${opts.socketPath}.lock`;
  const releaseSocket = claimLock(sockLock, opts.socketPath, "already serves this workspace");
  const servers: Server[] = [];
  try {
    if (await attach(opts.socketPath))
      throw new Error(`another elabox already serves this workspace (${opts.socketPath})`);
    const handleFetch = fetchHandler(app, opts.webDir);
    let url: string | null = null;
    let loginUrl: string | null = null;

    if (opts.tcp !== false) {
      const token = { value: randomBytes(32).toString("hex") as string | null };
      const tcp = nodeServer(loopbackGate(handleFetch, () => url!, token, randomBytes(32).toString("hex")));
      await new Promise<void>((r, ko) => {
        tcp.once("error", ko);
        tcp.listen(opts.port ?? 0, "127.0.0.1", r);
      });
      servers.push(tcp);
      url = `http://127.0.0.1:${(tcp.address() as AddressInfo).port}`;
      loginUrl = `${url}/?token=${token.value}`;
    }

    if (!PIPE && existsSync(opts.socketPath)) rmSync(opts.socketPath); // safe: sockLock is held and no live owner answered
    const uds = nodeServer(socketRpcHandler(app));
    await new Promise<void>((r, ko) => {
      uds.once("error", ko);
      uds.listen(opts.socketPath, r);
    });
    servers.push(uds);
    if (!PIPE) chmodSync(opts.socketPath, 0o600);

    return {
      url,
      loginUrl,
      socketPath: opts.socketPath,
      handleFetch,
      async close() {
        for (const s of servers) {
          s.closeAllConnections();
          await new Promise<void>((r) => s.close(() => r()));
        }
        if (!PIPE && existsSync(opts.socketPath))
          try {
            rmSync(opts.socketPath);
          } catch {}
        releaseSocket();
      },
    };
  } catch (e) {
    for (const s of servers) {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
    releaseSocket();
    throw e;
  }
}
