import { net, type AuthInfo } from "electron";
import type { Net } from "@elabox/server";

export type ProxyLogin = (auth: AuthInfo) => Promise<[user: string, pass: string] | null>;

const NULL_BODY = new Set([101, 204, 205, 304]);

export const electronNet = (login: ProxyLogin): Net => ({
  async transport(url, init) {
    const { redirect = "follow", signal, maxBytes = Infinity } = init;
    signal?.throwIfAborted();
    let method = init.method ?? "GET";
    let body: Buffer | undefined;
    let headers = init.headers;
    if (init.body === undefined || init.body === null) {
      body = undefined;
    } else if (typeof init.body === "string") {
      body = Buffer.from(init.body);
    } else if (init.body instanceof Uint8Array) {
      body = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
    } else {
      // Serialize FormData / streams once with the global Request (multipart boundary), matching undici.
      const req = new Request(url, init);
      method = req.method;
      headers = req.headers;
      body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;
    }
    return new Promise<Response>((resolve, reject) => {
      const r = net.request({ url, method, redirect });
      const giveUp = (why: unknown) => {
        reject(why as Error);
        r.abort();
      };
      signal?.addEventListener("abort", () => giveUp(signal.reason), { once: true });
      // Chromium ends a request that may not follow a redirect without a response: this is all there is of it
      if (redirect === "manual")
        r.on("redirect", (status, _method, location) => resolve(new Response(null, { status, headers: { location } })));
      if (headers instanceof Headers) headers.forEach((v, k) => r.setHeader(k, v));
      else if (Array.isArray(headers)) for (const [k, v] of headers) r.setHeader(k, v);
      else if (headers) for (const [k, v] of Object.entries(headers)) if (v !== undefined) r.setHeader(k, String(v));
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
          const outHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const x of v) outHeaders.append(k, x);
            else outHeaders.append(k, v);
          }
          const status = res.statusCode;
          const payload = NULL_BODY.has(status)
            ? null
            : chunks.length === 1
              ? (chunks[0]! as Uint8Array<ArrayBuffer>)
              : (Buffer.concat(chunks) as Uint8Array<ArrayBuffer>);
          resolve(
            new Response(payload, {
              status,
              statusText: res.statusMessage,
              headers: outHeaders,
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
