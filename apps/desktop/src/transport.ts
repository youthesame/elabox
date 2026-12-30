/**
 * Chromium's network stack as the server's outbound pair: OS system proxy, PAC and integrated auth
 * (NTLM / Kerberos), resolved per destination URL by Chromium itself.
 *
 * HTTP goes through `net.request` rather than `net.fetch`: measured on Electron 45, `net.fetch` in the
 * main process answers a proxy's 407 directly and never asks for credentials, while `net.request` emits
 * `login`. Credentials given once land in the session's auth cache, so the prompt does not repeat.
 */
import { net, type AuthInfo } from "electron";
import type { Net } from "@elabox/server";

export type ProxyLogin = (auth: AuthInfo) => Promise<[user: string, pass: string] | null>;

const NULL_BODY = new Set([101, 204, 205, 304]);

export const electronNet = (login: ProxyLogin): Net => ({
  async transport(url, init) {
    // Serialize once with the global Request (FormData → bytes + multipart boundary), exactly as the undici adapter does.
    const req = new Request(url, init);
    const body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;
    const { redirect = "follow", signal, maxBytes = Infinity } = init;
    signal?.throwIfAborted();
    return new Promise<Response>((resolve, reject) => {
      const r = net.request({ url, method: req.method, redirect });
      const giveUp = (why: unknown) => {
        reject(why as Error);
        r.abort();
      };
      signal?.addEventListener("abort", () => giveUp(signal.reason), { once: true });
      // Chromium ends a request that may not follow a redirect without a response: this is all there is of it
      if (redirect === "manual")
        r.on("redirect", (status, _method, location) => resolve(new Response(null, { status, headers: { location } })));
      req.headers.forEach((v, k) => r.setHeader(k, v));
      r.on(
        "login",
        (auth, answer) =>
          void login(auth).then(
            (c) => (c ? answer(...c) : answer()),
            () => answer(),
          ),
      );
      r.on("response", (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size > maxBytes) giveUp(new Error(`the answer is over ${maxBytes} bytes`));
          else chunks.push(c);
        });
        res.on("error", reject);
        res.on("end", () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) for (const x of [v].flat()) headers.append(k, x);
          const status = res.statusCode;
          resolve(
            new Response(NULL_BODY.has(status) ? null : Buffer.concat(chunks), {
              status,
              statusText: res.statusMessage,
              headers,
            }),
          );
        });
      });
      r.on("error", reject);
      r.end(body);
    });
  },
  webSocket: (url, protocols) => new net.WebSocket(url, protocols) as unknown as WebSocket,
});
