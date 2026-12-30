/**
 * The wrangler-free deployer against a mock Cloudflare API (intercepted in the injected transport, the
 * same seam the proxy-aware transports use): the request sequence, Workers Paid detection, raw Cloudflare
 * error codes, and that the one-time token is never persisted, logged into files or returned.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { FakeElabServer } from "@elabox/testkit";
import type { RpcParams } from "@elabox/protocol";
import { createApp, type App } from "../src/app.ts";
import { CF_API } from "../src/deploy.ts";
import type { Net } from "../src/transport.ts";
import { OWNER_KEY, nodeNet, tempWorkspace } from "./helpers.ts";

const CF_TOKEN = "cf-token-NEVER-PERSIST-7f3a9c";
const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
const fail = (status: number, code: number, message: string) =>
  Response.json({ success: false, errors: [{ code, message }], result: null }, { status });

interface Call {
  method: string;
  url: string;
  auth: string | null;
  body: RequestInit["body"];
}
type Route = (c: Call) => Response | undefined;

/** Cloudflare (and the deployed `*.workers.dev`) answered by `routes`; everything else goes to the network. */
function mockNet(routes: Route[]): { net: Net; calls: Call[] } {
  const calls: Call[] = [];
  const net: Net = {
    async transport(url, init) {
      if (!url.startsWith(CF_API) && !/\.workers\.dev\//.test(url)) return nodeNet.transport(url, init);
      const c: Call = {
        method: init.method ?? "GET",
        url,
        auth: new Headers(init.headers).get("authorization"),
        body: init.body,
      };
      calls.push(c);
      for (const r of routes) {
        const res = r(c);
        if (res) return res;
      }
      return new Response("unexpected", { status: 599 });
    },
    webSocket: nodeNet.webSocket,
  };
  return { net, calls };
}

const at =
  (method: string, path: RegExp, res: () => Response): Route =>
  (c) =>
    c.method === method && path.test(c.url.replace(CF_API, "")) ? res() : undefined;
const happy = (subscriptions: () => Response): Route[] => [
  at("GET", /^\/accounts\?per_page=50$/, () => ok([{ id: "acc1", name: "Lab" }])),
  at("GET", /^\/accounts\/acc1\/subscriptions$/, subscriptions),
  at("GET", /^\/accounts\/acc1\/workers\/subdomain$/, () =>
    fail(404, 10007, "This account does not have a workers.dev subdomain"),
  ),
  at("PUT", /^\/accounts\/acc1\/workers\/subdomain$/, () => ok({ subdomain: "lab" })),
  at("PUT", /^\/accounts\/acc1\/workers\/scripts\/[a-z0-9-]+$/, () => ok({ id: "x" })),
  at("POST", /^\/accounts\/acc1\/workers\/scripts\/[a-z0-9-]+\/subdomain$/, () => ok(null)),
  (c) => (/\.workers\.dev\/s\/[A-Za-z0-9_-]+\/_host\//.test(c.url) ? new Response("ok") : undefined),
];

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function appWith(routes: Route[]) {
  const fake = new FakeElabServer();
  await fake.start();
  const root = tempWorkspace({ "a.md": "# a\n" });
  const { net, calls } = mockNet(routes);
  const app = await createApp({ notesDir: root, baseUrl: fake.url, apiKey: OWNER_KEY, ...net });
  cleanups.push(
    () => fake.stop(),
    () => app.close(),
  );
  return { app, root, calls };
}

/** A deploy with a token that reaches one account. */
async function deploy(app: App, p: RpcParams<"relay.deploy">) {
  const r = await app.call("relay.deploy", p);
  if ("accounts" in r) throw new Error("the token reaches several accounts");
  return r;
}

/** Every file under the workspace (state.sqlite and its WAL included) that contains `needle`. */
function filesContaining(dir: string, needle: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return filesContaining(p, needle);
    return readFileSync(p).includes(needle) ? [p] : [];
  });
}

