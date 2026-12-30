import { useEffect, useRef, useState } from "react";
import {
  CF_TOKEN_URL,
  type DeviceAccess,
  type DirectStatus,
  type HostTarget,
  type PreflightCheck,
  type RelayStatus,
  type TailscaleAccess,
} from "@elabox/protocol";
import { copyText } from "./compat.ts";
import { QrCode } from "./qr.tsx";
import { desktop, rpc } from "./rpc.ts";
import { Icon, IconButton, Modal, PopButton, Segmented, isEnter, openForm, toast, useRefresh } from "./ui.tsx";
import { getLocale, timeText, tr, trError, type Words } from "./i18n.ts";

/** `123456` → `123 456`: easier to compare aloud. */
export const fmtSas = (s: string) => `${s.slice(0, 3)} ${s.slice(3)}`;
const fmtTime = (iso: string | null) => (iso ? timeText(iso) : "—");

function Preflight({ allowProbeUrl = false }: { allowProbeUrl?: boolean }) {
  const [checks, setChecks] = useState<PreflightCheck[] | null>(null);
  const [probeUrl, setProbeUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const u = probeUrl.trim();
      setChecks(await rpc("relay.preflight", u ? { probeUrl: u } : {}));
    } catch (e) {
      setChecks(null);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="preflight">
      {allowProbeUrl && (
        <label className="field">
          <span>{tr("既存リレーの URL", "URL of an existing relay")}</span>
          <input
            type="url"
            spellCheck={false}
            placeholder="https://…workers.dev/s/…/"
            value={probeUrl}
            onChange={(e) => setProbeUrl(e.target.value)}
          />
        </label>
      )}
      <button type="button" className="btn" disabled={busy} onClick={() => void run()}>
        <Icon name="check" />
        {busy ? tr("診断中…", "Checking…") : tr("接続診断", "Check connection")}
      </button>
      {error && <p className="error mono">{trError(error)}</p>}
      {checks && (
        <ul className="checks">
          {checks.map((c) => (
            <li key={c.target}>
              <span className={`badge ${c.ok ? "idle" : "conflict"}`}>{c.ok ? "OK" : tr("NG", "Failed")}</span>
              <b>{c.target}</b>
              <span className="faint">{c.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Two steps: make a token, paste it. Pasting deploys. */
function DeployWizard({ onDone }: { onDone: (workersPaid: boolean | null) => void }) {
  const [cfToken, setCfToken] = useState("");
  const [slug, setSlug] = useState("");
  const [accounts, setAccounts] = useState<{ id: string; name: string }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const deploy = async (token: string, accountId?: string) => {
    if (!token || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await rpc("relay.deploy", {
        cfToken: token,
        ...(slug.trim() && { slug: slug.trim() }),
        ...(accountId !== undefined && { accountId }),
      });
      if ("accounts" in r) return setAccounts(r.accounts); // the token waits for the choice
      setCfToken("");
      onDone(r.workersPaid);
    } catch (e) {
      setCfToken(""); // never kept: another try starts with pasting again
      setAccounts(null);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card">
      <ol className="wizard">
        <li>
          <a className="btn" href={CF_TOKEN_URL} target="_blank" rel="noreferrer">
            <Icon name="external" />
            {tr("Cloudflare で API トークンを作成", "Create an API token in Cloudflare")}
          </a>
        </li>
        <li>
          <label className="field">
            <span>{tr("API トークンを貼り付け", "Paste the API token")}</span>
            <input
              type="password"
              name="cfToken"
              autoComplete="off"
              spellCheck={false}
              value={cfToken}
              disabled={busy || accounts !== null}
              onChange={(e) => setCfToken(e.target.value)}
              onPaste={(e) => {
                const token = e.clipboardData.getData("text").trim();
                if (!token) return;
                e.preventDefault();
                setCfToken(token);
                void deploy(token);
              }}
              onKeyDown={(e) => isEnter(e) && void deploy(cfToken.trim())}
            />
          </label>
        </li>
      </ol>
      {accounts && (
        <div role="group" aria-label={tr("Cloudflare アカウント", "Cloudflare account")}>
          <p>{tr("どのアカウントに置きますか", "Which account should hold it?")}</p>
          {accounts.map((a) => (
            <button
              key={a.id}
              type="button"
              className="btn wide"
              disabled={busy}
              onClick={() => void deploy(cfToken, a.id)}
            >
              {a.name}
            </button>
          ))}
        </div>
      )}
      {busy && (
        <p className="m" role="status">
          {tr("準備しています。1 分ほどかかります", "Setting up. This takes about a minute")}
        </p>
      )}
      {error && <p className="error mono">{trError(error)}</p>}
      <details>
        <summary>{tr("詳細設定", "Advanced")}</summary>
        <label className="field">
          <span>{tr("Worker 名", "Worker name")}</span>
          <input
            type="text"
            spellCheck={false}
            placeholder={tr("自動", "Auto")}
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
          />
        </label>
        <Preflight allowProbeUrl />
      </details>
    </div>
  );
}

type Act = (f: () => Promise<unknown>) => Promise<void>;
/** Which devices the pairing dialog speaks to: those on this network, or those that come over the relay. */
type PairingKind = "lan" | "relay";

const accessOptions = (): { value: DeviceAccess; label: string }[] => [
  { value: "read", label: tr("閲覧のみ", "Read only") },
  { value: "operate", label: tr("操作も許可", "Can edit") },
];

/** New devices are let in exactly as long as this dialog is there. */
function Pairing({ kind, st, act, onClose }: { kind: PairingKind; st: RelayStatus; act: Act; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  // leaving by any way, even while the opening is still in flight, closes the window (docs/internals/remote-security.md)
  useEffect(() => {
    const opening = act(() => rpc("relay.pairing", { open: true }));
    return () => void opening.then(() => rpc("relay.pairing", { open: false })).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const copy = async () => {
    setCopied(await copyText(st.pairingUrl!));
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <Modal
      title={tr("新しい端末を受け付けています", "Accepting new devices")}
      onClose={onClose}
      footer={
        <button type="button" className="btn" onClick={onClose}>
          {tr("受付を終了", "Stop accepting")}
        </button>
      }
    >
      <p className="faint">
        {kind === "lan" &&
          tr(
            "相手の PC の「別の PC に接続」で、この PC を選びます。",
            "On the other PC, choose this PC under “Connect to another PC”.",
          )}
        {st.pairing.expiresAt && (
          <>
            {tr("受付は ", "Open until ")}
            <time>{new Date(st.pairing.expiresAt).toLocaleTimeString(getLocale())}</time>
            {tr(" まで。", ".")}
          </>
        )}
      </p>
      {kind === "relay" && st.pairing.open && (
        <>
          <QrCode text={st.pairingUrl!} label={tr("ペアリング用 QR コード", "QR code for pairing")} />
          <div className="copy-url">
            <code title={st.pairingUrl!}>{st.pairingUrl}</code>
            <IconButton
              icon={copied ? "check" : "copy"}
              label={tr("URL をコピー", "Copy URL")}
              onClick={() => void copy()}
            />
          </div>
        </>
      )}
      {st.pairing.pending.map((p) => (
        <div key={p.attemptId} className="sas-card">
          <div className="card-row">
            <b className="grow">{p.name}</b>
            <span className="faint mono" title={p.deviceId}>
              {p.deviceId.slice(0, 8)}
            </span>
          </div>
          <p className="sas" aria-label={tr("確認コード", "Verification code")}>
            {fmtSas(p.sas)}
          </p>
          <p className="faint">
            {tr(
              "端末でも同じ 6 桁であることを確かめてから選んでください。",
              "Check that the device shows the same 6 digits, then choose.",
            )}
          </p>
          <div className="card-actions">
            {(
              [
                ["read", tr("閲覧のみで承認", "Allow read only"), "btn"],
                ["operate", tr("操作も許可", "Allow editing"), "btn"],
                ["reject", tr("拒否", "Deny"), "btn danger"],
              ] as const
            ).map(([decision, label, className]) => (
              <button
                key={decision}
                type="button"
                className={className}
                onClick={() =>
                  void act(() => rpc("relay.decide", { deviceId: p.deviceId, attemptId: p.attemptId, decision }))
                }
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      ))}
    </Modal>
  );
}

const TAILSCALE_STATE: Record<DirectStatus["tailscale"]["state"], Words> = {
  ready: ["接続を受け付けています", "Accepting connections"],
  missing: ["Tailscale が見つかりません", "Tailscale not found"],
  stopped: ["Tailscale が動いていません", "Tailscale is not running"],
  tagged: [
    "この PC は共有またはタグ付きの端末のため使えません",
    "Not available: this PC is shared or tagged in Tailscale",
  ],
  changed: [
    "Tailscale のアカウントが変わったため、受け付けを止めています",
    "Paused, because the Tailscale account has changed",
  ],
  unknown: ["Tailscale の状態を確認できません", "Cannot tell the state of Tailscale"],
};

function TailscaleDevices({ st, busy, act }: { st: DirectStatus; busy: boolean; act: Act }) {
  const { access, state, link, nodes } = st.tailscale;
  const on = access !== "off";
  const allow = (tailscaleAccess: TailscaleAccess) => void act(() => rpc("direct.set", { tailscaleAccess }));
  return (
    <section className="set-section">
      <header>
        <h3>{tr("自分の Tailscale 端末", "My Tailscale devices")}</h3>
        <span className="sp" />
        <Segmented<TailscaleAccess>
          label={tr("自分の Tailscale 端末の権限", "Access of my Tailscale devices")}
          value={access}
          disabled={busy}
          options={[...accessOptions().toReversed(), { value: "off", label: tr("オフ", "Off") }]}
          onChange={allow}
        />
      </header>
      {on && (
        <>
          <p className="st" role="status">
            <i className={`dot${state === "ready" ? " ok" : " no"}`} />
            <span>{tr(...TAILSCALE_STATE[state])}</span>
            {state === "changed" && (
              <button type="button" className="btn" disabled={busy} onClick={() => allow(access)}>
                {tr("いまのアカウントで許可", "Allow with this account")}
              </button>
            )}
          </p>
          {link && (
            <div className="card-actions">
              <button
                type="button"
                className="btn"
                onClick={() =>
                  void copyText(link).then((ok) =>
                    toast(
                      ok ? tr("リンクをコピーしました", "Link copied") : tr("コピーできませんでした", "Could not copy"),
                    ),
                  )
                }
              >
                <Icon name="copy" />
                {tr("リンクをコピー", "Copy link")}
              </button>
              <PopButton
                className="btn ghost"
                panel="qr-pop"
                content={() => (
                  <QrCode
                    text={link}
                    label={tr("スマートフォンで開くリンクの QR コード", "QR code of the link to open on a phone")}
                  />
                )}
              >
                {tr("QR を表示", "Show QR")}
              </PopButton>
            </div>
          )}
          <p className="faint small">
            {tr(
              "共用 PC を同じ Tailscale アカウントに入れている場合は、閲覧のみかオフにします。",
              "If a shared PC uses the same Tailscale account, choose read only or off.",
            )}
          </p>
          {nodes.length > 0 && (
            <ul className="devices">
              {nodes.map((n) => (
                <li key={n.nodeId}>
                  <Icon name="device" />
                  <span className="label">{n.name}</span>
                  {n.connected && <span className="badge idle">{tr("接続中", "Connected")}</span>}
                  {n.access === "blocked" ? (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => void act(() => rpc("direct.setNode", { nodeId: n.nodeId, access: null }))}
                    >
                      {tr("ブロックを解除", "Unblock")}
                    </button>
                  ) : (
                    <>
                      <Segmented<DeviceAccess>
                        label={tr(`${n.name} の権限`, `Access of ${n.name}`)}
                        value={n.access}
                        disabled={busy}
                        options={accessOptions()}
                        onChange={(to) => void act(() => rpc("direct.setNode", { nodeId: n.nodeId, access: to }))}
                      />
                      <button
                        type="button"
                        className="btn ghost danger"
                        disabled={busy}
                        onClick={() => void act(() => rpc("direct.setNode", { nodeId: n.nodeId, access: "blocked" }))}
                      >
                        {tr("ブロック", "Block")}
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function AddDevice({ busy, act, onPair }: { busy: boolean; act: Act; onPair: () => void }) {
  const [access, setAccess] = useState<DeviceAccess>("read");
  const invite = async () => {
    const { code, expiresAt } = await rpc("direct.invite", { access });
    if (!(await copyText(code))) throw new Error("招待コードをコピーできませんでした");
    toast(
      tr(
        `招待コードをコピーしました。1 台、${timeText(expiresAt)} まで`,
        `Invite code copied. For one device, until ${timeText(expiresAt)}`,
      ),
    );
  };
  return (
    <section className="set-section">
      <h3>{tr("別の端末を追加", "Add a device")}</h3>
      <div className="card-actions">
        <button type="button" className="btn" disabled={busy} onClick={onPair}>
          {tr("受付を開始", "Start accepting")}
        </button>
        <span className="sp" />
        <Segmented
          label={tr("招待する端末の権限", "Access of the invited device")}
          value={access}
          options={accessOptions()}
          onChange={setAccess}
        />
        <button type="button" className="btn" disabled={busy} onClick={() => void act(invite)}>
          <Icon name="copy" />
          {tr("招待コードをコピー", "Copy invite code")}
        </button>
      </div>
    </section>
  );
}

function Registered({ st, busy, act }: { st: RelayStatus; busy: boolean; act: Act }) {
  return (
    <section className="set-section">
      <h3>{tr("登録済みの端末", "Paired devices")}</h3>
      <ul className="devices">
        {st.devices.map((d) => (
          <li
            key={d.deviceId}
            title={tr(
              `登録 ${fmtTime(d.pairedAt)} · 最終接続 ${fmtTime(d.lastSeenAt)}`,
              `Paired ${fmtTime(d.pairedAt)} · Last seen ${fmtTime(d.lastSeenAt)}`,
            )}
          >
            <Icon name="device" />
            <span className="label">{d.name}</span>
            <Segmented<DeviceAccess>
              label={tr(`${d.name} の権限`, `Access of ${d.name}`)}
              value={d.access}
              disabled={busy}
              options={accessOptions()}
              onChange={(access) => void act(() => rpc("relay.setAccess", { deviceId: d.deviceId, access }))}
            />
            <button
              type="button"
              className="btn ghost danger"
              onClick={() =>
                openForm({
                  title: tr(`${d.name} の登録を解除`, `Remove ${d.name}`),
                  submit: tr("解除", "Remove"),
                  fields: [],
                  run: () => act(() => rpc("relay.revoke", { deviceId: d.deviceId })),
                })
              }
            >
              {tr("解除", "Remove")}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The computers there are now, by name; what is not found is pasted. */
function ConnectDialog({ onClose }: { onClose: () => void }) {
  const [found, setFound] = useState<HostTarget[] | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const scan = () => {
    setFound(null);
    desktop()!.discover!().then(setFound, (e: Error) => {
      setFound([]);
      setError(e.message);
    });
  };
  useEffect(scan, []);
  const go = (to: HostTarget | string) => {
    setError(null);
    desktop()!
      .connect(to)
      .catch((e: Error) => setError(e.message));
  };
  return (
    <Modal title={tr("別の PC に接続", "Connect to another PC")} onClose={onClose}>
      <p className="faint">{tr("接続するとアプリが再起動します。", "Connecting restarts the app.")}</p>
      {found === null && (
        <p className="m" role="status">
          {tr("探しています", "Searching")}
        </p>
      )}
      <ul className="devices">
        {found?.map((t) => (
          <li key={t.fp + String(t.tailscale)}>
            <Icon name="device" />
            <span className="label">
              {t.name}
              <small>{t.tailscale ? "Tailscale" : tr("同じネットワーク", "Same network")}</small>
            </span>
            <button type="button" className="btn primary" onClick={() => go(t)}>
              {tr("接続", "Connect")}
            </button>
          </li>
        ))}
      </ul>
      {found?.length === 0 && (
        <p className="faint">
          {tr(
            "見つかりません。相手の PC の「ほかの端末からの接続」と受付を確かめてください。",
            "None found. On the other PC, check “Connections from other devices” and that it accepts new devices.",
          )}
        </p>
      )}
      {found && (
        <div className="card-actions">
          <button type="button" className="btn" onClick={scan}>
            <Icon name="refresh" />
            {tr("もう一度探す", "Search again")}
          </button>
        </div>
      )}
      <details>
        <summary>{tr("一覧に表示されない場合", "Not in the list?")}</summary>
        <label className="field">
          <span>
            {tr(
              "招待コードか、Cloudflare リレーのペアリングリンク",
              "Invite code, or pairing link of the Cloudflare relay",
            )}
          </span>
          <input
            value={text}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => isEnter(e) && go(text)}
          />
        </label>
        <button type="button" className="btn" disabled={!text.trim()} onClick={() => go(text)}>
          {tr("接続", "Connect")}
        </button>
      </details>
      {error && <p className="error">{trError(error)}</p>}
    </Modal>
  );
}

function Relay({
  st,
  busy,
  act,
  onPair,
  refresh,
}: {
  st: RelayStatus;
  busy: boolean;
  act: Act;
  onPair: () => void;
  refresh: () => void;
}) {
  /** Set once deployed from here. */
  const [workersPaid, setWorkersPaid] = useState<boolean | null>(null);
  if (!st.workerUrl)
    return (
      <DeployWizard
        onDone={(paid) => {
          setWorkersPaid(paid);
          refresh();
          onPair();
        }}
      />
    );
  return (
    <div className="card">
      {st.error && <p className="error mono">{trError(st.error)}</p>}
      <div className="card-row">
        <span className="grow mono small" title={st.workerUrl}>
          {new URL(st.workerUrl).host}
        </span>
        {!st.connected && <span className="badge conflict">{tr("未接続", "Not connected")}</span>}
        <button type="button" className="btn primary" onClick={onPair}>
          {tr("端末をペアリング", "Pair a device")}
        </button>
      </div>
      <p className="faint small">
        {tr("母艦の指紋", "Host fingerprint")} <code>{st.fingerprint.slice(0, 16)}…</code> ·{" "}
        {tr("画面の世代", "App version")} {st.spa.gen ?? "—"}
        {workersPaid === false && " · Workers Free"}
      </p>
      <div className="card-actions">
        <button type="button" className="btn" disabled={busy} onClick={() => void act(() => rpc("relay.sync", {}))}>
          <Icon name="refresh" />
          {tr("再同期", "Sync again")}
        </button>
        <button
          type="button"
          className="btn danger"
          disabled={busy}
          onClick={() =>
            openForm({
              title: tr("リレーとの接続を解除", "Disconnect the relay"),
              submit: tr("接続解除", "Disconnect"),
              fields: [],
              hint: () => tr("Cloudflare 上の Worker は残ります。", "The Worker stays on Cloudflare."),
              run: () => act(() => rpc("relay.disconnect", {})),
            })
          }
        >
          {tr("接続解除", "Disconnect")}
        </button>
      </div>
      <Preflight />
    </div>
  );
}

export function DevicesSurface() {
  const changed = (ev: { type: string }) => ev.type === "relay.changed";
  const [direct, refreshDirect, directError] = useRefresh(() => rpc("direct.status", {}), [], changed);
  const [st, refreshRelay, relayError] = useRefresh(() => rpc("relay.status", {}), [], changed);
  const [pairing, setPairing] = useState<PairingKind | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = () => {
    refreshDirect();
    refreshRelay();
  };
  const act: Act = async (p) => {
    setBusy(true);
    setError(null);
    try {
      await p();
      refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // the host ends the window by itself after 10 minutes
  const wasOpen = useRef(false);
  const open = st?.pairing.open === true;
  useEffect(() => {
    if (wasOpen.current && !open) setPairing(null);
    wasOpen.current = open;
  }, [open]);
  const problem = error ?? directError ?? relayError ?? direct?.error;
  return (
    <>
      {problem && <p className="error">{trError(problem)}</p>}
      {direct && (
        <section className="set-section">
          <header>
            <h3>{tr("ほかの端末からの接続", "Connections from other devices")}</h3>
            <span className="sp" />
            <Segmented<"on" | "off">
              label={tr("ほかの端末からの接続", "Connections from other devices")}
              value={direct.enabled ? "on" : "off"}
              disabled={busy}
              options={[
                { value: "on", label: tr("オン", "On") },
                { value: "off", label: tr("オフ", "Off") },
              ]}
              onChange={(v) => void act(() => rpc("direct.set", { enabled: v === "on" }))}
            />
          </header>
        </section>
      )}
      {direct?.enabled && (
        <>
          <TailscaleDevices st={direct} busy={busy} act={act} />
          <AddDevice busy={busy} act={act} onPair={() => setPairing("lan")} />
        </>
      )}
      {st && st.devices.length > 0 && <Registered st={st} busy={busy} act={act} />}
      {desktop()?.discover && (
        <section className="set-section">
          <header>
            <h3>{tr("別の PC に接続", "Connect to another PC")}</h3>
            <span className="sp" />
            <button type="button" className="btn" onClick={() => setConnecting(true)}>
              {tr("PC を探す", "Find a PC")}
            </button>
          </header>
        </section>
      )}
      {st && (
        <details className="set-details">
          <summary>{tr("Cloudflare リレー", "Cloudflare relay")}</summary>
          <Relay st={st} busy={busy} act={act} onPair={() => setPairing("relay")} refresh={refresh} />
        </details>
      )}
      {st && pairing && (pairing === "lan" || st.pairingUrl) && (
        <Pairing kind={pairing} st={st} act={act} onClose={() => setPairing(null)} />
      )}
      {connecting && <ConnectDialog onClose={() => setConnecting(false)} />}
    </>
  );
}
