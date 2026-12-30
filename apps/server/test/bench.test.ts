import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MAX_CARDS, type CardRef, type EntityType, type ServerEvent } from "@elabox/protocol";
import { fetchHandler } from "../src/http.ts";
import { OWNER_KEY, PNG, settle, setup, tempWorkspace } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function start(notes: Record<string, string | Uint8Array>, research: Record<string, string | Uint8Array> = {}) {
  const lab = tempWorkspace(research);
  const e = await setup(notes, lab);
  cleanups.push(
    () => e.fake.stop(),
    () => e.app.close(),
  );
  const api = (path: string, init: { method?: string; body?: string | FormData; json?: boolean } = {}) =>
    fetch(`${e.fake.url}/api/v2/${path}`, {
      method: init.method ?? "GET",
      body: init.body,
      headers: { Authorization: OWNER_KEY, ...(init.json && { "content-type": "application/json" }) },
    });
  /** An entry made on the web whose body shows `files`. */
  const seed = async (kind: EntityType, body: string, files: Record<string, Uint8Array> = {}, metadata?: object) => {
    const id = Number((await api(kind, { method: "POST" })).headers.get("location")!.split("/").pop());
    let shown = "";
    for (const [name, bytes] of Object.entries(files)) {
      const form = new FormData();
      form.set("file", new File([bytes], name));
      const at = (await api(`${kind}/${id}/uploads`, { method: "POST", body: form })).headers.get("location")!;
      const u = (await (await api(`${kind}/${id}/uploads/${at.split("/").pop()}`)).json()) as { long_name: string };
      shown += `<p><img src="app/download.php?f=${encodeURIComponent(u.long_name)}&amp;name=${name}&amp;storage=1"></p>`;
    }
    await api(`${kind}/${id}`, {
      method: "PATCH",
      json: true,
      body: JSON.stringify({
        title: "On the web",
        content_type: 1,
        body: shown + body,
        ...(metadata && { metadata: JSON.stringify(metadata) }),
      }),
    });
    return id;
  };
  const cards = (...of: CardRef[]) => e.app.call("cards", { of });
  return { ...e, lab, seed, cards };
}

const BIG = Buffer.alloc(2 * 1024 * 1024 + 1);

