import { execFile, spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, posix } from "node:path";
import type { CompanionApp, ExternalAppId } from "@elabox/protocol";

const SECRET_ENV = /^(ELAB_|ELECTRON_RUN_AS_NODE$)/i;
const UNSAFE_ENV = /^(LD_|DYLD_)|^(NODE_OPTIONS|PATH|BASH_ENV|PYTHONPATH)$/i;

const withoutSecrets = (source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const env = { ...source };
  for (const k of Object.keys(env)) if (SECRET_ENV.test(k)) delete env[k];
  return env;
};

let pathCache: string | undefined;
let pathPromise: Promise<string> | undefined;

function mergePath(shellOut: string): string {
  const parts = (process.env.PATH ?? "").split(delimiter);
  if (process.platform !== "win32") {
    parts.unshift(...(shellOut.split("\n").at(-1) ?? "").split(delimiter));
    parts.push(join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin");
  }
  return (pathCache = [...new Set(parts.filter(Boolean))].join(delimiter));
}

export function loginPath(): string {
  if (pathCache !== undefined) return pathCache;
  if (process.platform === "win32") return mergePath("");
  const r = spawnSync(process.env.SHELL || "/bin/zsh", ["-ilc", `printf '%s' "$PATH"`], {
    encoding: "utf8",
    timeout: 3000,
    env: withoutSecrets(),
  });
  return mergePath(r.stdout ?? "");
}

/** Non-blocking version of `loginPath()` so probing PATH never stalls the Electron main thread. */
export function loginPathAsync(): Promise<string> {
  if (pathCache !== undefined) return Promise.resolve(pathCache);
  if (process.platform === "win32") return Promise.resolve(mergePath(""));
  return (pathPromise ??= new Promise<string>((resolve) => {
    execFile(
      process.env.SHELL || "/bin/zsh",
      ["-ilc", `printf '%s' "$PATH"`],
      { encoding: "utf8", timeout: 3000, env: withoutSecrets() },
      (_err, stdout) => resolve(mergePath(stdout ?? "")),
    );
  }));
}

export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = withoutSecrets();
  for (const [k, v] of Object.entries(extra)) if (!UNSAFE_ENV.test(k) && !SECRET_ENV.test(k)) env[k] = v;
  env.PATH = loginPath();
  return env;
}

export function which(
  bin: string,
  pathEnv: string = loginPath(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  const names = platform === "win32" && !/\.\w+$/.test(bin) ? [`${bin}.exe`, `${bin}.cmd`, `${bin}.bat`, bin] : [bin];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const p = join(dir, n);
      try {
        if (!statSync(p).isFile()) continue;
        if (platform !== "win32") accessSync(p, constants.X_OK);
        return p;
      } catch {
        /* not here or not executable */
      }
    }
  }
  return null;
}

export interface CompanionEnv {
  platform?: NodeJS.Platform;
  home?: string;
  exists?: (p: string) => boolean;
  which?: (bin: string) => string | null;
}

type Launcher = [cmd: string, args: string[]];

interface AppDef {
  id: ExternalAppId;
  label: (platform: NodeJS.Platform) => string;
  resolve: (ws: string, env: Required<CompanionEnv>) => Launcher | null;
}

function macApp(names: string[], env: Required<CompanionEnv>): string | null {
  if (env.platform !== "darwin") return null;
  for (const name of names) {
    for (const dir of ["/Applications", posix.join(env.home, "Applications")]) {
      const p = posix.join(dir, `${name}.app`);
      if (env.exists(p)) return p;
    }
  }
  return null;
}

const openApp = (appPath: string, ws: string): Launcher => ["open", ["-a", appPath, ws]];

