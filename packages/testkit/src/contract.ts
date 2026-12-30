/**
 * Shared eLabFTW 6.0.9 contract suite. The same tests run against the live pinned container
 * (`pnpm contract`, Apple `container` or docker compose) and against `FakeElabServer`, so every trap
 * the client guards against is proven to exist upstream and reproduced by the fake.
 *
 * Live runs compare `Filter::body()` output with `fixtures/filter-body.json` (upstream drift check);
 * `ELAB_RECORD=1` re-captures the golden fixtures instead.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, describe, expect, test } from "vitest";

export interface Target {
  url: string;
  ownerKey: string;
  peerKey: string;
}

const FIXTURE_FILE = new URL("../fixtures/filter-body.json", import.meta.url);

/** Inputs whose stored form is pinned as golden fixtures. */
export const BODY_SAMPLES: Record<string, string> = {
  figure:
    '<figure><img src="app/download.php?f=95%2Fx.png&amp;name=%E5%9B%B3%201%20(%E8%A9%A6%E6%96%99).png&amp;storage=1" width="80%" alt="whatever"><figcaption>図 1 H<sub>2</sub>O</figcaption></figure>',
  inline:
    "<p>a <s>old</s> <del>gone</del> x<sup>2</sup> H<sub>2</sub>O $a < b$ and $c > d$ and \\$100 and $a*b*c$ &amp; R&D</p>",
  display: "$$\\begin{aligned} x &= 1 \\\\ y &< 2 \\end{aligned}$$",
  table:
    '<table><thead><tr><th style="text-align:right">A</th><th align="center">B</th></tr></thead><tbody><tr><td colspan="2">c<br>d</td></tr><tr><td rowspan="1">e</td><td>f</td></tr></tbody></table>',
  misc: '<h2 id="x">Head</h2><!-- comment --><details><summary>More</summary>\n<p>hidden</p></details>\n<pre class="language-python"><code>if a &lt; b: print("$x$")</code></pre>',
  compiled:
    '<h1>Synthesis</h1>\n<p>Yield of H<sub>2</sub>O: $\\eta = 1 - e^{-kt}$, price \\$100.</p>\n<figure><img src="app/download.php?f=ab%2Fcd.png&amp;name=fig.png&amp;storage=1" width="60%"><figcaption>Fig. 1</figcaption></figure>\n<table>\n<tr>\n<th style="text-align:left">a</th>\n<th style="text-align:right">b</th>\n</tr>\n<tr>\n<td>1<br>2</td>\n<td>3</td>\n</tr>\n</table>\n<pre class="language-python"><code>x = "$5"\n</code></pre>\n<ul>\n<li><s>gone</s></li>\n</ul>\n',
  dangerous:
    '<p onclick="x()">t<script>alert(1)</script><a href="javascript:alert(1)">j</a><img src="data:image/png;base64,AA" alt="z"></p>',
};

export function api(t: Target, key = t.ownerKey) {
  const base = `${t.url}/api/v2`;
  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const init: RequestInit = { method, headers: { Authorization: key, ...headers } };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      init.body = typeof body === "string" ? body : JSON.stringify(body);
      (init.headers as Record<string, string>)["Content-Type"] ??= "application/json";
    }
    const res = await fetch(`${base}/${path}`, init);
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString("utf8");
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* binary */
    }
    return { status: res.status, headers: res.headers, json, buf };
  }
  return {
    call,
    async create(kind: "experiments" | "items" = "experiments") {
      const r = await call("POST", kind, {});
      expect(r.status).toBe(201);
      return Number(r.headers.get("location")!.split("/").pop());
    },
    get: (path: string) => call("GET", path),
    patch: (path: string, body: unknown, headers?: Record<string, string>) => call("PATCH", path, body, headers),
  };
}

