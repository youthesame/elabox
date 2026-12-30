/**
 * Desktop shell. One Electron main process owns the notes folder: the in-process `@elabox/server` App (with
 * Chromium's `net.fetch` / `net.WebSocket` injected), its `0600` socket for the CLI and MCP, and a window
 * serving `apps/web` over `elabox://app/` — no TCP port at all until the user lets other devices connect. It lives
 * in the tray: closing the window keeps the Outbox, the socket and the other devices' connections running; sleep is
 * blocked while it runs, and on resume the Outbox is re-driven and the relay reconnects at once.
 *
 * Connected to another computer's elabox instead (`remote` in `<userData>/config.json`), it is only that window,
 * straight to the host or over its relay: no App, no SQLite, no Outbox, no socket. Switching between the two restarts it.
 *
 *   elabox [--workspace=DIR] [--research-root=DIR] [--base-url=URL] [--quit-on-close] [--user-data-dir=DIR]
 *          [--update-feed=URL] [--smoke-test]
 *
 * The folders come from flags or the user config the CLI reads too; the rest from flags, then ELAB_BASE_URL /
 * ELAB_API_KEY, then `<userData>/config.json` (API key encrypted with `safeStorage`; never stored in
 * plaintext); what is missing, from a first-run prompt. `--smoke-test` boots
 * everything hidden, checks renderer → `elabox://app/rpc` → server → `net.fetch` → eLabFTW and the SSE
 * stream, prints one JSON line, and quits with 0 once its parent disconnects (or stdin closes).
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  app as electron,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  safeStorage,
  session,
  shell,
  Tray,
  type AuthInfo,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type Protocol,
} from "electron";
import {
  computerName,
  configFile,
  createApp,
  defaultNotesDir,
  discoverLan,
  discoverTailscale,
  findHost,
  listen,
  readUserConfig,
  refreshInstalledSkills,
  resolveSocketPath,
  serveSpa,
  writeUserConfig,
  type App,
  type Listening,
} from "@elabox/server";
import { checkTarget, DIRECT_PORT, parseTarget, type HostTarget, type ServerEvent } from "@elabox/protocol";
import { electronNet, type ProxyLogin } from "./transport.ts";
import { createUpdater, feedUrl } from "./updater.ts";

const ORIGIN = "elabox://app";
/** A client's own storage: the notes, drafts and caches of another computer never mix with this one's. */
const REMOTE_PARTITION = "persist:remote";
protocol.registerSchemesAsPrivileged([
  { scheme: "elabox", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

const rawArgs = process.argv.slice(electron.isPackaged ? 1 : 2);
if (rawArgs[0] === "--") rawArgs.shift();
const { values: opt } = parseArgs({
  args: rawArgs,
  strict: false,
  allowPositionals: true,
  options: {
    workspace: { type: "string" },
    "research-root": { type: "string" },
    "base-url": { type: "string" },
    "web-dir": { type: "string" },
    "user-data-dir": { type: "string" },
    "update-feed": { type: "string" },
    "quit-on-close": { type: "boolean" },
    "smoke-test": { type: "boolean" },
    "smoke-publish": { type: "boolean" },
  },
});
const smoke = opt["smoke-test"] === true;
const smokePublish = opt["smoke-publish"] === true;
if (smoke) {
  electron.commandLine.appendSwitch("enable-unsafe-swiftshader");
  if (process.platform !== "darwin") {
    electron.commandLine.appendSwitch("use-gl", "angle");
    electron.commandLine.appendSwitch("use-angle", "swiftshader");
  }
}
if (typeof opt["user-data-dir"] === "string") electron.setPath("userData", resolve(opt["user-data-dir"]));
const webDir = resolve(
  typeof opt["web-dir"] === "string" ? opt["web-dir"] : fileURLToPath(new URL("../../web/dist", import.meta.url)), // in the packaged app: `Resources/web/dist`
);
const updateFeed = feedUrl(opt["update-feed"] ?? (electron.isPackaged ? undefined : process.env.ELABOX_UPDATE_FEED));

interface Config {
  notesDir: string;
  researchRoot: string | null;
  baseUrl: string;
  apiKey: string;
}

/** `<userData>/config.json`; `apiKey` is `safeStorage` ciphertext, `remote` the host this app is a client of. */
interface Stored {
  baseUrl?: string;
  apiKey?: string;
  remote?: HostTarget | string | null;
}
const storeFile = () => join(electron.getPath("userData"), "config.json");

function stored(): Stored {
  try {
    return JSON.parse(readFileSync(storeFile(), "utf8")) as Stored;
  } catch {
    return {};
  }
}
const store = (patch: Stored) =>
  writeFileSync(storeFile(), JSON.stringify({ ...stored(), ...patch }, null, 2), { mode: 0o600 });

function decrypt(apiKey: string): string | undefined {
  try {
    return safeStorage.decryptString(Buffer.from(apiKey, "base64"));
  } catch {
    return undefined; // another login keychain: ask again
  }
}
const encrypt = (apiKey: string) =>
  safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(apiKey).toString("base64") : undefined;

/** A host to be a client of: found on the network, or as its invite code or pairing link. */
const target = (v: unknown) => (typeof v === "string" ? parseTarget(v) : checkTarget(v));

/** The hosts on this network and tailnet. One found in both is taken from Tailscale, which vouches for it. */
async function discover(): Promise<HostTarget[]> {
  const found = (await Promise.all([discoverLan(), discoverTailscale()])).flat();
  return [...new Map(found.map((t) => [t.fp, t])).values()];
}

/** Where the host is now, asked of the network and of its last known addresses. */
function find({ fp, addrs }: HostTarget): Promise<string[]> {
  const known = addrs.filter((a) => !a.startsWith("[")).map((a) => a.split(":") as [string, string]);
  return findHost(fp, Number(known[0]?.[1] ?? DIRECT_PORT), [...new Set(known.map(([ip]) => ip))]);
}

/** Of the app's own windows and menus: Japanese on a Japanese system. The page has a language setting of its own. */
const tr = (ja: string, en: string) => (/^ja\b/i.test(electron.getLocale()) ? ja : en);

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** A tiny modal form with no script and no preload: submitting navigates to a sentinel URL we intercept. */
function prompt(
  title: string,
  fields: { name: string; label: string; value?: string; secret?: boolean; optional?: boolean }[],
): Promise<Record<string, string> | null> {
  const win = new BrowserWindow({
    width: 460,
    height: 110 + fields.length * 58,
    title,
    resizable: false,
    minimizable: false,
    maximizable: false,
    webPreferences: { sandbox: true, contextIsolation: true, javascript: false },
  });
  const html = `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font:13px system-ui;margin:16px}label{display:block;margin:0 0 10px}input{display:block;width:100%;box-sizing:border-box;padding:5px;margin-top:3px}</style>
<form action="https://elabox.invalid/" method="get">${fields
    .map(
      (f) =>
        `<label>${esc(f.label)}<input name="${f.name}" type="${f.secret ? "password" : "text"}" value="${esc(f.value ?? "")}"${f.optional ? "" : " required"}></label>`,
    )
    .join("")}
<button type="submit">OK</button></form>`;
  return new Promise((done) => {
    let answered = false;
    win.webContents.on("will-navigate", (e, url) => {
      e.preventDefault();
      const u = new URL(url);
      if (u.hostname !== "elabox.invalid") return;
      answered = true;
      done(Object.fromEntries(u.searchParams));
      win.close();
    });
    win.on("closed", () => {
      if (!answered) done(null);
    });
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  });
}

/** This computer's own settings, the host to be a client of, or `null` when the setup is cancelled. */
async function config(): Promise<Config | HostTarget | null> {
  const saved = stored();
  const host = target(saved.remote);
  if (host) return host;
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const folders = str(opt.workspace) ? { notesDir: null, researchRoot: null } : readUserConfig(configFile());
  const c = {
    notesDir: str(opt.workspace) ?? folders.notesDir,
    researchRoot: str(opt["research-root"]) ?? folders.researchRoot,
    baseUrl: str(opt["base-url"]) ?? str(process.env.ELAB_BASE_URL) ?? saved.baseUrl,
    apiKey: str(process.env.ELAB_API_KEY) ?? (saved.apiKey && !smoke ? decrypt(saved.apiKey) : undefined),
  };
  while (!(c.notesDir && c.baseUrl && c.apiKey)) {
    if (smoke) throw new Error("--smoke-test needs --workspace, --base-url (or ELAB_BASE_URL) and ELAB_API_KEY");
    const r = await prompt(tr("elabox の設定", "elabox setup"), [
      {
        name: "notesDir",
        label: tr("ノートのフォルダ", "Notes folder"),
        value: c.notesDir ?? defaultNotesDir(),
        optional: true,
      },
      {
        name: "researchRoot",
        label: tr("研究フォルダ。空欄でも使えます", "Research folder, if you have one"),
        value: c.researchRoot ?? "",
        optional: true,
      },
      { name: "baseUrl", label: tr("eLabFTW の URL", "eLabFTW URL"), value: c.baseUrl ?? "https://", optional: true },
      { name: "apiKey", label: tr("API キー", "API key"), value: c.apiKey, secret: true, optional: true },
      {
        name: "remote",
        label: tr(
          "または、ほかのパソコンの elabox の招待コードかペアリングリンクだけ",
          "…or only the invite code or pairing link of another computer's elabox",
        ),
        optional: true,
      },
    ]);
    if (!r) return null;
    const remote = parseTarget(r.remote!);
    if (remote) {
      store({ remote });
      return remote;
    }
    c.notesDir = r.notesDir!.trim();
    c.researchRoot = r.researchRoot!.trim() || null;
    c.baseUrl = URL.canParse(r.baseUrl!) ? r.baseUrl : undefined;
    c.apiKey = r.apiKey;
  }
  return {
    notesDir: resolve(c.notesDir),
    researchRoot: c.researchRoot ? resolve(c.researchRoot) : null,
    baseUrl: c.baseUrl.replace(/\/$/, ""),
    apiKey: c.apiKey,
  };
}

/**
 * Proxy credentials: ELAB_PROXY_USER / ELAB_PROXY_PASS first, then one prompt per proxy shared by concurrent
 * requests. Never hangs: cancelling (or smoke mode, or `ask: false`) fails the request with the proxy's 407.
 * Every Chromium session remembers credentials for itself, so each gets a `proxyLogin()` of its own.
 */
const asking = new Map<string, ReturnType<ProxyLogin>>();
function proxyLogin() {
  const triedEnv = new Set<string>();
  return async (auth: AuthInfo, ask = true): ReturnType<ProxyLogin> => {
    if (!auth.isProxy) return null;
    const key = `${auth.host}:${auth.port}`;
    if (process.env.ELAB_PROXY_USER && !triedEnv.has(key)) {
      triedEnv.add(key);
      return [process.env.ELAB_PROXY_USER, process.env.ELAB_PROXY_PASS ?? ""];
    }
    if (smoke || !ask) return null;
    let p = asking.get(key);
    if (!p) {
      p = prompt(tr(`プロキシ ${key}`, `Proxy ${key}`), [
        { name: "user", label: tr(`${auth.realm || key} のユーザー名`, `User name for ${auth.realm || key}`) },
        { name: "pass", label: tr("パスワード", "Password"), secret: true },
      ])
        .then((r) => (r ? ([r.user!, r.pass!] as [string, string]) : null))
        .finally(() => asking.delete(key));
      asking.set(key, p);
    }
    return p;
  };
}

/** 32×32 @2x monochrome template glyph (a ring with a bar: "e"), drawn in code. */
function trayIcon() {
  const n = 32,
    c = 15.5,
    buf = Buffer.alloc(n * n * 4);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const d = Math.hypot(x - c, y - c);
      const ring = d > 9.5 && d < 13.5 && !(x > c && y > c + 2 && y < c + 9);
      const bar = Math.abs(y - c) < 1.6 && Math.abs(x - c) < 12;
      buf[(y * n + x) * 4 + 3] = ring || bar ? 255 : 0; // BGRA, black
    }
  }
  const img = nativeImage.createFromBitmap(buf, { width: n, height: n, scaleFactor: 2 });
  img.setTemplateImage(true);
  return img;
}

function openWindow(remote: boolean): BrowserWindow {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    show: !smoke,
    title: "elabox",
    ...(process.platform === "darwin" && { titleBarStyle: "hiddenInset" as const }),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: fileURLToPath(new URL("preload.cjs", import.meta.url)),
      ...(remote && { partition: REMOTE_PARTITION }),
      ...(smoke && { backgroundThrottling: false }),
    },
  });
  const external = (url: string) => /^https?:/i.test(url) && void shell.openExternal(url);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`${ORIGIN}/`)) return { action: "allow" }; // attachment links (download or inline image)
    external(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (url.startsWith(`${ORIGIN}/`)) return;
    e.preventDefault();
    external(url);
  });
  void win.loadURL(`${ORIGIN}/`);
  return win;
}

