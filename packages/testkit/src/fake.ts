/**
 * Adversarial in-memory eLabFTW 6.0.9 API (`FakeElabServer`). It reproduces only behaviour the live
 * contract suite verified against `elabftw/elabimg:6.0.9` — including its traps:
 *   - `Filter::body()` normalization (golden fixtures first, then the measured rules)
 *   - owner PATCH on a `locked: 1` entity succeeds
 *   - Steps `{"action":"finish"}` toggles `finished` and clears `deadline` (non-idempotent)
 *   - link POST without `Content-Type: application/json` → 400
 *   - `If-Match` / `If-Unmodified-Since` ignored; no ETag
 *   - multipart `real_name` kept verbatim, `hash` = SHA-256
 *   - permissions: `canread_base`/`canwrite_base` (10…50) beside `{"teams","users","teamgroups"}` JSON
 *     that is validated and re-serialized MySQL-style (`{"teams": [], …}`)
 *   - Step POST body: line breaks → spaces, trimmed, `Untitled` when empty
 *   - bookings: a UTC offset is dropped, never converted; midnight is stored as `00:00:01`; `scope_events` hides
 *     other people's bookings unless `items[]` names a resource
 *   - revisions: only a body whose length changed by 100 characters makes a new one
 * plus `hold()` to freeze a matching request before or after it is processed (crash tests).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

type Row = Record<string, unknown>;
type Kind = "experiments" | "items";

interface Entity {
  id: number;
  title: string;
  date: string;
  body: string | null;
  content_type: 1 | 2;
  category: number | null;
  status: number | null;
  metadata: string | null;
  locked: 0 | 1;
  locked_at: string | null;
  lockedby: number | null;
  userid: number;
  canread_base: number;
  canread: string;
  canwrite_base: number;
  canwrite: string;
  created_at: string;
  modified_at: string;
  tags: string[];
  links: { items: number[]; experiments: number[] };
  /** Of a resource only. */
  booking: Record<keyof typeof BOOKING, number>;
}
const BOOKING = {
  is_bookable: 0,
  book_can_overlap: 1,
  book_cancel_minutes: 0,
  book_is_cancellable: 1,
  book_max_minutes: 0,
  book_users_can_in_past: 0,
};
interface EventRow {
  id: number;
  item: number;
  team: number;
  userid: number;
  title: string;
  start: string;
  end: string;
  experiment: number | null;
  item_link: number | null;
  created_at: string;
  modified_at: string;
}
interface RevisionRow {
  id: number;
  item_id: number;
  type: Kind;
  body: string;
  content_type: 1 | 2;
  created_at: string;
  userid: number;
}
interface UploadRow {
  id: number;
  item_id: number;
  type: Kind;
  real_name: string;
  long_name: string;
  hash: string;
  storage: 1;
  filesize: number;
  state: 1;
  bytes: Buffer;
  created_at: string;
  comment: string | null;
}
interface StepRow {
  id: number;
  item_id: number;
  type: Kind;
  body: string;
  ordering: number;
  finished: 0 | 1;
  finished_time: string | null;
  deadline: string | null;
}
interface CommentRow {
  id: number;
  item_id: number;
  type: Kind;
  comment: string;
  userid: number;
  fullname: string;
  created_at: string;
}

export interface FakeUser {
  userid: number;
  key: string;
  firstname: string;
  lastname: string;
  team: number;
  /** Only an admin may touch the bookings of others, and is not held to the cancellation limits. */
  admin?: boolean;
  /** Whose bookings `GET /events` lists without `items[]`: 1 own, 2 the team's, 3 everything. */
  scope_events?: 1 | 2 | 3;
}

const FIXTURES = new URL("../fixtures/filter-body.json", import.meta.url);

/** Golden `Filter::body()` input → stored output pairs captured from the live 6.0.9 container. */
export function loadBodyFixtures(): Map<string, string> {
  try {
    const rows = JSON.parse(readFileSync(FIXTURES, "utf8")) as { input: string; stored: string }[];
    return new Map(rows.map((r) => [r.input, r.stored]));
  } catch {
    return new Map();
  }
}

