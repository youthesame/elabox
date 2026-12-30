/**
 * The relay UI in jsdom: the QR code really scans, the host's Settings → ほかの端末 tab drives deploy / pairing
 * / access / revoke without ever keeping the Cloudflare token, and another device pairs (iOS install hand-off,
 * paste box, SAS), then runs the same app over the E2EE session with what the host lets it do.
 */
import { createRoot, type Root } from "react-dom/client";
import jsQR from "jsqr";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  CF_TOKEN_URL,
  fingerprint,
  hostHandshake,
  newIdentity,
  rawPublic,
  type Channel,
  type DirectStatus,
  type Hello,
  type Prove,
  type RelayStatus,
  type RpcMethod,
  type ServerEvent,
} from "@elabox/protocol";
import { setLocale } from "../src/i18n.ts";
import { DevicesSurface } from "../src/Devices.tsx";
import { DialogHost, toast } from "../src/ui.tsx";
import { QrCode } from "../src/qr.tsx";
import { copyText, randomUuid } from "../src/compat.ts";
import { OFFLINE_BANNER, RemoteApp, TAILNET, type Host } from "../src/RemoteApp.tsx";
import { DeviceSession, onTailnet, parsePairing, relayBase, type Kv, type Paired } from "../src/remote.ts";
import { setTransport, type RpcTransport } from "../src/rpc.ts";

const KEY = "AbCdEfGhIjKlMnOpQrStUv";
const BASE = `/s/${KEY}/`;
let root: Root;
let host: HTMLElement;

// updates arrive from WebCrypto and fake sockets outside any act scope, so React's act is not used here:
// every step awaits the DOM it expects instead
const render = async (el: React.ReactNode) => {
  root.render(el);
  await new Promise((r) => setTimeout(r, 0));
};
const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
const tick = () => new Promise((r) => setTimeout(r, 0));
const click = async (el: Element | undefined) => {
  expect(el).toBeDefined();
  el!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await tick();
};
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) as object, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await tick();
};
const until = (f: () => void) => vi.waitFor(f, { timeout: 5000, interval: 10 });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  localStorage.clear();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  root.unmount();
  host.remove();
  setLocale("ja");
  setTransport(null);
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

/** The modules drawn by the rendered `<svg class="qr">`, as an RGBA bitmap jsQR can scan. */
function scan(svg: SVGSVGElement): string | null {
  const size = Number(svg.getAttribute("viewBox")!.split(" ")[2]);
  const scale = 4,
    px = size * scale;
  const data = new Uint8ClampedArray(px * px * 4).fill(255);
  for (const [, x, y] of svg
    .querySelector("path")!
    .getAttribute("d")!
    .matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    for (let dy = 0; dy < scale; dy++)
      for (let dx = 0; dx < scale; dx++) {
        const i = ((Number(y) * scale + dy) * px + Number(x) * scale + dx) * 4;
        data[i] = data[i + 1] = data[i + 2] = 0;
      }
  }
  return jsQR(data, px, px)?.data ?? null;
}

describe("pairing links", () => {
  const fp = "x".repeat(43);
  test("the rendered QR code scans back to the pairing URL", async () => {
    const url = `https://elabox-abc123.lab.workers.dev${BASE}#${fp}`;
    await render(<QrCode text={url} label="QR" />);
    expect(scan($<SVGSVGElement>("svg.qr")!)).toBe(url);
  });

  test("relay mode is only the `/s/<url-key>/` path; a fingerprint is read from a URL, a fragment or bare", () => {
    expect(relayBase(BASE)).toBe(BASE);
    expect(relayBase(`${BASE}index.html`)).toBe(BASE);
    expect(relayBase("/")).toBeNull();
    expect(relayBase("/s/short/")).toBeNull();
    expect(parsePairing(`https://w.lab.workers.dev${BASE}#${fp}`)).toBe(fp);
    expect(parsePairing(` #${fp}\n`)).toBe(fp);
    expect(parsePairing(fp)).toBe(fp);
    expect(parsePairing("https://w.lab.workers.dev/s/x/")).toBeNull();
    expect(parsePairing(`#${fp}y`)).toBeNull();
  });
});

// ---------- host: Settings → ほかの端末 ----------

const status = (over: Partial<RelayStatus> = {}): RelayStatus => ({
  workerUrl: null,
  connected: false,
  error: null,
  fingerprint: "f".repeat(43),
  pairingUrl: null,
  pairing: { open: false, expiresAt: null, pending: [] },
  devices: [],
  spa: { hash: null, gen: null },
  ...over,
});

const direct = (over: Partial<DirectStatus["tailscale"]> = {}, enabled = true): DirectStatus => ({
  enabled,
  port: 41140,
  error: null,
  tailscale: { access: "operate", state: "ready", link: "http://desk.tail1.ts.net:41140/t/", nodes: [], ...over },
});

function mockHost(over: Partial<Record<RpcMethod, (p: never) => unknown>>) {
  const handlers: typeof over = { "direct.status": () => direct({}, false), "relay.status": () => status(), ...over };
  const calls: { method: string; params: unknown }[] = [];
  const t: RpcTransport = {
    async call(method, params) {
      calls.push({ method, params });
      const h = handlers[method];
      if (!h) throw new Error(`no ${method}`);
      return (await h(params as never)) as never;
    },
    subscribe: () => () => {},
  };
  setTransport(t);
  return calls;
}