describe("cards", () => {
  test("a note: its running text, the first image it shows that is there and small enough, and its steps, asking eLabFTW nothing", async () => {
    const body = [
      "# Heading",
      "",
      "| a | b |",
      "|---|---|",
      "| cell | cell |",
      "",
      "```py",
      "code_block()",
      "```",
      "",
      "Yield was **83 %** at \\$5, `T` = 300 K &amp; dry.",
      "",
      "![](assets/gone.png)",
      "",
      "![](assets/big.png)",
      "",
      '<figure><img src="research:p/fig.svg"><figcaption>caption</figcaption></figure>',
      "",
      "x".repeat(400),
    ].join("\n");
    const { cards, app, fake } = await start(
      {
        "a.md": `---\ntitle: A\nattachments: [assets/raw.png]\n---\n${body}\n`,
        "b.md": "---\ntitle: B\nattachments: [assets/raw.png]\n---\n[raw](assets/raw.png)\n",
        "assets/big.png": BIG,
        "assets/raw.png": PNG,
      },
      { "p/fig.svg": "<svg/>" },
    );
    await app.call("steps.addLocal", { path: "a.md", body: "weigh" });
    await app.call("steps.addLocal", { path: "a.md", body: "stir" });
    await app.call("steps.set", { path: "a.md", id: null, localIndex: 1, body: "weigh", finished: true });
    const before = fake.requests.length;
    const [a, b] = await cards({ path: "a.md" }, { path: "b.md" });
    expect(a).toMatchObject({
      image: { path: "research:p/fig.svg" },
      steps: { done: 1, total: 2, next: "stir" },
      facts: [],
    });
    expect(a!.excerpt).toMatch(/^Yield was 83 % at \$5, T = 300 K & dry\. x+…$/);
    expect(a!.excerpt).toHaveLength(200);
    expect(b).toMatchObject({ image: null, steps: null }); // linked or attached is not shown
    expect(fake.requests).toHaveLength(before);
  });

  test("an entry: facts in order with 0 and its unit kept, and a detail fetched once at most", async () => {
    const field = (value: unknown, position: number, unit?: string) => ({ type: "text", value, position, unit });
    const { app, cards, fake, seed } = await start({ "a.md": "# a\n" });
    const id = await seed(
      "items",
      "<h1>Toluene</h1><p>Keep dry&nbsp;&#8451;</p>",
      { "raw.csv": Buffer.from("a"), "fig.png": PNG },
      {
        extra_fields: {
          残量: field(0, 2, "g"),
          CAS: field("108-88-3", 1),
          空: field("", 3, "mL"),
          危険: field(["可燃", "有害"], 4),
          ...Object.fromEntries(["e", "f", "g", "h"].map((k, i) => [k, field(k, 5 + i)])),
        },
      },
    );
    const plain = await seed("experiments", "<p>no figure</p>");
    await app.call("remote.refresh", { entityType: "items" });
    await app.call("remote.refresh", { entityType: "experiments" });
    fake.requests.length = 0;
    const of: CardRef[] = [
      { entityType: "items", id },
      { entityType: "experiments", id: plain },
    ];
    const [item, exp] = await cards(...of);
    expect(item!.facts).toEqual([
      ["CAS", "108-88-3"],
      ["残量", "0 g"],
      ["危険", "可燃, 有害"],
      ["e", "e"],
      ["f", "f"],
      ["g", "g"],
    ]);
    expect(item!.excerpt).toBe("Keep dry ℃");
    expect(item!.image).toMatchObject({ entityType: "items", id });
    expect(exp).toEqual({ excerpt: "no figure", image: null, steps: null, facts: [] });
    expect(fake.requests.map((r) => r.path)).toEqual([`/api/v2/items/${id}`]);
    await cards(...of);
    expect(fake.requests).toHaveLength(1);

    // An upstream 404/403 during detail lookup returns null rather than serving deleted/denied cached text
    const doomed = await seed("items", "<p>revoked reagent</p>", { "secret.png": PNG });
    await app.call("remote.refresh", { entityType: "items" });
    fake.entities.items.delete(doomed);
    expect(await cards({ entityType: "items", id: doomed })).toEqual([null]);

    // the picture itself comes over once, too
    const { uploadId } = item!.image as { uploadId: number };
    const get = () => fetchHandler(app, "t")(new Request(`http://x/remote-upload/items/${id}/${uploadId}`));
    expect((await get()).status).toBe(200);
    const after = fake.requests.length;
    expect(Buffer.from(await (await get()).arrayBuffer())).toEqual(PNG);
    expect(fake.requests).toHaveLength(after);
  });

  test("a published note has the facts and steps known of its entry", async () => {
    const { app, cards, fake } = await start({ "a.md": "---\ntitle: A\n---\n\ntext\n" });
    await app.call("steps.addLocal", { path: "a.md", body: "weigh" });
    const { reviewId } = await app.call("publish.review", { path: "a.md" });
    await app.call("publish.approve", { reviewId, approvalId: randomUUID() });
    await settle(app, "a.md");
    await app.call("steps.list", { path: "a.md" });
    const before = fake.requests.length;
    expect((await cards({ path: "a.md" }))[0]!.steps).toEqual({ done: 0, total: 1, next: "weigh" });
    expect(fake.requests).toHaveLength(before);
  });

  test("anything but a visible note or a known entry is null, and spoils nothing else", async () => {
    const { cards, app, root } = await start(
      { "a.md": "text\n", ".hidden.md": "secret", "assets/raw.txt": "secret" },
      { "p/x.md": "secret" },
    );
    symlinkSync(join(root, ".hidden.md"), join(root, "link.md"));
    const bad = [
      { path: "assets/raw.txt" },
      { path: ".hidden.md" },
      { path: "link.md" },
      { path: "../a.md" },
      { path: "research:p/x.md" },
      { path: "gone.md" },
      { path: 5 },
      { path: ["a.md"] },
      null,
      "a.md",
      { entityType: "users", id: 1 },
      { entityType: "items", id: -1 },
      { entityType: "items", id: 999 },
    ] as unknown as CardRef[];
    const got = await cards(...bad, { path: "./a.md" });
    expect(got.slice(0, -1)).toEqual(bad.map(() => null));
    expect(got.at(-1)!.excerpt).toBe("text");
    await expect(app.call("cards", { of: "a.md" } as never)).rejects.toThrow(/at most/);
    await expect(cards(...Array.from({ length: MAX_CARDS + 1 }, () => ({ path: "a.md" })))).rejects.toThrow(/at most/);
  });
});