const escText = (s: string) =>
  s
    .replace(/&(?![a-zA-Z]+;|#\d+;|#x[0-9a-fA-F]+;)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/** The measured subset of HTMLPurifier rules `Filter::body()` applies in `content_type: 1`. */
export function filterBody(html: string): string {
  let s = html.replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<(iframe|svg)[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<\/?(thead|tbody|section|del|input)\b[^>]*>/gi, "");
  // re-serialize text between tags with HTML escaping, tags with normalized attributes
  const out: string[] = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s=>]+(?:="[^"]*"|='[^']*'|=[^\s>]+)?)*)\s*(\/?)>/g;
  let last = 0;
  for (let m: RegExpExecArray | null; (m = re.exec(s));) {
    out.push(escText(s.slice(last, m.index)));
    last = re.lastIndex;
    const [, close, name, attrs = ""] = m;
    if (close) {
      out.push(`</${name!.toLowerCase()}>`);
      continue;
    }
    const kept: [string, string][] = [];
    for (const a of attrs.matchAll(/([^\s=]+)(?:="([^"]*)"|='([^']*)'|=([^\s>]+))?/g)) {
      const k = a[1]!.toLowerCase();
      let v = a[2] ?? a[3] ?? a[4] ?? "";
      if (k === "id" || k === "align" || k.startsWith("on")) continue;
      if ((k === "href" || k === "src") && /^\s*(javascript|data|vbscript):/i.test(v)) continue;
      if (k === "style") {
        if (/url\(/i.test(v)) continue;
        v = v.trim().replace(/\s*:\s*/g, ":");
        if (v && !v.endsWith(";")) v += ";";
      }
      kept.push([k, v]);
    }
    const tag = name!.toLowerCase();
    if (tag === "img") {
      const src = kept.find(([k]) => k === "src")?.[1];
      if (src === undefined) continue; // an <img> without an acceptable src is dropped entirely
      const alt = src.replace(/&amp;/g, "&").split("/").pop() ?? "";
      const i = kept.findIndex(([k]) => k === "alt");
      if (i >= 0) kept.splice(i, 1);
      kept.push(["alt", alt]);
    }
    const attrText = kept
      .map(([k, v]) => ` ${k}="${escText(v.replace(/&amp;/g, "&")).replace(/"/g, "&quot;")}"`)
      .join("");
    out.push(`<${tag}${attrText}>`);
  }
  out.push(escText(s.slice(last)));
  return out.join("");
}

const now = () => new Date().toISOString().replace("T", " ").slice(0, 19);
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
/** MySQL JSON column output: keys by length then name, `", "` / `": "` separators. */
const mysqlJson = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(mysqlJson).join(", ")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v)
          .sort((a, b) => a.length - b.length || (a < b ? -1 : 1))
          .map((k) => `${JSON.stringify(k)}: ${mysqlJson((v as Row)[k])}`)
          .join(", ")}}`
      : JSON.stringify(v);
const NO_ONE = mysqlJson({ teams: [], users: [], teamgroups: [] });

/** `processed`: apply the request first? `drop`: reset the connection (else leave it hanging forever). */
export interface HoldMode {
  processed: boolean;
  drop: boolean;
}
interface Hold {
  match: (method: string, path: string) => boolean;
  mode: HoldMode;
  hit: () => void;
}

export class FakeElabServer {
  readonly users: FakeUser[] = [
    { userid: 1, key: "elabox-contract-owner-key", firstname: "Owner", lastname: "Contract", team: 1, admin: true },
    { userid: 2, key: "elabox-contract-peer-key", firstname: "Peer", lastname: "Contract", team: 1 },
  ];
  readonly entities: Record<Kind, Map<number, Entity>> = { experiments: new Map(), items: new Map() };
  readonly uploads: UploadRow[] = [];
  readonly steps: StepRow[] = [];
  readonly comments: CommentRow[] = [];
  readonly events: EventRow[] = [];
  readonly revisions: RevisionRow[] = [];
  readonly requests: { method: string; path: string; query: string }[] = [];
  readonly catalog = {
    experiments_categories: [{ id: 1, title: "Synthesis", color: "#29AEB9" }],
    resources_categories: [{ id: 1, title: "Default", color: "#0C58AB" }],
    experiments_status: [{ id: 1, title: "Running", color: "#2ECC71" }],
    items_status: [{ id: 1, title: "Available", color: "#E67E22" }],
  };
  private fixtures = loadBodyFixtures();
  private seq = 0;
  private holds: Hold[] = [];
  private server?: Server;
  /** How long every answer takes. */
  delayMs = 0;
  url = "";

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.dispatch(req, res));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((r) => this.server?.close(() => r()) ?? r());
  }

  /**
   * Intercept the next request matching `match`: optionally apply it, then never answer it (the
   * connection is reset or left hanging). Resolves once the request arrived (and was applied).
   */
  hold(match: Hold["match"], mode: HoldMode): Promise<void> {
    return new Promise((hit) => this.holds.push({ match, mode, hit }));
  }

  private next = () => ++this.seq;

  private async dispatch(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://fake");
    const method = req.method ?? "GET";
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    this.requests.push({ method, path: url.pathname, query: decodeURIComponent(url.search) });
    const hold = this.holds.find((h) => h.match(method, url.pathname));
    if (hold) this.holds.splice(this.holds.indexOf(hold), 1);
    const lose = (h: Hold) => {
      if (h.mode.drop) req.socket.destroy();
      h.hit();
    };
    if (hold && !hold.mode.processed) return lose(hold);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    let status = 500,
      payload: unknown = null,
      headers: Record<string, string> = {};
    try {
      const user = this.users.find((u) => u.key === req.headers.authorization);
      if (!user) [status, payload] = [401, { code: 401, message: "No corresponding API key found!", description: "" }];
      else [status, payload, headers = {}] = await this.route(user, method, url, req, raw);
    } catch (e) {
      [status, payload] = [400, { code: 400, message: (e as Error).message, description: "" }];
    }
    if (hold) return lose(hold); // processed, response lost
    const body = Buffer.isBuffer(payload)
      ? payload
      : payload === null
        ? Buffer.alloc(0)
        : Buffer.from(JSON.stringify(payload));
    res.writeHead(status, {
      "Content-Type": Buffer.isBuffer(payload) ? "application/octet-stream" : "application/json",
      ...headers,
    });
    res.end(body);
  }

  private normalize(body: string): string {
    return this.fixtures.get(body) ?? filterBody(body);
  }

  private view(kind: Kind, e: Entity): Row {
    const cats = kind === "experiments" ? this.catalog.experiments_categories : this.catalog.resources_categories;
    const stats = kind === "experiments" ? this.catalog.experiments_status : this.catalog.items_status;
    const linkRows = (k: Kind, ids: number[]) =>
      ids.map((id) => {
        const t = this.entities[k].get(id);
        return {
          entityid: id,
          title: t?.title ?? "",
          type: k,
          page: k === "items" ? "database.php" : "experiments.php",
          link_state: 1,
        };
      });
    const related = (k: Kind) =>
      [...this.entities[k].values()].filter((o) => o.links[kind].includes(e.id)).map((o) => o.id);
    return {
      id: e.id,
      title: e.title,
      date: e.date,
      body: e.body,
      body_html: e.body,
      content_type: e.content_type,
      category: e.category,
      status: e.status,
      metadata: e.metadata,
      locked: e.locked,
      locked_at: e.locked_at,
      lockedby: e.lockedby,
      userid: e.userid,
      fullname: this.nameOf(e.userid),
      created_at: e.created_at,
      modified_at: e.modified_at,
      canread_base: e.canread_base,
      canread: e.canread,
      canwrite_base: e.canwrite_base,
      canwrite: e.canwrite,
      ...(kind === "items" && e.booking),
      category_title: cats.find((c) => c.id === e.category)?.title ?? null,
      status_title: stats.find((s) => s.id === e.status)?.title ?? null,
      tags: e.tags.length ? e.tags.join("|") : null,
      tags_decoded: e.tags.length ? e.tags.map((tag, i) => ({ id: i + 1, tag, is_favorite: 0 })) : null,
      uploads: this.uploads.filter((u) => u.type === kind && u.item_id === e.id).map(uploadView),
      steps: this.steps.filter((s) => s.type === kind && s.item_id === e.id),
      comments: this.comments.filter((c) => c.type === kind && c.item_id === e.id),
      items_links: linkRows("items", e.links.items),
      experiments_links: linkRows("experiments", e.links.experiments),
      related_items_links: linkRows("items", related("items")),
      related_experiments_links: linkRows("experiments", related("experiments")),
    };
  }

  private nameOf(userid: number): string {
    const u = this.users.find((x) => x.userid === userid)!;
    return `${u.firstname} ${u.lastname}`;
  }

  private canRead(user: FakeUser, e: Entity | undefined): e is Entity {
    if (!e) return false;
    const { users } = JSON.parse(e.canread) as { users: unknown[] };
    return e.userid === user.userid || e.canread_base > 20 || users.includes(user.userid);
  }

  /** `/events` (the bookings of resources), `/events/{item}` (POST) and `/event/{id}`. */
  private bookings(
    user: FakeUser,
    method: string,
    url: URL,
    id: number | undefined,
    b: Row,
  ): [number, unknown, Record<string, string>?] {
    const items = this.entities.items;
    const fail = (message: string, code = 400): [number, unknown] => [code, { code, message, description: "" }];
    /** Trap: `+09:00` is cut off, and nothing but `YYYY-MM-DD HH:mm:ss`, a whole ISO time with offset or a date is read. */
    const normalize = (v: string, end = false) => {
      const m = /^(\d{4}-\d\d-\d\d)(?: (\d\d:\d\d:\d\d)|T(\d\d:\d\d:\d\d)(?:Z|[+-]\d\d:\d\d))$/.exec(v);
      if (m) return `${m[1]} ${m[2] ?? m[3]}`;
      if (!/^\d{4}-\d\d-\d\d$/.test(v)) throw new Error("Could not understand date format!");
      return end ? `${new Date(Date.parse(v) - 1).toISOString().slice(0, 10)} 23:58:00` : `${v} 00:01:00`;
    };
    const minutes = (a: string, z: string) => (Date.parse(`${z}Z`) - Date.parse(`${a}Z`)) / 60_000;
    /** Trap: a bound entry the reader may not see is `null`, exactly as if nothing were bound. */
    const bound = (e: EventRow) => {
      const x = this.entities.experiments.get(e.experiment ?? 0);
      const i = items.get(e.item_link ?? 0);
      const [canX, canI] = [this.canRead(user, x), this.canRead(user, i)];
      return {
        experiment: canX ? x!.id : null,
        experiment_title: canX ? x!.title : null,
        item_link: canI ? i!.id : null,
        item_link_title: canI ? i!.title : null,
      };
    };
    const check = (item: Entity, start: string, end: string, self?: number) => {
      const { booking } = item;
      if (
        !booking.book_can_overlap &&
        this.events.some((e) => e.item === item.id && e.id !== self && start < e.end && end > e.start)
      )
        throw new Error("Overlapping booking slots is not permitted.");
      if (booking.book_max_minutes && minutes(start, end) > booking.book_max_minutes)
        throw new Error(`Each time slot is limited to ${booking.book_max_minutes} minutes.`);
      if (end < start) throw new Error(`End time ${end} cannot be before start time ${start}.`);
    };
    const future = (item: Entity, at: string) => {
      if (!user.admin && !item.booking.book_users_can_in_past && now() > at)
        throw new Error("Creation/modification of events in the past is not allowed!");
    };

    if (url.pathname.startsWith("/api/v2/events")) {
      if (method === "POST") {
        const item = items.get(id ?? 0);
        if (!item) return fail("Nothing to show with this id", 404);
        if (!item.booking.is_bookable) return fail("You do not have the permission to book this entry.");
        const asked = normalize(String(b.start));
        const end = normalize(String(b.end), true);
        future(item, asked);
        const start = asked.replace("00:00:00", "00:00:01"); // Trap: midnight on creation, not on PATCH
        check(item, start, end);
        const row: EventRow = {
          id: this.next(),
          item: item.id,
          team: user.team,
          userid: user.userid,
          title: typeof b.title === "string" ? b.title : "",
          start,
          end,
          experiment: null,
          item_link: null,
          created_at: now(),
          modified_at: now(),
        };
        this.events.push(row);
        return [201, null, { Location: `${this.url}/api/v2/event/${row.id}` }];
      }
      const ids = url.searchParams.getAll("items[]").map(Number);
      const from = normalize(url.searchParams.get("start") ?? "2012-12-31 00:00:00");
      const to = normalize(url.searchParams.get("end") ?? "2037-12-31 00:00:00", true);
      const scope = ids[0] ? 3 : (user.scope_events ?? 3);
      return [
        200,
        this.events
          .filter((e) => (!ids.length || ids.includes(e.item)) && this.canRead(user, items.get(e.item)))
          .filter((e) => (scope === 1 ? e.userid === user.userid : scope === 2 ? e.team === user.team : true))
          .filter((e) => e.start <= to && e.end >= from)
          .map((e) => ({
            id: e.id,
            team: e.team,
            title_only: e.title,
            start: e.start,
            end: e.end,
            userid: e.userid,
            fullname: this.nameOf(e.userid),
            title: `[${items.get(e.item)!.title}] ${e.title} (${this.nameOf(e.userid)})`,
            item_title: items.get(e.item)!.title,
            book_is_cancellable: items.get(e.item)!.booking.book_is_cancellable,
            items_id: e.item,
            canbook: 1,
            ...bound(e),
          })),
      ];
    }
    const e = this.events.find((x) => x.id === id);
    if (!e) return fail("Nothing to show with this id", 404);
    const item = items.get(e.item)!;
    if (method !== "GET" && e.userid !== user.userid && !user.admin)
      return fail("Sorry, you are not allowed to perform that action.", 403);
    if (method === "DELETE") {
      if (minutes(e.created_at, now()) > 5) future(item, e.start);
      if (!user.admin && !item.booking.book_is_cancellable) return fail("Event cancellation is not permitted.");
      const limit = item.booking.book_cancel_minutes;
      if (!user.admin && limit && minutes(now(), e.start) < limit)
        return fail(`Cannot cancel slot less than ${limit} minutes before its start.`);
      this.events.splice(this.events.indexOf(e), 1);
      return [204, null];
    }
    if (method === "PATCH") {
      if (b.target === "experiment" || b.target === "item_link") e[b.target] = b.id as number | null;
      else if (b.target === "title" || b.target === "datetime") {
        if ("start" in b || "end" in b) {
          const [start, end] = [normalize(String(b.start)), normalize(String(b.end), true)];
          future(item, start);
          future(item, end);
          check(item, start, end, e.id);
          Object.assign(e, { start, end });
        }
        if ("title" in b) e.title = String(b.title);
      } else return fail("Incorrect target parameter.");
    }
    const { book_cancel_minutes, book_is_cancellable } = item.booking;
    return [200, { ...e, title_only: e.title, book_cancel_minutes, book_is_cancellable, ...bound(e) }];
  }

  private async route(
    user: FakeUser,
    method: string,
    url: URL,
    req: IncomingMessage,
    raw: Buffer,
  ): Promise<[number, unknown, Record<string, string>?]> {
    const p = url.pathname.replace(/^\/api\/v2\//, "").split("/");
    const json = () => (raw.length ? JSON.parse(raw.toString("utf8")) : {}) as Row;
    const loc = (path: string) => ({ Location: `${this.url}/api/v2/${path}` });
    if (p[0] === "users" && p[1] === "me")
      return [
        200,
        {
          userid: user.userid,
          team: user.team,
          firstname: user.firstname,
          lastname: user.lastname,
          fullname: `${user.firstname} ${user.lastname}`,
          email: `${user.firstname.toLowerCase()}@contract.test`,
        },
      ];
    if (p[0] === "teams") {
      if (p[2] === "items_types") return [400, { code: 400, message: "Invalid submodel items_types", description: "" }];
      return [200, this.catalog[p[2] as keyof FakeElabServer["catalog"]] ?? []];
    }
    if (p[0] === "events" || p[0] === "event")
      return this.bookings(user, method, url, p[1] === undefined ? undefined : Number(p[1]), json());
    const kind = p[0] as Kind;
    if (kind !== "experiments" && kind !== "items")
      return [400, { code: 400, message: "Invalid endpoint", description: "" }];
    const table = this.entities[kind];
    if (p.length === 1) {
      if (method === "POST") {
        const id = this.next();
        const t = now();
        table.set(id, {
          id,
          title: "Untitled",
          date: t.slice(0, 10),
          body: null,
          content_type: 1,
          category: null,
          status: null,
          metadata: null,
          locked: 0,
          locked_at: null,
          lockedby: null,
          userid: user.userid,
          canread_base: 30,
          canread: NO_ONE,
          canwrite_base: 20,
          canwrite: NO_ONE,
          created_at: t,
          modified_at: t,
          tags: [],
          links: { items: [], experiments: [] },
          booking: { ...BOOKING },
        });
        return [201, null, loc(`${kind}/${id}`)];
      }
      const limit = Number(url.searchParams.get("limit") ?? 15),
        offset = Number(url.searchParams.get("offset") ?? 0);
      const scope = Number(url.searchParams.get("scope") ?? 2);
      const q = url.searchParams.get("q")?.toLowerCase();
      const rows = [...table.values()]
        .filter((e) => (scope === 1 ? e.userid === user.userid : true))
        .filter((e) => !q || e.title.toLowerCase().includes(q) || (e.body ?? "").toLowerCase().includes(q))
        .reverse();
      // Trap: list rows with full=1 carry body/tags/metadata, while body_html and single-entity sub-arrays (uploads/steps/comments/links) are returned only on GET /<kind>/<id>.
      return [
        200,
        rows.slice(offset, offset + limit).map((e) => {
          const {
            body_html: _bh,
            uploads: _u,
            steps: _s,
            comments: _c,
            items_links: _il,
            experiments_links: _el,
            related_items_links: _ril,
            related_experiments_links: _rel,
            ...summary
          } = this.view(kind, e);
          return summary;
        }),
      ];
    }
    const e = table.get(Number(p[1]));
    if (!e) return [404, { code: 404, message: "Nothing to show with this id", description: "" }];
    if (method === "GET" && !this.canRead(user, e))
      return [403, { code: 403, message: "Sorry, you are not allowed to perform that action.", description: "" }];
    const touch = () => {
      e.modified_at = now();
    };
    if (p.length === 2) {
      if (method === "GET") return [200, this.view(kind, e)];
      if (method === "PATCH") {
        const b = json();
        if (b.action === "lock") {
          e.locked = e.locked ? 0 : 1;
          e.locked_at = e.locked ? now() : null;
          e.lockedby = e.locked ? user.userid : null;
          return [200, this.view(kind, e)];
        }
        // Trap: no lock check for the owner; If-Match / If-Unmodified-Since are ignored.
        // Trap: category and status require team catalog numeric IDs; a title string is ignored, an unknown numeric ID 500s on FK constraint.
        const cats = kind === "experiments" ? this.catalog.experiments_categories : this.catalog.resources_categories;
        const stats = kind === "experiments" ? this.catalog.experiments_status : this.catalog.items_status;
        if ("category" in b && b.category !== null && typeof b.category !== "string") {
          if (typeof b.category !== "number" || !cats.some((c) => c.id === b.category)) {
            return [500, { code: 500, message: "Foreign key constraint fails (category)", description: "" }];
          }
          e.category = b.category;
        } else if (b.category === null) e.category = null;
        if ("status" in b && b.status !== null && typeof b.status !== "string") {
          if (typeof b.status !== "number" || !stats.some((s) => s.id === b.status)) {
            return [500, { code: 500, message: "Foreign key constraint fails (status)", description: "" }];
          }
          e.status = b.status;
        } else if (b.status === null) e.status = null;
        // Trap: permissions are a 10…50 base level plus a teams/users/teamgroups JSON, each validated (400).
        const perms: Row = {};
        for (const k of ["canread_base", "canwrite_base"] as const) {
          if (!(k in b)) continue;
          if (![10, 20, 30, 40, 50].includes(Number(b[k])) || b[k] === null)
            return [400, { code: 400, message: "The base visibility parameter is not valid.", description: "" }];
          perms[k] = Number(b[k]);
        }
        for (const k of ["canread", "canwrite"] as const) {
          if (!(k in b)) continue;
          let v: Row;
          try {
            v = JSON.parse(String(b[k])) as Row;
          } catch {
            return [
              400,
              { code: 400, message: "The visibility parameter could not be decoded as JSON.", description: "" },
            ];
          }
          for (const sub of ["teamgroups", "teams", "users"])
            if (!Array.isArray(v?.[sub]))
              return [400, { code: 400, message: `The visibility parameter ${sub} is wrong.`, description: "" }];
          perms[k] = mysqlJson(v);
        }
        Object.assign(e, perms);
        if (typeof b.body === "string") {
          const before = e.body ?? "";
          e.body = this.normalize(b.body);
          const first = !this.revisions.some((r) => r.type === kind && r.item_id === e.id);
          if (e.body && (first || Math.abs(e.body.length - before.length) >= 100))
            this.revisions.push({
              id: this.next(),
              item_id: e.id,
              type: kind,
              body: e.body,
              content_type: e.content_type,
              created_at: now(),
              userid: user.userid,
            });
        }
        for (const k of Object.keys(BOOKING) as (keyof typeof BOOKING)[]) if (k in b) e.booking[k] = Number(b[k]);
        for (const k of ["title", "date", "metadata", "content_type"] as const) {
          if (k in b) (e as unknown as Row)[k] = b[k];
        }
        touch();
        return [200, this.view(kind, e)];
      }
    }
    const sub = p[2]!;
    const sid = p[3] === undefined ? undefined : Number(p[3]);
    if (sub === "uploads") {
      if (method === "POST") {
        const form = await new Request("http://fake/", {
          method: "POST",
          headers: { "content-type": req.headers["content-type"] ?? "" },
          body: new Uint8Array(raw),
        }).formData();
        const file = form.get("file");
        if (!(file instanceof File)) throw new Error("No file");
        const bytes = Buffer.from(await file.arrayBuffer());
        const id = this.next();
        const hash = sha256(bytes);
        this.uploads.push({
          id,
          item_id: e.id,
          type: kind,
          real_name: file.name,
          long_name: `${hash.slice(0, 2)}/${hash}-${id}${extname(file.name)}`,
          hash,
          storage: 1,
          filesize: bytes.length,
          state: 1,
          bytes,
          created_at: now(),
          comment: null,
        });
        return [201, null, loc(`${kind}/${e.id}/uploads/${id}`)];
      }
      if (sid === undefined)
        return [200, this.uploads.filter((u) => u.type === kind && u.item_id === e.id).map(uploadView)];
      const u = this.uploads.find((u) => u.id === sid && u.item_id === e.id);
      if (!u) return [404, { code: 404, message: "Nothing to show with this id", description: "" }];
      return [200, url.searchParams.get("format") === "binary" ? u.bytes : uploadView(u)];
    }
    if (sub === "steps") {
      if (method === "POST") {
        const id = this.next();
        const rawBody = json().body;
        this.steps.push({
          id,
          item_id: e.id,
          type: kind,
          // Trap: the stored body has line breaks as spaces, is trimmed, and is `Untitled` when empty.
          body: (typeof rawBody === "string" ? rawBody : "").replace(/\r\n|\r|\n/g, " ").trim() || "Untitled",
          ordering: this.steps.filter((s) => s.type === kind && s.item_id === e.id).length + 1,
          finished: 0,
          finished_time: null,
          deadline: null,
        });
        return [201, null, loc(`${kind}/${e.id}/steps/${id}`)];
      }
      if (sid === undefined) return [200, this.steps.filter((s) => s.type === kind && s.item_id === e.id)];
      const s = this.steps.find((s) => s.id === sid && s.type === kind && s.item_id === e.id);
      if (!s) return [404, { code: 404, message: "Nothing to show with this id", description: "" }];
      if (method === "PATCH") {
        const b = json();
        if (b.action === "finish") {
          // Trap: toggle, not set; clears deadline; finished_time is kept on un-finish
          s.finished = s.finished ? 0 : 1;
          if (s.finished) s.finished_time = now();
          s.deadline = null;
        }
        if (typeof b.body === "string") s.body = b.body;
        if ("deadline" in b) s.deadline = b.deadline as string | null;
      }
      return [200, s];
    }
    if (sub === "tags" && method === "POST") {
      const tag = String(json().tag);
      if (!e.tags.includes(tag)) e.tags.push(tag);
      return [201, null, loc(`${kind}/${e.id}/tags`)];
    }
    if (sub === "items_links" || sub === "experiments_links") {
      if (method === "POST") {
        if (req.headers["content-type"] !== "application/json")
          return [400, { code: 400, message: "Incorrect content-type header.", description: "" }];
        const k = sub === "items_links" ? "items" : "experiments";
        if (k === kind && sid === e.id) throw new Error("Cannot link to itself");
        if (!e.links[k].includes(sid!)) e.links[k].push(sid!);
        return [201, null, loc(`${kind}/${e.id}/${sub}/${sid}`)];
      }
    }
    if (sub === "revisions" && method === "GET") {
      const rows = this.revisions.filter((r) => r.type === kind && r.item_id === e.id);
      if (sid === undefined)
        return [
          200,
          rows
            .toSorted((a, b) => b.created_at.localeCompare(a.created_at))
            .map(({ id, content_type, created_at, userid }) => ({
              id,
              content_type,
              created_at,
              fullname: this.nameOf(userid),
            })),
        ];
      const rev = rows.find((r) => r.id === sid);
      if (!rev) return [404, { code: 404, message: "Nothing to show with this id", description: "" }];
      const { type: _t, ...row } = rev;
      return [200, { ...row, modified_at: rev.created_at, body_html: rev.body }];
    }
    if (sub === "comments") {
      if (method === "POST") {
        const id = this.next() + 100;
        this.comments.push({
          id,
          item_id: e.id,
          type: kind,
          comment: String(json().comment),
          userid: user.userid,
          fullname: `${user.firstname} ${user.lastname}`,
          created_at: now(),
        });
        return [201, null, loc(`${kind}/${e.id}/comments/${id}`)];
      }
      return [200, this.comments.filter((c) => c.type === kind && c.item_id === e.id)];
    }
    return [400, { code: 400, message: "Invalid endpoint", description: "" }];
  }
}

const extname = (n: string) => (/\.[^.]+$/.exec(n)?.[0] ?? "").toLowerCase();
const uploadView = ({ bytes: _b, ...u }: UploadRow) => ({ ...u, hash_algorithm: "sha256", immutable: 0, userid: 1 });
