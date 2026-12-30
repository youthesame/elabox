/**
 * The outbound network pair, injected once at startup (no runtime fallback). Headless/npx runs use
 * undici's `EnvHttpProxyAgent`, which resolves HTTP(S)_PROXY / NO_PROXY per destination URL (campus
 * eLabFTW on DIRECT next to a proxied relay); the Electron shell injects Chromium's `net.fetch` /
 * `net.WebSocket` (OS proxy, PAC, integrated auth) instead.
 */
import { EnvHttpProxyAgent, fetch as undiciFetch, WebSocket as UndiciWebSocket } from "undici";

export interface Outbound extends RequestInit {
  /** A longer answer is given up as soon as it proves to be one. */
  maxBytes?: number;
}
export type Transport = (url: string, init: Outbound) => Promise<Response>;
export type WebSocketFactory = (url: string, protocols?: string | string[]) => WebSocket;
export interface Net {
  transport: Transport;
  webSocket: WebSocketFactory;
}

/** `res` whose body fails after `max` bytes, which closes the connection as well. */
function atMost(res: Response, max: number): Response {
  let size = 0;
  const body = res.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        size += chunk.byteLength;
        if (size > max) out.error(new Error(`the answer is over ${max} bytes`));
        else out.enqueue(chunk);
      },
    }),
  );
  return new Response(body ?? null, { status: res.status, statusText: res.statusText, headers: res.headers });
}

export function undiciNet(): Net {
  const dispatcher = new EnvHttpProxyAgent();
  return {
    async transport(url, init) {
      // The undici package does not recognise Node's built-in FormData (a different class), so serialize
      // every body with the global Request first: bytes + the matching Content-Type (multipart boundary).
      const req = new Request(url, init);
      const body = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
      const res = (await undiciFetch(url, {
        method: req.method,
        headers: [...req.headers],
        body,
        dispatcher,
        redirect: init.redirect,
        signal: init.signal,
      })) as unknown as Response;
      return init.maxBytes === undefined ? res : atMost(res, init.maxBytes);
    },
    webSocket: (url, protocols) => new UndiciWebSocket(url, { protocols, dispatcher }) as unknown as WebSocket,
  };
}