const APPS: AppDef[] = [
  {
    id: "t3",
    label: () => "T3 Code",
    resolve: (ws, env) => {
      const bin = env.which("t3");
      if (bin) return [bin, ["app", ws]];
      const app = macApp(["T3 Code (Beta)", "T3 Code"], env);
      return app ? openApp(app, ws) : null;
    },
  },
  {
    id: "codex",
    label: () => "Codex",
    resolve: (ws, env) => {
      const app = macApp(["Codex"], env);
      if (app) return openApp(app, ws);
      const bin = env.which("codex");
      return bin ? [bin, ["app", ws]] : null;
    },
  },
  {
    id: "antigravity",
    label: () => "Antigravity",
    resolve: (ws, env) => {
      const app = macApp(["Antigravity"], env);
      if (app) return openApp(app, ws);
      const bin = env.which("antigravity");
      return bin ? [bin, [ws]] : null;
    },
  },
  {
    id: "claude",
    label: () => "Claude",
    resolve: (ws, env) => {
      if (env.platform === "darwin") {
        const app = macApp(["Claude"], env);
        if (!app) return null;
        const bin = env.which("claude");
        return bin ? [bin, ["--desktop"]] : openApp(app, ws);
      }
      if (env.platform === "win32") {
        const bin = env.which("claude");
        return bin ? [bin, ["--desktop"]] : null;
      }
      return null;
    },
  },
  {
    id: "cursor",
    label: () => "Cursor",
    resolve: (ws, env) => {
      const bin = env.which("cursor");
      if (bin) return [bin, [ws]];
      const app = macApp(["Cursor"], env);
      return app ? openApp(app, ws) : null;
    },
  },
  {
    id: "vscode",
    label: () => "VS Code",
    resolve: (ws, env) => {
      const bin = env.which("code");
      if (bin) return [bin, [ws]];
      const app = macApp(["Visual Studio Code"], env);
      return app ? openApp(app, ws) : null;
    },
  },
  {
    id: "zed",
    label: () => "Zed",
    resolve: (ws, env) => {
      const bin = env.which("zed");
      if (bin) return [bin, [ws]];
      const app = macApp(["Zed"], env);
      return app ? openApp(app, ws) : null;
    },
  },
  {
    id: "files",
    label: (p) => (p === "darwin" ? "Finder" : p === "win32" ? "Explorer" : "Files"),
    resolve: (ws, env) => {
      if (env.platform === "darwin") return ["open", [ws]];
      if (env.platform === "win32") return ["explorer.exe", [ws]];
      const bin = env.which("xdg-open");
      return bin ? [bin, [ws]] : null;
    },
  },
];

function resolveEnv(opts?: CompanionEnv): Required<CompanionEnv> {
  const platform = opts?.platform ?? process.platform;
  return {
    platform,
    home: opts?.home ?? homedir(),
    exists: opts?.exists ?? existsSync,
    which: opts?.which ?? ((bin) => which(bin, loginPath(), platform)),
  };
}

export function detectCompanions(workspace: string, opts?: CompanionEnv): CompanionApp[] {
  const env = resolveEnv(opts);
  return APPS.filter((a) => a.resolve(workspace, env) !== null).map((a) => ({
    id: a.id,
    label: a.label(env.platform),
  }));
}

export async function detectCompanionsAsync(workspace: string, opts?: CompanionEnv): Promise<CompanionApp[]> {
  if (!opts?.which) await loginPathAsync();
  return detectCompanions(workspace, opts);
}

export function resolveCompanionLaunch(id: ExternalAppId, workspace: string, opts?: CompanionEnv): Launcher | null {
  const env = resolveEnv(opts);
  const def = APPS.find((a) => a.id === id);
  return def ? def.resolve(workspace, env) : null;
}

export async function launchCompanion(id: ExternalAppId, workspace: string, opts?: CompanionEnv): Promise<void> {
  if (!opts?.which) await loginPathAsync();
  const platform = opts?.platform ?? process.platform;
  const def = APPS.find((a) => a.id === id);
  if (!def) throw new Error(`unknown app ${id}`);
  const launch = resolveCompanionLaunch(id, workspace, opts);
  if (!launch) throw new Error(`${def.label(platform)} is not installed`);
  const [cmd, args] = launch;
  const winBatch = platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  const spawnCmd = winBatch ? process.env.ComSpec || "cmd.exe" : cmd;
  const spawnArgs = winBatch
    ? ["/d", "/s", "/c", `"${cmd}" ${args.map((a) => `"${a.replace(/"/g, '""')}"`).join(" ")}`]
    : args;
  await new Promise<void>((ok, ko) => {
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: workspace,
      env: childEnv(),
      detached: true,
      stdio: "ignore",
      ...(winBatch && { windowsVerbatimArguments: true }),
    });
    child.once("error", ko);
    child.once("spawn", () => {
      child.unref();
      ok();
    });
  });
}

const shellQuote = (s: string) => (/^[\w./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export const mcpAttachCommand = (workspace: string) => `elabox mcp --attach-only --workspace ${shellQuote(workspace)}`;