describe("ほかの端末", () => {
  test("two steps: pasting the token deploys at once, asks for the account if there are several, then shows the QR code", async () => {
    let st = status();
    let attempt = 0;
    const calls = mockHost({
      "relay.status": () => st,
      "relay.preflight": ({ probeUrl }: { probeUrl?: string }) => [
        { target: "HTTPS api.cloudflare.com", ok: true, detail: "HTTP 200" },
        ...(probeUrl ? [{ target: "WSS pre.lab.workers.dev", ok: true, detail: "WebSocket upgraded" }] : []),
      ],
      "relay.deploy": () => {
        if (++attempt === 1) throw new Error("Cloudflare 10063: workers.dev subdomain is required");
        if (attempt === 2)
          return {
            accounts: [
              { id: "a1", name: "Lab" },
              { id: "a2", name: "Private" },
            ],
          };
        st = status({
          workerUrl: "https://elabox-abc.lab.workers.dev",
          connected: true,
          pairingUrl: `https://elabox-abc.lab.workers.dev${BASE}#${"f".repeat(43)}`,
        });
        return { status: st, workersPaid: false };
      },
      "relay.pairing": ({ open }: { open: boolean }) => {
        st = { ...st, pairing: { open, expiresAt: null, pending: [] } };
        return st;
      },
    });
    const paste = async (value: string) => {
      const e = new Event("paste", { bubbles: true, cancelable: true });
      Object.assign(e, { clipboardData: { getData: () => ` ${value}\n` } });
      $('input[name="cfToken"]')!.dispatchEvent(e);
      await tick();
    };
    await render(<DevicesSurface />);
    await until(() => expect($('input[name="cfToken"]')).not.toBeNull());
    expect($("ol.wizard")!.children).toHaveLength(2);
    expect($<HTMLDetailsElement>("details")!.open).toBe(false); // the Worker name and diagnostics are out of the way
    // Pre-deploy WSS diagnostic via optional existing relay URL (S8)
    await type($<HTMLInputElement>('input[type="url"]')!, `https://pre.lab.workers.dev${BASE}`);
    await click(button("接続診断"));
    await until(() => expect(host.textContent).toContain("WSS pre.lab.workers.dev"));
    expect($<HTMLAnchorElement>(`a[href="${CF_TOKEN_URL}"]`)?.textContent).toContain("API トークンを作成");
    const input = $<HTMLInputElement>('input[name="cfToken"]')!;
    expect(input.type).toBe("password");

    await paste("cf-secret-1");
    await until(() => expect(host.textContent).toContain("Cloudflare 10063: workers.dev subdomain is required"));
    expect(input.value).toBe(""); // never kept for a retry: pasted again

    await paste("cf-secret-2");
    await until(() => expect(button("Private")).toBeDefined());
    await click(button("Private"));
    await until(() => expect(document.querySelector(".modal svg.qr")).not.toBeNull());
    expect(scan(document.querySelector<SVGSVGElement>(".modal svg.qr")!)).toBe(st.pairingUrl);
    expect(calls.filter((c) => c.method === "relay.deploy").map((c) => c.params)).toEqual([
      { cfToken: "cf-secret-1" },
      { cfToken: "cf-secret-2" },
      { cfToken: "cf-secret-2", accountId: "a2" },
    ]);
    expect(host.innerHTML).not.toContain("cf-secret");
  });

  test("pairing window with a scannable QR and copyable link, SAS approval for reading or operating, live access changes, and revoke", async () => {
    const url = `https://elabox-abc.lab.workers.dev${BASE}#${"f".repeat(43)}`;
    let st = status({ workerUrl: "https://elabox-abc.lab.workers.dev", connected: true, pairingUrl: url });
    let delayOpen: (() => void) | null = null;
    const calls = mockHost({
      "relay.status": () => st,
      "relay.pairing": async ({ open }: { open: boolean }) => {
        if (open && delayOpen)
          await new Promise<void>((r) => {
            delayOpen = r;
          });
        st = status({
          ...st,
          pairing: {
            open,
            expiresAt: Date.now() + 600_000,
            pending: open ? [{ attemptId: "att1", deviceId: "dev1", name: "iPhone", sas: "042917" }] : [],
          },
        });
        return st;
      },
      "relay.decide": () => {
        st = status({
          ...st,
          pairing: { ...st.pairing, pending: [] },
          devices: [
            { deviceId: "dev1", name: "iPhone", access: "read", pairedAt: new Date().toISOString(), lastSeenAt: null },
          ],
        });
        return st;
      },
      "relay.setAccess": ({ access }: { access: "read" | "operate" }) => {
        st = status({ ...st, devices: st.devices.map((d) => ({ ...d, access })) });
        return st;
      },
      "relay.revoke": () => {
        st = status({ ...st, devices: [] });
        return st;
      },
    });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal(
      "navigator",
      Object.create(navigator, { clipboard: { value: { writeText }, configurable: true } }) as Navigator,
    );
    await render(
      <>
        <DevicesSurface />
        <DialogHost />
      </>,
    );
    await until(() => expect(button("端末をペアリング")).toBeDefined());
    expect($("svg.qr")).toBeNull();

    await click(button("端末をペアリング"));
    await until(() => expect(document.querySelector(".modal svg.qr")).not.toBeNull());
    expect(scan(document.querySelector<SVGSVGElement>(".modal svg.qr")!)).toBe(url);
    expect(document.querySelector(".modal .copy-url code")?.textContent).toBe(url);
    await click(document.querySelector(".modal .copy-url button")!);
    expect(writeText).toHaveBeenCalledWith(url);

    expect(document.querySelector(".modal .sas")?.textContent).toBe("042 917");
    expect([...document.querySelectorAll(".modal .sas-card button")].map((b) => b.textContent)).toEqual([
      "閲覧のみで承認",
      "操作も許可",
      "拒否",
    ]);
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "閲覧のみで承認"));
    await until(() => expect(host.textContent).toContain("登録済みの端末"));
    await until(() => expect($(".devices li")?.textContent).toContain("iPhone"));
    expect(calls.find((c) => c.method === "relay.decide")?.params).toEqual({
      deviceId: "dev1",
      attemptId: "att1",
      decision: "read",
    });
    await click(button("操作も許可"));
    await until(() => expect($('.devices [aria-checked="true"]')?.textContent).toBe("操作も許可"));
    expect(calls.find((c) => c.method === "relay.setAccess")?.params).toEqual({ deviceId: "dev1", access: "operate" });

    // Dismissing the pairing dialog (or unmounting DevicesSurface, even while open is still in flight) closes the host pairing window immediately (S9)
    await click(
      [...document.querySelectorAll<HTMLButtonElement>(".modal button")].find((b) => b.textContent === "受付を終了"),
    );
    await until(() => expect(document.querySelector(".modal svg.qr")).toBeNull());
    expect(calls.filter((c) => c.method === "relay.pairing").at(-1)?.params).toEqual({ open: false });

    delayOpen = () => {};
    await click(button("端末をペアリング"));
    await render(<DialogHost />); // unmount BEFORE relay.pairing({ open: true }) has even resolved!
    (delayOpen as () => void)();
    delayOpen = null;
    await until(() =>
      expect(
        calls
          .filter((c) => c.method === "relay.pairing")
          .map((c) => c.params)
          .slice(-2),
      ).toEqual([{ open: true }, { open: false }]),
    );
    expect(st.pairing.open).toBe(false);

    await render(
      <>
        <DevicesSurface />
        <DialogHost />
      </>,
    );
    await until(() => expect($(".devices li")?.textContent).toContain("iPhone"));
    await click($(".devices .danger")!);
    expect(calls.some((c) => c.method === "relay.revoke")).toBe(false); // asked first, in-app
    await until(() => expect(document.querySelector(".modal")?.textContent).toContain("iPhone の登録を解除"));
    await click(
      [...document.querySelectorAll<HTMLButtonElement>(".modal button")].find((b) => b.textContent === "解除"),
    );
    await until(() => expect($(".devices li")).toBeNull());
    expect(calls.find((c) => c.method === "relay.revoke")?.params).toEqual({ deviceId: "dev1" });
  });

  test("off, there is one switch; on, the user's Tailscale devices come with a link, an access and a block, and an invite code is copied", async () => {
    let st = direct({}, false);
    const node = { nodeId: "n1", name: "phone", access: "operate", own: false, connected: true } as const;
    const calls = mockHost({
      "direct.status": () => st,
      "direct.set": (p: { enabled?: boolean; tailscaleAccess?: "read" }) => {
        st = direct({ access: p.tailscaleAccess ?? "operate", nodes: [node] });
        return st;
      },
      "direct.setNode": ({ access }: { access: "blocked" | null }) => {
        st = direct({ nodes: [{ ...node, access: access ?? "operate" }] });
        return st;
      },
      "direct.invite": () => ({ code: "elabox:abc", expiresAt: Date.now() + 86_400_000 }),
    });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal(
      "navigator",
      Object.create(navigator, { clipboard: { value: { writeText }, configurable: true } }) as Navigator,
    );
    await render(<DevicesSurface />);
    await until(() => expect(button("オン")).toBeDefined());
    expect(host.textContent).not.toMatch(/自分の Tailscale 端末|別の端末を追加|登録済みの端末|別の PC に接続/);
    await click(button("オン"));
    await until(() => expect(host.textContent).toContain("自分の Tailscale 端末"));
    expect(calls.find((c) => c.method === "direct.set")?.params).toEqual({ enabled: true });
    expect(host.textContent).toContain(
      "共用 PC を同じ Tailscale アカウントに入れている場合は、閲覧のみかオフにします。",
    );
    await click(button("リンクをコピー"));
    expect(writeText).toHaveBeenLastCalledWith("http://desk.tail1.ts.net:41140/t/");
    await click(button("ブロック"));
    await until(() => expect(button("ブロックを解除")).toBeDefined());
    expect(calls.find((c) => c.method === "direct.setNode")?.params).toEqual({ nodeId: "n1", access: "blocked" });
    await click(button("招待コードをコピー"));
    await until(() => expect(writeText).toHaveBeenLastCalledWith("elabox:abc"));
    expect(calls.find((c) => c.method === "direct.invite")?.params).toEqual({ access: "read" });

    st = direct({ state: "changed", link: null });
    await render(<DevicesSurface key="again" />);
    await until(() => expect(button("いまのアカウントで許可")).toBeDefined());
    expect(button("リンクをコピー")).toBeUndefined();
    await click(button("いまのアカウントで許可"));
    expect(calls.findLast((c) => c.method === "direct.set")?.params).toEqual({ tailscaleAccess: "operate" });
  });

  test("the desktop app looks for other computers by itself; what it does not find is pasted", async () => {
    const found = { fp: "a".repeat(43), name: "Lab PC", addrs: ["100.64.0.2:41140"], tailscale: true };
    const connect = vi.fn(async (to: unknown) => {
      if (to === "nonsense") throw new Error("招待コードまたはペアリングリンクではありません");
    });
    mockHost({});
    vi.stubGlobal("elaboxDesktop", { remote: null, connect, discover: async () => [found] });
    await render(<DevicesSurface />);
    await until(() => expect(button("PC を探す")).toBeDefined());
    await click(button("PC を探す"));
    const modal = () => document.querySelector(".modal")!;
    await until(() => expect(modal().textContent).toContain("Lab PCTailscale"));
    await click(modal().querySelector(".devices button")!);
    expect(connect).toHaveBeenLastCalledWith(found);
    await type(modal().querySelector("input")!, "nonsense");
    await click(modal().querySelector("details button")!);
    await until(() => expect(modal().textContent).toContain("招待コードまたはペアリングリンクではありません"));
  });
});

