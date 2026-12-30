import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { paperRef } from "@elabox/notemd";
import type { PaperInfo, ServerEvent } from "@elabox/protocol";
import { FakeElabServer } from "@elabox/testkit";
import { createApp } from "../src/app.ts";
import { ofAtom, ofCsl, paperLookup, plain } from "../src/paper.ts";
import { undiciNet, type Outbound } from "../src/transport.ts";
import { OWNER_KEY, nodeNet, setup, tempWorkspace } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.useRealTimers();
});

const CSL_TYPE = "application/vnd.citationstyles.csl+json; charset=utf-8";
const CSL = {
  title: "On <i>trans</i>-effects &amp; more",
  author: [{ given: "Ada", family: "One" }, { literal: "The Team" }],
  "container-title": "J. Test",
  issued: { "date-parts": [[2015, 4]] },
  abstract:
    "<jats:title>Abstract</jats:title><jats:p>H<jats:sub>2</jats:sub>O at 5 &lt; x.</jats:p>\n<jats:p>End</jats:p>",
};
const INFO: PaperInfo = {
  title: "On trans-effects & more",
  authors: "Ada One, The Team",
  venue: "J. Test",
  year: "2015",
  abstract: "H2O at 5 < x. End",
  doi: "",
};
const DOI = paperRef("10.1234/x")!;
const csl = (body: unknown = CSL, type = CSL_TYPE) =>
  new Response(JSON.stringify(body), { headers: { "content-type": type } });
const to = (location: string) => new Response(null, { status: 302, headers: { location } });
const atom = (entry: string) =>
  `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom"><title>query</title>${entry}</feed>`;

/** A lookup whose requests `answer` takes. */
function looking(answer: (url: string) => Response | Promise<Response>) {
  const asked: { url: string; init: Outbound }[] = [];
  const rows = new Map<string, { info: PaperInfo | null; at: number }>();
  const look = paperLookup(
    async (url, init) => {
      asked.push({ url, init });
      return answer(url);
    },
    { paper: (k) => rows.get(k), putPaper: (k, info, at) => void rows.set(k, { info, at }) },
  );
  return { look, asked, rows, urls: () => asked.map((a) => a.url) };
}

