import { useEffect, useState } from "react";
import type { CompanionStatus, ExternalAppId, RpcResult, UserConfig } from "@elabox/protocol";
import { copyText } from "./compat.ts";
import { DevicesSurface } from "./Devices.tsx";
import { desktop, rpc } from "./rpc.ts";
import { Icon, Modal, Segmented, shortcut, toast, useAccess, type ThemeChoice } from "./ui.tsx";
import { plural, tr, trError, type Locale, type Words } from "./i18n.ts";

export type SettingsTab = "general" | "connection" | "relay";

const TABS: { id: SettingsTab; label: Words }[] = [
  { id: "general", label: ["外観", "Appearance"] },
  { id: "connection", label: ["eLabFTW と外部アプリ", "eLabFTW and apps"] },
  { id: "relay", label: ["ほかの端末", "Other devices"] },
];
type Folder = "notesDir" | "researchRoot";
const FOLDERS: { key: Folder; label: Words }[] = [
  { key: "notesDir", label: ["ノートのフォルダ", "Notes folder"] },
  { key: "researchRoot", label: ["研究フォルダ", "Research folder"] },
];

/** The two folders of this computer (the host's own window only). */
function Folders({ session }: { session: RpcResult<"session.info"> | null }) {
  const [saved, setSaved] = useState<RpcResult<"config.get"> | null>(null);
  const [draft, setDraft] = useState<Pick<UserConfig, Folder>>({ notesDir: null, researchRoot: null });
  const [error, setError] = useState<string | null>(null);
  const take = (c: RpcResult<"config.get">) => {
    setSaved(c);
    setDraft({ notesDir: c.notesDir, researchRoot: c.researchRoot });
  };
  useEffect(() => {
    rpc("config.get", {}).then(take, (e: Error) => setError(e.message));
  }, []);
  const changed = FOLDERS.filter(({ key }) => saved && draft[key] !== saved[key]);
  const pickFolder = desktop()?.pickFolder;
  const pick = async (key: Folder) => {
    const dir = await pickFolder!(draft[key] ?? undefined);
    if (dir !== null) setDraft((d) => ({ ...d, [key]: dir }));
  };
  const save = () => {
    setError(null);
    rpc("config.set", Object.fromEntries(changed.map(({ key }) => [key, draft[key]]))).then(take, (e: Error) =>
      setError(e.message),
    );
  };
  return (
    <section className="set-section">
      <h3>{tr("フォルダ", "Folders")}</h3>
      {FOLDERS.map(({ key, label }) => (
        <label key={key} className="field">
          <span>{tr(...label)}</span>
          <div className="folder">
            <input
              value={draft[key] ?? ""}
              placeholder="/…"
              spellCheck={false}
              disabled={!saved}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.value.trim() || null })}
            />
            {pickFolder && (
              <button type="button" className="btn" disabled={!saved} onClick={() => void pick(key)}>
                {tr("選択…", "Choose…")}
              </button>
            )}
          </div>
        </label>
      ))}
      {session?.research === "disconnected" && (
        <p className="error">
          {tr("研究フォルダのドライブが接続されていません", "The drive of the research folder is not connected")}
        </p>
      )}
      {error && <p className="error">{trError(error)}</p>}
      {saved?.notesDir != null && session?.notesDir != null && saved.notesDir !== session.notesDir && (
        <p className="faint">
          {tr("ノートのフォルダは次の起動から切り替わります", "The notes folder changes the next time elabox starts")}
        </p>
      )}
      <button type="button" className="btn" disabled={!changed.length} onClick={save}>
        {tr("保存", "Save")}
      </button>
    </section>
  );
}

/** Whether this computer asks the registries about papers, for itself and for every device. */
function PaperLookup() {
  const [on, setOn] = useState<boolean>();
  const [error, setError] = useState<string | null>(null);
  const take = (asked: Promise<RpcResult<"config.get">>) =>
    asked.then(
      (c) => setOn(c.paperLookup),
      (e: Error) => setError(e.message),
    );
  useEffect(() => void take(rpc("config.get", {})), []);
  const title = tr("DOI と arXiv の書誌取得", "Look up DOI and arXiv papers");
  return (
    <section className="set-section">
      <h3>{title}</h3>
      <Segmented
        label={title}
        value={on === undefined ? "" : on ? "on" : "off"}
        options={[
          { value: "on", label: tr("オン", "On") },
          { value: "off", label: tr("オフ", "Off") },
        ]}
        disabled={on === undefined}
        onChange={(v) => {
          setError(null);
          void take(rpc("config.set", { paperLookup: v === "on" }));
        }}
      />
      <p className="faint">
        {tr(
          "オンのあいだ、表示したリンクの DOI や arXiv 番号を、この PC から doi.org とその先の登録機関、export.arxiv.org に問い合わせます。オフにすると、ほかの端末で開いたときも問い合わせません。",
          "While on, this PC asks doi.org, the registries behind it and export.arxiv.org about the DOI and arXiv numbers of the links shown. While off, nothing is asked, also for other devices.",
        )}
      </p>
      {error && <p className="error">{trError(error)}</p>}
    </section>
  );
}

