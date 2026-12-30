/**
 * The real Electron binary against FakeElabServer (`--smoke-test`, hidden window). Needs `pnpm build`
 * (desktop main, web SPA, server CLI bundle). `ELABOX_APP` names a packaged binary to test
 * instead; keep it outside the repository, where it finds nothing it did not bring along.
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { inviteCode, parseTarget, type DeviceAccess } from "@elabox/protocol";
import { attach, createApp, resolveSocketPath } from "@elabox/server";
import { buildSync } from "esbuild";
import { FakeElabServer } from "@elabox/testkit";
import { docxOf, pptxOf } from "../../server/test/helpers.ts";

const DESKTOP = resolve(import.meta.dirname, "..");
const ELECTRON = createRequire(import.meta.url)("electron") as string;
/** What a client's page may ask of this computer: neither its files nor who else is on the network. */
const CLIENT_BRIDGE = ["remote", "computerName", "find", "update", "connect"];
const PACKAGED = process.env.ELABOX_APP;
/** What a packaged app keeps beside its archive. */
const RESOURCES = PACKAGED && join(dirname(PACKAGED), process.platform === "darwin" ? "../Resources" : "resources");
const OWNER_KEY = "elabox-contract-owner-key";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("figure-bytes")]);

/** The CLI as a user runs it: a packaged app has to do with what it brought along, without a Node on the PATH. */
function cli(...args: string[]) {
  const win = process.platform === "win32";
  const env: NodeJS.ProcessEnv = { ...process.env, ELAB_API_KEY: "" };
  if (PACKAGED) delete env.ELABOX_ELECTRON;
  else env.ELABOX_ELECTRON = ELECTRON;
  if (PACKAGED && !win) env.PATH = "/usr/bin:/bin";
  const file = join(RESOURCES ?? DESKTOP, "bin", win ? "elabox.cmd" : "elabox");
  return spawnSync(win ? `"${file}"` : file, args, { encoding: "utf8", env, shell: win }); // a .cmd starts only in a shell
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function fake() {
  const f = new FakeElabServer();
  await f.start();
  cleanups.push(() => f.stop());
  return f;
}

function workspace(files: Record<string, string | Uint8Array>) {
  const root = mkdtempSync(join(tmpdir(), "elabox-desk-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}

interface Smoke {
  ok: boolean;
  error?: string;
  origin: string;
  rendered: boolean;
  tcp: string | null;
  socketPath: string;
  socketMode: string | null;
  pid: number;
  session: { notesDir: string; user: string };
  bridge: { has: string[]; remote: object | null; noPath: string };
  note: { row: string; title: string; editable: boolean } | null;
  refresh: { count: number };
  event: { type: string };
  published: { phase: string; entityId: number | null } | null;
}

/** Boot the desktop app; resolves with its smoke JSON line. Disconnecting its IPC channel quits it. */
function launch(ws: string, baseUrl: string, args: string[] = [], env: Record<string, string> = {}) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ELAB_API_KEY: OWNER_KEY, ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const ud = args.some((a) => a.startsWith("--user-data-dir="))
    ? []
    : [`--user-data-dir=${mkdtempSync(join(tmpdir(), "elabox-ud-"))}`];
  const p = spawn(
    PACKAGED ?? ELECTRON,
    [...(PACKAGED ? [] : [DESKTOP]), "--smoke-test", `--workspace=${ws}`, `--base-url=${baseUrl}`, ...ud, ...args],
    {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let stderr = "";
  p.stderr!.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((r) => p.on("exit", (code) => r(code)));
  const smoke = new Promise<Smoke>((ok, ko) => {
    let out = "";
    p.stdout!.on("data", (d) => {
      out += d;
      const line = out
        .split(/\r?\n/)
        .slice(0, -1)
        .find((l) => l.trim().startsWith("{"));
      if (line) ok(JSON.parse(line) as Smoke);
    });
    void exited.then((code) => ko(new Error(`electron exited (${code}) before the smoke result:\n${stderr}`)));
  });
  cleanups.push(() => {
    p.kill();
  });
  return {
    smoke,
    stderr: () => stderr,
    quit: () => {
      if (p.connected) p.disconnect();
      return exited;
    },
  };
}

/** `pid`'s TCP listeners, or `null` where lsof is not installed (minimal Linux, Windows). */
const tcpListeners = (pid: number) => {
  const r = spawnSync("lsof", ["-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  return r.error ? null : r.stdout.trim();
};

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
    cleanups.push(() => host.close());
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
    const [reader, editor] = await Promise.all([visit("read"), visit("operate")]);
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
    cleanups.push(() => void feed.close());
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
    cleanups.push(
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

/** `text` in a font every PDF reader has to know by itself, in an encoding it has to look up. */
function pdfOf(text: string) {
  const hex = Buffer.from(text, "utf16le").swap16().toString("hex");
  const draw = `BT /F 24 Tf 40 120 Td <${hex}> Tj ET`;
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F 5 0 R>>>>>>",
    `<</Length ${draw.length}>>stream\n${draw}\nendstream`,
    "<</Type/Font/Subtype/Type0/BaseFont/HeiseiMin-W3/Encoding/UniJIS-UCS2-H/DescendantFonts[6 0 R]>>",
    "<</Type/Font/Subtype/CIDFontType0/BaseFont/HeiseiMin-W3/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 2>>/FontDescriptor 7 0 R>>",
    "<</Type/FontDescriptor/FontName/HeiseiMin-W3/Flags 4/FontBBox[0 -200 1000 900]/ItalicAngle 0/Ascent 800/Descent -200/CapHeight 700/StemV 80>>",
  ];
  let out = "%PDF-1.4\n";
  const at = objects.map((o, i) => {
    const start = out.length;
    out += `${i + 1} 0 obj${o}endobj\n`;
    return start;
  });
  const xref = `xref\n0 8\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${out}${xref}trailer<</Size 8/Root 1 0 R>>startxref\n${out.length}\n%%EOF`;
}

/** Naphthalene, P 21/a: two molecules in herringbone, and bonds across the faces of the cell. */
const HERRINGBONE = `data_beta
_chemical_formula_sum 'C10 H8'
_cell_length_a 8.24
_cell_length_b 6.00
_cell_length_c 8.66
_cell_angle_alpha 90
_cell_angle_beta 122.9
_cell_angle_gamma 90
loop_
_symmetry_equiv_pos_as_xyz
x,y,z
-x,-y,-z
1/2+x,1/2-y,z
1/2-x,1/2+y,-z
loop_
_atom_site_label
_atom_site_fract_x
_atom_site_fract_y
_atom_site_fract_z
C1 .0856 .0186 .3251
C2 .1148 .1588 .2200
C3 .0472 .1025 .0351
C4 .0749 .2471 -.0784
C5 .0116 .1869 -.2541
H1 .1394 .0702 .4644
H2 .1905 .3126 .2824
H4 .1458 .4066 -.0300
H5 .0379 .2997 -.3354
`;

/** The page of `app`, which was launched with `--remote-debugging-port=0`: evaluates in it, presses its buttons. */
async function drive(app: ReturnType<typeof launch>) {
  const port = await vi.waitFor(() => /DevTools listening on ws:\/\/[^:]+:(\d+)/.exec(app.stderr())![1]!, {
    timeout: 10_000,
  });
  const pages = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { webSocketDebuggerUrl: string }[];
  const cdp = new WebSocket(pages[0]!.webSocketDebuggerUrl);
  cleanups.push(() => cdp.close());
  await new Promise((ok) => (cdp.onopen = ok));
  let id = 0;
  const ask = (method: string, params: object) =>
    new Promise<any>((ok) => {
      const n = ++id;
      const heard = (m: MessageEvent) => {
        const r = JSON.parse(String(m.data)) as { id: number; result: unknown };
        if (r.id !== n) return;
        cdp.removeEventListener("message", heard);
        ok(r.result);
      };
      cdp.addEventListener("message", heard);
      cdp.send(JSON.stringify({ id: n, method, params }));
    });
  if (process.platform === "win32")
    await ask("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 0, mobile: false });
  const run = async (expression: string) =>
    (await ask("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;
  const open = (label: string) =>
    vi.waitFor(
      async () =>
        expect(
          await run(
            `(() => { const b = [...document.querySelectorAll("button")].find((x) => [x.textContent.trim(), x.ariaLabel].includes(${JSON.stringify(label)}) && !x.disabled); b?.click(); return !!b; })()`,
          ),
        ).toBe(true),
      { timeout: 10_000 },
    );
  const soon = (expression: string, value: unknown) =>
    vi.waitFor(async () => expect(await run(expression)).toEqual(value), { timeout: 20_000, interval: 100 });
  return { ask, run, open, soon };
}

test("the page draws a structure with WebGL, a PDF with its worker and Japanese encoding, and slides and Word pages drawn by the host, all from elabox://app", async () => {
  const elab = await fake();
  // acetylene, stretched step by step
  const frame = (_: unknown, i: number) =>
    `4\nstep ${i}\nC -.6 0 0\nC .6 0 0\nH ${-1.56 - i / 100} 0 0\nH ${1.56 + i / 100} 0 0\n`;
  const grid = Array.from({ length: 21 ** 3 }, (_, i) => {
    const [x, y, z] = [Math.floor(i / 441) - 10, (Math.floor(i / 21) % 21) - 10, (i % 21) - 10].map((n) => n * 0.4);
    return (x! * Math.exp(-Math.hypot(x!, y!, z!)) * 0.5).toExponential(4);
  });
  const ws = workspace({
    "n.md":
      "---\ntitle: N\nattachments: [w.xyz, POSCAR, p.cube, beta_herringbone.cif, a.pdf, t.pptx, d.docx]\n---\n\nx\n",
    "w.xyz": Array.from({ length: 12 }, frame).join(""),
    POSCAR: "C\n1\n5 0 0\n0 5 0\n0 0 5\nC\n1\nDirect\n.5 .5 .5\n",
    "p.cube": `p\n\n1 -4 -4 -4\n21 .4 0 0\n21 0 .4 0\n21 0 0 .4\n6 6 0 0 0\n${grid.join(" ")}\n`,
    "beta_herringbone.cif": HERRINGBONE,
    "a.pdf": pdfOf("日本語の表"),
    "t.pptx": pptxOf(),
    "d.docx": docxOf(),
  });
  const app = launch(ws, elab.url, ["--remote-debugging-port=0"]);
  await app.smoke;
  const { ask, run, open, soon } = await drive(app);

  await run(
    `localStorage.setItem("elabox.locale", '"ja"'), localStorage.setItem("elabox.note", '"n.md"'), location.reload()`,
  );
  await open("w.xyz");
  const step = `document.querySelector(".frames")?.innerText.trim()`;
  await soon(step, "12 / 12");
  /** What is drawn on the white: how much longer than high it is, how near it comes to an edge, how much of its height its left and right borders have, and which colours are strong in it. */
  const seen = (of = `document.querySelector(".mol-view canvas")`) =>
    run(`(async () => {
      const i = await createImageBitmap(${of});
      const o = new OffscreenCanvas(i.width, i.height).getContext("2d");
      o.drawImage(i, 0, 0);
      const { data } = o.getImageData(0, 0, i.width, i.height);
      const [xs, ys] = [new Set(), new Set()];
      const strong = { red: 0, green: 0, blue: 0, yellow: 0 };
      for (let n = 0; n < data.length; n += 4) {
        const [r, g, b] = data.subarray(n, n + 3);
        if (Math.min(r, g, b) > 235) continue;
        xs.add((n / 4) % i.width), ys.add(Math.floor(n / 4 / i.width));
        if (r > g + 60 && r > b + 60) strong.red++;
        if (g > r + 60 && g > b + 30) strong.green++;
        if (b > r + 60 && b > g + 30) strong.blue++;
        if (r > b + 90 && g > b + 90) strong.yellow++;
      }
      const free = Math.min(...[[xs, i.width], [ys, i.height]].map(([at, n]) => Math.min(Math.min(...at), n - 1 - Math.max(...at)) / n));
      const [left, right] = [Math.min(...xs), Math.max(...xs)];
      const border = (from) => {
        let n = 0;
        for (const y of ys) n += [0, 1, 2, 3].some((k) => Math.min(...data.subarray((y * i.width + from + k) * 4, (y * i.width + from + k) * 4 + 3)) <= 235);
        return n / ys.size;
      };
      const sides = Math.min(border(left), border(right - 3));
      return { sides, corner: [...data.subarray(0, 4)], ratio: xs.size / ys.size, free, strong };
    })()`);
  // two carbons and the bond between them, and no half of a bond where a hydrogen was
  const [ball, stick, bond] = [1.7 * 0.27, 0.16, 1.2];
  await open("H");
  await vi.waitFor(async () => expect((await seen()).ratio).toBeCloseTo((bond + 2 * ball) / (2 * ball), 1), {
    timeout: 10_000,
  });
  expect((await seen()).corner).toEqual([255, 255, 255, 255]);
  await open("Stick");
  const sticks = (await seen()).ratio;
  expect(sticks).toBeGreaterThan(bond / (2 * stick));
  expect(sticks).toBeLessThan((bond + 2 * stick) / (2 * stick) + 0.4);
  await open("H");
  await vi.waitFor(async () => expect((await seen()).ratio).toBeGreaterThan(8), { timeout: 10_000 });
  await open("再生");
  expect(await run(step)).not.toBe("12 / 12");
  await soon(step, "12 / 12");
  await soon(`!!document.querySelector('[aria-label="再生"]')`, true);

  await open("POSCAR");
  await soon(`document.querySelector('[aria-label="View along a"]') !== null`, true);
  await vi.waitFor(
    async () => {
      const { red, green } = (await seen()).strong;
      expect(Math.min(red, green)).toBeGreaterThan(100); // c points at the eye
    },
    { timeout: 10_000 },
  );
  await open("View along a");
  const { green, blue } = (await seen()).strong;
  expect(Math.min(green, blue)).toBeGreaterThan(100);
  await open("Cell");
  expect((await seen()).strong).toEqual({ red: 0, green: 0, blue: 0, yellow: 0 });

  await open("p.cube");
  await soon(`!!document.querySelector('[aria-label="Isosurface"]')`, true);
  await vi.waitFor(
    async () => {
      const lobes = (await seen()).strong;
      expect(Math.min(lobes.blue, lobes.yellow)).toBeGreaterThan(1000);
    },
    { timeout: 10_000 },
  );
  // however wide or high the viewer is, nothing is cut off, and nothing is smaller than it has to be
  for (const [name, most] of [
    ["w.xyz", 0.3],
    ["beta_herringbone.cif", 0.2],
  ] as const) {
    await open(name);
    await soon(`document.querySelector(".pane.ref .bar b")?.textContent`, name);
    await soon(`!!document.querySelector(".mol-view canvas")`, true);
    for (const [w, h] of [
      [360, 120],
      [240, 240],
      [120, 360],
    ]) {
      await run(
        `Object.assign(document.querySelector(".mol-view").style, { width: "${w! + 2}px", height: "${h! + 2}px" }), new Promise((ok) => setTimeout(ok, 100))`,
      );
      await open("視点をリセット");
      const { free } = await seen();
      expect(free, `${name} in ${w} × ${h}`).toBeGreaterThan(0.02);
      expect(free, `${name} in ${w} × ${h}`).toBeLessThan(most);
    }
  }
  await open("p.cube");
  await soon(`!!document.querySelector('[aria-label="Isosurface"]')`, true);
  // the cards beside the text: small viewers of their own, all of each structure in its square
  await open("カード");
  const tiles = `[...document.querySelectorAll(".rcard-box .mol-thumb canvas")]`;
  await soon(`${tiles}.length`, 4);
  const names = ["w.xyz", "POSCAR", "p.cube", "beta_herringbone.cif"];
  /** Of the cells, both sides as well: a line thinner than a pixel is lost. */
  const whole = () =>
    vi.waitFor(
      async () => {
        for (const [n, name] of names.entries()) {
          const { free, corner, sides } = await seen(`${tiles}[${n}]`);
          expect(corner, name).toEqual([255, 255, 255, 255]);
          expect(free, name).toBeGreaterThan(0.02);
          expect(free, name).toBeLessThan(0.36);
          if (n % 2) expect(sides, name).toBeGreaterThan(0.5);
        }
      },
      { timeout: 10_000 },
    );
  await whole();
  const boxes = await run(
    `${tiles}.map((c) => { const [a, b] = [c, c.closest(".rcard-box")].map((e) => e.getBoundingClientRect()); return [Math.abs(b.width - b.height) < 1, Math.abs(a.left - b.left) < 1, Math.abs(a.top - b.top) < 1, Math.abs(a.width - b.width) < 1, Math.abs(a.height - b.height) < 1]; })`,
  );
  expect(boxes.flat().every(Boolean), JSON.stringify(boxes)).toBe(true);
  const [chain, cell, orbital] = await Promise.all([0, 1, 2].map((n) => seen(`${tiles}[${n}]`)));
  expect(chain.ratio).toBeGreaterThan(4);
  expect(Math.min(cell.strong.red, cell.strong.green)).toBeGreaterThan(20);
  expect(Math.min(orbital.strong.blue, orbital.strong.yellow)).toBeGreaterThan(1000);
  expect(await run(`document.querySelectorAll("canvas").length`)).toBe(5);
  const beside = (await seen()).strong;
  expect(Math.min(beside.blue, beside.yellow)).toBeGreaterThan(1000);
  // it is turned where it is, by a mouse as real as Chromium's own; only a click opens it
  const mouse = async (moves: [x: number, y: number][]) => {
    const [x, y] = await run(
      `(() => { const r = ${tiles}[0].getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`,
    );
    const at = (type: string, [dx, dy]: [number, number], buttons: number) =>
      ask("Input.dispatchMouseEvent", { type, x: x + dx, y: y + dy, button: "left", buttons, clickCount: 1 });
    await at("mousePressed", [0, 0], 1);
    for (const m of moves) await at("mouseMoved", m, 1);
    await at("mouseReleased", moves.at(-1) ?? [0, 0], 0);
  };
  const shown = `document.querySelector(".pane.ref .bar b")?.textContent`;
  await run(`${tiles}[0].scrollIntoView({ block: "center" })`);
  await mouse([
    [15, 0],
    [30, 0],
  ]);
  await vi.waitFor(async () => expect((await seen(`${tiles}[0]`)).ratio).toBeLessThan(chain.ratio - 0.5), {
    timeout: 10_000,
  });
  expect(await run(shown)).toBe("p.cube");
  await mouse([]);
  await soon(shown, "w.xyz");
  // beside the text there are two tiles in a row
  await open("参照を閉じる");
  await soon(
    `(() => { const s = document.querySelector(".secs"), tops = [...s.querySelectorAll(".rcard")].map((c) => c.getBoundingClientRect().top); return [s.offsetWidth, tops.filter((t) => t === tops[0]).length]; })()`,
    [280, 2],
  );
  await whole();
  await open("p.cube");
  await soon(`!!document.querySelector('[aria-label="Isosurface"]')`, true);
  await open("一覧");
  await open("Off");
  expect((await seen()).strong).toMatchObject({ blue: 0, yellow: 0 });

  /** A page put into the note is a file beside it, as large as a figure in print. */
  const inserted = async (label: string, name: string, size: number[]) => {
    await open(label);
    await vi.waitFor(
      () => {
        expect(readFileSync(join(ws, "n.md"), "utf8")).toContain(`<img src="assets/${name}">`);
        const png = readFileSync(join(ws, "assets", name));
        expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual(size);
      },
      { timeout: 20_000 },
    );
  };
  await open("a.pdf");
  await soon(`document.querySelector(".text-layer")?.textContent`, "日本語の表");
  await soon(
    `(() => { const c = document.querySelector(".pdf-page canvas"); return c.width > 0 && c.getContext("2d").getImageData(0, 0, c.width, c.height).data.some((v, n) => n % 4 !== 3 && v < 90); })()`,
    true,
  );
  await inserted("1 ページを図として挿入", "a-1.png", [2000, 1333]);
  for (const [name, size, label, png] of [
    ["t.pptx", [1600, 900], "スライド 1 を図として挿入", "t-1.png"],
    ["d.docx", [1632, 2112], "1 ページを図として挿入", "d-1.png"],
  ] as const) {
    await open(name);
    await soon(
      `(async () => { const i = document.querySelector(".pdf-page img"); if (!i) return null; await i.decode(); const o = new OffscreenCanvas(i.naturalWidth, i.naturalHeight).getContext("2d"); o.drawImage(i, 0, 0); return [i.naturalWidth, i.naturalHeight, o.getImageData(0, 0, i.naturalWidth, i.naturalHeight).data.some((v, n) => n % 4 !== 3 && v < 90)]; })()`,
      [...size, true],
    );
    await inserted(label, png, [...size]);
  }
  expect(await app.quit()).toBe(0);
});

test("the language changes while a note is being written, and changes nothing about the writing", async () => {
  const elab = await fake();
  const ws = workspace({ "n.md": "---\ntitle: N\n---\n\nHello\n" });
  const app = launch(ws, elab.url, ["--remote-debugging-port=0"]);
  await app.smoke;
  const { ask, run, open, soon } = await drive(app);
  await run(
    `localStorage.setItem("elabox.locale", '"en"'), localStorage.setItem("elabox.note", '"n.md"'), location.reload()`,
  );
  await soon(`document.querySelector(".ProseMirror p")?.textContent`, "Hello");
  expect(await run(`document.documentElement.lang`)).toBe("en");
  // the words of the stylesheet as well
  const drop = `getComputedStyle(document.documentElement).getPropertyValue("--say-drop")`;
  expect(await run(drop)).toContain("Images go into the text");
  const speak = async (language: string, close: string) => {
    await run(`window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true }))`);
    await open(language);
    await open(close);
  };
  await run(
    `window.pm = document.querySelector(".ProseMirror"), pm.focus(), getSelection().collapse(pm.querySelector("p").firstChild, 5)`,
  );
  await ask("Input.insertText", { text: " there" });
  await speak("日本語", "閉じる");
  await soon(`document.documentElement.lang`, "ja");
  expect(await run(drop)).toContain("画像は本文へ");
  await speak("English", "Close");
  await soon(`document.documentElement.lang`, "en");
  expect(await run(`pm === document.querySelector(".ProseMirror") && pm.innerText.trim()`)).toBe("Hello there");
  expect(await run(`document.body.innerText.match(/[\\u3040-\\u30ff\\u3400-\\u9fff]+/g)`)).toBeNull();
  await run(`pm.focus()`);
  await run(
    `pm.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: ${process.platform === "darwin"}, ctrlKey: ${process.platform !== "darwin"}, bubbles: true, cancelable: true }))`,
  );
  await soon(`pm.innerText.trim()`, "Hello");
  expect(await app.quit()).toBe(0);
}, 60_000);

test("only what is near the window is drawn, wherever the sections scroll; what is said of a paper scrolls within its card", async () => {
  const elab = await fake();
  const names = Array.from({ length: 60 }, (_, i) => `m${i}.xyz`);
  const ws = workspace({
    "n.md": `---\ntitle: N\nattachments: [${names.join(", ")}]\n---\n\nsee [this](https://doi.org/10.1234/x) and more\n`,
    ...Object.fromEntries(names.map((n) => [n, "2\n\nC 0 0 0\nO 1.2 0 0\n"])),
  });
  const app = launch(ws, elab.url, ["--remote-debugging-port=0"]);
  await app.smoke;
  const { run, open, soon } = await drive(app);
  await run(
    `localStorage.setItem("elabox.locale", '"ja"'), localStorage.setItem("elabox.note", '"n.md"'), localStorage.setItem("elabox.railView", '"card"'), location.reload()`,
  );
  await soon(`document.querySelectorAll(".rcard").length`, 60);
  /** What the sections scroll in, how many structures are drawn, and whether those are the ones near it. */
  const drawn = () =>
    run(`(() => {
      const secs = document.querySelector(".secs");
      const beside = getComputedStyle(secs).overflowY === "auto";
      const at = (beside ? secs : secs.closest(".scroll")).getBoundingClientRect();
      const tiles = [...document.querySelectorAll(".rcard")];
      const near = tiles.filter((t) => { const r = t.getBoundingClientRect(); return r.bottom > at.top - at.height && r.top < at.bottom + at.height; });
      const shown = tiles.filter((t) => t.querySelector(".mol-thumb canvas"));
      return { beside, count: shown.length, right: shown.length === near.length && near.every((t) => shown.includes(t)) };
    })()`);
  const settled = (beside: boolean) =>
    vi.waitFor(
      async () => {
        const now = await drawn();
        expect(now).toMatchObject({ beside, right: true });
        expect(now.count).toBeGreaterThan(0);
        expect(now.count).toBeLessThan(40);
      },
      { timeout: 20_000, interval: 100 },
    );
  await settled(true);
  await open("m0.xyz");
  await soon(`!!document.querySelector(".pane.ref .mol-view canvas")`, true);
  await settled(false);
  await run(`document.querySelector(".rcard:last-child").scrollIntoView()`);
  await settled(false);
  await open("参照を閉じる");
  await settled(true);

  const info = {
    title: "On the ".repeat(57),
    authors: "Somebody Withalongname, ".repeat(10),
    venue: "Journal of ".repeat(30),
    year: "2020",
    abstract: "Much. ".repeat(200),
    doi: `10.1234/${"y".repeat(300)}`,
  };
  const answer = JSON.stringify({ ok: true, result: { papers: { "doi:10.1234/x": info } } });
  await run(`(() => {
    const real = window.fetch;
    window.fetch = (url, init) => String(init?.body).includes('"method":"papers"') ? Promise.resolve(new Response(${JSON.stringify(answer)})) : real(url, init);
  })()`);
  await vi.waitFor(
    async () => {
      await run(
        `!!document.querySelector(".peek-card") || document.querySelector(".ProseMirror a").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))`,
      );
      expect(await run(`document.querySelector(".peek-body")?.textContent.includes("Much.")`)).toBe(true);
    },
    { timeout: 20_000, interval: 400 },
  );
  for (const entered of [false, true]) {
    if (entered)
      await run(
        `document.querySelector(".peek-card").dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }))`,
      );
    await soon(`!!document.querySelector(".peek-card.interactive")`, entered);
    const seen = await run(`(() => {
      const [card, top, body] = [".peek-card", ".peek-top", ".peek-body"].map((s) => document.querySelector(s));
      body.scrollTop = body.scrollHeight;
      const [c, t, b, end, act] = [card, top, body, body.lastElementChild, top.querySelector(".paper-acts")].map((e) => e.getBoundingClientRect());
      return { height: c.height, top: t.height, inside: b.bottom <= c.bottom + 1, end: end.bottom <= b.bottom + 1, act: act.bottom <= t.bottom, bridge: getComputedStyle(card).overflow };
    })()`);
    expect(seen, JSON.stringify(seen)).toMatchObject({ inside: true, end: true, act: true, bridge: "visible" });
    expect(seen.top).toBeLessThan(120);
    expect(seen.height).toBeLessThan(441);
  }
  expect(await app.quit()).toBe(0);
}, 60_000);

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
  cleanups.push(() => {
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
  cleanups.push(() => {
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
  const p = spawn(ELECTRON, [dir, `--user-data-dir=${join(dir, "ud")}`], { env, stdio: ["ignore", "pipe", "pipe"] });
  cleanups.push(() => void p.kill());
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
