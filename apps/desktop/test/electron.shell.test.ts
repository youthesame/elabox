import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { inviteCode, parseTarget, type DeviceAccess } from "@elabox/protocol";
import { attach, createApp, resolveSocketPath } from "@elabox/server";
import { buildSync } from "esbuild";
import {
  CLIENT_BRIDGE,
  DESKTOP,
  OWNER_KEY,
  PACKAGED,
  PNG,
  RESOURCES,
  cli,
  deferCleanup,
  drive,
  electronBin,
  fake,
  launch,
  tcpListeners,
  workspace,
} from "./harness.ts";

describe("desktop shell (real Electron)", () => {
  test("elabox://app renderer → in-process server → Chromium net → eLabFTW, 0 TCP listeners, and the same live workspace on the 0600 socket", async () => {
    const elab = await fake();
    const ws = workspace({ "fig.md": "---\ntitle: Figure\n---\n\n![fig](fig.png)\n", "fig.png": PNG });
    const app = launch(ws, elab.url, ["--smoke-publish"]);
    const s = await app.smoke;

    // 1. the SPA loaded over the custom scheme; the server opened no TCP port at all
    expect(s).toMatchObject({ ok: true, origin: "elabox://app", rendered: true, tcp: null });
    expect(s.socketMode).toBe(process.platform === "win32" ? null : "600");
    const own = tcpListeners(process.pid);
    if (own !== null) {
      expect(own).toContain(new URL(elab.url).port); // lsof does see listeners (FakeElabServer here)
      expect(tcpListeners(s.pid)).toBe("");
    }
    // 2. renderer RPC + SSE went through elabox://app/rpc to eLabFTW, including Publish + multipart upload over net.request
    expect(s.session).toMatchObject({ notesDir: ws, user: "Owner Contract" });
    // the preload script is there
    expect(s.bridge).toEqual({
      has: ["remote", "pathForFile", "pickFolder", "discover", "update", "connect"],
      remote: null,
      noPath: "",
    });
    expect(s.refresh).toEqual({ count: 0 });
    expect(s.event).toEqual({ type: "remote.changed" });
    expect(s.published).toMatchObject({ phase: "idle", entityId: 1 });
    expect(elab.requests.some((r) => r.path === "/api/v2/users/me")).toBe(true);
    expect(elab.uploads.map((u) => [u.real_name, u.bytes.equals(PNG)])).toEqual([["fig.png", true]]); // multipart over net.request

    // 3. an external client on the 0600 socket sees the same live session, can review, and is refused publish.approve
    expect(s.socketPath).toBe(resolveSocketPath(ws));
    const call = (await attach(s.socketPath))!;
    expect(await call("session.info", {})).toMatchObject({ notesDir: ws });
    const review = await call("publish.review", { path: "fig.md" });
    expect(review.blockers).toEqual([]);
    await expect(
      call("publish.approve", { reviewId: review.reviewId, approvalId: crypto.randomUUID() }),
    ).rejects.toThrow(/not allowed over the local socket/);
    expect(await call("publish.status", { path: "fig.md" })).toMatchObject({ phase: "idle", entityId: 1 });

    // 4. the CLI wrapper runs inside Electron (ELECTRON_RUN_AS_NODE) and attaches without credentials
    const status = cli("status", "--workspace", ws);
    expect(status).toMatchObject({ status: 0, stderr: "" });
    expect(status.stdout).toMatch(/^published\s+experiments\/1\tfig\.md\tFigure$/m);

    expect(await app.quit()).toBe(0);
    expect(existsSync(s.socketPath)).toBe(false);
  });

  test("connected to another computer it only shows that elabox: no server of its own, no notes folder, no eLabFTW", async () => {
    const elab = await fake();
    const ud = mkdtempSync(join(tmpdir(), "elabox-ud-"));
    const remote = `http://127.0.0.1:9/s/${"k".repeat(22)}/#${"f".repeat(43)}`;
    writeFileSync(join(ud, "config.json"), JSON.stringify({ remote, baseUrl: "https://kept.example" }));
    const ws = join(ud, "never-made");
    const app = launch(ws, elab.url, [`--user-data-dir=${ud}`]);
    const s = await app.smoke;
    expect(s).toMatchObject({ ok: true, origin: "elabox://app", rendered: true, tcp: null, socketPath: null });
    expect(s).toMatchObject({
      bridge: { has: CLIENT_BRIDGE, remote: parseTarget(remote) },
      refused: "招待コードまたはペアリングリンクではありません",
      note: null,
    });
    expect(existsSync(ws)).toBe(false);
    expect(elab.requests).toEqual([]);
    expect(await app.quit()).toBe(0);
    expect(JSON.parse(readFileSync(join(ud, "config.json"), "utf8"))).toEqual({
      remote,
      baseUrl: "https://kept.example",
    });
  });

  test("straight to another computer over its own port: reads, or edits where it may, and never gets at this computer's files", async () => {
    const elab = await fake();
    const ws = workspace({ "a.md": "---\ntitle: Remote note\n---\n\nhello\n" });
    const host = await createApp({
      notesDir: ws,
      researchRoot: null,
      baseUrl: elab.url,
      apiKey: OWNER_KEY,
      transport: (url, init) => fetch(url, init),
      webSocket: (url, protocols) => new WebSocket(url, protocols),
    });
    deferCleanup(() => host.close());
    await host.startRemote();
    const { port } = await host.call("direct.set", { enabled: true, port: 0 });
    /** The desktop app as a client that was given an invite code. */
    const visit = async (access: DeviceAccess) => {
      const { code } = await host.call("direct.invite", { access });
      const to = { ...parseTarget(code)!, addrs: [`127.0.0.1:${port}`] };
      const ud = mkdtempSync(join(tmpdir(), "elabox-ud-"));
      writeFileSync(join(ud, "config.json"), JSON.stringify({ remote: inviteCode(to) }));
      const app = launch(join(ud, "never-made"), elab.url, [`--user-data-dir=${ud}`, "--smoke-publish"]);
      const s = await app.smoke;
      expect(s).toMatchObject({ ok: true, origin: "elabox://app", tcp: null, socketPath: null });
      expect(s.bridge).toEqual({ has: CLIENT_BRIDGE, remote: to });
      return { app, note: s.note! };
    };
    const reader = await visit("read");
    const editor = await visit("operate");
    expect(reader.note).toMatchObject({ row: expect.stringContaining("Remote note"), editable: false });
    expect(editor.note).toMatchObject({ row: expect.stringContaining("Remote note"), editable: true });
    await vi.waitFor(() => expect(readFileSync(join(ws, "a.md"), "utf8")).toContain("title: Edited remotely"), {
      timeout: 10_000,
    });
    expect((await host.call("relay.status", {})).devices.map((d) => d.access).sort()).toEqual(["operate", "read"]);
    expect(await Promise.all([reader.app.quit(), editor.app.quit()])).toEqual([0, 0]);
  });

  test("an authenticating HTTP proxy gets ELAB_PROXY_USER / ELAB_PROXY_PASS through the login event, from the updater as well", async () => {
    const elab = await fake();
    const feed = createServer((_req, res) => res.end("version: 0.0.1\nfiles: []\n"));
    await new Promise<void>((r) => feed.listen(0, "127.0.0.1", r));
    deferCleanup(() => void feed.close());
    const feedPort = (feed.address() as AddressInfo).port;
    const seen: string[] = [];
    const updates: string[] = [];
    const proxy: Server = createServer((req, res) => {
      const auth = req.headers["proxy-authorization"];
      (new URL(req.url!).port === String(feedPort) ? updates : seen).push(auth ? "auth" : "none");
      if (auth !== `Basic ${Buffer.from("lab:secret").toString("base64")}`) {
        res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="campus"' });
        return res.end();
      }
      const u = new URL(req.url!);
      const headers = { ...req.headers };
      delete headers["proxy-authorization"];
      delete headers["proxy-connection"];
      req.pipe(
        request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers }, (up) => {
          res.writeHead(up.statusCode!, up.headers);
          up.pipe(res);
        }),
      );
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    deferCleanup(
      () =>
        new Promise<void>((r) => {
          proxy.closeAllConnections();
          proxy.close(() => r());
        }),
    );
    const port = (proxy.address() as AddressInfo).port;

    const nonExistentWs = join(mkdtempSync(join(tmpdir(), "elabox-fresh-")), "elab-notes");
    const app = launch(
      nonExistentWs,
      elab.url,
      [
        `--proxy-server=http://127.0.0.1:${port}`,
        "--proxy-bypass-list=<-loopback>",
        "--remote-debugging-port=0",
        `--update-feed=http://127.0.0.1:${feedPort}`,
      ],
      { ELAB_PROXY_USER: "lab", ELAB_PROXY_PASS: "secret" },
    );
    const s = await app.smoke;
    expect(existsSync(nonExistentWs)).toBe(true);
    expect(s).toMatchObject({ ok: true, session: { user: "Owner Contract" }, published: null });
    expect(seen[0]).toBe("none");
    expect(seen).toContain("auth");
    // its session is another one: Chromium asks again, after the app has used up its own answer
    const { run } = await drive(app);
    expect(
      await run(`elaboxDesktop.update.act().then(() => elaboxDesktop.update.get()).then((s) => [s.status, s.error])`),
    ).toEqual(["idle", null]);
    expect(updates).toEqual(["none", "auth"]);
    expect(await app.quit()).toBe(0);
  });

  test("no update comes from a feed that is neither HTTPS nor this computer, and none stops the app", async () => {
    const elab = await fake();
    for (const feed of ["not a url", "http://feed.example/"]) {
      const app = launch(workspace({}), elab.url, ["--remote-debugging-port=0", `--update-feed=${feed}`]);
      expect(await app.smoke).toMatchObject({ ok: true });
      const { run } = await drive(app);
      expect(await run(`elaboxDesktop.update.get().then((s) => s.enabled)`)).toBe(
        Boolean(PACKAGED && (process.platform !== "linux" || process.env.APPIMAGE)),
      ); // then from GitHub
      expect(await app.quit()).toBe(0);
    }
  });

  test.runIf(RESOURCES)("a packaged app brings along its CLI and the relay Worker", () => {
    expect(cli("--help")).toMatchObject({ status: 0, stderr: "", stdout: expect.stringContaining("MCP stdio server") });
    expect(existsSync(join(RESOURCES!, "app.asar.unpacked/dist/bin.mjs"))).toBe(true);
    expect(statSync(join(RESOURCES!, "relay/worker.js")).size).toBeGreaterThan(1000);
  });
});