export function contractSuite(name: string, target: () => Target, opts: { record?: boolean } = {}) {
  describe(`eLabFTW 6.0.9 contract — ${name}`, () => {
    const golden: Record<string, string> = Object.fromEntries(
      (() => {
        try {
          return JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as { name: string; stored: string }[];
        } catch {
          return [];
        }
      })().map((r) => [r.name, r.stored]),
    );
    const recorded: { name: string; input: string; stored: string }[] = [];
    afterAll(() => {
      if (opts.record && recorded.length) writeFileSync(FIXTURE_FILE, JSON.stringify(recorded, null, 2) + "\n");
    });

    test('POST creates a pristine entry (body/metadata null, no uploads/steps); PATCH body:"" stores ""; Location carries the id', async () => {
      const a = api(target());
      const id = await a.create();
      // elabox's initial observation guard (`Remote.pristine`) relies on exactly this creation state
      const pristine = { body: null, metadata: null, uploads: [], steps: [] };
      expect((await a.get(`experiments/${id}`)).json).toMatchObject({ id, content_type: 1, locked: 0, ...pristine });
      const item = await a.create("items");
      expect((await a.get(`items/${item}`)).json).toMatchObject({ id: item, ...pristine });
      const p = await a.patch(`experiments/${id}`, { body: "", content_type: 1 });
      expect(p.status).toBe(200);
      expect(p.json.body).toBe("");
      expect((await a.get(`experiments/${id}`)).json.body).toBe("");
    });

    for (const [sample, input] of Object.entries(BODY_SAMPLES)) {
      test(`Filter::body() normalizes '${sample}' deterministically and converges on re-PATCH`, async () => {
        const a = api(target());
        const id = await a.create();
        const p = await a.patch(`experiments/${id}`, { body: input, content_type: 1 });
        expect(p.status).toBe(200);
        const stored: string = p.json.body;
        expect(p.json.body_html).toBe(stored);
        expect((await a.get(`experiments/${id}`)).json.body).toBe(stored);
        const again = await a.patch(`experiments/${id}`, { body: stored });
        expect(again.json.body).toBe(stored);
        if (opts.record) recorded.push({ name: sample, input, stored });
        else if (golden[sample] !== undefined) expect(stored).toBe(golden[sample]);
        assertNormalization(sample, stored);
      });
    }

    test("locked:1 does not stop the owner's PATCH (client-side guard is mandatory)", async () => {
      const a = api(target());
      const id = await a.create();
      expect((await a.patch(`experiments/${id}`, { action: "lock" })).status).toBe(200);
      expect((await a.get(`experiments/${id}`)).json.locked).toBe(1);
      const p = await a.patch(`experiments/${id}`, { body: "<p>after lock</p>", content_type: 1 });
      expect(p.status).toBe(200);
      expect((await a.get(`experiments/${id}`)).json).toMatchObject({ locked: 1, body: "<p>after lock</p>" });
    });

    test("Steps PATCH {action:finish} is a non-idempotent toggle that clears the deadline", async () => {
      const a = api(target());
      const id = await a.create();
      const c = await a.call("POST", `experiments/${id}/steps`, { body: "weigh 1.00 g" });
      expect(c.status).toBe(201);
      const sid = Number(c.headers.get("location")!.split("/").pop());
      expect((await a.patch(`experiments/${id}/steps/${sid}`, { deadline: "2030-01-01 10:00:00" })).json.deadline).toBe(
        "2030-01-01 10:00:00",
      );
      const first = (await a.patch(`experiments/${id}/steps/${sid}`, { action: "finish" })).json;
      expect(first).toMatchObject({ finished: 1, deadline: null });
      const second = (await a.patch(`experiments/${id}/steps/${sid}`, { action: "finish" })).json;
      expect(second.finished).toBe(0); // a blind retry un-finishes the step
      const listed = (await a.get(`experiments/${id}/steps`)).json.find((s: { id: number }) => s.id === sid);
      expect(listed.finished).toBe(0);
    });

    test("link POST needs Content-Type: application/json even with an empty body; repeating it is idempotent", async () => {
      const a = api(target());
      const exp = await a.create();
      const item = await a.create("items");
      const bare = await fetch(`${target().url}/api/v2/experiments/${exp}/items_links/${item}`, {
        method: "POST",
        headers: { Authorization: target().ownerKey },
      });
      expect(bare.status).toBe(400);
      expect(((await bare.json()) as { message: string }).message).toBe("Incorrect content-type header.");
      expect(
        (await a.call("POST", `experiments/${exp}/items_links/${item}`, "", { "Content-Type": "application/json" }))
          .status,
      ).toBe(201);
      expect((await a.call("POST", `experiments/${exp}/items_links/${item}`, {})).status).toBe(201);
      const e = (await a.get(`experiments/${exp}`)).json;
      expect(e.items_links.map((l: { entityid: number }) => l.entityid)).toEqual([item]);
      expect(
        (await a.get(`items/${item}`)).json.related_experiments_links.map((l: { entityid: number }) => l.entityid),
      ).toEqual([exp]);
    });

    test("multipart upload keeps a Japanese/special real_name verbatim and reports its SHA-256", async () => {
      const a = api(target());
      const id = await a.create();
      const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(`contract ${id}`)]);
      const form = new FormData();
      form.append("file", new Blob([bytes]), "図 1 (試料).png");
      const up = await a.call("POST", `experiments/${id}/uploads`, form);
      expect(up.status).toBe(201);
      const uid = Number(up.headers.get("location")!.split("/").pop());
      const row = (await a.get(`experiments/${id}/uploads/${uid}`)).json;
      expect(row).toMatchObject({
        real_name: "図 1 (試料).png",
        hash: createHash("sha256").update(bytes).digest("hex"),
        hash_algorithm: "sha256",
        storage: 1,
        state: 1,
      });
      expect(row.long_name).toMatch(/^[0-9a-f]{2}\//);
      expect((await a.get(`experiments/${id}/uploads/${uid}?format=binary`)).buf.equals(bytes)).toBe(true);
      expect((await a.get(`experiments/${id}`)).json.uploads.map((u: { id: number }) => u.id)).toEqual([uid]);
    });

    test("PATCH ignores If-Match / If-Unmodified-Since and GET sends no ETag (no server-side CAS)", async () => {
      const a = api(target());
      const id = await a.create();
      const g = await a.get(`experiments/${id}`);
      expect(g.headers.get("etag")).toBeNull();
      const m = await a.patch(`experiments/${id}`, { title: "if-match" }, { "If-Match": '"stale-etag"' });
      expect(m.status).toBe(200);
      const u = await a.patch(
        `experiments/${id}`,
        { title: "if-unmodified" },
        { "If-Unmodified-Since": "Mon, 01 Jan 2001 00:00:00 GMT" },
      );
      expect(u.status).toBe(200);
      expect((await a.get(`experiments/${id}`)).json.title).toBe("if-unmodified");
    });

    test("permissions: a 10…50 base level beside validated teams/users/teamgroups JSON; owner-only hides entity and uploads", async () => {
      const a = api(target());
      const peer = api(target(), target().peerKey);
      const peerId = (await peer.get("users/me")).json.userid as number;
      const id = await a.create();
      const none = '{"teams": [], "users": [], "teamgroups": []}';
      expect((await a.get(`experiments/${id}`)).json).toMatchObject({
        canread_base: 30,
        canread: none,
        canwrite_base: 20,
        canwrite: none,
      });
      expect((await peer.get(`experiments/${id}`)).status).toBe(200);
      const p = await a.patch(`experiments/${id}`, {
        canread_base: 10,
        canread: '{"teams":[],"users":[],"teamgroups":[]}',
        canwrite_base: 10,
        canwrite: '{"teams":[],"users":[],"teamgroups":[]}',
      });
      expect(p.status).toBe(200);
      const owner = { canread_base: 10, canread: none, canwrite_base: 10, canwrite: none };
      expect(p.json).toMatchObject(owner); // the PATCH response already carries the applied permissions
      expect((await a.get(`experiments/${id}`)).json).toMatchObject(owner);
      const form = new FormData();
      form.append("file", new Blob([Buffer.from(`perms ${id}`)]), "secret.png");
      const up = await a.call("POST", `experiments/${id}/uploads`, form);
      const uid = Number(up.headers.get("location")!.split("/").pop());
      expect((await peer.get(`experiments/${id}`)).status).toBe(403);
      expect((await peer.get(`experiments/${id}/uploads/${uid}`)).status).toBe(403);
      for (const [bad, message] of [
        [{ canread_base: 15 }, "The base visibility parameter is not valid."],
        [{ canread_base: null }, "The base visibility parameter is not valid."],
        [{ canread: "garbage" }, "The visibility parameter could not be decoded as JSON."],
        [{ canread: '{"teams":[]}' }, "The visibility parameter teamgroups is wrong."],
      ] as const) {
        const r = await a.patch(`experiments/${id}`, bad);
        expect(r.status).toBe(400);
        expect(r.json.message).toBe(message);
      }
      expect((await a.get(`experiments/${id}`)).json).toMatchObject(owner);
      // stored JSON is re-serialized MySQL-style (key order by length, `", "` separators)
      const shared = await a.patch(`experiments/${id}`, {
        canread: JSON.stringify({ users: [peerId], teamgroups: [], teams: [] }),
      });
      expect(shared.json.canread).toBe(`{"teams": [], "users": [${peerId}], "teamgroups": []}`);
      expect((await peer.get(`experiments/${id}`)).status).toBe(200);
    });

    test("Step POST stores line breaks as spaces, trims, and names an empty body Untitled", async () => {
      const a = api(target());
      const id = await a.create();
      for (const body of ["  <b>Measure</b> A & B  ", "a\r\nb", "a\n\nb", " \n x \n ", ""])
        expect((await a.call("POST", `experiments/${id}/steps`, { body })).status).toBe(201);
      expect((await a.get(`experiments/${id}/steps`)).json.map((s: { body: string }) => s.body)).toEqual([
        "<b>Measure</b> A & B",
        "a b",
        "a  b",
        "x",
        "Untitled",
      ]);
    });

    test("tags are add-only POSTs surfaced as tags_decoded", async () => {
      const a = api(target());
      const id = await a.create();
      expect((await a.call("POST", `experiments/${id}/tags`, { tag: "1,2-dichloroethane" })).status).toBe(201);
      expect((await a.call("POST", `experiments/${id}/tags`, { tag: "PCR" })).status).toBe(201);
      const e = (await a.get(`experiments/${id}`)).json;
      expect(e.tags_decoded.map((t: { tag: string }) => t.tag).sort()).toEqual(["1,2-dichloroethane", "PCR"]);
    });

    test("list GET with scope=2&full=1 carries body while omitting body_html and single-entity sub-arrays (comments/uploads/steps/links), and detail GET populates comment fullname", async () => {
      const owner = api(target());
      const peer = api(target(), target().peerKey);
      const id = await peer.create("experiments");
      expect(
        (
          await peer.patch(`experiments/${id}`, {
            title: "Peer List Contract",
            body: "<p>peer body</p>",
            content_type: 1,
          })
        ).status,
      ).toBe(200);
      expect((await peer.call("POST", `experiments/${id}/comments`, { comment: "Peer note" })).status).toBe(201);
      const detail = (await owner.get(`experiments/${id}`)).json;
      expect(detail.comments).toMatchObject([{ comment: "Peer note", fullname: expect.any(String) }]);
      expect(detail.comments[0].fullname.length).toBeGreaterThan(0);

      const listRows = (await owner.get("experiments?scope=2&full=1&limit=100&offset=0")).json as Record<
        string,
        unknown
      >[];
      const hit = listRows.find((r) => r.id === id);
      expect(hit).toBeDefined();
      expect(hit).toMatchObject({
        id,
        title: "Peer List Contract",
        body: "<p>peer body</p>",
      });
      expect(hit).toHaveProperty("metadata"); // the extra fields shown on a card need no detail GET
      for (const sub of [
        "body_html",
        "comments",
        "uploads",
        "steps",
        "items_links",
        "experiments_links",
        "related_items_links",
        "related_experiments_links",
      ]) {
        expect(hit).not.toHaveProperty(sub);
      }
      expect(
        ((await owner.get("experiments?scope=1&full=1&limit=100&offset=0")).json as { id: number }[]).some(
          (r) => r.id === id,
        ),
      ).toBe(false);
    });

    test("only a resource made bookable takes bookings, and the list says which are", async () => {
      const a = api(target());
      const item = await a.create("items");
      expect((await a.get(`items/${item}`)).json).toMatchObject({ is_bookable: 0, book_max_minutes: 0 });
      const slot = { title: "XRD", start: "2030-01-01 10:00:00", end: "2030-01-01 11:00:00" };
      expect(await a.call("POST", `events/${item}`, slot)).toMatchObject({
        status: 400,
        json: { message: "You do not have the permission to book this entry." },
      });
      expect((await a.patch(`items/${item}`, { is_bookable: 1, title: "SmartLab" })).json.is_bookable).toBe(1);
      const listed = (await a.get("items?scope=2&full=1&limit=100&offset=0")).json as { id: number }[];
      expect(listed.find((r) => r.id === item)).toMatchObject({ is_bookable: 1, book_max_minutes: 0 });
      const made = await a.call("POST", `events/${item}`, slot);
      expect(made.status).toBe(201);
      expect(made.headers.get("location")).toMatch(/\/api\/v2\/event\/\d+$/);
    });

    test("booking times are wall-clock text: an offset is cut off, midnight is stored a second late, `T` alone is refused", async () => {
      const a = api(target());
      const item = await a.create("items");
      await a.patch(`items/${item}`, { is_bookable: 1, title: "SmartLab" });
      const book = (start: string, end: string) => a.call("POST", `events/${item}`, { title: "memo", start, end });
      const shifted = await book("2030-01-02T00:00:00+09:00", "2030-01-02T01:00:00+09:00");
      const id = Number(shifted.headers.get("location")!.split("/").pop());
      const stored = { id, title_only: "memo", start: "2030-01-02 00:00:01", end: "2030-01-02 01:00:00" };
      expect((await a.get(`event/${id}`)).json).toMatchObject({ ...stored, item, title: "memo", experiment: null });
      expect(await book("2030-01-03T10:00:00", "2030-01-03T11:00:00")).toMatchObject({
        status: 400,
        json: { message: "Could not understand date format!" },
      });
      const listed = await a.get(`events?items[]=${item}&start=2030-01-02%2000:00:00&end=2030-01-03%2000:00:00`);
      expect(listed.json).toMatchObject([
        { ...stored, items_id: item, item_title: "SmartLab", fullname: "Owner Contract" },
      ]);
      expect((await a.get(`events?items[]=${item}&start=2030-01-04%2000:00:00`)).json).toEqual([]);
    });

    test("PATCH /event takes the times and the memo at once, a memo alone, and an experiment to bind or unbind", async () => {
      const a = api(target());
      const peer = api(target(), target().peerKey);
      const item = await a.create("items");
      await a.patch(`items/${item}`, { is_bookable: 1 });
      const made = await a.call("POST", `events/${item}`, { start: "2030-02-01 10:00:00", end: "2030-02-01 11:00:00" });
      const id = Number(made.headers.get("location")!.split("/").pop());
      const times = { start: "2030-02-01 13:00:00", end: "2030-02-01 15:00:00" };
      expect((await a.patch(`event/${id}`, { target: "datetime", title: "moved", ...times })).json).toMatchObject({
        ...times,
        title: "moved",
      });
      expect((await a.patch(`event/${id}`, { target: "title", title: "memo" })).json).toMatchObject({
        ...times,
        title: "memo",
      });
      expect((await a.patch(`event/${id}`, { target: "nope" })).json.message).toBe("Incorrect target parameter.");
      expect((await peer.patch(`event/${id}`, { target: "title", title: "no" })).status).toBe(403);

      const exp = await a.create();
      await a.patch(`experiments/${exp}`, { title: "Private", canread_base: 10 });
      expect((await a.patch(`event/${id}`, { target: "experiment", id: exp })).json).toMatchObject({
        experiment: exp,
        experiment_title: "Private",
      });
      // the booking is shown to everyone, but an experiment they may not read looks unbound
      expect((await peer.get(`events?items[]=${item}`)).json).toMatchObject([
        { id, experiment: null, experiment_title: null },
      ]);
      expect((await a.patch(`event/${id}`, { target: "experiment", id: null })).json.experiment).toBeNull();
    });

    test("what the resource forbids comes back as a message, and a removed booking is a 404", async () => {
      const a = api(target());
      const peer = api(target(), target().peerKey);
      const item = await a.create("items");
      await a.patch(`items/${item}`, { is_bookable: 1, book_can_overlap: 0, book_max_minutes: 120 });
      const slot = (start: string, end: string) => ({ start: `2030-03-01 ${start}:00`, end: `2030-03-01 ${end}:00` });
      const made = await peer.call("POST", `events/${item}`, slot("10:00", "11:00"));
      const event = `event/${made.headers.get("location")!.split("/").pop()}`;
      const refusal = async (body: object) => (await peer.call("POST", `events/${item}`, body)).json.message;
      expect(await refusal(slot("10:30", "11:30"))).toBe("Overlapping booking slots is not permitted.");
      expect(await refusal(slot("12:00", "15:00"))).toBe("Each time slot is limited to 120 minutes.");
      expect(await refusal({ start: "2020-01-01 10:00:00", end: "2020-01-01 11:00:00" })).toBe(
        "Creation/modification of events in the past is not allowed!",
      );
      expect((await peer.call("POST", `events/${item}`, slot("11:00", "12:00"))).status).toBe(201); // touching is fine
      await a.patch(`items/${item}`, { book_is_cancellable: 0 });
      expect((await peer.call("DELETE", event)).json.message).toBe("Event cancellation is not permitted.");
      await a.patch(`items/${item}`, { book_is_cancellable: 1 });
      expect((await peer.call("DELETE", event)).status).toBe(204);
      expect((await peer.get(event)).status).toBe(404);
      expect((await peer.call("DELETE", event)).status).toBe(404);
    });

    test("revisions keep a body when its length changed by 100 characters; the list has no bodies", async () => {
      const a = api(target());
      const peer = api(target(), target().peerKey);
      const id = await a.create();
      const long = `<p>second ${"x".repeat(200)}</p>`;
      for (const body of ["<p>first</p>", long, `${long}<p>tiny</p>`])
        await a.patch(`experiments/${id}`, { body, content_type: 1 });
      const list = (await a.get(`experiments/${id}/revisions`)).json as { id: number; created_at: string }[];
      expect(list).toHaveLength(2);
      for (const r of list)
        expect(r).toEqual({ id: r.id, content_type: 1, created_at: r.created_at, fullname: "Owner Contract" });
      const bodies = await Promise.all(list.map((r) => a.get(`experiments/${id}/revisions/${r.id}`)));
      expect(new Set(bodies.map((r) => r.json.body_html))).toEqual(new Set(["<p>first</p>", long]));
      expect((await a.get(`experiments/${id}/revisions/999999`)).status).toBe(404);
      await a.patch(`experiments/${id}`, { canread_base: 10 });
      expect((await peer.get(`experiments/${id}/revisions`)).status).toBe(403);
    });
  });
}