describe("what a paper is", () => {
  test("a DOI goes from doi.org to its registry, each hop by hand, and names nobody", async () => {
    const { look, asked, urls } = looking((url) =>
      url.startsWith("https://doi.org/") ? to("https://api.crossref.org/v1/works/x/transform") : csl(),
    );
    expect(await look(paperRef("10.1002/(SICI)1(2)3:4<5::A>3.0.CO;2-P")!)).toEqual(INFO);
    expect(urls()).toEqual([
      "https://doi.org/10.1002/(SICI)1(2)3%3A4%3C5%3A%3AA%3E3.0.CO%3B2-P",
      "https://api.crossref.org/v1/works/x/transform",
    ]);
    for (const { init } of asked) {
      expect(init).toMatchObject({ redirect: "manual", maxBytes: 512 * 1024, signal: expect.any(AbortSignal) });
      expect(init.headers).toEqual({
        Accept: "application/vnd.citationstyles.csl+json",
        "User-Agent": "citation-lookup",
      });
    }
  });

  test("a DataCite DOI redirects via data.crosscite.org and resolves cleanly", async () => {
    const { look, urls } = looking((url) =>
      url.startsWith("https://doi.org/")
        ? to("https://data.crosscite.org/application/vnd.citationstyles.csl%2Bjson/10.5281/zenodo.1")
        : csl(),
    );
    expect(await look(paperRef("10.5281/zenodo.1")!)).toEqual(INFO);
    expect(urls()).toEqual([
      "https://doi.org/10.5281/zenodo.1",
      "https://data.crosscite.org/application/vnd.citationstyles.csl%2Bjson/10.5281/zenodo.1",
    ]);
  });

  test.each([
    "https://evil.example/x",
    "http://api.crossref.org/x",
    "http://169.254.169.254/latest",
    "https://127.0.0.1/",
    "https://doi.org:8443/x",
    "https://doi.org.evil.example/x",
    "https://doi.org@evil.example/x",
    "//evil.example/x",
    "file:///etc/passwd",
    "https://[",
  ])("a redirect to %s is not followed", async (location) => {
    const { look, asked } = looking(() => to(location));
    expect(await look(DOI)).toBeNull();
    expect(asked).toHaveLength(1);
  });

  test("a registry may point on within itself, five times and no more", async () => {
    const { look, urls } = looking((url) => to(url.endsWith("/a") ? "b" : "a"));
    expect(await look(DOI)).toBeNull();
    expect(urls()).toHaveLength(6);
    expect(urls()[1]).toBe("https://doi.org/10.1234/a");
  });

  test("CSL as the registries write it: lists, missing parts, tags escaped once more, and lengths", () => {
    expect(ofCsl(CSL)).toEqual(INFO);
    expect(ofCsl({ title: [] })).toBeNull();
    const odd = ofCsl({
      title: ["A &lt;sub&gt;2&lt;/sub&gt; B"],
      "container-title": [],
      publisher: "Zenodo",
      issued: { "date-parts": [[null]] },
      author: Array.from({ length: 12 }, (_, i) => ({ family: `F${i}` })),
      abstract: "x".repeat(5000),
    })!;
    expect(odd).toMatchObject({ title: "A 2 B", venue: "Zenodo", year: "" });
    expect(odd.authors).toMatch(/F9 et al\.$/);
    expect(odd.abstract).toHaveLength(1201);
  });

  test("arXiv: the entry, never the feed around it; none for an unknown paper or an error; no entity is ever defined", async () => {
    const entry = `<entry><id>http://arxiv.org/abs/1706.03762v7</id><title>Attention\n  Is &amp; All</title>
      <author><name>A One</name></author><author><name>B Two</name></author><published>2017-06-12T17:57:34Z</published>
      <summary> Long\n text </summary><arxiv:journal_ref>J. X 1</arxiv:journal_ref><arxiv:doi>10.1/y</arxiv:doi></entry>`;
    const { look, urls } = looking(() => new Response(atom(entry)));
    expect(await look(paperRef("arXiv:hep-th/9901001")!)).toEqual({
      title: "Attention Is & All",
      authors: "A One, B Two",
      venue: "J. X 1",
      year: "2017",
      abstract: "Long text",
      doi: "10.1/y",
    });
    expect(urls()).toEqual(["https://export.arxiv.org/api/query?id_list=hep-th%2F9901001"]);
    expect(ofAtom(atom(""))).toBeNull();
    expect(ofAtom(atom("<entry><id>http://arxiv.org/api/errors#x</id><title>Error</title></entry>"))).toBeNull();
    for (const bad of ["<!DOCTYPE feed>", '<!ENTITY a "b">', "<!doctype x [<!entity y 'z'>]>"])
      expect(() => ofAtom(bad + atom(entry))).toThrow(/entities/);
  });

  test("tags that never end and names that go on cost no time and no room", () => {
    const t0 = performance.now();
    for (const open of [
      "<p alpha ",
      "<",
      "<jats:p",
      "<title>abstract",
      "&lt;i ",
      `&lt;jats:a${"-a".repeat(3000)} `,
      `<list-item${"-x".repeat(3000)} `,
    ])
      expect(plain(open.repeat(Math.ceil((200 * 1024) / open.length)), 1200).length, open).toBeLessThanOrEqual(1201);
    const badAuthor = `&lt;jats:a${"-a".repeat(2000)} x`;
    expect(
      ofCsl({
        title: `T ${badAuthor}`,
        author: Array(120).fill({ literal: badAuthor }),
        abstract: badAuthor.repeat(10),
      })!.title.length,
    ).toBeLessThanOrEqual(401);
    expect(performance.now() - t0).toBeLessThan(100);
    // what is cut within a tag leaves nothing of it; a sign in a short text stays
    expect(plain(`<p>${"<b>x</b>".repeat(5000)}</p>`, 1200)).toBe(`${"x".repeat(1200)}…`);
    expect(plain("a <mml:mi>x</mml:mi> < 5", 100)).toBe("a x < 5");

    const long = "n".repeat(20_000);
    const names = (n: number) => `<author><name>${long}</name></author>`.repeat(n);
    const entry = (n: number) => atom(`<entry><id>x</id><title>T</title>${names(n)}</entry>`);
    expect(ofAtom(entry(1))!.authors).toBe(`${"n".repeat(120)}…`);
    expect(ofAtom(entry(12))!.authors).toMatch(/^[n…, ]{400,401} et al\.$/);
    expect(ofCsl({ title: "T", author: Array(12).fill({ family: long }) })!.authors.length).toBeLessThan(410);
  });

  test("what is known stays for 30 days and longer offline, what is not for an hour, and trouble is not remembered", async () => {
    vi.useFakeTimers();
    let answer: () => Response = () => new Response("gone", { status: 404 });
    const { look, asked, rows } = looking(() => answer());
    const hours = (n: number) => vi.setSystemTime(Date.now() + n * 3_600_000);
    expect([await look(DOI), await look(DOI)]).toEqual([null, null]);
    expect(asked).toHaveLength(1);

    hours(1.1);
    answer = () => new Response("<html>", { headers: { "content-type": "text/html" } });
    expect(await look(DOI)).toBeNull();
    expect(asked).toHaveLength(2);
    hours(1.1);
    rows.clear();
    for (const status of [429, 500, 503]) {
      answer = () => new Response("", { status });
      expect(await look(DOI)).toBeNull();
    }
    answer = () => {
      throw new Error("offline");
    };
    expect(await look(DOI)).toBeNull();
    expect([asked.length, rows.size]).toEqual([6, 0]);

    answer = () => csl();
    expect(await look(DOI)).toEqual(INFO);
    hours(29 * 24);
    expect(await look(DOI)).toEqual(INFO);
    expect(asked).toHaveLength(7);
    hours(2 * 24);
    answer = () => new Response("", { status: 503 });
    expect(await look(DOI)).toEqual(INFO);
    expect(asked).toHaveLength(8);
  });

  test("however many ask at once, it is looked up once", async () => {
    const { look, asked } = looking(() => csl());
    expect(await Promise.all([look(DOI), look(paperRef("https://dx.doi.org/10.1234/X")!)])).toEqual([INFO, INFO]);
    expect(asked).toHaveLength(1);
  });
});