test("a new version is found, downloaded, checked against its SHA-512 and opened, all with one button", async () => {
  const elab = await fake();
  const image = Buffer.alloc(300_000, "elabox");
  const sha512 = createHash("sha512").update(image).digest("base64");
  const name = (kind: string) => `elabox-99.0.0-alpha.2-${kind}`;
  const manifest = [
    "version: 99.0.0-alpha.2",
    "files:",
    ...["x64.zip", "arm64.zip", "x64.dmg", "arm64.dmg"].map(
      (kind) => `  - { url: ${name(kind)}, sha512: "${sha512}", size: ${image.length} }`,
    ),
    `releaseNotes: ${JSON.stringify("<h2>New</h2>\n<p>Faster &amp; calmer</p>")}`,
    "releaseDate: '2026-12-29T00:00:00.000Z'",
  ].join("\n");
  const asked: string[] = [];
  let served = Buffer.alloc(image.length, "forged");
  let rest = () => {};
  const feed = createServer((req, res) => {
    const { pathname } = new URL(req.url!, "http://feed");
    asked.push(pathname.slice(1));
    if (pathname.endsWith(".yml")) return res.end(manifest);
    res.writeHead(200, { "content-length": served.length });
    res.write(served.subarray(0, 100_000));
    setTimeout(() => res.write(served.subarray(100_000, 150_000)), 1200); // the progress is told once a second
    rest = () => res.end(served.subarray(150_000));
  });
  await new Promise<void>((ok) => feed.listen(0, "127.0.0.1", ok));
  deferCleanup(() => {
    feed.closeAllConnections();
    feed.close();
  });
  const home = mkdtempSync(join(tmpdir(), "elabox-home-"));
  const downloads = join(home, "Downloads");
  mkdirSync(downloads);
  const app = launch(
    workspace({ "n.md": "x\n" }),
    elab.url,
    ["--remote-debugging-port=0", `--update-feed=http://127.0.0.1:${(feed.address() as AddressInfo).port}`],
    { HOME: home, CFFIXED_USER_HOME: home },
  );
  await app.smoke;
  const { run, open, soon } = await drive(app);
  await run(`localStorage.setItem("elabox.locale", '"en"'), location.reload()`);
  const label = `document.querySelector(".update button")?.ariaLabel`;

  await open("Check for updates");
  await soon(label, "Download v99.0.0-alpha.2");
  expect(await run(`[...document.querySelector(".update-pop").children].map((e) => e.textContent)`)).toEqual([
    "v99.0.0-alpha.2",
    "New\nFaster & calmer",
    "View on GitHub",
  ]);
  expect(await run(`document.querySelector(".update-pop a").href`)).toBe(
    "https://github.com/youthesame/elabox/releases/tag/v99.0.0-alpha.2",
  );
  expect(asked).toHaveLength(1);

  // elsewhere the downloaded installer replaces the running app
  if (process.platform === "darwin") {
    const dmg = name(`${process.arch}.dmg`);
    const download = async (button: string) => {
      await open(button);
      await soon(label, "Downloading update 50%");
      const ring = `document.querySelector(".update-ring circle + circle").getAttribute("stroke-dashoffset")`;
      expect(await run(ring)).toBe("50");
      rest();
    };
    await download("Download v99.0.0-alpha.2");
    await soon(label, "Could not download the update. Try again");
    expect(await run(`document.querySelector(".update button").title`)).toContain("sha512 checksum mismatch");
    expect(readdirSync(downloads)).toEqual([]);

    served = image;
    await download("Could not download the update. Try again");
    await soon(label, "Open v99.0.0-alpha.2 installer");
    expect(readdirSync(downloads)).toEqual([dmg]);
    expect(readFileSync(join(downloads, dmg)).equals(image)).toBe(true);
    expect(asked.slice(1)).toEqual([dmg, dmg]);
    await open("Open v99.0.0-alpha.2 installer");
    await vi.waitFor(() => expect(app.stderr()).toContain(`open ${join(downloads, dmg)}\n`));
  }
  expect(await app.quit()).toBe(0);
}, 60_000);