describe("a page on plain http", () => {
  test("makes RFC 4122 v4 ids, and copies through a text box where there is no clipboard", async () => {
    const ids = Array.from({ length: 50 }, randomUuid);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(ids).size).toBe(50);
    let copied = "";
    const exec = vi.fn(() => {
      copied = (document.activeElement as HTMLTextAreaElement).value;
      return true;
    });
    vi.stubGlobal(
      "navigator",
      Object.create(navigator, { clipboard: { value: undefined, configurable: true } }) as Navigator,
    );
    Object.assign(document, { execCommand: exec });
    expect(await copyText("http://desk:41140/t/")).toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");
    expect(copied).toBe("http://desk:41140/t/");
    expect(document.querySelector("body > textarea")).toBeNull();
    exec.mockReturnValue(false);
    expect(await copyText("x")).toBe(false);
  });
});

// ---------- the app on another device ----------

/** The host end of the relay, simulated in-process with the real handshake and sealed channel. */
async function simulatedHost(handlers: Partial<Record<RpcMethod, (p: never) => unknown>>) {
  const id = await newIdentity();
  const pub = await rawPublic(id.publicKey);
  const fp = await fingerprint(pub);
  let sock: FakeSocket | null = null;
  let hs: Awaited<ReturnType<typeof hostHandshake>> | null = null;
  let channel: Channel | null = null;
  let sas: string | null = null;
  const calls: { method: RpcMethod; params: unknown }[] = [];
  const urls: string[] = [];
  const push = (m: unknown) => sock?.onmessage?.({ data: JSON.stringify(m) } as MessageEvent);
  class FakeSocket {
    onmessage: ((e: MessageEvent) => void) | null = null;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(url: string) {
      urls.push(url);
      sock = this; // eslint-disable-line @typescript-eslint/no-this-alias
      hs = null;
      channel = null;
      setTimeout(() => {
        this.onopen?.();
        push({ r: "up" });
      }, 0);
    }
    send(frame: string) {
      void (async () => {
        if (!hs) {
          hs = await hostHandshake({ privateKey: id.privateKey, publicKey: pub }, JSON.parse(frame) as Hello);
          push({ d: JSON.stringify(hs.keys) });
          return;
        }
        if (!channel) {
          const v = await hs.verify(JSON.parse(frame) as Prove);
          sas = v.sas;
          push({ d: JSON.stringify(v.accept) });
          channel = v.channel;
          return;
        }
        const ch = channel;
        const req = await ch.open<{ id: number; method: RpcMethod; params: never }>(frame);
        calls.push({ method: req.method, params: req.params });
        const h = handlers[req.method];
        const res = h
          ? { id: req.id, ok: true, result: await h(req.params) }
          : { id: req.id, ok: false, error: "read-only" };
        if (sock !== this || channel !== ch) return;
        push({ d: await ch.seal(res) });
      })();
    }
    close() {
      this.onclose?.();
    }
  }
  vi.stubGlobal("WebSocket", FakeSocket);
  return {
    fp,
    calls,
    urls,
    sas: () => sas,
    /** Approve, or change what the device may do. */
    ready: async (access: "read" | "operate") => push({ d: await channel!.seal({ ready: true, access }) }),
    revoke: async () => push({ d: await channel!.seal({ denied: "revoked" }) }),
    up: () => {
      hs = channel = sas = null;
      push({ r: "up" });
    },
    event: async (e: ServerEvent) => push({ d: await channel!.seal({ event: e }) }),
    down: () => push({ r: "down" }),
  };
}