export interface SettingsProps {
  tab: SettingsTab;
  onTab: (t: SettingsTab) => void;
  onClose: () => void;
  session: RpcResult<"session.info"> | null;
  themeChoice: ThemeChoice;
  onTheme: (c: ThemeChoice) => void;
  locale: Locale;
  onLocale: (l: Locale) => void;
  /** Links on a line of their own show as cards. */
  bookmarks: boolean;
  onBookmarks: (on: boolean) => void;
  companion: CompanionStatus | null;
  onCompanionChange: (next: CompanionStatus) => void;
  openApp: ExternalAppId;
  onOpenApp: (id: ExternalAppId) => void;
}

/** Each by its own name, whatever language is on. */
const LANGUAGES: { value: Locale; label: string }[] = [
  { value: "ja", label: "日本語" },
  { value: "en", label: "English" },
];
const CLI_SNIPPET = "elabox here --json";

export function SettingsView(p: SettingsProps) {
  const { session, companion } = p;
  const host = useAccess() === "host";
  const tab = host ? p.tab : "general";
  const [busy, setBusy] = useState(false);
  const [skillRes, setSkillRes] = useState<{ written: number; skipped: number } | null>(null);
  const [skillErr, setSkillErr] = useState<string | null>(null);

  const installSkill = async () => {
    setBusy(true);
    setSkillRes(null);
    setSkillErr(null);
    try {
      const res = await rpc("companion.installSkill", {});
      p.onCompanionChange(res.status);
      setSkillRes({ written: res.written.length, skipped: res.skipped.length });
    } catch (e) {
      setSkillErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const skillMsg =
    skillRes &&
    (skillRes.skipped > 0
      ? skillRes.written > 0
        ? tr(
            `${skillRes.written} 件を更新し、手動管理の ${skillRes.skipped} 件は残しました`,
            `Updated ${plural(skillRes.written, "skill")} and kept ${skillRes.skipped} managed by hand`,
          )
        : tr(
            "手動管理の SKILL.md を残しました。上書きは elabox skills install --replace",
            "Kept the SKILL.md managed by hand. To overwrite it: elabox skills install --replace",
          )
      : tr(
          `${skillRes.written} 件のスキルをインストール / 更新しました`,
          `Installed or updated ${plural(skillRes.written, "skill")}`,
        ));

  const copy = (text: string) =>
    void copyText(text).then((ok) =>
      toast(ok ? tr("コピーしました", "Copied") : tr("コピーできませんでした", "Could not copy")),
    );

  return (
    <Modal title={tr("設定", "Settings")} className="set" onClose={p.onClose}>
      <nav className="settings-nav" role="tablist" aria-label={tr("設定", "Settings")}>
        {TABS.filter((t) => host || t.id === "general").map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={t.id === tab}
            className={t.id === tab ? "on" : ""}
            onClick={() => p.onTab(t.id)}
          >
            {tr(...t.label)}
          </button>
        ))}
      </nav>
      <div className="settings-main" role="tabpanel">
        {tab === "general" && (
          <>
            <section className="set-section">
              <h3>{tr("言語", "Language")}</h3>
              <Segmented<Locale>
                label={tr("言語", "Language")}
                value={p.locale}
                options={LANGUAGES}
                onChange={p.onLocale}
              />
            </section>
            <section className="set-section">
              <h3>{tr("テーマ", "Theme")}</h3>
              <Segmented
                value={p.themeChoice}
                options={[
                  { value: "system", label: tr("システム", "System") },
                  { value: "dark", label: tr("ダーク", "Dark") },
                  { value: "light", label: tr("ライト", "Light") },
                ]}
                onChange={p.onTheme}
              />
            </section>
            <section className="set-section">
              <h3>{tr("リンクのカード表示", "Show links as cards")}</h3>
              <Segmented
                label={tr("リンクのカード表示", "Show links as cards")}
                value={p.bookmarks ? "on" : "off"}
                options={[
                  { value: "on", label: tr("オン", "On") },
                  { value: "off", label: tr("オフ", "Off") },
                ]}
                onChange={(v) => p.onBookmarks(v === "on")}
              />
            </section>
            {host ? (
              <section className="set-section">
                <h3>
                  {tr("フォルダを開くアプリ", "App to open folders")} <kbd>{shortcut("Shift+O")}</kbd>
                </h3>
                {companion?.apps.length ? (
                  <Segmented
                    value={companion.apps.some((a) => a.id === p.openApp) ? p.openApp : companion.apps[0]!.id}
                    options={companion.apps.map((a) => ({ value: a.id, label: a.label }))}
                    onChange={p.onOpenApp}
                  />
                ) : (
                  <p className="faint">
                    {tr("このマシンに対応アプリが見つかりません。", "No supported app found on this computer.")}
                  </p>
                )}
              </section>
            ) : (
              desktop() && (
                <section className="set-section">
                  <h3>{tr("接続", "Connection")}</h3>
                  <p className="faint">
                    {tr(`「${desktop()!.remote?.name}」に繋いでいます。`, `Connected to “${desktop()!.remote?.name}”.`)}
                  </p>
                  <button type="button" className="btn" onClick={() => void desktop()!.connect(null)}>
                    {tr("接続をやめて、この PC のノートに戻る", "Disconnect and use the notes of this PC")}
                  </button>
                </section>
              )
            )}
          </>
        )}
        {tab === "connection" && (
          <>
            <Folders session={session} />
            <section className="set-section">
              <h3>{tr("サーバー", "Server")}</h3>
              <dl className="set-dl">
                <dt>eLabFTW</dt>
                <dd className="mono">{session?.baseUrl ?? "…"}</dd>
                <dt>{tr("アカウント", "Account")}</dt>
                <dd>
                  {session
                    ? tr(`${session.user}・チーム ${session.team}`, `${session.user} · Team ${session.team}`)
                    : "…"}
                </dd>
                {session && !session.online && (
                  <>
                    <dt>{tr("接続", "Connection")}</dt>
                    <dd>
                      <span className="badge offline">{tr("オフライン", "Offline")}</span>
                    </dd>
                  </>
                )}
              </dl>
            </section>
            <PaperLookup />
            <details className="set-details">
              <summary>{tr("外部エージェント連携", "External agents")}</summary>
              <section className="set-section">
                <header>
                  <h3>{tr("エージェントスキル", "Agent skills")}</h3>
                  <span className="sp" />
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || !companion}
                    onClick={() => void installSkill()}
                  >
                    <Icon name="download" />
                    {busy ? tr("更新中…", "Updating…") : tr("スキルをインストール / 更新", "Install or update skills")}
                  </button>
                </header>
                {skillErr && <p className="error">{trError(skillErr)}</p>}
                {skillMsg && <p className="faint">{skillMsg}</p>}
                <ul className="set-list">
                  {(companion?.skills ?? []).map((sk) => (
                    <li key={sk.path} className="set-skill">
                      <span className="grow mono">{sk.path}</span>
                      <span className={`badge${sk.installed ? (sk.managed ? " idle" : "") : ""}`}>
                        {sk.installed
                          ? sk.managed
                            ? tr("インストール済", "Installed")
                            : tr("手動管理", "Managed by hand")
                          : tr("未インストール", "Not installed")}
                      </span>
                    </li>
                  ))}
                  {companion && companion.skills.length === 0 && (
                    <li className="faint">{tr("検出されたスキル配置先がありません", "No place for skills found")}</li>
                  )}
                </ul>
              </section>
              <section className="set-section">
                <h3>CLI</h3>
                <div className="set-mono">
                  <code>{CLI_SNIPPET}</code>
                  <button type="button" className="btn" onClick={() => copy(CLI_SNIPPET)}>
                    <Icon name="copy" />
                    {tr("コピー", "Copy")}
                  </button>
                </div>
              </section>
              <section className="set-section">
                <h3>{tr("MCP サーバー", "MCP server")}</h3>
                <div className="set-mono">
                  <code>{companion?.mcpCommand ?? "…"}</code>
                  <button
                    type="button"
                    className="btn"
                    disabled={!companion}
                    onClick={() => companion && copy(companion.mcpCommand)}
                  >
                    <Icon name="copy" />
                    {tr("コマンドをコピー", "Copy command")}
                  </button>
                </div>
              </section>
            </details>
          </>
        )}
        {/* unmounting it closes an open pairing window */}
        {tab === "relay" && <DevicesSurface />}
      </div>
    </Modal>
  );
}
