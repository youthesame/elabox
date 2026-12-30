/** What the desktop app knows of a newer version of itself, as its window shows it. */
export interface DesktopUpdateState {
  enabled: boolean;
  status: "idle" | "checking" | "available" | "downloading" | "downloaded" | "error";
  currentVersion: string;
  availableVersion: string | null;
  /** HTML, as GitHub renders it. */
  releaseNotes: string | null;
  releaseUrl: string | null;
  percent: number | null;
  /** `restart` replaces the app in place; `open` opens the downloaded disk image (macOS without a Developer ID). */
  installKind: "restart" | "open";
  /** What failed last, until the next step starts. */
  error: { step: "check" | "download" | "open"; message: string } | null;
}
