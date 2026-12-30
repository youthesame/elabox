/**
 * The personal, frozen relay: one Worker + one SQLite-backed Durable Object on the user's own
 * `https://<slug>.<sub-domain>.workers.dev` (docs/internals/remote-security.md).
 *
 * Entry (stateless): anything outside `/s/<URL_KEY>/` is a 404 decided by `relayStep`'s gate (constant-time
 * key comparison) before the Durable Object is even addressed — no DO wake, no SQLite I/O.
 *
 * `RelayRoom` (inside the capability):
 *   GET  /s/<k>/, /s/<k>/<asset>             the active SPA generation (falls back to the previous one, so
 *                                            open tabs loading lazy chunks never 404), `manifest.webmanifest`
 *   PUT  /s/<k>/_host/asset?gen=&path=       stage an asset (≤ 7 MiB)      } signed by the host key pinned
 *   POST /s/<k>/_host/commit?gen=            switch generations atomically } at deploy (`HOST_KEY`)
 *   GET  /s/<k>/ws?role=host                 the one host socket, after an Ed25519 challenge
 *   GET  /s/<k>/ws                           a client socket: opaque frames relayed to/from the host
 *
 * The relay only ever sees E2EE ciphertext and handshake public keys: no notes, paths or API keys.
 */
import {
  capKey,
  relayInit,
  relayStep,
  type RelayEffect,
  type RelayEvent,
  type RelayState,
} from "@elabox/protocol/relay";
import { b64u, randomKey, relayHostMessage, relayPutMessage, sha256, unb64u, verify } from "@elabox/protocol/e2ee";
import type { DurableObjectState, Env } from "./cf.ts";

const notFound = () => new Response("Not found", { status: 404 });