/** Renderer-side end-to-end probe (smoke test): read-only unless `publish` is explicitly enabled by the test suite. */
const smokeJs = (publish: boolean) => `(async () => {
  const rpc = async (method, params) => {
    const j = await (await fetch("/rpc", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method, params }) })).json();
    if (!j.ok) throw new Error(j.error);
    return j.result;
  };
  const es = new EventSource("/events");
  await new Promise((ok, ko) => { es.onopen = ok; setTimeout(() => ko(new Error("SSE did not open")), 10000); });
  const sse = new Promise((ok, ko) => { es.onmessage = (m) => ok(JSON.parse(m.data)); setTimeout(() => ko(new Error("no SSE event")), 10000); });
  const session = await rpc("session.info", {});
  const refresh = await rpc("remote.refresh", { entityType: "experiments" });
  const event = await sse;
  let published = null;
  if (${publish}) {
    const notes = await rpc("notes.list", {});
    if (notes.length > 0) {
      const rev = await rpc("publish.review", { path: notes[0].path });
      if (rev.blockers.length === 0) {
        await rpc("publish.approve", { reviewId: rev.reviewId, approvalId: crypto.randomUUID() });
        for (let i = 0; i < 100; i++) {
          const st = await rpc("publish.status", { path: notes[0].path });
          if (st.phase === "idle") { published = st; break; }
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    }
  }
  es.close();
  return { origin: location.origin, title: document.title, rendered: document.getElementById("root").childElementCount > 0, session, refresh, event, published, bridge: { has: Object.keys(elaboxDesktop), remote: elaboxDesktop.remote, noPath: elaboxDesktop.pathForFile(new File([], "clipboard.png")) } };
})()`;