const NOTE =
  "---\ntitle: Remote Alpha\ncategory: Synthesis\ntags: [MOF]\n---\n\nYield **83 %**.\n\n<img SRC = 'assets/fig.png'>\n\n[download fig](assets/fig.png)\n";
const EVIL = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
/** Two chunks. */
const FIG = Buffer.alloc(1024 * 1024 + 5, 7);
const phoneHandlers = {
  "session.info": () => ({
    baseUrl: "https://elab.example",
    notesDir: null,
    research: "connected",
    user: "Owner",
    userid: 1,
    team: 1,
    online: true,
  }),
  catalog: () => ({ categories: [], statuses: [] }),
  "attachments.list": () => ({ local: [], remote: [] }),
  "remote.refresh": () => ({ count: 0 }),
  "notes.list": () => [
    {
      path: "exp/a.md",
      title: "Remote Alpha",
      status: "published",
      entityType: "experiments",
      entityId: 12,
      modifiedAt: "2026-12-20T00:00:00Z",
      meta: {},
      folders: ["261224_acene"],
      refs: [],
    },
  ],
  "notes.open": () => ({
    path: "exp/a.md",
    text: NOTE,
    sha256: "s1",
    meta: { title: "Remote Alpha", category: "Synthesis", tags: ["MOF"] },
    summary: {
      path: "exp/a.md",
      title: "Remote Alpha",
      status: "published",
      entityType: "experiments",
      entityId: 12,
      modifiedAt: "2026-12-20T00:00:00Z",
      meta: {},
      folders: [],
      refs: [],
    },
    assets: [{ relPath: "exp/assets/fig.png", sha256: "p", size: 4 }],
  }),
  "steps.list": () => [
    { id: 1, localIndex: null, body: "Weigh ZrCl4", finished: true, pending: false, phase: "remote" },
    { id: null, localIndex: 0, body: "Reflux 24 h", finished: false, pending: true, phase: "creating" },
  ],
  "comments.list": () => [
    { id: 5, comment: "Check the\nZr yield", fullname: "Dr. B", created_at: "2026-12-08 09:30:00" },
  ],
  "remote.list": ({ entityType }: { entityType: string }) =>
    entityType === "items"
      ? []
      : [
          {
            id: 7,
            entityType: "experiments",
            title: "SVG Entry",
            modifiedAt: "2026-12-09",
            fullname: "Dr. A",
            userid: 1,
            locked: false,
            canWrite: true,
            categoryTitle: null,
            statusTitle: null,
            tags: [],
            pinned: false,
          },
        ],
  "remote.view": () => ({
    entity: {
      id: 7,
      title: "SVG Entry",
      body: "<p>svg</p>",
      content_type: 1,
      modified_at: "2026-12-09",
      fullname: "Dr. A",
      locked: 0,
      tags_decoded: [],
      uploads: [{ id: 99, real_name: "evil.svg", long_name: "l.svg", filesize: 32, storage: 1 }],
    },
    html: "<p>svg</p>",
    source: "live",
    pinnedAt: null,
    savedUploadIds: [],
  }),
  "asset.get": (p: { path?: string; uploadId?: number; offset: number; length: number }) => {
    const whole = p.uploadId === 99 ? Buffer.from(EVIL) : FIG;
    return {
      type: p.uploadId === 99 ? "image/svg+xml" : "image/png",
      base64: whole.subarray(p.offset, p.offset + p.length).toString("base64"),
      size: whole.length,
      version: "v1",
    };
  },
  search: () => [],
} as Partial<Record<RpcMethod, (p: never) => unknown>>;