export default {
  fetch(req: Request, env: Env): Response | Promise<Response> {
    const [, [gate]] = relayStep(relayInit(env.URL_KEY), { request: { key: capKey(new URL(req.url).pathname) } });
    if (gate !== "wake") return notFound();
    return env.RELAY.get(env.RELAY.idFromName("room")).fetch(req);
  },
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS asset (gen INTEGER NOT NULL, path TEXT NOT NULL, type TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY (gen, path));
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);`;

/** Signed host requests are valid for 5 minutes either side of the relay clock. */
const SKEW_MS = 5 * 60_000;

interface Attachment {
  cid?: string;
  challenge?: string;
  authed?: boolean;
}

const send = (ws: WebSocket | undefined, msg: unknown) => {
  try {
    ws?.send(JSON.stringify(msg));
  } catch {
    /* closing */
  }
};

export class RelayRoom {
  private ctx: DurableObjectState;
  private env: Env;
  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    ctx.storage.sql.exec(SCHEMA);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private sql(q: string, ...b: unknown[]) {
    return this.ctx.storage.sql.exec(q, ...b).toArray();
  }

  private manifest(): { raw: string | null; state: RelayState } {
    const row = this.sql("SELECT v FROM kv WHERE k = 'manifest'")[0];
    const raw = row ? (row.v as string) : null;
    return { raw, state: { ...relayInit(this.env.URL_KEY), ...(raw ? (JSON.parse(raw) as object) : {}) } };
  }

  /** The manifest part of the relay state machine, persisted as one row only on non-fetch transitions that change it. */
  private step(ev: RelayEvent): RelayEffect[] {
    const { raw, state } = this.manifest();
    const [next, effects] = relayStep(state, ev);
    if (!(typeof ev === "object" && "fetch" in ev)) {
      const serialized = JSON.stringify({ current: next.current, previous: next.previous, staged: next.staged });
      if (serialized !== raw) this.sql("INSERT OR REPLACE INTO kv (k, v) VALUES ('manifest', ?)", serialized);
    }
    return effects;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const base = `/s/${capKey(url.pathname)}/`;
    const rest = url.pathname.slice(base.length);
    if (rest === "ws") return this.socket(req, url.searchParams.get("role") === "host");
    if (rest.startsWith("_host/")) return this.host(req, url, rest);
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    if (rest === "manifest.webmanifest") {
      return new Response(
        JSON.stringify({
          name: "elabox",
          short_name: "elabox",
          start_url: base,
          scope: base,
          display: "standalone",
          background_color: "#1E1E1E",
          theme_color: "#1E1E1E",
        }),
        { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "no-cache" } },
      );
    }
    if (rest === "asset-manifest.json") {
      const { state } = this.manifest();
      if (url.searchParams.has("gen")) {
        const want = Number(url.searchParams.get("gen"));
        const g = [state.current, state.previous].find((x) => x?.gen === want);
        return g ? Response.json(g.assets, { headers: { "Cache-Control": "no-cache" } }) : notFound();
      }
      return Response.json(state.current?.assets ?? [], { headers: { "Cache-Control": "no-cache" } });
    }
    const path = rest === "" ? "index.html" : decodeURIComponent(rest);
    let serveGen: number | null = null;
    if (url.searchParams.has("gen")) {
      const want = Number(url.searchParams.get("gen"));
      const { state } = this.manifest();
      const g = [state.current, state.previous].find((x) => x?.gen === want && x.assets.includes(path));
      if (!g) return notFound();
      serveGen = g.gen;
    } else {
      const [hit] = this.step({ fetch: { path } });
      if (!hit || typeof hit !== "object" || !("serve" in hit)) return notFound();
      serveGen = hit.serve.gen;
    }
    const row = this.sql("SELECT type, body FROM asset WHERE gen = ? AND path = ?", serveGen, path)[0];
    if (!row) return notFound();
    const body =
      path === "sw.js"
        ? `self.__ELAB_GEN = "${serveGen}";\n${new TextDecoder().decode(row.body as ArrayBuffer)}\n`
        : (row.body as ArrayBuffer);
    return new Response(req.method === "HEAD" ? null : body, {
      headers: {
        "Content-Type": row.type as string,
        "Cache-Control": path.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  /** Stage / commit SPA assets: an Ed25519 signature by the pinned host key over method, path, body hash and time. */
  private async host(req: Request, url: URL, rest: string): Promise<Response> {
    const body = new Uint8Array(await req.arrayBuffer());
    const ts = req.headers.get("x-elab-ts") ?? "";
    const sig = req.headers.get("x-elab-sig") ?? "";
    const signed = relayPutMessage(req.method, rest + url.search, b64u(await sha256(body)), ts);
    const fresh = Math.abs(Date.now() - Number(ts)) < SKEW_MS;
    if (!fresh || !sig || !(await verify(unb64u(this.env.HOST_KEY), signed, unb64u(sig)).catch(() => false)))
      return new Response("Forbidden", { status: 403 });
    const gen = Number(url.searchParams.get("gen"));
    if (!Number.isSafeInteger(gen) || gen < 0) return new Response("bad gen", { status: 400 });
    if (rest === "_host/asset" && req.method === "PUT") {
      const path = url.searchParams.get("path") ?? "";
      const type = req.headers.get("content-type") ?? "application/octet-stream";
      return this.ctx.storage.transactionSync(() => {
        const [eff] = this.step({ stage: { gen, path, size: body.length } });
        if (!eff)
          return new Response("refused: generation not newer than the live ones, or asset over 7 MiB", { status: 409 });
        this.sql("INSERT OR REPLACE INTO asset (gen, path, type, body) VALUES (?, ?, ?, ?)", gen, path, type, body);
        return new Response(null, { status: 204 });
      });
    }
    if (rest === "_host/commit" && req.method === "POST") {
      const { assets } = JSON.parse(new TextDecoder().decode(body)) as { assets: string[] };
      return this.ctx.storage.transactionSync(() => {
        const effects = this.step({ commit: { gen, assets } });
        if (!effects.length)
          return new Response("refused: manifest incomplete or generation not newer", { status: 409 });
        for (const e of effects)
          if (typeof e === "object" && "gc" in e)
            this.sql("DELETE FROM asset WHERE gen < ? AND gen IS NOT ?", e.gc.below, e.gc.keep);
        return Response.json({ gen });
      });
    }
    return notFound();
  }

  /** The authenticated host socket (`closing`: one that is going away and no longer counts). */
  private hostSocket(closing?: WebSocket): WebSocket | undefined {
    return this.ctx
      .getWebSockets("host")
      .find((ws) => ws !== closing && (ws.deserializeAttachment() as Attachment).authed);
  }

  private socket(req: Request, asHost: boolean): Response {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    const { 0: client, 1: server } = new WebSocketPair();
    if (asHost) {
      const challenge = randomKey();
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ challenge } satisfies Attachment);
      send(server, { t: "challenge", n: challenge });
    } else {
      const cid = randomKey();
      this.ctx.acceptWebSocket(server, ["client", cid]);
      server.serializeAttachment({ cid } satisfies Attachment);
      const host = this.hostSocket();
      send(host, { t: "open", cid });
      send(server, { r: host ? "up" : "down" });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    if (typeof msg !== "string") return;
    const a = ws.deserializeAttachment() as Attachment;
    if (a.cid) {
      const host = this.hostSocket();
      if (host) send(host, { t: "msg", cid: a.cid, d: msg });
      else send(ws, { r: "down" });
      return;
    }
    const m = JSON.parse(msg) as { t: string; cid?: string; d?: string; sig?: string };
    if (!a.authed) {
      const ok =
        m.t === "auth" &&
        !!a.challenge &&
        !!m.sig &&
        (await verify(unb64u(this.env.HOST_KEY), relayHostMessage(a.challenge), unb64u(m.sig)).catch(() => false));
      if (!ok) {
        ws.close(4001, "host authentication failed");
        return;
      }
      for (const other of this.ctx.getWebSockets("host"))
        if (other !== ws) other.close(4000, "replaced by a newer host connection");
      ws.serializeAttachment({ authed: true } satisfies Attachment);
      send(ws, { t: "ready" });
      for (const c of this.ctx.getWebSockets("client")) {
        send(ws, { t: "open", cid: (c.deserializeAttachment() as Attachment).cid });
        send(c, { r: "up" });
      }
      return;
    }
    const client = m.cid ? this.ctx.getWebSockets(m.cid)[0] : undefined;
    if (m.t === "msg" && typeof m.d === "string") send(client, { d: m.d });
    else if (m.t === "close") client?.close(4003, "closed by host");
  }

  webSocketClose(ws: WebSocket, code: number): void {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      /* the runtime already answered the close */
    }
    const a = ws.deserializeAttachment() as Attachment;
    if (a.cid) send(this.hostSocket(), { t: "close", cid: a.cid });
    else if (a.authed && !this.hostSocket(ws)) for (const c of this.ctx.getWebSockets("client")) send(c, { r: "down" });
  }

  webSocketError(ws: WebSocket): void {
    this.webSocketClose(ws, 1011);
  }
}