/** Properties every normalization must have, independent of the exact golden bytes. */
function assertNormalization(sample: string, s: string) {
  const checks: Record<string, () => void> = {
    figure: () => {
      expect(s).toContain("<figure><img ");
      expect(s).toContain("<figcaption>図 1 H<sub>2</sub>O</figcaption></figure>");
      expect(s).toContain(
        'alt="download.php?f=95%2Fx.png&amp;name=%E5%9B%B3%201%20(%E8%A9%A6%E6%96%99).png&amp;storage=1"',
      );
    },
    inline: () => {
      expect(s).toContain("<s>old</s> gone");
      expect(s).not.toContain("<del>");
      expect(s).toContain("$a &lt; b$");
      expect(s).toContain("\\$100");
      expect(s).toContain("$a*b*c$");
    },
    display: () => expect(s).toContain("$$\\begin{aligned} x &amp;= 1"),
    table: () => {
      expect(s).not.toMatch(/<\/?(thead|tbody)>/);
      expect(s).toContain('<th style="text-align:right;">A</th><th>B</th>');
      expect(s).toContain('<td colspan="2">c<br>d</td>');
      expect(s).toContain('rowspan="1"');
    },
    misc: () => {
      expect(s).toContain("<h2>Head</h2>");
      expect(s).not.toContain("<!--");
      expect(s).toContain("<details><summary>More</summary>");
      expect(s).toContain('<pre class="language-python"><code>');
    },
    compiled: () => expect(s).toContain("<figcaption>Fig. 1</figcaption>"),
    dangerous: () => {
      expect(s).not.toMatch(/script|onclick|javascript:|data:image/);
    },
  };
  checks[sample]?.();
}