/** The relay's page as `main.tsx` hands it over. */
const relayHost = (): Host => ({
  fp: parsePairing(location.hash),
  name: "",
  addrs: [],
  relayUrl: location.origin + BASE,
});

describe("relay PWA", () => {
  test("iOS Safari (not installed): hand off to the home-screen app instead of pairing in a throwaway store", async () => {
    const sim = await simulatedHost(phoneHandlers);
    const copyWriteText = vi.fn(async () => {});
    vi.stubGlobal(
      "navigator",
      Object.create(navigator, {
        userAgent: {
          value:
            "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
          configurable: true,
        },
        clipboard: { value: { writeText: copyWriteText }, configurable: true },
      }) as Navigator,
    );
    history.replaceState(null, "", `${BASE}#${sim.fp}`);
    await render(<RemoteApp to={relayHost()} />);
    await until(() => expect(host.textContent).toContain("ホーム画面に追加"));
    await click(button("ペアリングリンクをコピー"));
    expect(copyWriteText).toHaveBeenCalledWith(`${location.origin}${BASE}#${sim.fp}`);
    expect(sim.sas()).toBeNull(); // nothing was sent to the relay
  });

  test("installed app without a link: the paste box rejects garbage and connects with a pasted pairing link", async () => {
    const sim = await simulatedHost(phoneHandlers);
    history.replaceState(null, "", BASE);
    await render(<RemoteApp to={relayHost()} />);
    await until(() => expect(button("ペーストして接続")).toBeDefined());
    const box = $<HTMLTextAreaElement>("textarea")!;
    await type(box, "hello");
    await click(button("ペーストして接続"));
    expect(host.textContent).toContain("認識できません");
    await type(box, `https://elabox-abc.lab.workers.dev${BASE}#${sim.fp}`);
    await click(button("ペーストして接続"));
    await until(() => expect($(".sas")?.textContent).toBe(`${sim.sas()!.slice(0, 3)} ${sim.sas()!.slice(3)}`));
  });

  test("in English: the way in, what goes wrong on it, and the choice in the settings of a device that may only read", async () => {
    const sim = await simulatedHost(phoneHandlers);
    history.replaceState(null, "", BASE);
    await render(<RemoteApp to={relayHost()} />);
    await until(() => expect(button("ペーストして接続")).toBeDefined());
    setLocale("en");
    toast(""); // takes the place of what another test left on the screen
    await until(() => expect(button("Connect")).toBeDefined());
    await type($<HTMLTextAreaElement>("textarea")!, "hello");
    await click(button("Connect"));
    expect(host.textContent).toContain("This is not a pairing link.");
    expect(host.textContent).not.toMatch(/[\u3040-\u30ff\u3400-\u9fff]/);
    await type($<HTMLTextAreaElement>("textarea")!, `https://elabox-abc.lab.workers.dev${BASE}#${sim.fp}`);
    await click(button("Connect"));
    await until(() => expect(sim.sas()).not.toBeNull());
    await sim.ready("read");
    await until(() => expect(button("Remote Alpha")).toBeDefined());
    window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true }));
    const choice = (label: string) =>
      [...document.querySelectorAll(".settings-main button")].find((b) => b.textContent === label);
    await until(() => expect(choice("English")).toBeDefined());
    await click(choice("English"));
    await until(() => expect(document.querySelector(".modal h2")!.textContent).toBe("Settings"));
    expect(document.body.textContent!.replace("日本語", "")).not.toMatch(/[\u3040-\u30ff\u3400-\u9fff]/);
    expect(Object.keys(localStorage).filter((k) => k.endsWith(":elabox.locale"))).not.toEqual([]); // by host, like the theme
  });

  /** Pair at a link and be let in. */
  const enter = async (access: "read" | "operate", over: typeof phoneHandlers = {}) => {
    const sim = await simulatedHost({ ...phoneHandlers, ...over });
    history.replaceState(null, "", `${BASE}#${sim.fp}`);
    await render(<RemoteApp to={relayHost()} />);
    await until(() => expect($(".sas")?.textContent?.replace(" ", "")).toBe(sim.sas()));
    expect(location.hash).toBe(""); // the fingerprint is pinned; the link is not left in history
    await sim.ready(access);
    await until(() => expect(button("Remote Alpha")).toBeDefined());
    return sim;
  };
  const called = (sim: Awaited<ReturnType<typeof simulatedHost>>, m: RpcMethod) =>
    sim.calls.filter((c) => c.method === m);

  test("a device that may read gets the same app without a single control that writes, and images as data: URLs", async () => {
    const sim = await enter("read");
    const winOpen = vi.spyOn(window, "open");
    expect($(".side.over")).toBeNull(); // wide: two panes, as on the host
    for (const label of ["新しいノート", "研究フォルダ"]) expect(button(label)).toBeUndefined();
    await click(button("Remote Alpha"));
    await until(() => expect($("h1.title")?.textContent).toBe("Remote Alpha"));
    expect($(".main .bar")!.textContent).toContain("閲覧のみ");
    expect($(".tiptap")).toBeNull();
    await until(() => expect($(".timeline b")?.textContent).toBe("Dr. B"));
    expect($(".timeline p")?.textContent).toBe("Check the\nZr yield");
    await until(() => expect(host.querySelectorAll(".step")).toHaveLength(2));
    expect([...host.querySelectorAll<HTMLButtonElement>(".step")].every((b) => b.disabled)).toBe(true);
    expect($(".main input, .main textarea")).toBeNull();
    // chunks are joined into one image; the link to the same file stays a link of the app
    const doc = $<HTMLIFrameElement>("iframe.html-body")!;
    await until(() => expect(doc.srcdoc).toContain(`data:image/png;base64,${FIG.toString("base64")}`));
    expect(doc.srcdoc).toContain('href="/asset?path=exp%2Fassets%2Ffig.png');
    expect(called(sim, "asset.get").map((c) => (c.params as { offset: number }).offset)).toEqual([0, 1024 * 1024 - 1]);
    expect(doc.getAttribute("sandbox")).toBe("allow-same-origin");
    expect(doc.srcdoc).toContain("<strong>83 %</strong>");

    // an SVG attached to an entry is only ever drawn by <img> or saved as inert bytes
    const blobs: string[] = [];
    URL.createObjectURL = vi.fn((b: Blob) => `blob:test/${blobs.push(b.type)}`);
    URL.revokeObjectURL = vi.fn();
    await click(button("SVG Entry"));
    await until(() => expect(button("evil.svg")).toBeDefined());
    expect(button("編集する")).toBeUndefined();
    await click($('[aria-label="evil.svg をこの端末にダウンロード"]')!);
    await until(() => expect(blobs).toEqual(["application/octet-stream"]));
    expect(winOpen).not.toHaveBeenCalled();
    for (const m of ["ui.report", "companion.status", "remote.refresh", "notes.save"] as const)
      expect(called(sim, m), m).toEqual([]);
  });

  test("allowed to operate while connected, it edits and saves; taken back, it only reads again; files copied as uploads", async () => {
    let text = NOTE;
    const chunks: { offset: number; done: boolean; name: string; dir: string }[] = [];
    const open = phoneHandlers["notes.open"]! as unknown as () => object;
    let allowSave = true;
    const sim = await enter("read", {
      "notes.open": () => ({ ...open(), text, sha256: `s${text.length}` }),
      "notes.save": (p: { text: string }) => {
        if (!allowSave) throw new Error("notes.save: this device may only read");
        text = p.text;
        return { ok: true, sha256: `s${text.length}` };
      },
      "asset.put": (p: { offset: number; done: boolean; name: string; dir: string; base64: string }) => {
        chunks.push({ offset: p.offset, done: p.done, name: p.name, dir: p.dir });
        return p.done ? { ok: true, path: `${p.dir}/${p.name}`, name: p.name, size: 1 } : null;
      },
    });
    Object.assign(Range.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
    await click(button("Remote Alpha"));
    await until(() => expect($("h1.title")?.textContent).toBe("Remote Alpha"));

    await sim.ready("operate");
    await until(() => expect($("textarea.title")).not.toBeNull());
    expect(button("新しいノート") ?? $('[aria-label="新しいノート"]')).toBeTruthy();
    expect($(".launch")).toBeNull(); // programs of the host stay on the host
    await type($<HTMLTextAreaElement>("textarea.title")!, "Remote Beta");
    await until(() => expect(text).toContain("title: Remote Beta"));

    // a dropped file is uploaded in chunks, whatever its path on this device
    const pathForFile = vi.fn(() => "/Users/me/secret/big.csv");
    vi.stubGlobal("elaboxDesktop", { pathForFile, remote: { fp: sim.fp } });
    const big = new File([new Uint8Array(1024 * 1024 + 1)], "big.csv");
    const e = new Event("drop", { bubbles: true, cancelable: true });
    const items = [{ kind: "file", getAsFile: () => big }];
    Object.assign(e, { dataTransfer: { types: ["Files"], items, files: [big], getData: () => "" } });
    $(".note-editor .scroll")!.dispatchEvent(e);
    await until(() => expect(text).toContain("assets/big.csv"));
    expect(chunks).toEqual([
      { offset: 0, done: false, name: "big.csv", dir: "exp/assets" },
      { offset: 1024 * 1024, done: true, name: "big.csv", dir: "exp/assets" },
    ]);
    expect(pathForFile).not.toHaveBeenCalled();
    expect(called(sim, "files.ref")).toEqual([]);

    // M10: downgrading while an edit is still unsaved freezes the editor in place with a protective banner instead of discarding text
    allowSave = false;
    await type($<HTMLTextAreaElement>("textarea.title")!, "Unsaved Draft");
    await new Promise((r) => setTimeout(r, 50));
    await sim.ready("read");
    await until(() => expect(host.textContent).toContain("未保存の内容は残っています"));
    expect($<HTMLTextAreaElement>("textarea.title")!.readOnly).toBe(true);
    expect($<HTMLTextAreaElement>("textarea.title")!.value).toBe("Unsaved Draft");
    expect(button("eLabFTW に反映")).toBeUndefined();
    expect($(".main .bar")!.textContent).toContain("閲覧のみ");
    expect($(".note-editor .meta")!.querySelector("button")).toBeNull(); // the same line, only to read
    expect($(".table-bar")).toBeNull();
    await click($(".note-editor .tail")!);
    expect($(".popv")).toBeNull();
  });

  test("on a phone one sheet at a time: the list is there until a note is opened", async () => {
    vi.stubGlobal("innerWidth", 390);
    await enter("read");
    expect($(".side.over")).not.toBeNull();
    await click(button("Remote Alpha"));
    await until(() => expect($("h1.title")?.textContent).toBe("Remote Alpha"));
    expect($(".side.over")).toBeNull();
  });

  test("away from the host the notes stay readable; revoked, nothing of them is left", async () => {
    const sim = await enter("read");
    expect(host.textContent).not.toContain(OFFLINE_BANNER);
    sim.down();
    await until(() => expect($(".m-banner")?.textContent).toContain(OFFLINE_BANNER));
    expect(button("Remote Alpha")).toBeDefined(); // still listed from the cache
    sim.up();
    await until(() => expect(sim.sas()).not.toBeNull());
    await sim.revoke();
    await until(() => expect(button("もう一度ペアリング")).toBeDefined());
    expect(host.textContent).not.toContain("Remote Alpha");
  });
});

