import { execFile } from "node:child_process";
import { rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { DesktopUpdateState } from "@elabox/protocol";
import { app, shell, type AuthInfo } from "electron";
import type { DownloadUpdateOptions } from "electron-updater/out/AppUpdater.js";
import type { ElectronHttpExecutor, LoginCallback } from "electron-updater/out/electronHttpExecutor.js";
import type { ProxyLogin } from "./transport.ts";

const RELEASES = "https://github.com/youthesame/elabox/releases/tag";
const FIRST_CHECK_MS = 15_000;
const CHECK_MS = 30 * 60_000;
/** How long the installer may take to start. Squirrel.Mac unpacks and verifies the whole app before it does. */
const INSTALL_MS = process.platform === "darwin" ? 120_000 : 5_000;

/** Whether a downloaded version can take the place of this one by itself. */
const replaceable = () =>
  process.platform !== "darwin" ||
  new Promise<boolean>((ok) =>
    execFile("/usr/bin/codesign", ["-dv", process.execPath], (_e, _out, err) =>
      ok(/^TeamIdentifier=(?!not set)\S/m.test(err)),
    ),
  );

/** `url` if updates may come from there: over HTTPS, or from this computer itself. */
export function feedUrl(url: unknown): string | undefined {
  const u = typeof url === "string" ? URL.parse(url) : null;
  if (!u) return undefined;
  const local = u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  return local || u.protocol === "https:" ? u.href : undefined;
}

export interface UpdaterOptions {
  /** A folder with the manifest and files of a release, instead of GitHub; an unpackaged app has updates only with it. */
  feed?: string;
  /** Look for a new version from time to time. */
  poll: boolean;
  /** `ask`: the user is waiting for the answer, so a dialog may ask for the password. */
  login: (auth: AuthInfo, ask: boolean) => ReturnType<ProxyLogin>;
  send: (state: DesktopUpdateState) => void;
  /** Open a downloaded disk image; answers why it could not. */
  open: (file: string) => Promise<string>;
  /** Close the app, then `quitAndInstall`. */
  restart: () => void;
}

export async function createUpdater({ feed, poll, login, send, open, restart }: UpdaterOptions) {
  // Unpackaged runs without a dev feed never activate autoUpdater; skip importing electron-updater and spawning codesign.
  if (!app.isPackaged && !feed) {
    const state: DesktopUpdateState = {
      enabled: false,
      status: "idle",
      currentVersion: app.getVersion(),
      availableVersion: null,
      releaseNotes: null,
      releaseUrl: null,
      percent: null,
      installKind: process.platform === "darwin" ? "open" : "restart",
      error: null,
    };
    return {
      state: () => state,
      async act() {},
      quitAndInstall() {
        app.quit();
      },
    };
  }
  const [{ default: electronUpdater }, inPlace] = await Promise.all([import("electron-updater"), replaceable()]);
  /**
   * Squirrel.Mac replaces only an app signed with a Developer ID. For any other, this fetches the disk image of the
   * release into the downloads folder, checked against the SHA-512 of the manifest, for the user to open.
   */
  class DiskImageUpdater extends electronUpdater.MacUpdater {
    declare private readonly httpExecutor: ElectronHttpExecutor;

    protected override async doDownloadUpdate(options: DownloadUpdateOptions) {
      const { info, provider } = options.updateInfoAndProvider;
      const arm64 = process.arch === "arm64" || app.runningUnderARM64Translation;
      const files = electronUpdater.MacUpdater.filterFilesForArch(provider.resolveFiles(info), arm64);
      const image = files.find((f) => f.url.pathname.endsWith(".dmg"));
      if (!image) return { updateFile: "" };
      const file = join(app.getPath("downloads"), basename(image.url.pathname));
      const part = `${file}.part`;
      try {
        await this.httpExecutor.download(image.url, part, {
          headers: options.requestHeaders,
          cancellationToken: options.cancellationToken,
          sha512: image.info.sha512,
          onProgress: (p) => this.emit("download-progress", p),
        });
        await rename(part, file);
      } finally {
        await rm(part, { force: true });
      }
      return { updateFile: file };
    }
  }
  const updater = inPlace ? electronUpdater.autoUpdater : new DiskImageUpdater();
  updater.logger = null;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false; // on Windows the installer would kill the app that a switch of hosts restarts
  if (feed) {
    updater.forceDevUpdateConfig = true;
    updater.setFeedURL({ provider: "generic", url: feed });
  }
  let asked = false;
  updater.on("login", (auth: AuthInfo, callback: LoginCallback) => {
    const answer = callback as (user?: string, pass?: string) => void;
    void login(auth, asked).then(
      (c) => (c ? answer(...c) : answer()),
      () => answer(),
    );
  });

  let state: DesktopUpdateState = {
    enabled: updater.isUpdaterActive(),
    status: "idle",
    currentVersion: app.getVersion(),
    availableVersion: null,
    releaseNotes: null,
    releaseUrl: null,
    percent: null,
    installKind: inPlace ? "restart" : "open",
    error: null,
  };
  let image: string | undefined;
  const set = (patch: Partial<DesktopUpdateState>) => send((state = { ...state, ...patch }));
  const fail = (step: "check" | "download" | "open", e: unknown) =>
    set({ status: "error", percent: null, error: { step, message: (e as Error).message.split("\n")[0]! } });
  updater.on("download-progress", ({ percent }) => set({ percent: Math.floor(percent) }));

  async function check(failed: (e: unknown) => void) {
    set({ status: "checking", error: null });
    try {
      const found = await updater.checkForUpdates();
      if (!found?.isUpdateAvailable) return set({ status: "idle", availableVersion: null });
      const { version, releaseNotes } = found.updateInfo;
      set({
        status: "available",
        availableVersion: version,
        releaseNotes: typeof releaseNotes === "string" ? releaseNotes : null,
        releaseUrl: `${RELEASES}/v${version}`,
      });
    } catch (e) {
      failed(e);
    }
  }
  async function download() {
    set({ status: "downloading", percent: 0, error: null });
    try {
      [image] = await updater.downloadUpdate();
      set({ status: "downloaded", percent: null });
    } catch (e) {
      fail("download", e);
    }
  }
  async function install() {
    if (inPlace) return restart();
    if (!image) return shell.openExternal(state.releaseUrl!);
    const why = await open(image);
    if (why) fail("open", new Error(why));
  }

  if (state.enabled && poll) {
    // an error in a check nobody asked for leaves everything as it was
    const look = () => {
      const before = state;
      if (!["idle", "available", "error"].includes(before.status)) return;
      asked = false;
      void check(() => set(before));
    };
    setTimeout(look, FIRST_CHECK_MS).unref();
    setInterval(look, CHECK_MS).unref();
  }

  return {
    state: () => state,
    /** The one thing to do next: check, download or install. */
    async act() {
      if (!state.enabled || state.status === "checking" || state.status === "downloading") return;
      asked = true;
      if (state.status === "downloaded") await install();
      else if (state.availableVersion) await download();
      else await check((e) => fail("check", e));
    },
    /** Quits even when the installer does not start. */
    quitAndInstall() {
      updater.once("error", () => app.quit());
      setTimeout(() => app.quit(), INSTALL_MS).unref();
      updater.quitAndInstall(false, true);
    },
  };
}
