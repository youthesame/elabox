import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { HostTarget } from "@elabox/protocol";
import { App } from "./App.tsx";
import { copyText } from "./compat.ts";
import { fmtSas } from "./Devices.tsx";
import {
  DeviceSession,
  deviceName,
  isIos,
  isStandalone,
  memoryKv,
  openKv,
  parsePairing,
  relayBase,
  routesTo,
  storeKey,
  type Paired,
  type SessionState,
} from "./remote.ts";
import { forgetStructures } from "./Molecule.tsx";
import { closedTransport, desktop, forgetThumbs, setTransport } from "./rpc.ts";
import { AccessCtx, Icon, StorageCtx, ThemeCtx, isEnter, useLocaleChoice, useThemeChoice } from "./ui.tsx";
import { tr, trError, useLocale } from "./i18n.ts";

/** The host to connect to. A page of the relay may have been opened without its fingerprint. */
export type Host = Omit<HostTarget, "fp"> & { fp: string | null };
/** The host that serves this page inside the user's own tailnet: nothing to pair. */
export const TAILNET = "tailnet";

export const OFFLINE_BANNER = "母艦と切断中です。手元の控えを表示しています";

type Phase =
  | { k: "loading" }
  | { k: "install"; link: string }
  | { k: "paste"; error?: string }
  | { k: "session"; paired: boolean };

function Paste({ onLink, error }: { onLink: (fp: string) => void; error?: string }) {
  const [v, setV] = useState("");
  const [bad, setBad] = useState(false);
  const go = (text: string) => {
    const fp = parsePairing(text);
    setBad(fp === null);
    if (fp) onLink(fp);
  };
  return (
    <div className="m-card">
      <h2>{tr("母艦と接続", "Connect to the host")}</h2>
      <p className="faint">
        {tr(
          <>
            母艦の <b>設定 → ほかの端末 → Cloudflare リレー</b> で「端末をペアリング」を開き、リンクを貼り付けます。
          </>,
          <>
            On the host, open <b>Settings → Other devices → Cloudflare relay</b>, choose “Pair a device” and paste the
            link here.
          </>,
        )}
      </p>
      {error && <p className="error">{trError(error)}</p>}
      <textarea
        rows={3}
        spellCheck={false}
        placeholder="https://…/s/…/#…"
        value={v}
        onChange={(e) => setV(e.target.value)}
      />
      {bad && <p className="error">{tr("ペアリングリンクを認識できません。", "This is not a pairing link.")}</p>}
      <div className="card-actions">
        <button type="button" className="btn primary" onClick={() => go(v)}>
          {tr("ペーストして接続", "Connect")}
        </button>
        {navigator.clipboard?.readText && (
          <button
            type="button"
            className="btn"
            onClick={() =>
              void navigator.clipboard.readText().then(
                (t) => {
                  setV(t);
                  go(t);
                },
                () => {},
              )
            }
          >
            {tr("クリップボードから", "From the clipboard")}
          </button>
        )}
      </div>
    </div>
  );
}

/** The host was found on the network and could be anybody's: its 6 digits, read off its own screen, settle that. */
function Verify({ name, onCode }: { name: string; onCode: (code: string) => boolean }) {
  const [v, setV] = useState("");
  const [bad, setBad] = useState(false);
  const go = () => setBad(!onCode(v));
  return (
    <>
      <h2>{tr(`「${name}」に表示された 6 桁を入力`, `Enter the 6 digits shown on “${name}”`)}</h2>
      <p className="faint">
        {tr(
          "相手の PC の 設定 → ほかの端末 に表示されています。",
          "That PC shows them under Settings → Other devices.",
        )}
      </p>
      <input
        className="sas"
        aria-label={tr("確認コード", "Verification code")}
        inputMode="numeric"
        autoComplete="off"
        autoFocus
        maxLength={7}
        value={v}
        onChange={(e) => {
          setV(e.target.value);
          setBad(false);
        }}
        onKeyDown={(e) => isEnter(e) && go()}
      />
      {bad && <p className="error">{tr("コードが一致しません。", "The code does not match.")}</p>}
      <button type="button" className="btn primary" disabled={v.replace(/\D/g, "").length !== 6} onClick={go}>
        {tr("確認", "Verify")}
      </button>
    </>
  );
}

