/** Minimal eLabFTW 6.x API v2 client over an injected transport. The API key never leaves this process. */
import type { ElabEntity, ElabEvent, ElabUpload, EntityType } from "@elabox/protocol";
import type { Transport } from "./transport.ts";

/** The request may or may not have reached the server (connection reset, timeout, …). */
export class LostResponse extends Error {}

export class HttpError extends Error {
  readonly status: number;
  /** What eLabFTW said, for the user. */
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(`${status} ${reason}`);
    this.status = status;
    this.reason = reason;
  }
}

export interface ElabResponse {
  status: number;
  headers: Headers;
  json: any;
  bytes: Uint8Array;
}

export function assertEntityType(t: unknown): EntityType {
  if (t !== "experiments" && t !== "items") throw new Error(`invalid entityType: ${String(t)}`);
  return t;
}

export function assertId(n: unknown, label = "id"): number {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) throw new Error(`invalid ${label}: ${String(n)}`);
  return n;
}

export class ElabClient {
  readonly baseUrl: string;
  private apiKey: string;
  private transport: Transport;
  private before?: () => Promise<void>;
  constructor(baseUrl: string, apiKey: string, transport: Transport, before?: () => Promise<void>) {
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.transport = transport;
    this.before = before;
  }

  async request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<ElabResponse> {
    if (path !== "users/me" && this.before) await this.before();
    const init: RequestInit = { method, headers: { Authorization: this.apiKey, ...headers } };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      init.body = JSON.stringify(body);
      (init.headers as Record<string, string>)["Content-Type"] = "application/json";
    }
    let res: Response;
    let bytes: Uint8Array;
    try {
      res = await this.transport(`${this.baseUrl}/api/v2/${path}`, init);
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      throw new LostResponse(`${method} ${path}: ${(e as Error).message}`);
    }
    const isJson = (res.headers.get("content-type") ?? "").includes("json");
    const text = isJson || res.status >= 400 ? new TextDecoder().decode(bytes) : "";
    const json: any = isJson && text ? JSON.parse(text) : null;
    if (res.status >= 400) throw new HttpError(res.status, json?.message ?? text.slice(0, 200));
    return { status: res.status, headers: res.headers, json, bytes };
  }

  static idFrom(r: ElabResponse): number {
    const loc = r.headers.get("location");
    if (!loc) throw new Error("missing Location header");
    return Number(loc.split("/").pop());
  }

  me() {
    return this.request("GET", "users/me").then((r) => r.json as { userid: number; team: number; fullname: string });
  }
  async entity(t: EntityType, id: number) {
    const e = (await this.request("GET", `${assertEntityType(t)}/${assertId(id)}`)).json as ElabEntity | null;
    if (e?.id !== id) throw new Error(`entity id mismatch: expected ${id}, got ${String(e?.id)}`);
    return e;
  }
  /** Ordered by id, so that an edit during a paged read moves no entry to another page. */
  list(t: EntityType, offset: number, limit: number) {
    return this.request(
      "GET",
      `${assertEntityType(t)}?scope=2&full=1&order=id&sort=desc&limit=${assertId(limit, "limit")}&offset=${Number.isSafeInteger(offset) && offset >= 0 ? offset : 0}`,
    ).then((r) => r.json as ElabEntity[]);
  }
  upload(t: EntityType, id: number, uid: number) {
    return this.request("GET", `${assertEntityType(t)}/${assertId(id)}/uploads/${assertId(uid, "uploadId")}`).then(
      (r) => r.json as ElabUpload,
    );
  }
  /** Bookings of `items`. Always by name: without them, `scope_events` of the user's settings hides those of others. */
  async events(items: number[], from: string, to: string): Promise<ElabEvent[]> {
    if (!items.length) return [];
    const span = `start=${encodeURIComponent(from)}&end=${encodeURIComponent(to)}`;
    return (await this.request("GET", `events?${items.map((id) => `items[]=${id}`).join("&")}&${span}`)).json;
  }
  binary(t: EntityType, id: number, uid: number) {
    return this.request(
      "GET",
      `${assertEntityType(t)}/${assertId(id)}/uploads/${assertId(uid, "uploadId")}?format=binary`,
    ).then((r) => r.bytes);
  }
}