test("`papers` answers by key from the index, over a restart too; it takes keys and nothing else", async () => {
  const e = await setup();
  e.app.close();
  cleanups.push(() => e.fake.stop());
  const out: string[] = [];
  const cfg = {
    ...nodeNet,
    notesDir: tempWorkspace(),
    researchRoot: null,
    baseUrl: e.fake.url,
    apiKey: OWNER_KEY,
    transport: async (url: string, init: Outbound) => {
      if (url.startsWith(e.fake.url)) return nodeNet.transport(url, init);
      out.push(url);
      return url.endsWith("/x") ? csl() : new Response("", { status: 404 });
    },
  };
  const keys = ["doi:10.1234/x", "doi:10.1234/none"];
  for (let i = 0; i < 2; i++) {
    const app = await createApp(cfg);
    expect(await app.call("papers", { keys })).toEqual({ papers: { [keys[0]!]: INFO, [keys[1]!]: null } });
    if (i === 0)
      for (const bad of ["https://evil.example/", "https://doi.org/10.1234/x", "10.1234/x", "doi:10.1234/X", 5])
        await expect(app.call("papers", { keys: [bad as string] })).rejects.toThrow(/not the key of a paper/);
    await expect(app.call("papers", { keys: Array(26).fill(keys[0]) as string[] })).rejects.toThrow(/at most 25/);
    app.close();
  }
  expect(out).toEqual(["https://doi.org/10.1234/x", "https://doi.org/10.1234/none"]);
});