/**
 * The same for a client: what it shows, whose client it is, and that a link to nowhere is refused. With `edit`, it
 * opens the first note of the host and, where it may, retitles it.
 */
const remoteSmokeJs = (edit: boolean) => `(async () => {
  const refused = await elaboxDesktop.connect("https://example.com/").then(() => null, (e) => e.message);
  const until = async (css) => {
    for (let i = 0; i < 200; i++) {
      const el = document.querySelector(css);
      if (el) return el;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(css + " never appeared: " + document.body.innerText);
  };
  let note = null;
  if (${edit}) {
    const row = await until(".row");
    row.click();
    const title = await until(".title");
    note = { row: row.innerText, title: title.value ?? title.innerText, editable: title.matches("textarea, input") && !title.readOnly && !title.disabled };
    if (note.editable) {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(title), "value").set.call(title, "Edited remotely");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  return { origin: location.origin, rendered: document.getElementById("root").childElementCount > 0, bridge: { has: Object.keys(elaboxDesktop), remote: elaboxDesktop.remote }, refused, note };
})()`;

/** What the window shows: this computer's notes or another's. */
interface Backend {
  handle(req: Request): Response | Promise<Response>;
  name: string;
  menu: MenuItemConstructorOptions[];
  /** For the smoke test's report. */
  report(): object;
  /** `show` raises the window. */
  start(show: () => void): void;
  hidden(): void;
  close(): Promise<void>;
}

