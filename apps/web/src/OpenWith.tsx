import type { CompanionStatus, ExternalAppId } from "@elabox/protocol";
import { copyText } from "./compat.ts";
import { RESEARCH, baseName } from "./files.ts";
import type { IconName } from "./icons.ts";
import { Icon, MenuItem, PopButton, shortcut, toast } from "./ui.tsx";
import { tr } from "./i18n.ts";

const APP_ICON: Record<ExternalAppId, IconName> = {
  t3: "terminal",
  codex: "terminal",
  antigravity: "sparkle",
  claude: "terminal",
  cursor: "code",
  vscode: "codeBlock",
  zed: "codeBlock",
  files: "folder",
};
const folderName = (dir: string) => (dir === "" ? tr("ノートのフォルダ", "Notes folder") : baseName(dir));

/** Opens the one research folder a note refers to at a click; when there are none or several, asks which. */
export function OpenWith({
  info,
  preferred,
  folders,
  recent,
  onSelect,
  onOpen,
  onBrowse,
}: {
  info: CompanionStatus | null;
  preferred: ExternalAppId;
  /** Names of the research folders the note refers to. */
  folders: string[];
  /** Folders opened before, newest first. */
  recent: string[];
  onSelect: (id: ExternalAppId) => void;
  onOpen: (dir: string) => void;
  onBrowse: () => void;
}) {
  if (!info?.apps.length) return null;
  const current = info.apps.find((a) => a.id === preferred) ?? info.apps[0]!;
  const label = tr(`${current.label} で開く`, `Open in ${current.label}`);
  const own = folders.map((f) => RESEARCH + f);
  const only = own.length === 1 ? own[0]! : null;
  const menu = (close: () => void) => {
    const pick = (f: () => void) => () => {
      close();
      f();
    };
    return (
      <>
        <h4>{tr("フォルダ", "Folders")}</h4>
        {[...new Set([...own, "", ...recent])].map((dir) => (
          <MenuItem key={dir} icon="folder" onClick={pick(() => onOpen(dir))}>
            {folderName(dir)}
          </MenuItem>
        ))}
        <MenuItem icon="search" onClick={pick(onBrowse)}>
          {tr("ほかのフォルダ…", "Other folder…")}
        </MenuItem>
        <hr />
        <h4>{tr("アプリ", "Apps")}</h4>
        {info.apps.map((a) => (
          <MenuItem key={a.id} icon={APP_ICON[a.id]} on={a.id === current.id} onClick={() => onSelect(a.id)}>
            {a.label}
          </MenuItem>
        ))}
        <hr />
        <MenuItem
          icon="copy"
          onClick={pick(
            () =>
              void copyText(info.mcpCommand).then((ok) =>
                toast(
                  ok
                    ? tr("MCP コマンドをコピーしました", "MCP command copied")
                    : tr("コピーできませんでした", "Could not copy"),
                ),
              ),
          )}
        >
          {tr("MCP コマンドをコピー", "Copy MCP command")}
        </MenuItem>
      </>
    );
  };
  const face = (
    <>
      <Icon name={APP_ICON[current.id]} />
      <span className="lb">{label}</span>
    </>
  );
  const keys = shortcut("Shift+O");
  return (
    <span className="launch">
      {only === null ? (
        <PopButton
          className="tb"
          label={label}
          title={tr(`開くフォルダを選ぶ (${keys})`, `Choose a folder to open (${keys})`)}
          content={menu}
        >
          {face}
        </PopButton>
      ) : (
        <button
          type="button"
          className="tb"
          title={tr(`${folderName(only)} を開く (${keys})`, `Open ${folderName(only)} (${keys})`)}
          onClick={() => onOpen(only)}
        >
          {face}
        </button>
      )}
      <PopButton className="tb" label={tr("開くフォルダとアプリを選ぶ", "Choose a folder and an app")} content={menu}>
        <Icon name="chevronDown" />
      </PopButton>
    </span>
  );
}