test("while the host's `paperLookup` is off nothing is asked, not even what waits its turn; on again, it is", async () => {
  const fake = new FakeElabServer();
  await fake.start();
  const out: string[] = [];
  let answer = () => {};
  let gate: Promise<void> | null = null;
  const configFile = join(tempWorkspace(), "config.json");
  const app = await createApp({
    ...nodeNet,
    notesDir: tempWorkspace(),
    researchRoot: null,
    baseUrl: fake.url,
    apiKey: OWNER_KEY,
    configFile,
    transport: async (url: string, init: Outbound) => {
      if (url.startsWith(fake.url)) return nodeNet.transport(url, init);
      out.push(url);
      await gate;
      return csl();
    },
  });
  cleanups.push(
    () => fake.stop(),
    () => app.close(),
  );
  const seen: string[] = [];
  app.events.on("event", (e: ServerEvent) => seen.push(e.type));
  const [x, y, z] = ["doi:10.1234/x", "doi:10.1234/y", "doi:10.1234/z"] as [string, string, string];
  expect(await app.call("config.get", {})).toMatchObject({ paperLookup: true });
  expect(await app.call("papers", { keys: [x] })).toEqual({ papers: { [x]: INFO } });

  // two are under way, and two wait behind them
  gate = new Promise((ok) => (answer = ok));
  const late = app.call("papers", { keys: ["doi:10.1234/1", "doi:10.1234/2", y, z] });
  await vi.waitFor(() => expect(out).toHaveLength(3));
  await expect(app.call("config.set", { paperLookup: "no" as never })).rejects.toThrow(/boolean/);
  expect(await app.call("config.set", { paperLookup: false })).toMatchObject({ paperLookup: false });
  expect(seen).toEqual(["resync", "remote.changed"]);
  answer();
  expect((await late).papers).toMatchObject({ [y]: null, [z]: null });
  expect(await app.call("papers", { keys: [x, y] })).toEqual({ papers: { [x]: null, [y]: null } });
  await expect(app.call("papers", { keys: ["https://evil.example/"] })).rejects.toThrow(/not the key/);
  // other settings leave it as it is, and it outlives a restart
  await app.call("config.set", { researchRoot: null });
  expect(JSON.parse(readFileSync(configFile, "utf8"))).toMatchObject({ paperLookup: false });
  expect(out).toHaveLength(3);

  await app.call("config.set", { paperLookup: true });
  await app.call("config.set", { paperLookup: true });
  expect(seen.filter((t) => t === "resync")).toHaveLength(2);
  expect(await app.call("papers", { keys: [x, y] })).toEqual({ papers: { [x]: INFO, [y]: INFO } });
  expect(out.at(-1)).toBe("https://doi.org/10.1234/y");
});

describe("the undici transport", () => {
  let origin = "";
  let closed = 0;
  let hits: string[] = [];
  beforeEach(async () => {
    [closed, hits] = [0, []];
    const server = createServer((req, res) => {
      hits.push(req.url!);
      res.on("close", () => closed++);
      if (req.url === "/moved") return res.writeHead(302, { location: "/there" }).end();
      if (req.url === "/slow") return;
      if (req.url !== "/endless") return res.end("x".repeat(100));
      const more = () => {
        while (!res.destroyed && res.write("x".repeat(1024)));
      };
      res.on("drain", more);
      more();
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
  });
  const { transport } = undiciNet();

  test("follows a redirect unless told to leave it", async () => {
    expect(await (await transport(`${origin}/moved`, {})).text()).toHaveLength(100);
    hits = [];
    const res = await transport(`${origin}/moved`, { redirect: "manual", maxBytes: 10 });
    expect([res.status, res.headers.get("location"), hits]).toEqual([302, "/there", ["/moved"]]);
  });

  test("gives up on an answer that is too long while it comes, and on one that does not come", async () => {
    expect(await (await transport(`${origin}/ok`, { maxBytes: 100 })).text()).toHaveLength(100);
    await expect(transport(`${origin}/ok`, { maxBytes: 99 }).then((r) => r.text())).rejects.toThrow(/over 99 bytes/);
    const before = closed;
    await expect(transport(`${origin}/endless`, { maxBytes: 5000 }).then((r) => r.text())).rejects.toThrow(/over 5000/);
    await vi.waitFor(() => expect(closed).toBeGreaterThan(before));
    await expect(transport(`${origin}/slow`, { signal: AbortSignal.timeout(50) })).rejects.toThrow(/timeout/i);
  });
});