async function hostBackend(cfg: Config): Promise<Backend> {
  mkdirSync(cfg.notesDir, { recursive: true });
  const app: App = await createApp({
    ...cfg,
    configFile: configFile(),
    webDir,
    relayWorkerPath: electron.isPackaged ? join(process.resourcesPath, "relay/worker.js") : undefined,
    ...electronNet(proxyLogin()),
  });
  let server: Listening;
  try {
    server = await listen(app, { webDir, socketPath: resolveSocketPath(cfg.notesDir), tcp: false });
  } catch (e) {
    app.close();
    throw e;
  }
  if (!smoke) {
    store({ baseUrl: cfg.baseUrl, apiKey: encrypt(cfg.apiKey) });
    if (!opt.workspace) writeUserConfig(configFile(), { notesDir: cfg.notesDir, researchRoot: cfg.researchRoot });
  }
  await app.recover();
  const watcher = app.watch();
  const drain = () => {
    void app.recover();
    app.reconnectRelay();
  };
  return {
    handle: (req) => server.handleFetch(req),
    name: basename(cfg.notesDir),
    menu: [
      { label: tr(`ノート: ${cfg.notesDir}`, `Notes: ${cfg.notesDir}`), enabled: false },
      { label: `${app.me.fullname} @ ${new URL(cfg.baseUrl).host}`, enabled: false },
      { label: tr("再接続して、未送信の変更を送る", "Reconnect and send what is waiting"), click: drain },
    ],
    report: () => ({
      tcp: server.url,
      socketPath: server.socketPath,
      socketMode: process.platform === "win32" ? null : (statSync(server.socketPath).mode & 0o777).toString(8),
    }),
    start(show) {
      void app.startRemote();
      if (!smoke) {
        try {
          refreshInstalledSkills();
        } catch {
          /* read-only home or inaccessible skill dir never blocks desktop startup */
        }
      }
      powerSaveBlocker.start("prevent-app-suspension");
      // after sleep: drain the Outbox and reconnect the relay at once instead of waiting out the backoff
      powerMonitor.on("resume", drain);
      app.events.on("event", (ev: ServerEvent) => {
        if (ev.type === "ui.openReview" && !smoke) show();
      });
    },
    hidden: () => void app.call("relay.pairing", { open: false }).catch(() => {}),
    async close() {
      watcher.close();
      await server.close();
      app.close();
    },
  };
}

