import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "./styles.css";
import { App } from "./App.tsx";
import { RemoteApp, TAILNET, type Host } from "./RemoteApp.tsx";
import { onTailnet, parsePairing, relayBase } from "./remote.ts";
import { desktop } from "./rpc.ts";
import { IS_APPLE } from "./ui.tsx";

// Served by the relay (`/s/<url-key>/`): the installable PWA, a client of the host.
const base = relayBase();
if (base) {
  document.head.append(
    Object.assign(document.createElement("link"), { rel: "manifest", href: "manifest.webmanifest" }),
  );
  void navigator.serviceWorker?.register("sw.js", { scope: base }).catch(() => {});
}
if (IS_APPLE && navigator.userAgent.includes("Electron")) document.documentElement.dataset.shell = "mac";
// The desktop app is such a client too once it is connected to another computer, and so is a page of the tailnet.
const to: Host | typeof TAILNET | null = base
  ? { fp: parsePairing(location.hash), name: "", addrs: [], relayUrl: location.origin + base }
  : onTailnet()
    ? TAILNET
    : (desktop()?.remote ?? null);
createRoot(document.getElementById("root")!).render(
  <StrictMode>{to === null ? <App /> : <RemoteApp to={to} />}</StrictMode>,
);
