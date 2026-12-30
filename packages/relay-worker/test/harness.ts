/** The bundled relay Worker on Cloudflare's real `workerd` runtime (miniflare), with a host identity. */
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  b64u,
  newIdentity,
  randomKey,
  rawPublic,
  relayHostMessage,
  relayPutMessage,
  sha256,
  sign,
} from "@elabox/protocol";

export const WORKER = fileURLToPath(new URL("../dist/worker.js", import.meta.url));

/** `urlKey` / `hostKey` stand in for the bindings a real deploy uploads (the E2E test takes them from it). */
export async function startRelay(opts: { urlKey?: string; hostKey?: string } = {}) {
  const host = await newIdentity();
  const hostKey = opts.hostKey ?? b64u(await rawPublic(host.publicKey));
  const urlKey = opts.urlKey ?? randomKey();
  const dir = mkdtempSync(join(tmpdir(), "elabox-relay-"));
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      scriptPath: WORKER,
      compatibilityDate: "2026-11-01",
      durableObjects: { RELAY: { className: "RelayRoom", useSQLite: true } },
      bindings: { URL_KEY: urlKey, HOST_KEY: hostKey },
    }),
    resourcePersistencePath: dir,
  });
  const origin = (await mf.ready).origin;
  const base = `${origin}/s/${urlKey}/`;
  return {
    mf,
    origin,
    base,
    urlKey,
    host,
    hostKey,
    /** Per-object SQLite databases of `RelayRoom` on disk: none until the Durable Object first wakes. */
    objectDbs: () => {
      try {
        return readdirSync(join(dir, "do", "-RelayRoom")).filter(
          (f) => f.endsWith(".sqlite") && f !== "metadata.sqlite",
        );
      } catch {
        return [];
      }
    },
    objectDbPaths: () => {
      try {
        return readdirSync(join(dir, "do", "-RelayRoom"))
          .filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")
          .map((f) => join(dir, "do", "-RelayRoom", f));
      } catch {
        return [];
      }
    },
    /** A host-signed SPA request (`rest` relative to `/s/<key>/`). */
    async signed(
      method: "PUT" | "POST",
      rest: string,
      body: Uint8Array,
      init: { type?: string; ts?: number; key?: CryptoKey } = {},
    ) {
      const ts = String(init.ts ?? Date.now());
      const sig = b64u(
        await sign(
          init.key ?? host.privateKey,
          relayPutMessage(method, rest, b64u(await sha256(new Uint8Array(body))), ts),
        ),
      );
      return fetch(base + rest, {
        method,
        body: new Uint8Array(body),
        headers: { "x-elab-ts": ts, "x-elab-sig": sig, "content-type": init.type ?? "application/octet-stream" },
      });
    },
    hostAnswer: async (challenge: string, key?: CryptoKey) =>
      b64u(await sign(key ?? host.privateKey, relayHostMessage(challenge))),
    stop: () => mf.dispose(),
  };
}
export type Relay = Awaited<ReturnType<typeof startRelay>>;