function remoteBackend({ name }: HostTarget, disconnect: () => void): Backend {
  return {
    handle: (req) => serveSpa(webDir, new URL(req.url)),
    name,
    menu: [
      { label: tr(`${name} に接続中`, `Connected to ${name}`), enabled: false },
      {
        label: tr("切断して、このパソコンのノートを使う", "Disconnect and use this computer's notes"),
        click: disconnect,
      },
    ],
    report: () => ({ tcp: null, socketPath: null, socketMode: null }),
    start() {
      const login = proxyLogin();
      // the page's own WebSocket: here Chromium asks the app, not a `net` request
      electron.on("login", (e, _contents, _details, auth, answer) => {
        e.preventDefault();
        void login(auth).then(
          (c) => (c ? answer(...c) : answer()),
          () => answer(),
        );
      });
    },
    hidden: () => {},
    close: async () => {},
  };
}

async function main() {
  // Tray-resident app: closing the first-run setup or proxy login window before the main window opens must not auto-quit.
  electron.on("window-all-closed", () => {});
  await electron.whenReady();
  const cfg = await config();
  if (!cfg) {
    electron.exit(0);
    return;
  }
  /** Set once the user chose to switch: whose elabox the restarted app shows. */
  let next: HostTarget | null | undefined;
  const switchTo = (to: HostTarget | null) => {
    next = to;
    electron.quit();
  };
  const [remote, backend] =
    "fp" in cfg ? [cfg, remoteBackend(cfg, () => switchTo(null))] : [null, await hostBackend(cfg)];
  const scheme: Protocol = remote ? session.fromPartition(REMOTE_PARTITION).protocol : protocol;
  scheme.handle("elabox", (req) =>
    new URL(req.url).host === "app" ? backend.handle(req) : new Response("not found", { status: 404 }),
  );
  ipcMain.on("elabox:remote", (e) => (e.returnValue = { remote, computerName: computerName() }));
  /** Whether the app's own page asks, not an attachment opened from it. */
  const fromApp = (e: IpcMainInvokeEvent) =>
    e.senderFrame === win.webContents.mainFrame && e.senderFrame.url.startsWith(`${ORIGIN}/`);
  ipcMain.handle("elabox:connect", (e, to: unknown) => {
    if (!fromApp(e)) return "not allowed";
    const host = target(to);
    if (to !== null && !host) return "招待コードまたはペアリングリンクではありません";
    switchTo(host);
    return null;
  });
  if (remote) ipcMain.handle("elabox:find", (e) => (fromApp(e) ? find(remote) : []));
  else {
    ipcMain.handle("elabox:discover", (e) => (fromApp(e) ? discover() : []));
    ipcMain.handle("elabox:pickFolder", async (e, defaultPath?: unknown) => {
      if (!fromApp(e)) return null;
      const dir = typeof defaultPath === "string" && isAbsolute(defaultPath) ? defaultPath : undefined;
      const { filePaths } = await dialog.showOpenDialog(win, {
        ...(dir && { defaultPath: dir }),
        properties: ["openDirectory", "createDirectory"],
      });
      return filePaths[0] ?? null;
    });
  }

  let installing = false;
  const updater = await createUpdater({
    feed: updateFeed,
    poll: !smoke || !!updateFeed,
    login: proxyLogin(),
    send: (state) => !win.isDestroyed() && win.webContents.send("elabox:update", state),
    async open(file) {
      if (!smoke) return shell.openPath(file);
      process.stderr.write(`open ${file}\n`);
      return "";
    },
    restart() {
      installing = true;
      electron.quit();
    },
  });
  ipcMain.handle("elabox:update", (e) => (fromApp(e) ? updater.state() : null));
  ipcMain.handle("elabox:update.act", (e) => (fromApp(e) ? updater.act() : undefined));

  let quitting = false;
  const open = () => {
    const w = openWindow(remote !== null);
    w.on("close", (e) => {
      if (quitting) return;
      e.preventDefault();
      backend.hidden();
      if (opt["quit-on-close"]) electron.quit();
      else w.hide();
    });
    return w;
  };
  let win = open();
  const show = () => {
    if (win.isDestroyed()) win = open();
    win.show();
    win.focus();
  };
  backend.start(show);
  electron.on("activate", show);
  electron.on("before-quit", (e) => {
    if (quitting) return;
    e.preventDefault();
    void (async () => {
      // let the editor write its pending auto-save first; never drop unsaved text silently
      const saved =
        win.isDestroyed() ||
        (await win.webContents
          .executeJavaScript("globalThis.elaboxFlush ? globalThis.elaboxFlush() : true")
          .catch(() => true));
      if (!saved && !smoke) {
        show();
        const choice = dialog.showMessageBoxSync(win, {
          type: "warning",
          message: tr("保存できていない変更があります。", "Unsaved changes could not be written to disk."),
          buttons: [tr("開いたままにする", "Keep open"), tr("保存せずに終了", "Quit anyway")],
          defaultId: 0,
        });
        if (choice === 0) {
          next = undefined;
          installing = false;
          return;
        }
      }
      quitting = true;
      await backend.close();
      if (next !== undefined) {
        store({ remote: next });
        // the binary of an AppImage lies in a mount that goes away with this process
        const execPath = electron.isPackaged && process.env.APPIMAGE;
        electron.relaunch(execPath ? { execPath, args: process.argv.slice(1) } : undefined);
      }
      if (!installing) return electron.quit();
      if (!win.isDestroyed()) win.hide(); // nothing answers it any more
      updater.quitAndInstall();
    })();
  });
  process.on("SIGTERM", () => electron.quit());
  process.on("SIGINT", () => electron.quit());

  if (smoke) {
    await new Promise<void>((r) => win.webContents.once("did-finish-load", () => r()));
    const renderer = (await win.webContents.executeJavaScript(
      remote ? remoteSmokeJs(smokePublish) : smokeJs(smokePublish),
    )) as object;
    process.stdout.write(`${JSON.stringify({ ok: true, ...renderer, ...backend.report(), pid: process.pid })}\n`);
    if (process.channel) process.on("disconnect", () => electron.quit());
    else {
      process.stdin.on("end", () => electron.quit());
      process.stdin.resume();
    }
    return;
  }

  const tray = new Tray(trayIcon());
  tray.setToolTip(`elabox — ${backend.name}`);
  tray.on("click", show);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: tr("elabox を開く", "Open elabox"), click: show },
      { type: "separator" },
      ...backend.menu,
      { type: "separator" },
      { label: tr("終了", "Quit"), click: () => electron.quit() },
    ]),
  );
}

main().catch((e: Error) => {
  if (smoke) process.stdout.write(`${JSON.stringify({ ok: false, error: e.message })}\n`);
  else dialog.showErrorBox(tr("elabox を起動できませんでした", "elabox could not start"), e.message);
  electron.exit(1);
});
