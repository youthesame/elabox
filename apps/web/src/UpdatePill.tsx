import { useEffect, useRef, useState } from "react";
import type { DesktopUpdateState } from "@elabox/protocol";
import { desktop } from "./rpc.ts";
import { Icon, openForm, toast } from "./ui.tsx";
import { tr } from "./i18n.ts";

const plain = (html: string) => new DOMParser().parseFromString(html, "text/html").body.textContent.trim();

/** What the button does next, in words. */
function labelOf({ status, availableVersion, percent, installKind, error }: DesktopUpdateState) {
  const v = `v${availableVersion}`;
  switch (status) {
    case "idle":
      return tr("更新を確認", "Check for updates");
    case "checking":
      return tr("更新を確認中", "Checking for updates");
    case "available":
      return tr(`${v} をダウンロード`, `Download ${v}`);
    case "downloading":
      return tr(`更新をダウンロード中 ${percent ?? 0}%`, `Downloading update ${percent ?? 0}%`);
    case "downloaded":
      return installKind === "restart"
        ? tr(`再起動して ${v} に更新`, `Restart to update to ${v}`)
        : tr(`${v} のインストーラを開く`, `Open ${v} installer`);
    case "error":
      switch (error!.step) {
        case "check":
          return tr("更新を確認できませんでした。もう一度試す", "Could not check for updates. Try again");
        case "download":
          return tr("更新をダウンロードできませんでした。もう一度試す", "Could not download the update. Try again");
        case "open":
          return tr(
            "インストーラを開けませんでした。もう一度ダウンロード",
            "Could not open the installer. Download it again",
          );
      }
  }
}

/** The one button that checks for, downloads and installs a new version of the desktop app; nothing in a browser. */
export function UpdatePill({ onBeforeRestart }: { onBeforeRestart: () => Promise<boolean> }) {
  const update = desktop()?.update;
  const [state, setState] = useState<DesktopUpdateState | null>(null);
  /** The popover was closed with Escape, until the pointer or the focus comes back. */
  const [closed, setClosed] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!update) return;
    const off = update.subscribe(setState);
    void update.get().then(setState);
    return off;
  }, [update]);
  if (!update || !state?.enabled) return null;
  const { status, availableVersion, percent, installKind } = state;
  const busy = status === "checking" || status === "downloading";
  const label = labelOf(state);
  const notes = status === "available" && state.releaseNotes ? plain(state.releaseNotes) : "";

  const press = async () => {
    if (status === "downloaded" && installKind === "restart")
      return openForm({
        title: tr(`v${availableVersion} を適用して再起動しますか`, `Install v${availableVersion} and restart elabox?`),
        submit: tr("再起動", "Restart"),
        fields: [],
        run: async () => {
          if (!(await onBeforeRestart())) throw new Error("ノートを保存できないため、中止しました");
          await update.act();
        },
      });
    await update.act();
    const now = (await update.get())?.status;
    if (now === "error") return;
    if (status === "downloaded")
      toast(
        tr(
          "elabox を終了してから、アプリケーションフォルダの elabox を置き換えてください",
          "Quit elabox, then replace it in the Applications folder",
        ),
      );
    else if (now === "idle") toast(tr("最新の版です", "elabox is up to date"));
  };

  return (
    <span
      className="update"
      onMouseEnter={() => setClosed(false)}
      onFocus={() => setClosed(false)}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        button.current!.focus(); // not the link that goes away
        setClosed(true);
      }}
    >
      <span role="status">
        {status === "available"
          ? tr(`elabox v${availableVersion} があります`, `elabox v${availableVersion} is available`)
          : status === "downloaded" && label}
      </span>
      <button
        ref={button}
        type="button"
        className={`ib${status === "checking" ? " spin" : ""}`}
        title={[label, state.error?.message ?? `v${state.currentVersion}`].join("\n")}
        aria-label={label}
        aria-disabled={busy || undefined} // `disabled` would take the focus away
        onClick={() => !busy && void press()}
      >
        <Icon
          name={
            status === "error"
              ? "alert"
              : status === "available" ||
                  status === "downloading" ||
                  (status === "downloaded" && installKind === "open")
                ? "download"
                : "refresh"
          }
        />
        {status === "available" && <i className="update-dot" />}
        {status === "downloading" && (
          <svg className="update-ring" viewBox="0 0 28 28" aria-hidden="true">
            <circle cx="14" cy="14" r="12" />
            <circle
              cx="14"
              cy="14"
              r="12"
              pathLength={100}
              strokeDasharray={100}
              strokeDashoffset={100 - (percent ?? 0)}
            />
          </svg>
        )}
        {status === "downloaded" && (
          <i className="update-done">
            <Icon name="check" />
          </i>
        )}
      </button>
      {status === "available" && !closed && (
        <div className="update-pop">
          <b>{`v${availableVersion}`}</b>
          {notes && <p>{notes}</p>}
          <a href={state.releaseUrl!} target="_blank" rel="noreferrer">
            {tr("GitHub で見る", "View on GitHub")}
          </a>
        </div>
      )}
    </span>
  );
}
