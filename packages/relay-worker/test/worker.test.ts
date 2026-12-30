/**
 * `packages/relay-worker` on `workerd`: the capability gate in front of the Durable Object, the
 * 2-generation SPA cache, the 7 MiB asset cap, host authentication and the opaque WebSocket relay.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MAX_ASSET, newIdentity } from "@elabox/protocol";
import { startRelay, type Relay } from "./harness.ts";

const enc = (s: string) => new TextEncoder().encode(s);

let r: Relay;
beforeAll(async () => {
  r = await startRelay();
});
afterAll(() => r.stop());

async function publish(gen: number, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    const type = path.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8";
    expect(
      (await r.signed("PUT", `_host/asset?gen=${gen}&path=${encodeURIComponent(path)}`, enc(text), { type })).status,
    ).toBe(204);
  }
  return r.signed("POST", `_host/commit?gen=${gen}`, enc(JSON.stringify({ assets: Object.keys(files) })), {
    type: "application/json",
  });
}

const get = async (rest: string) => {
  const res = await fetch(r.base + rest);
  return {
    status: res.status,
    text: await res.text(),
    type: res.headers.get("content-type"),
    cache: res.headers.get("cache-control"),
  };
};

describe("capability gate", () => {
  test("anything outside /s/<url-key>/ is a 404 that never wakes the Durable Object (no SQLite at all)", async () => {
    const wrong = r.urlKey.slice(0, -1) + (r.urlKey.endsWith("A") ? "B" : "A");
    for (const p of [
      "/",
      "/s/",
      `/s/${wrong}/`,
      `/s/${wrong}/ws?role=host`,
      `/s/${r.urlKey}`,
      `/x/${r.urlKey}/`,
      `/s/${r.urlKey.toLowerCase()}x/manifest.webmanifest`,
    ]) {
      const res = await fetch(r.origin + p);
      expect(res.status, p).toBe(404);
      await res.arrayBuffer();
    }
    const ws = new WebSocket(`${r.origin.replace("http", "ws")}/s/${wrong}/ws?role=host`);
    expect(
      await new Promise((ok) => {
        ws.onerror = () => ok("refused");
        ws.onopen = () => ok("open");
      }),
    ).toBe("refused");
    expect(r.objectDbs()).toEqual([]);
    const m = await get("manifest.webmanifest");
    expect(m.status).toBe(200);
    expect(JSON.parse(m.text)).toMatchObject({
      start_url: `/s/${r.urlKey}/`,
      scope: `/s/${r.urlKey}/`,
      display: "standalone",
    });
    expect(m.type).toBe("application/manifest+json");
    expect(r.objectDbs()).toHaveLength(1); // the right key wakes exactly one object
    // S12: an asset GET on an empty Durable Object returns 404 without writing any manifest row to `kv`
    expect((await get("index.html")).status).toBe(404);
    const db = new DatabaseSync(r.objectDbPaths()[0]!, { readOnly: true });
    expect((db.prepare("SELECT COUNT(*) AS n FROM kv").get() as { n: number }).n).toBe(0);
    db.close();
  });
});

describe("2-generation SPA cache", () => {
  test("staged assets stay invisible until the commit; the switch keeps `previous` readable and collects gen − 2", async () => {
    expect((await publish(1, { "index.html": "<p>v1</p>", "assets/a1.js": "a1()" })).status).toBe(200);
    expect(await get("")).toMatchObject({
      status: 200,
      text: "<p>v1</p>",
      type: "text/html; charset=utf-8",
      cache: "no-cache",
    });
    expect(await get("assets/a1.js")).toMatchObject({
      status: 200,
      text: "a1()",
      type: "text/javascript",
      cache: "public, max-age=31536000, immutable",
    });

    for (const [path, text] of [
      ["index.html", "<p>v2</p>"],
      ["assets/a2.js", "a2()"],
    ]) {
      await r.signed("PUT", `_host/asset?gen=2&path=${encodeURIComponent(path!)}`, enc(text!), {
        type: "text/javascript",
      });
    }
    expect((await get("assets/a2.js")).status).toBe(404); // staged, not active
    expect((await get("assets/a2.js?gen=2")).status).toBe(404); // ?gen= never exposes uncommitted staged assets
    expect((await get("")).text).toBe("<p>v1</p>");
    expect(
      (await r.signed("POST", "_host/commit?gen=2", enc(JSON.stringify({ assets: ["index.html", "assets/a2.js"] }))))
        .status,
    ).toBe(200);
    expect((await get("")).text).toBe("<p>v2</p>");
    expect((await get("?gen=1")).text).toBe("<p>v1</p>"); // pinned gen=1 still serves previous generation's HTML (S16)
    expect(JSON.parse((await get("asset-manifest.json?gen=1")).text)).toEqual(["index.html", "assets/a1.js"]);
    expect((await get("assets/a2.js")).text).toBe("a2()");
    expect((await get("assets/a1.js")).text).toBe("a1()"); // an open v1 tab still loads its lazy chunk

    expect(
      (await publish(3, { "index.html": "<p>v3</p>", "assets/a3.js": "a3()", "sw.js": "self.ok=1;" })).status,
    ).toBe(200);
    expect((await get("assets/a1.js")).status).toBe(404); // gen 1 garbage-collected
    expect((await get("assets/a2.js")).text).toBe("a2()");
    expect((await get("")).text).toBe("<p>v3</p>");
    expect(JSON.parse((await get("asset-manifest.json")).text)).toEqual(["index.html", "assets/a3.js", "sw.js"]);
    expect((await get("sw.js")).text).toContain('self.__ELAB_GEN = "3";');
  });

  test("a commit naming an unstaged asset, an old generation, or an asset over 7 MiB is refused", async () => {
    expect((await r.signed("POST", "_host/commit?gen=9", enc(JSON.stringify({ assets: ["index.html"] })))).status).toBe(
      409,
    );
    expect((await r.signed("PUT", "_host/asset?gen=2&path=index.html", enc("<p>old</p>"))).status).toBe(409); // gen 2 is live (previous)
    expect((await r.signed("POST", "_host/commit?gen=1", enc(JSON.stringify({ assets: [] })))).status).toBe(409); // replayed old commit
    expect((await get("")).text).toBe("<p>v3</p>");
  });

  test("> 7 MiB is rejected, exactly 7 MiB fits under the 8 MB SQLite row limit", async () => {
    expect(
      (await r.signed("PUT", "_host/asset?gen=10&path=assets%2Fbig.bin", new Uint8Array(MAX_ASSET + 1))).status,
    ).toBe(409);
    expect((await r.signed("PUT", "_host/asset?gen=10&path=assets%2Fbig.bin", new Uint8Array(MAX_ASSET))).status).toBe(
      204,
    );
  }, 30_000);

  test("only the pinned host key can stage or commit: forged, unsigned and stale requests are 403", async () => {
    const intruder = await newIdentity();
    expect(
      (await r.signed("PUT", "_host/asset?gen=20&path=index.html", enc("pwned"), { key: intruder.privateKey })).status,
    ).toBe(403);
    expect(
      (await r.signed("PUT", "_host/asset?gen=20&path=index.html", enc("x"), { ts: Date.now() - 10 * 60_000 })).status,
    ).toBe(403);
    expect((await fetch(r.base + "_host/commit?gen=20", { method: "POST", body: "{}" })).status).toBe(403);
    expect((await get("")).text).toBe("<p>v3</p>");
  });

  test("every built file of apps/web/dist fits one SQLite row (≤ 7 MiB)", () => {
    const dist = fileURLToPath(new URL("../../../apps/web/dist", import.meta.url));
    const files = (readdirSync(dist, { recursive: true }) as string[]).filter((f) => statSync(join(dist, f)).isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(statSync(join(dist, f)).size, f).toBeLessThanOrEqual(MAX_ASSET);
  });
});

/** A WebSocket whose incoming JSON messages can be awaited in order. */
function socket(url: string) {
  const ws = new WebSocket(url);
  const inbox: unknown[] = [];
  const waiters: ((m: unknown) => void)[] = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    const w = waiters.shift();
    if (w) w(m);
    else inbox.push(m);
  };
  const closed = new Promise<number>((ok) => {
    ws.onclose = (e) => ok(e.code);
  });
  return {
    ws,
    closed,
    next: () => (inbox.length ? Promise.resolve(inbox.shift()) : new Promise<unknown>((ok) => waiters.push(ok))),
  };
}

