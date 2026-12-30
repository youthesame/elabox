/**
 * The host end of the personal relay (docs/internals/remote-security.md): one outbound WebSocket
 * `wss://<worker>/s/<url-key>/ws?role=host` through the injected `net.webSocket` (undici proxy agent or
 * Chromium's `net.WebSocket`), auto-reconnecting with backoff, plus the signed SPA uploads. The devices it
 * announces are sessions of `sessions.ts`; losing or changing the relay ends only those.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import {
  b64u,
  fingerprint,
  MAX_ASSET,
  randomKey,
  relayHostMessage,
  relayPutMessage,
  sha256,
  sign,
  type Bytes,
  type DeviceAccess,
  type Key,
  type RelayStatus,
} from "@elabox/protocol";
import { deployWorker, listAccounts } from "./deploy.ts";
import { SPA_MIME } from "./http.ts";
import type { Session, Sessions } from "./sessions.ts";
import type { StateStore } from "./store.ts";
import type { Net } from "./transport.ts";

const MAX_BACKOFF_MS = 60_000;
const PING_MS = 30_000;

export interface RelayDeps {
  state: StateStore;
  host: { privateKey: Key; publicKey: Bytes };
  sessions: Sessions;
  net: Net;
  webDir: string;
  /** Path of the bundled `@elabox/relay-worker` ES module (`dist/worker.js`). */
  workerScript: string;
  changed: () => void;
}

async function spaFiles(dir: string): Promise<{ path: string; bytes: Uint8Array }[]> {
  const names = (await readdir(dir, { recursive: true })).sort();
  const out: { path: string; bytes: Uint8Array }[] = [];
  for (const n of names) {
    const abs = join(dir, n);
    if (!(await stat(abs)).isFile()) continue;
    out.push({ path: relative(dir, abs).split(sep).join("/"), bytes: await readFile(abs) });
  }
  return out;
}

