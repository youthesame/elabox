import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { FakeElabServer } from "@elabox/testkit";

export const DESKTOP = resolve(import.meta.dirname, "..");
/** What a client's page may ask of this computer: neither its files nor who else is on the network. */
export const CLIENT_BRIDGE = ["remote", "computerName", "find", "update", "connect"];
export const PACKAGED = process.env.ELABOX_APP;
/** What a packaged app keeps beside its archive. */
export const RESOURCES =
  PACKAGED && join(dirname(PACKAGED), process.platform === "darwin" ? "../Resources" : "resources");
export const OWNER_KEY = "elabox-contract-owner-key";
export const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("figure-bytes"),
]);

let electronPath: string | undefined;
/** Resolve the dev Electron binary on demand so packaged-app test workers avoid triggering extra downloads. */
export function electronBin() {
  return (electronPath ??= createRequire(import.meta.url)("electron") as string);
}

/** The CLI as a user runs it: a packaged app has to do with what it brought along, without a Node on the PATH. */
export function cli(...args: string[]) {
  const win = process.platform === "win32";
  const env: NodeJS.ProcessEnv = { ...process.env, ELAB_API_KEY: "" };
  if (PACKAGED) delete env.ELABOX_ELECTRON;
  else env.ELABOX_ELECTRON = electronBin();
  if (PACKAGED && !win) env.PATH = "/usr/bin:/bin";
  const file = join(RESOURCES ?? DESKTOP, "bin", win ? "elabox.cmd" : "elabox");
  return spawnSync(win ? `"${file}"` : file, args, { encoding: "utf8", env, shell: win }); // a .cmd starts only in a shell
}

const cleanups: (() => Promise<void> | void)[] = [];
const stderrs: (() => string)[] = [];
afterEach(async (ctx) => {
  if (ctx.task.result?.state === "fail") {
    const out = stderrs
      .map((s) => s().trim())
      .filter(Boolean)
      .join("\n---\n");
    if (out) console.error(`--- electron stderr ---\n${out.slice(-2000)}`);
  }
  stderrs.length = 0;
  for (const c of cleanups.splice(0).reverse()) await c();
});

export function deferCleanup(fn: () => Promise<void> | void) {
  cleanups.push(fn);
}

export async function fake() {
  const f = new FakeElabServer();
  await f.start();
  cleanups.push(() => f.stop());
  return f;
}

export function workspace(files: Record<string, string | Uint8Array>) {
  const root = mkdtempSync(join(tmpdir(), "elabox-desk-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}

export interface Smoke {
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
export function launch(ws: string, baseUrl: string, args: string[] = [], env: Record<string, string> = {}) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ELAB_API_KEY: OWNER_KEY, ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const ud = args.some((a) => a.startsWith("--user-data-dir="))
    ? []
    : [`--user-data-dir=${mkdtempSync(join(tmpdir(), "elabox-ud-"))}`];
  const p = spawn(
    PACKAGED ?? electronBin(),
    [...(PACKAGED ? [] : [DESKTOP]), "--smoke-test", `--workspace=${ws}`, `--base-url=${baseUrl}`, ...ud, ...args],
    {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let stderr = "";
  p.stderr!.on("data", (d) => (stderr += d));
  stderrs.push(() => stderr);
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
export const tcpListeners = (pid: number) => {
  const r = spawnSync("lsof", ["-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  return r.error ? null : r.stdout.trim();
};

/** The page of `app`, which was launched with `--remote-debugging-port=0`: evaluates in it, presses its buttons. */
export async function drive(app: ReturnType<typeof launch>) {
  const port = await vi.waitFor(() => /DevTools listening on ws:\/\/[^:]+:(\d+)/.exec(app.stderr())![1]!, {
    timeout: 10_000,
  });
  const pages = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { webSocketDebuggerUrl: string }[];
  const cdp = new WebSocket(pages[0]!.webSocketDebuggerUrl);
  cleanups.push(() => cdp.close());
  await new Promise((ok) => (cdp.onopen = ok));
  const pageErrors: string[] = [];
  stderrs.push(() => (pageErrors.length ? `page exceptions:\n${pageErrors.join("\n")}` : ""));
  cdp.addEventListener("message", (m: MessageEvent) => {
    const r = JSON.parse(String(m.data)) as {
      method?: string;
      params?: { exceptionDetails?: { text?: string; exception?: { description?: string } } };
    };
    if (r.method === "Runtime.exceptionThrown") {
      const d = r.params?.exceptionDetails;
      pageErrors.push(d?.exception?.description ?? d?.text ?? "unknown exception");
    }
  });
  let id = 0;
  const ask = (method: string, params: object) =>
    new Promise<any>((ok, ko) => {
      const n = ++id;
      const heard = (m: MessageEvent) => {
        const r = JSON.parse(String(m.data)) as { id: number; result?: unknown; error?: { message: string } };
        if (r.id !== n) return;
        cdp.removeEventListener("message", heard);
        if (r.error) ko(new Error(`${method}: ${r.error.message}`));
        else ok(r.result);
      };
      cdp.addEventListener("message", heard);
      cdp.send(JSON.stringify({ id: n, method, params }));
    });
  await ask("Runtime.enable", {});
  if (process.platform === "win32")
    await ask("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 0, mobile: false });
  const run = async (expression: string) => {
    const r = await ask("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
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
