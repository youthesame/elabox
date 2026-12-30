/** The few workerd APIs this Worker uses (Durable Object SQLite storage + WebSocket hibernation). */
export interface DurableObjectState {
  storage: {
    sql: { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] } };
    transactionSync<T>(f: () => T): T;
  };
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  setWebSocketAutoResponse(pair: unknown): void;
}

export interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}

export interface Env {
  URL_KEY: string;
  HOST_KEY: string;
  RELAY: DurableObjectNamespace;
}

declare global {
  class WebSocketPair {
    0: WebSocket;
    1: WebSocket;
  }
  class WebSocketRequestResponsePair {
    constructor(request: string, response: string);
  }
  interface WebSocket {
    serializeAttachment(v: unknown): void;
    deserializeAttachment(): unknown;
  }
  interface ResponseInit {
    webSocket?: WebSocket;
  }
}