export async function createRelay(d: RelayDeps) {
  const { host, sessions, changed } = d;
  const hostFp = await fingerprint(host.publicKey);
  const endpoint = () => d.state.relay()!;
  /** Sessions by the relay's own connection ids. */
  const devices = new Map<string, Session>();
  let ws: WebSocket | null = null;
  let connected = false;
  let error: string | null = null;
  let started = false;
  let backoff = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let spaQueue: Promise<void> = Promise.resolve();

  function onHost(raw: string) {
    if (raw === "pong") return;
    const m = JSON.parse(raw) as { t: string; n?: string; cid?: string; d?: string };
    if (m.t === "challenge") {
      const sock = ws;
      void sign(host.privateKey, relayHostMessage(m.n!)).then(
        (sig) => {
          if (ws === sock) sock?.send(JSON.stringify({ t: "auth", sig: b64u(sig) }));
        },
        () => {
          if (ws === sock) disconnect();
        },
      );
    } else if (m.t === "ready") {
      connected = true;
      error = null;
      backoff = 0;
      changed();
      void pushSpa(false).catch((e: Error) => {
        error = `SPA upload: ${e.message}`;
        changed();
      });
    } else if (m.t === "open") {
      const [sock, cid] = [ws!, m.cid!];
      const send = (msg: object) => ws === sock && sock.send(JSON.stringify({ ...msg, cid }));
      devices.set(
        cid,
        sessions.open({
          source: "relay",
          send: (frame) => send({ t: "msg", d: frame }),
          close: () => send({ t: "close" }),
        }),
      );
    } else {
      const s = devices.get(m.cid!);
      if (!s) return;
      if (m.t === "msg") sessions.frame(s, m.d!);
      else if (m.t === "close") {
        devices.delete(m.cid!);
        sessions.closed(s);
      }
    }
  }

  /** Without the relay its devices are gone: only those. */
  function lost() {
    ws = null;
    clearInterval(ping);
    devices.clear();
    sessions.hangUpAll("relay");
    if (connected) {
      connected = false;
      changed();
    }
  }

  function disconnect() {
    clearTimeout(retry);
    const sock = ws;
    if (sock) sock.onclose = sock.onmessage = sock.onerror = null;
    lost();
    try {
      sock?.close();
    } catch {
      /* not open yet */
    }
  }

  function connect() {
    disconnect();
    const { workerUrl, urlKey } = endpoint();
    if (!started || !workerUrl || !urlKey) return;
    const sock = d.net.webSocket(`${workerUrl.replace(/^http/, "ws")}/s/${urlKey}/ws?role=host`);
    ws = sock;
    sock.onmessage = (e) => {
      try {
        onHost(String(e.data));
      } catch {
        /* malformed relay frame */
      }
    };
    sock.onerror = () => {
      error = "relay unreachable";
    };
    sock.onclose = () => {
      lost();
      changed();
      backoff = Math.min(MAX_BACKOFF_MS, backoff ? backoff * 2 : 1000);
      retry = setTimeout(connect, backoff);
    };
    ping = setInterval(() => {
      try {
        sock.send("ping");
      } catch {
        /* reconnect follows */
      }
    }, PING_MS);
  }

  /** Signed request to a specific relay endpoint (`rest` relative to `/s/<url-key>/`). */
  async function hostPut(
    target: { workerUrl: string; urlKey: string },
    method: "PUT" | "POST",
    rest: string,
    body: Uint8Array,
    type: string,
  ) {
    const bytes = new Uint8Array(body) as Bytes;
    const ts = String(Date.now());
    const sig = b64u(await sign(host.privateKey, relayPutMessage(method, rest, b64u(await sha256(bytes)), ts)));
    const res = await d.net.transport(`${target.workerUrl}/s/${target.urlKey}/${rest}`, {
      method,
      body: bytes,
      headers: { "content-type": type, "x-elab-ts": ts, "x-elab-sig": sig },
    });
    if (!res.ok) throw new Error(`${rest.split("?")[0]}: HTTP ${res.status} ${await res.text()}`);
  }

  function sameEndpoint(target: { workerUrl: string; urlKey: string }): boolean {
    const cur = endpoint();
    return cur.workerUrl === target.workerUrl && cur.urlKey === target.urlKey;
  }

  /** Upload `apps/web/dist` as a new generation when its build hash changed (or `force`), serialized against concurrent sync/connect uploads. */
  async function pushSpaOnce(force: boolean) {
    const cur = endpoint();
    if (!cur.workerUrl || !cur.urlKey) return;
    const target = { workerUrl: cur.workerUrl, urlKey: cur.urlKey };
    const files = await spaFiles(d.webDir);
    // an empty or partial build must never replace the live SPA's index.html
    if (!files.some((f) => f.path === "index.html")) throw new Error("SPA build is missing index.html");
    for (const f of files)
      if (f.bytes.length > MAX_ASSET)
        throw new Error(`${f.path} is ${f.bytes.length} bytes, over the 7 MiB asset limit`);
    const hash = b64u(
      await sha256(
        new TextEncoder().encode(
          files.map((f) => `${f.path}\0${f.bytes.length}`).join("\n") +
            (await Promise.all(files.map(async (f) => b64u(await sha256(new Uint8Array(f.bytes) as Bytes))))).join(""),
        ),
      ),
    );
    const latest = endpoint();
    if (latest.workerUrl !== target.workerUrl || latest.urlKey !== target.urlKey) return;
    if (!force && latest.spaHash === hash) return;
    const gen = Math.max(Date.now(), (latest.spaGen ?? 0) + 1);
    for (const f of files) {
      if (!sameEndpoint(target)) return;
      await hostPut(
        target,
        "PUT",
        `_host/asset?gen=${gen}&path=${encodeURIComponent(f.path)}`,
        f.bytes,
        SPA_MIME[extname(f.path).toLowerCase()] ?? "application/octet-stream",
      );
    }
    if (!sameEndpoint(target)) return;
    await hostPut(
      target,
      "POST",
      `_host/commit?gen=${gen}`,
      new TextEncoder().encode(JSON.stringify({ assets: files.map((f) => f.path) })),
      "application/json",
    );
    if (!sameEndpoint(target)) return;
    d.state.setRelaySpa(hash, gen);
    changed();
  }

  function pushSpa(force: boolean): Promise<void> {
    const run = spaQueue.then(() => pushSpaOnce(force));
    spaQueue = run.catch(() => {});
    return run;
  }

  function status(): RelayStatus {
    const e = endpoint();
    return {
      workerUrl: e.workerUrl,
      connected,
      error,
      fingerprint: hostFp,
      pairingUrl: e.workerUrl && e.urlKey ? `${e.workerUrl}/s/${e.urlKey}/#${hostFp}` : null,
      ...sessions.status(),
      spa: { hash: e.spaHash, gen: e.spaGen },
    };
  }

  /** Point the relay at a new endpoint (or none). */
  function setEndpoint(workerUrl: string | null, urlKey: string | null) {
    d.state.setRelayEndpoint(workerUrl, urlKey);
    connect();
    changed();
  }

  const handlers = {
    "relay.status": async () => status(),
    "relay.preflight": async ({ probeUrl }: { probeUrl?: string } = {}) => {
      const { workerUrl, urlKey } = endpoint();
      const probe = async (target: string, f: () => Promise<string>) =>
        f().then(
          (detail) => ({ target, ok: true, detail }),
          (e: Error) => ({ target, ok: false, detail: String((e.cause as Error | undefined)?.message ?? e.message) }),
        );
      const httpsOk = (url: string, verify?: (res: Response) => Promise<void>) =>
        probe(`HTTPS ${new URL(url).host}`, async () => {
          const res = await d.net.transport(url, { method: "GET" });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          await verify?.(res);
          return `HTTP ${res.status}`;
        });
      const checks = [
        await httpsOk("https://api.cloudflare.com/client/v4/ips", async (res) => {
          const env = (await res.json().catch(() => null)) as { success?: boolean } | null;
          if (env?.success !== true) throw new Error("unexpected response body (proxy interception)");
        }),
      ];
      let relayBaseUrl: string | null = null;
      if (probeUrl?.trim()) {
        const u = new URL(probeUrl.trim());
        const base = /^\/s\/[A-Za-z0-9_-]{16,}\//.exec(u.pathname)?.[0];
        if (!base) throw new Error("既存リレー URL は https://<worker>.workers.dev/s/<key>/ の形式で指定してください");
        relayBaseUrl = `${u.origin}${base}`;
      } else if (workerUrl && urlKey) {
        relayBaseUrl = `${workerUrl}/s/${urlKey}/`;
      }
      if (relayBaseUrl) {
        checks.push(
          await httpsOk(`${relayBaseUrl}manifest.webmanifest`, async (res) => {
            const j = (await res.json().catch(() => null)) as { name?: string } | null;
            if (j?.name !== "elabox") throw new Error("unexpected manifest response");
          }),
        );
        const wsTarget = `${relayBaseUrl.replace(/^http/, "ws")}ws`;
        checks.push(
          await probe(
            `WSS ${new URL(wsTarget).host}`,
            () =>
              new Promise<string>((ok, ko) => {
                const sock = d.net.webSocket(wsTarget);
                const t = setTimeout(() => {
                  sock.onopen = sock.onerror = null;
                  sock.close();
                  ko(new Error("timed out"));
                }, 10_000);
                sock.onopen = () => {
                  clearTimeout(t);
                  sock.close();
                  ok("WebSocket upgraded");
                };
                sock.onerror = () => {
                  clearTimeout(t);
                  ko(new Error("WebSocket refused"));
                };
              }),
          ),
        );
      } else {
        checks.push(
          await httpsOk("https://welcome.developers.workers.dev/", async (res) => {
            const body = await res.text();
            if (!body.includes("<title>Welcome to Cloudflare Workers</title>")) {
              throw new Error("unexpected response body (proxy block or captive portal)");
            }
          }),
        );
      }
      return checks;
    },
    "relay.deploy": async ({ cfToken, slug, accountId }: { cfToken: string; slug?: string; accountId?: string }) => {
      const name =
        slug?.trim() ||
        `elabox-${randomKey()
          .slice(0, 6)
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "0")}`;
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name))
        throw new Error("script name: lowercase letters, digits and hyphens only");
      const accounts = await listAccounts(d.net.transport, cfToken);
      const account = accountId === undefined ? accounts[0]! : accounts.find((a) => a.id === accountId);
      if (accountId === undefined && accounts.length > 1) return { accounts };
      if (!account) throw new Error("this token does not reach that Cloudflare account");
      const urlKey = randomKey();
      const { workerUrl, workersPaid } = await deployWorker({
        transport: d.net.transport,
        cfToken,
        accountId: account.id,
        slug: name,
        script: await readFile(d.workerScript, "utf8"),
        urlKey,
        hostKey: b64u(host.publicKey),
      });
      setEndpoint(workerUrl, urlKey);
      await pushSpa(true).catch((e: Error) => {
        error = `SPA upload: ${e.message} (retried when the host connects)`;
      });
      return { status: status(), workersPaid };
    },
    "relay.pairing": async ({ open }: { open: boolean }) => {
      await sessions.pairing(open);
      return status();
    },
    "relay.decide": async (p: { deviceId: string; attemptId: string; decision: DeviceAccess | "reject" }) => {
      await sessions.decide(p.deviceId, p.attemptId, p.decision);
      return status();
    },
    "relay.setAccess": async ({ deviceId, access }: { deviceId: string; access: DeviceAccess }) => {
      await sessions.setAccess(deviceId, access);
      return status();
    },
    "relay.revoke": async ({ deviceId }: { deviceId: string }) => {
      await sessions.revoke(deviceId);
      return status();
    },
    "relay.sync": async () => {
      connect();
      await pushSpa(true);
      return status();
    },
    "relay.disconnect": async () => {
      setEndpoint(null, null);
      return status();
    },
  };

  return {
    handlers,
    /** Begin the outbound connection (the long-running owner only: `serve`, the desktop app). */
    start() {
      started = true;
      connect();
    },
    /** Reconnect now (e.g. after the machine wakes from sleep). */
    reconnect() {
      backoff = 0;
      connect();
    },
    stop() {
      started = false;
      disconnect();
    },
  };
}

export type Relay = Awaited<ReturnType<typeof createRelay>>;