function Page({ children }: { children: ReactNode }) {
  const [theme] = useThemeChoice();
  useLocaleChoice();
  return (
    <ThemeCtx value={theme}>
      <div className="mobile">{children}</div>
    </ThemeCtx>
  );
}

/** Back to being a host with its own notes: only the desktop app can. */
const Leave = () =>
  desktop() && (
    <button type="button" className="btn" onClick={() => void desktop()!.connect(null)}>
      {tr("接続をやめて、この PC のノートに戻る", "Disconnect and use the notes of this PC")}
    </button>
  );

/** The app on another device: let in once by the host `to`, then the same sheets over a `DeviceSession`. */
export function RemoteApp({ to }: { to: Host | typeof TAILNET }) {
  useLocale(); // `App` and `Page` set it, each from the storage of its host
  const host = to === TAILNET ? null : to;
  // on plain http nothing of the notes is written to this device
  const kv = useMemo(() => (host ? openKv() : memoryKv()), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [phase, setPhase] = useState<Phase>({ k: "loading" });
  const [st, setSt] = useState<SessionState | null>(null);
  const session = useRef<DeviceSession | null>(null);
  const scopeKey = useMemo(() => relayBase() ?? "", []);
  const [activeFp, setActiveFp] = useState<string>(host?.fp ?? "");
  const [copied, setCopied] = useState(false);

  const start = (hostFp: string, paired: Paired | null) => {
    session.current?.stop();
    setActiveFp(hostFp);
    const find = desktop()?.find;
    const s = new DeviceSession({
      kv,
      hostFp,
      scopeKey,
      name: deviceName(),
      paired,
      onChange: setSt,
      ...(host
        ? {
            routes: routesTo(host),
            unverified: host.unverified,
            invite: host.invite,
            tailscale: host.tailscale,
            // only the addresses of the tailnet carry its login
            ...(find && !host.tailscale && { find: async () => routesTo({ addrs: await find() }) }),
          }
        : { routes: [`ws://${location.host}/t/ws`], plain: true }),
    });
    session.current = s;
    setTransport(s);
    setPhase({ k: "session", paired: paired !== null });
    if (location.hash) history.replaceState(null, "", location.pathname); // the fingerprint is pinned from here on
    s.start();
  };

  useEffect(() => {
    let live = true;
    void (async () => {
      const fp = host ? (host.fp ?? (await kv.get<string>(`host:${scopeKey}`)) ?? null) : "";
      const p = fp ? await kv.get<Paired>(`device:${storeKey(fp, host?.tailscale)}`) : undefined;
      if (!live) return;
      if (fp === null) setPhase({ k: "paste" });
      // iOS keeps a home-screen app's storage apart from Safari's: pairing here would be lost on install
      else if (host?.relayUrl && !p && isIos() && !isStandalone())
        setPhase({ k: "install", link: `${host.relayUrl}#${fp}` });
      else start(fp, p ?? null);
    })();
    return () => {
      live = false;
      session.current?.stop();
      setTransport(closedTransport);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const conn = st?.conn ?? "connecting";
  const access = st?.access ?? "read";
  useEffect(() => {
    if (access !== "read") return;
    forgetThumbs();
    forgetStructures();
  }, [access]);
  const viewer = phase.k === "session" && (phase.paired || conn === "online") && conn !== "denied";
  useEffect(() => {
    if (conn === "online" && phase.k === "session" && !phase.paired) setPhase({ k: "session", paired: true });
  }, [conn, phase]);

  const retry = () => {
    session.current?.stop();
    session.current = null;
    setTransport(closedTransport);
    setSt(null);
    if (host && !desktop()) setPhase({ k: "paste", error: st?.error ?? undefined });
    else start(host?.fp ?? "", null);
  };

  const storagePrefix = host ? storeKey(activeFp, host.tailscale) : "tailnet";
  if (viewer) {
    return (
      <StorageCtx value={{ prefix: storagePrefix, memory: host === null }}>
        <AccessCtx value={st?.access ?? "read"}>
          <div className="remote">
            {conn === "offline" && (
              <div className="m-banner" role="status">
                <Icon name="alert" />
                {tr(OFFLINE_BANNER, "Disconnected from the host. Showing the copies on this device")}
              </div>
            )}
            <App key={storagePrefix} />
          </div>
        </AccessCtx>
      </StorageCtx>
    );
  }
  return (
    <StorageCtx value={{ prefix: storagePrefix, memory: host === null }}>
      <Page key={storagePrefix}>
        {phase.k === "loading" && <p className="faint pad-x">{tr("読み込んでいます", "Loading")}</p>}
        {phase.k === "install" && (
          <div className="m-card">
            <h2>{tr("ホーム画面に追加", "Add to Home Screen")}</h2>
            <p>
              {tr(
                <>
                  共有ボタンから <b>「ホーム画面に追加」</b> を選び、追加したアプリにペアリングリンクを貼り付けます。
                </>,
                <>
                  From the share button choose <b>“Add to Home Screen”</b>, then paste the pairing link into the new
                  app.
                </>,
              )}
            </p>
            <button type="button" className="btn primary" onClick={() => void copyText(phase.link).then(setCopied)}>
              <Icon name={copied ? "check" : "copy"} />
              {copied ? tr("コピーしました", "Copied") : tr("ペアリングリンクをコピー", "Copy pairing link")}
            </button>
          </div>
        )}
        {phase.k === "paste" && <Paste error={phase.error} onLink={(fp) => start(fp, null)} />}
        {phase.k === "session" && (
          <div className="m-card">
            {conn === "verify" ? (
              <Verify name={host?.name ?? ""} onCode={(code) => session.current?.verify(code) ?? false} />
            ) : conn === "pairing" && !st?.sas ? (
              <>
                <h2>{tr("正しい相手です", "This is the right PC")}</h2>
                <p className="faint">
                  {tr(
                    "相手の PC で、この端末に許可する操作を選んでください。",
                    "On that PC, choose what this device may do.",
                  )}
                </p>
              </>
            ) : conn === "pairing" && st?.sas ? (
              <>
                <h2>{tr("確認コード", "Verification code")}</h2>
                <p className="sas">{fmtSas(st.sas)}</p>
                <p className="faint">
                  {tr(
                    <>
                      母艦に同じ 6 桁が表示されていることを確かめ、母艦で <b>承認</b> してください。
                    </>,
                    <>
                      Check that the host shows the same 6 digits, then <b>allow</b> this device there.
                    </>,
                  )}
                </p>
              </>
            ) : conn === "denied" ? (
              <>
                <h2>{tr("接続できません", "Cannot connect")}</h2>
                <p className="error">{st?.error && trError(st.error)}</p>
                <button type="button" className="btn primary" onClick={retry}>
                  {host && !desktop() ? tr("もう一度ペアリング", "Pair again") : tr("もう一度接続", "Connect again")}
                </button>
              </>
            ) : conn === "offline" ? (
              <>
                <p className="faint">
                  {tr(
                    "母艦がオフラインです。起動すると自動で接続します。",
                    "The host is offline. This connects by itself once it runs.",
                  )}
                </p>
                {st?.error && <p className="error">{trError(st.error)}</p>}
              </>
            ) : (
              <p className="faint">{tr("母艦に接続中…", "Connecting to the host…")}</p>
            )}
          </div>
        )}
        {phase.k !== "loading" && <Leave />}
      </Page>
    </StorageCtx>
  );
}