describe("straight to a computer", () => {
  test("one found on the network is only trusted once its 6 digits were typed here: until then even its 'ready' counts for nothing", async () => {
    const sim = await simulatedHost(phoneHandlers);
    vi.stubGlobal("elaboxDesktop", { remote: null, connect: vi.fn(), find: async () => [] });
    await render(<RemoteApp to={{ fp: sim.fp, name: "Lab PC", addrs: ["192.168.1.5:41140"], unverified: true }} />);
    await until(() => expect($("input.sas")).not.toBeNull());
    expect(sim.urls).toEqual(["ws://192.168.1.5:41140/ws"]);
    expect(host.textContent).toContain("Lab PC");
    expect(host.textContent).not.toContain(sim.sas()); // never shown: it is to be read off the host
    await sim.ready("operate");
    await new Promise((r) => setTimeout(r, 50));
    expect($("input.sas")).not.toBeNull();
    expect(sim.calls).toEqual([]);
    await type($<HTMLInputElement>("input.sas")!, sim.sas() === "000000" ? "000001" : "000000");
    await click(button("確認"));
    expect(host.textContent).toContain("コードが一致しません");
    expect(sim.calls).toEqual([]);
    await type($<HTMLInputElement>("input.sas")!, sim.sas()!);
    await click(button("確認"));
    await until(() => expect(button("Remote Alpha")).toBeDefined());
  });

  test("the page the host serves in its tailnet speaks plain JSON to it, and keeps nothing on the device", async () => {
    expect([onTailnet("/t/"), onTailnet("/t"), onTailnet("/tx/"), onTailnet("/")]).toEqual([true, true, false, false]);
    const urls: string[] = [];
    class Plain {
      onmessage: ((e: { data: string }) => void) | null = null;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(url: string) {
        urls.push(url);
        setTimeout(() => {
          this.onopen?.();
          this.say({ ready: true, access: "read" });
        });
      }
      say(m: unknown) {
        this.onmessage?.({ data: JSON.stringify(m) });
      }
      send(frame: string) {
        const req = JSON.parse(frame) as { id: number; method: RpcMethod; params: never };
        const h = phoneHandlers[req.method];
        this.say(h ? { id: req.id, ok: true, result: h(req.params) } : { id: req.id, ok: false, error: "no" });
      }
      close() {
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", Plain);
    const open = vi.fn();
    vi.stubGlobal("indexedDB", { open });
    localStorage.clear();
    await render(<RemoteApp to={TAILNET} />);
    await until(() => expect(button("Remote Alpha")).toBeDefined());
    await click(button("Remote Alpha"));
    expect(urls).toEqual([`ws://${location.host}/t/ws`]);
    expect(open).not.toHaveBeenCalled();
    expect(localStorage.getItem("elabox.note")).toBeNull();
    expect([...Array(localStorage.length).keys()].map((i) => localStorage.key(i))).toEqual([]);
  });
});

describe("the cache of a device session", () => {
  /** A store whose keys can be looked at. */
  const spied = () => {
    const m = new Map<string, unknown>();
    const kv: Kv = {
      get: async <T,>(k: string) => m.get(k) as T | undefined,
      set: async (k, v) => void m.set(k, v),
      del: async (k) => void m.delete(k),
      clear: async (p) => [...m.keys()].forEach((k) => k.startsWith(p) && m.delete(k)),
    };
    return { m, kv, cached: () => [...m.keys()].filter((k) => k.startsWith("cache:")) };
  };

  test("holds reads of this host only, never a write or a publish state; a downgrade drops files, a revocation everything", async () => {
    let releaseSlow!: () => void;
    const holdSlow = new Promise<void>((r) => (releaseSlow = r));
    const sim = await simulatedHost({
      ...phoneHandlers,
      "publish.status": () => ({ phase: "idle" }),
      "notes.save": () => ({ ok: true, sha256: "x" }),
      "asset.peek": () => ({ name: "a.xyz", size: 1, kind: "分子構造", here: true, facts: [], excerpt: "" }),
      "asset.office": (p: { path: string }) => ({
        kind: "page",
        type: "image/png",
        base64: "x".repeat(p.path.endsWith("big.docx") ? 6 * 1024 * 1024 : 9),
        width: 1,
        height: 1,
      }),
      "files.list": () => ({ dir: "", entries: [], truncated: false }),
      "asset.get": async (p: { path?: string; uploadId?: number; offset: number; length: number }) => {
        if (p.path === "research:x/slow.png") await holdSlow;
        return (phoneHandlers["asset.get"] as (arg: typeof p) => unknown)(p);
      },
    });
    const { m, kv, cached } = spied();
    const events: string[] = [];
    const s = new DeviceSession({
      routes: ["wss://a/ws"],
      kv,
      hostFp: sim.fp,
      name: "pc",
      paired: null,
      onChange: () => {},
    });
    s.subscribe((e) => events.push(e.type));
    s.start();
    await until(() => expect(s.state.conn).toBe("pairing"));
    await sim.ready("operate");
    await until(() => expect(s.state).toMatchObject({ conn: "online", access: "operate" }));
    expect(events).toEqual(["resync"]);

    await s.call("notes.list", {});
    await s.call("publish.status", { path: "exp/a.md" });
    await s.call("notes.save", { path: "exp/a.md", text: "", openSha256: "" });
    await s.call("files.list", { dir: "" });
    await s.call("asset.get", { path: "research:x/a.png", offset: 0, length: 9 });
    await s.call("asset.get", { offset: 9, path: "research:x/a.png", length: 9 } as never);
    await s.call("asset.get", { reviewId: "rev-1", slotId: 1, offset: 0, length: 9 });
    await s.call("asset.get", { entityType: "items", id: 1, uploadId: 99, offset: 0, length: 9 });
    await s.call("asset.peek", { path: "research:x/a.xyz" });
    await s.call("asset.office", { path: "research:x/a.docx", page: 1 });
    await s.call("asset.office", { path: "research:x/big.docx", page: 1 });
    const slow = s.call("asset.get", { path: "research:x/slow.png", offset: 0, length: 9 });
    expect(
      cached()
        .map(
          (k) =>
            k
              .slice(`cache:${sim.fp}:`.length)
              .replace(/^path:/, "")
              .split(":")[0]!,
        )
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(["asset.get", "asset.get", "asset.get", "asset.office", "asset.peek", "notes.list"]);
    await sim.ready("read");
    await until(() => expect(s.state.access).toBe("read"));
    releaseSlow();
    await slow;
    expect(cached()).toHaveLength(2); // the list of notes, and a file of an entry
    expect(cached().some((k) => k.includes("slow.png"))).toBe(false);
    expect(events).toEqual(["resync"]); // the session went on

    sim.down();
    await until(() => expect(s.state.conn).toBe("offline"));
    expect(s.state.access).toBe("read");
    expect(await s.call("notes.list", {})).toHaveLength(1);
    await expect(s.call("notes.list", {}, true)).rejects.toThrow("切断中");
    await expect(s.call("publish.status", { path: "exp/a.md" })).rejects.toThrow("切断中");
    // another host does not answer from this one's cache
    const other = new DeviceSession({
      routes: ["wss://a/ws"],
      kv,
      hostFp: "z".repeat(43),
      name: "pc",
      paired: null,
      onChange: () => {},
    });
    await expect(other.call("notes.list", {})).rejects.toThrow("切断中");

    expect((m.get(`device:${sim.fp}`) as Paired).hostFp).toBe(sim.fp);
    sim.up();
    await until(() => expect(sim.sas()).not.toBeNull());
    await sim.revoke();
    await until(() => expect(s.state.conn).toBe("denied"));
    expect([...m.keys()]).toEqual([]);
  });
});