describe("relay.deploy (mock Cloudflare)", () => {
  test("happy path: account → subdomain → module upload with the SQLite DO migration → route → SPA; the token is used and forgotten", async () => {
    const { app, root, calls } = await appWith(happy(() => ok([{ rate_plan: { id: "workers_paid" } }])));
    const r = await deploy(app, { cfToken: CF_TOKEN, slug: "elabox-test" });

    expect(r.workersPaid).toBe(true);
    expect(r.status.workerUrl).toBe("https://elabox-test.lab.workers.dev");
    expect(r.status.pairingUrl).toMatch(
      new RegExp(`^https://elabox-test\\.lab\\.workers\\.dev/s/[A-Za-z0-9_-]{22}/#${r.status.fingerprint}$`),
    );
    const cf = calls.filter((c) => c.url.startsWith(CF_API));
    expect(cf.map((c) => `${c.method} ${c.url.replace(CF_API, "")}`)).toEqual([
      "GET /accounts?per_page=50",
      "GET /accounts/acc1/subscriptions",
      "GET /accounts/acc1/workers/subdomain",
      "PUT /accounts/acc1/workers/subdomain",
      "PUT /accounts/acc1/workers/scripts/elabox-test",
      "POST /accounts/acc1/workers/scripts/elabox-test/subdomain",
    ]);
    expect(cf.every((c) => c.auth === `Bearer ${CF_TOKEN}`)).toBe(true);

    const form = cf[4]!.body as FormData;
    const meta = JSON.parse(await (form.get("metadata") as Blob).text());
    const urlKey = new URL(r.status.pairingUrl!).pathname.split("/")[2]!;
    const subBody = JSON.parse(cf[3]!.body as string) as { subdomain: string };
    expect(subBody.subdomain).toMatch(/^elab-[a-z0-9]{6}$/);
    expect(subBody.subdomain.slice(5)).not.toBe(urlKey.slice(0, 6).toLowerCase()); // independent of secret urlKey
    expect(meta).toMatchObject({
      main_module: "worker.js",
      migrations: { new_tag: "v1", new_sqlite_classes: ["RelayRoom"] },
      bindings: expect.arrayContaining([
        { type: "durable_object_namespace", name: "RELAY", class_name: "RelayRoom" },
        { type: "secret_text", name: "URL_KEY", text: urlKey },
      ]),
    });
    expect((form.get("worker.js") as Blob).type).toBe("application/javascript+module");
    expect(await (form.get("worker.js") as Blob).text()).toContain("RelayRoom");

    // the SPA generation went to the new Worker, signed by the host, without the Cloudflare token
    const spa = calls.filter((c) => c.url.includes(".workers.dev/"));
    expect(spa.at(-1)!.url).toMatch(/_host\/commit\?gen=\d+$/);
    expect(spa.some((c) => /_host\/asset\?gen=\d+&path=index\.html$/.test(c.url))).toBe(true);
    expect(spa.every((c) => c.auth === null)).toBe(true);
    expect(r.status.spa.gen).not.toBeNull();

    // zero persistence: not in state.sqlite (+WAL), the workspace, or anything an RPC returns
    expect(filesContaining(root, CF_TOKEN)).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(CF_TOKEN);
    expect(JSON.stringify(await app.call("relay.status", {}))).not.toContain(CF_TOKEN);
    expect(filesContaining(root, urlKey!).length).toBeGreaterThan(0); // the scan itself sees what *is* stored
  });

  test("Workers Paid detection: free → false, unreadable subscriptions → null", async () => {
    const free = await appWith(happy(() => ok([{ rate_plan: { id: "free" } }])));
    expect((await deploy(free.app, { cfToken: CF_TOKEN })).workersPaid).toBe(false);
    const hidden = await appWith(happy(() => fail(403, 9109, "Unauthorized to access requested resource")));
    const r = await deploy(hidden.app, { cfToken: CF_TOKEN });
    expect(r.workersPaid).toBeNull();
    expect(r.status.workerUrl).toMatch(/^https:\/\/elabox-[a-z0-9]{6}\.lab\.workers\.dev$/);
  });

  test("Cloudflare errors surface verbatim with their codes, and nothing is configured or persisted", async () => {
    const upload = await appWith([
      at("PUT", /\/workers\/scripts\//, () => fail(400, 10063, "workers.dev subdomain is required")),
      ...happy(() => ok([])),
    ]);
    await expect(upload.app.call("relay.deploy", { cfToken: CF_TOKEN })).rejects.toThrow(
      "Cloudflare 10063: workers.dev subdomain is required",
    );
    expect((await upload.app.call("relay.status", {})).workerUrl).toBeNull();
    expect(filesContaining(upload.root, CF_TOKEN)).toEqual([]);

    const token = await appWith([at("GET", /^\/accounts/, () => fail(403, 8000030, "Invalid token"))]);
    const err = await token.app.call("relay.deploy", { cfToken: CF_TOKEN }).catch((e: Error) => e);
    expect((err as Error).message).toBe("Cloudflare 8000030: Invalid token");
    expect((err as Error).message).not.toContain(CF_TOKEN);
    expect(filesContaining(token.root, CF_TOKEN)).toEqual([]);
  });

  test("preflight rejects proxy HTTP denials and HTTP 200 HTML block pages, checks wildcard workers.dev HTTPS before deploy, and probes WSS when probeUrl is supplied", async () => {
    const denied = await appWith([
      at("GET", /^\/ips$/, () => new Response("Proxy Blocked", { status: 403 })),
      (c) =>
        c.url === "https://welcome.developers.workers.dev/"
          ? new Response("<html><title>Campus Firewall Block</title></html>", { status: 200 })
          : undefined,
    ]);
    expect((await denied.app.call("relay.preflight", {})).map((c) => [c.target, c.ok, c.detail])).toEqual([
      ["HTTPS api.cloudflare.com", false, "HTTP 403"],
      ["HTTPS welcome.developers.workers.dev", false, "unexpected response body (proxy block or captive portal)"],
    ]);

    const preOk = await appWith([
      at("GET", /^\/ips$/, () => ok({ ipv4_cidrs: [] })),
      (c) =>
        c.url === "https://welcome.developers.workers.dev/"
          ? new Response("<html><head><title>Welcome to Cloudflare Workers</title></head></html>", { status: 200 })
          : undefined,
    ]);
    expect((await preOk.app.call("relay.preflight", {})).map((c) => [c.target, c.ok])).toEqual([
      ["HTTPS api.cloudflare.com", true],
      ["HTTPS welcome.developers.workers.dev", true],
    ]);

    let wsProbed = "";
    const fake = new FakeElabServer();
    await fake.start();
    const root = tempWorkspace({ "a.md": "# a\n" });
    const app = await createApp({
      notesDir: root,
      baseUrl: fake.url,
      apiKey: OWNER_KEY,
      async transport(url, init) {
        if (url === `${CF_API}/ips`) return ok({ ipv4_cidrs: [] });
        if (url === "https://existing.lab.workers.dev/s/AbCdEfGhIjKlMnOpQrStUv/manifest.webmanifest")
          return Response.json({ name: "elabox" });
        return nodeNet.transport(url, init);
      },
      webSocket(url) {
        wsProbed = url;
        const s = { onopen: null as (() => void) | null, onerror: null as (() => void) | null, close() {} };
        setTimeout(() => s.onopen?.(), 0);
        return s as unknown as WebSocket;
      },
    });
    cleanups.push(
      () => fake.stop(),
      () => app.close(),
    );
    const checks = await app.call("relay.preflight", {
      probeUrl: "https://existing.lab.workers.dev/s/AbCdEfGhIjKlMnOpQrStUv/#fp",
    });
    expect(wsProbed).toBe("wss://existing.lab.workers.dev/s/AbCdEfGhIjKlMnOpQrStUv/ws");
    expect(checks).toEqual([
      { target: "HTTPS api.cloudflare.com", ok: true, detail: "HTTP 200" },
      { target: "HTTPS existing.lab.workers.dev", ok: true, detail: "HTTP 200" },
      { target: "WSS existing.lab.workers.dev", ok: true, detail: "WebSocket upgraded" },
    ]);
  });
});