describe("new results next to a note's figures", () => {
  const NOTE =
    "---\ntitle: A\nattachments: ['research:q/raw.csv']\n---\n![](research:p/fig.svg)\n\n![](research:top.svg)\n";
  const since = "2026-01-01T00:00:00.000Z";
  const at = (path: string, iso: string) => utimesSync(path, new Date(iso), new Date(iso));

  test("files.fresh names what was written since, next to the files of the note, and nothing else", async () => {
    const { app, lab } = await start(
      { "a.md": NOTE },
      {
        "top.svg": "<svg/>",
        "beside-top.svg": "<svg/>", // the research root itself is never looked through
        "p/fig.svg": "<svg/>",
        "p/new.png": PNG,
        "p/newer.PDF": "pdf",
        "p/old.png": PNG,
        "p/empty.png": "",
        "p/.hidden.png": PNG,
        "p/notes.txt": "x",
        "p/deep/x.png": PNG,
        "q/raw.csv": "1",
        "q/run2.csv": "2",
        "r/other.png": PNG,
      },
    );
    symlinkSync(join(lab, "r/other.png"), join(lab, "p/link.png"));
    at(join(lab, "p/old.png"), "2025-01-01T00:00:00Z");
    at(join(lab, "p/new.png"), "2026-02-01T00:00:00Z");
    at(join(lab, "p/newer.PDF"), "2026-02-03T00:00:00Z");
    at(join(lab, "q/run2.csv"), "2026-02-02T00:00:00Z");
    const fresh = await app.call("files.fresh", { path: "a.md", since });
    expect(fresh.map((f) => f.path)).toEqual(["research:p/newer.PDF", "research:q/run2.csv", "research:p/new.png"]);
    expect(fresh[2]).toEqual({
      path: "research:p/new.png",
      kind: "file",
      size: PNG.length,
      modifiedAt: "2026-02-01T00:00:00.000Z",
    });
    expect(await app.call("files.fresh", { path: "a.md", since: fresh[1]!.modifiedAt })).toHaveLength(1);
    await expect(app.call("files.fresh", { path: "a.md", since: "yesterday" })).rejects.toThrow(/ISO/);
    await expect(app.call("files.fresh", { path: "research:p/fig.svg", since })).rejects.toThrow();
  });

  test("at most 20 files, and a folder of more than 5000 is left alone", async () => {
    const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p/f${i}.png`, PNG]));
    const { app, lab } = await start({ "a.md": NOTE }, { "p/fig.svg": "<svg/>", ...many });
    expect(await app.call("files.fresh", { path: "a.md", since })).toHaveLength(20);
    for (let i = 0; i < 5000; i++) mkdirSync(join(lab, `p/d${i}`));
    expect(await app.call("files.fresh", { path: "a.md", since })).toEqual([]);
  });

  test("while the note is in use one is hinted at, once a second at most; a redraw or a scratch file is not", async () => {
    const { app, lab } = await start({ "a.md": NOTE }, { "p/fig.svg": "<svg/>", "top.svg": "<svg/>" });
    const watcher = app.watch();
    cleanups.push(() => watcher.close());
    await app.call("notes.open", { path: "a.md" });
    await new Promise((r) => setTimeout(r, 300)); // events of the setup itself
    const hints: ServerEvent[] = [];
    app.events.on("event", (e: ServerEvent) => e.type === "files.fresh" && hints.push(e));
    writeFileSync(join(lab, "p/fig.svg"), "<svg></svg>");
    writeFileSync(join(lab, "p/run.log"), "x");
    writeFileSync(join(lab, "top2.svg"), "<svg/>");
    await new Promise((r) => setTimeout(r, 1200));
    expect(hints).toEqual([]);
    for (let i = 0; i < 5; i++) writeFileSync(join(lab, `p/new${i}.png.part`), PNG);
    for (let i = 0; i < 5; i++) renameSync(join(lab, `p/new${i}.png.part`), join(lab, `p/new${i}.png`));
    await vi.waitFor(() => expect(hints).toEqual([{ type: "files.fresh", note: "a.md" }]), 5000);
    expect(await app.call("files.fresh", { path: "a.md", since })).toHaveLength(5);
  });
});