test("Chromium's transport leaves a redirect where it is told to, and gives up on what is too long or too slow", async () => {
  const hits: string[] = [];
  let closed = 0;
  const server = createServer((req, res) => {
    hits.push(req.url!);
    res.on("close", () => closed++);
    if (req.url === "/moved") return res.writeHead(302, { location: "/there" }).end();
    if (req.url === "/slow") return;
    if (req.url !== "/endless") return res.end("x".repeat(100));
    const more = () => {
      while (!res.destroyed && res.write("x".repeat(1024)));
    };
    res.on("drain", more);
    more();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  deferCleanup(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = mkdtempSync(join(tmpdir(), "elabox-net-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ main: "main.mjs", type: "module" }));
  buildSync({
    stdin: {
      resolveDir: join(DESKTOP, "src"),
      contents: `
        import { app } from "electron";
        import { electronNet } from "./transport.ts";
        const { transport } = electronNet(async () => null);
        const ask = (path, init = {}) => transport(${JSON.stringify(origin)} + path, init).then(
          async (r) => [r.status, r.headers.get("location"), (await r.text()).length],
          (e) => String(e.message),
        );
        app.whenReady().then(async () => { // the app gets ready only after its module has run
        const out = [
          await ask("/moved"),
          await ask("/moved", { redirect: "manual" }),
          await ask("/ok", { maxBytes: 100 }),
          await ask("/ok", { maxBytes: 99 }),
          await ask("/endless", { maxBytes: 5000 }),
          await ask("/slow", { signal: AbortSignal.timeout(100) }),
          await ask("/ok", { signal: AbortSignal.abort(new Error("too late")) }),
        ];
        process.stdout.write(JSON.stringify(out) + "\\n", () => app.exit(0));
        });
      `,
    },
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["electron"],
    outfile: join(dir, "main.mjs"),
  });
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const p = spawn(electronBin(), [dir, `--user-data-dir=${join(dir, "ud")}`], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  deferCleanup(() => void p.kill());
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  await new Promise((ok) => p.on("exit", ok));
  expect(JSON.parse(out)).toEqual([
    [200, null, 100],
    [302, expect.stringMatching(/\/there$/), 0],
    [200, null, 100],
    "the answer is over 99 bytes",
    "the answer is over 5000 bytes",
    expect.stringMatching(/timeout/i),
    "too late",
  ]);
  expect(hits).toEqual(["/moved", "/there", "/moved", "/ok", "/ok", "/endless", "/slow"]);
  await vi.waitFor(() => expect(closed).toBe(hits.length)); // given up on, a connection is closed as well
}, 20_000);