describe("opaque WebSocket relay", () => {
  test("a caller without the host key cannot become the host", async () => {
    const fake = socket(r.base.replace("http", "ws") + "ws?role=host");
    const { n } = (await fake.next()) as { n: string };
    fake.ws.send(JSON.stringify({ t: "auth", sig: await r.hostAnswer(n, (await newIdentity()).privateKey) }));
    expect(await fake.closed).toBe(4001);
  });

  test("host ↔ client frames are relayed verbatim per connection; clients see the host go up and down", async () => {
    const wsBase = r.base.replace("http", "ws") + "ws";
    const early = socket(wsBase);
    expect(await early.next()).toEqual({ r: "down" });

    const host = socket(`${wsBase}?role=host`);
    const { t, n } = (await host.next()) as { t: string; n: string };
    expect(t).toBe("challenge");
    host.ws.send(JSON.stringify({ t: "auth", sig: await r.hostAnswer(n) }));
    expect(await host.next()).toEqual({ t: "ready" });
    const { cid: earlyCid } = (await host.next()) as { cid: string };
    expect(await early.next()).toEqual({ r: "up" });

    const phone = socket(wsBase);
    expect(await phone.next()).toEqual({ r: "up" });
    const opened = (await host.next()) as { t: string; cid: string };
    expect(opened.t).toBe("open");
    expect(opened.cid).not.toBe(earlyCid);
    phone.ws.send("~opaque-ciphertext");
    expect(await host.next()).toEqual({ t: "msg", cid: opened.cid, d: "~opaque-ciphertext" });
    host.ws.send(JSON.stringify({ t: "msg", cid: opened.cid, d: "~reply" }));
    expect(await phone.next()).toEqual({ d: "~reply" });

    phone.ws.close();
    expect(await host.next()).toEqual({ t: "close", cid: opened.cid });
    host.ws.send(JSON.stringify({ t: "close", cid: earlyCid }));
    expect(await host.next()).toEqual({ t: "close", cid: earlyCid }); // the relay dropped that client

    const other = socket(wsBase);
    expect(await other.next()).toEqual({ r: "up" });
    await host.next(); // open
    host.ws.close();
    expect(await other.next()).toEqual({ r: "down" });
    other.ws.close();
    early.ws.close();
  });
});
