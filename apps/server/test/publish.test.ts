import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../src/app.ts";
import type { RpcCaller } from "../src/client.ts";
import { TOOLS } from "../src/mcp.ts";
import { FakeElabServer } from "@elabox/testkit";
import { sha256 } from "../src/util.ts";
import { jobOf, nodeNet, OWNER_KEY, PNG, settle, setup, tempWorkspace } from "./helpers.ts";

const NOTE = "exp/synthesis.md";
const text = `---
title: Synthesis A
tags: [PCR]
x-lab-only: {keep: true}
---

# Synthesis A

H<sub>2</sub>O at $T < 300$ K, cost \\$100.

<figure><img src="assets/図 1 (試料).png" width="60%"><figcaption>図 1</figcaption></figure>

[raw data](assets/run.csv)
`;
const files = { [NOTE]: text, "exp/assets/図 1 (試料).png": PNG, "exp/assets/run.csv": "t,v\n1,2\n" };

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

async function start() {
  const env = await setup(files);
  cleanup = async () => {
    env.app.close();
    await env.fake.stop();
  };
  return env;
}

describe("one-way Publish through the Outbox", () => {
  test("new draft: create → uploads → tag → local steps → PATCH body with bound URLs; base stored", async () => {
    const { app, fake } = await start();
    await app.call("steps.addLocal", { path: NOTE, body: "weigh 1.00 g" });
    const review = await app.call("publish.review", { path: NOTE });
    expect(review.blockers).toEqual([]);
    expect(review.attachments.map((a) => [a.realName, a.action])).toEqual([
      ["図 1 (試料).png", "upload"],
      ["run.csv", "upload"],
    ]);
    expect(review.csvNotice[0]).toMatch(/read-only local preview/);
    await app.call("publish.approve", { reviewId: review.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    const b = app.binding(NOTE)!;
    expect(b.kernel.job).toBeNull();
    const e = fake.entities.experiments.get(b.entityId!)!;
    expect(e.title).toBe("Synthesis A");
    expect(e.tags).toEqual(["PCR"]);
    expect(fake.uploads.map((u) => u.real_name)).toEqual(["図 1 (試料).png", "run.csv"]);
    const up = fake.uploads[0]!;
    expect(e.body).toContain(
      `<img src="app/download.php?f=${encodeURIComponent(up.long_name)}&amp;name=%E5%9B%B3%201%20(%E8%A9%A6%E6%96%99).png&amp;storage=1" width="60%"`,
    );
    expect(e.body).toContain("$T &lt; 300$");
    expect(e.body).toContain("\\$100");
    expect(fake.steps.map((s) => s.body)).toEqual(["weigh 1.00 g"]);
    expect(b.baseSource).toBe(text);
    expect(b.baseRemote?.body).toBe(e.body);
    expect((await app.call("notes.list", {}))[0]!.status).toBe("published");
    expect(app.state.localSteps(b.id)).toEqual([]);
  });

  test("literal elabox-slot:1 / elabox-slot:9 in prose and code publish as text next to a real slot 1", async () => {
    const { app, fake } = await start();
    const opened = await app.call("notes.open", { path: NOTE });
    const extra = "\nSee elabox-slot:1 and elabox-slot:9.\n\n```\nelabox-slot:1 elabox-slot:9\n```\n";
    await app.call("notes.save", { path: NOTE, text: text + extra, openSha256: opened.sha256 });
    const review = await app.call("publish.review", { path: NOTE });
    expect(review.blockers).toEqual([]);
    await app.call("publish.approve", { reviewId: review.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    const b = app.binding(NOTE)!;
    expect(b.kernel.job).toBeNull();
    const body = fake.entities.experiments.get(b.entityId!)!.body!;
    expect(body.match(/app\/download\.php/g)).toHaveLength(2); // figure + raw data only
    expect(body).not.toMatch(/elabox-slot:\d/);
    const shown = body.replaceAll("&#45;", "-"); // what any HTML parser renders and copies
    expect(shown).toContain("<p>See elabox-slot:1 and elabox-slot:9.</p>");
    expect(shown).toContain("<pre><code>elabox-slot:1 elabox-slot:9\n</code></pre>");
  });

  test("republish reuses identical attachments by SHA-256 (no duplicate upload)", async () => {
    const { app, fake } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const opened = await app.call("notes.open", { path: NOTE });
    await app.call("notes.save", {
      path: NOTE,
      text: opened.text.replace("Synthesis A\n\nH", "Synthesis A\n\nPure H"),
      openSha256: opened.sha256,
    });
    expect((await app.call("notes.list", {}))[0]!.status).toBe("modified");
    const r2 = await app.call("publish.review", { path: NOTE });
    expect(r2.attachments.map((a) => a.action)).toEqual(["reuse", "reuse"]);
    expect(r2.tagsToAdd).toEqual([]);
    await app.call("publish.approve", { reviewId: r2.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    expect(fake.uploads).toHaveLength(2);
    expect(fake.entities.experiments.get(app.binding(NOTE)!.entityId!)!.body).toContain("Pure H");
  });

  test("a review pins the note bytes: an edit of the .md or of an attachment after review rejects the approval with zero writes", async () => {
    const { app, fake, root } = await start();
    const review = await app.call("publish.review", { path: NOTE });
    expect(review.sourceSha256).toBe((await app.call("notes.open", { path: NOTE })).sha256);
    writeFileSync(join(root, NOTE), text.replace("cost", "price")); // e.g. a CLI edit racing between save and approve
    await expect(app.call("publish.approve", { reviewId: review.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      "Note or attachments changed after review — please re-review",
    );
    // the stale review is spent, not retryable
    await expect(app.call("publish.approve", { reviewId: review.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      /review expired/,
    );

    const review2 = await app.call("publish.review", { path: NOTE });
    expect(review2.sourceSha256).not.toBe(review.sourceSha256);
    writeFileSync(join(root, "exp/assets/run.csv"), "t,v\n1,3\n");
    await expect(app.call("publish.approve", { reviewId: review2.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      "Note or attachments changed after review — please re-review",
    );
    expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(app.binding(NOTE)!.entityId).toBeNull();

    // an unchanged workspace approves as before
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    expect(fake.entities.experiments.get(app.binding(NOTE)!.entityId!)!.body).toContain("price");
  });

  test("locked:1 blocks every write path even though the owner's PATCH would succeed upstream", async () => {
    const { app, fake } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;
    // approve against an unlocked review, then the entity gets locked before the Outbox writes
    const opened = await app.call("notes.open", { path: NOTE });
    await app.call("notes.save", { path: NOTE, text: opened.text + "\nmore\n", openSha256: opened.sha256 });
    const review = await app.call("publish.review", { path: NOTE });
    fake.entities.experiments.get(id)!.locked = 1;
    const before = fake.requests.length;
    await app.call("publish.approve", { reviewId: review.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("blockedLocked");
    expect(fake.requests.slice(before).every((r) => r.method === "GET")).toBe(true);
    // the review itself refuses as well
    expect((await app.call("publish.review", { path: NOTE })).blockers).toContainEqual({ kind: "locked" });
  });

  test("a remote edit after review is a 3-way conflict: zero write effects", async () => {
    const { app, fake } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;
    const review = await app.call("publish.review", { path: NOTE });
    fake.entities.experiments.get(id)!.title = "edited in the web UI";
    const before = fake.requests.length;
    await app.call("publish.approve", { reviewId: review.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("conflict");
    expect(fake.requests.slice(before).every((r) => r.method === "GET")).toBe(true);
    expect((await app.call("notes.list", {}))[0]!.status).toBe("conflict");
    await app.call("publish.resolve", { path: NOTE, action: "cancel", approvalId: jobOf(app, NOTE) });
    const r2 = await app.call("publish.review", { path: NOTE });
    expect(r2.fields.find((f) => f.field === "title")).toMatchObject({
      local: "Synthesis A",
      base: "Synthesis A",
      remote: "edited in the web UI",
    });
  });

  test("Steps: desired state is reached with exactly one toggle; repeats and lost toggles never re-toggle", async () => {
    const { app, fake } = await start();
    await app.call("steps.addLocal", { path: NOTE, body: "weigh" });
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const [s] = await app.call("steps.list", { path: NOTE });
    const toggles = () => fake.requests.filter((r) => r.method === "PATCH" && r.path.includes("/steps/")).length;
    await app.call("steps.set", { path: NOTE, id: s!.id, localIndex: null, body: s!.body, finished: true });
    await app.call("steps.set", { path: NOTE, id: s!.id, localIndex: null, body: s!.body, finished: true });
    expect(toggles()).toBe(1);
    expect(fake.steps[0]!.finished).toBe(1);
    // lost response after the toggle was applied: recovery re-reads instead of toggling back
    // lost response after the server applied the toggle: recovery re-reads, never toggles back
    void fake.hold((m, p) => m === "PATCH" && p.includes("/steps/"), { processed: true, drop: true });
    await app.call("steps.set", { path: NOTE, id: s!.id, localIndex: null, body: s!.body, finished: false });
    expect(toggles()).toBe(2);
    expect(fake.steps[0]!.finished).toBe(0);
    expect(app.binding(NOTE)!.kernel.steps[0]!.phase).toBe("confirmed");
    // lost response where the server did NOT apply it: verified mismatch → human reconciliation, no blind retry
    void fake.hold((m, p) => m === "PATCH" && p.includes("/steps/"), { processed: false, drop: true });
    await app.call("steps.set", { path: NOTE, id: s!.id, localIndex: null, body: s!.body, finished: true });
    expect(toggles()).toBe(3);
    expect(fake.steps[0]!.finished).toBe(0);
    expect(app.binding(NOTE)!.kernel.steps[0]!.phase).toBe("needsReconciliation");
  });
});

describe("dual SQLite", () => {
  test("deleting index.sqlite loses no binding or Outbox job and rebuilds cleanly", async () => {
    const { app, fake, root } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    // leave a job pending: conflict keeps it in state.sqlite
    const id = app.binding(NOTE)!.entityId!;
    const review = await app.call("publish.review", { path: NOTE });
    fake.entities.experiments.get(id)!.title = "remote edit";
    await app.call("publish.approve", { reviewId: review.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    const before = app.binding(NOTE)!;
    app.close();
    for (const f of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"])
      rmSync(join(root, ".elabox", f), { force: true });
    const app2 = await createApp({ notesDir: root, baseUrl: fake.url, apiKey: OWNER_KEY, ...nodeNet });
    cleanup = async () => {
      app2.close();
      await fake.stop();
    };
    expect(app2.binding(NOTE)).toEqual(before);
    expect(app2.index.list("experiments")).toEqual([]);
    expect((await app2.call("remote.refresh", { entityType: "experiments" })).count).toBe(1);
    expect(app2.index.list("experiments").map((r) => r.id)).toEqual([id]);
    expect((await app2.call("search", { q: "Synthesis" })).map((h) => h.kind).sort()).toEqual(["local", "remote"]);
  });
});

describe("hardened scope, conflict, Steps, duplicate, and offline cache invariants", () => {
  test("S1: reopening workspace against a second server or peer account isolates bindings, cache, and recovery", async () => {
    const { app, fake, root } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    await app.call("remote.refresh", { entityType: "experiments" });
    const firstEntityId = app.binding(NOTE)!.entityId!;
    app.close();

    const { FakeElabServer } = await import("@elabox/testkit");
    const fake2 = new FakeElabServer();
    await fake2.start();
    // Create an unrelated experiment #1 on server 2
    await fetch(`${fake2.url}/api/v2/experiments`, {
      method: "POST",
      headers: { Authorization: OWNER_KEY, "Content-Type": "application/json" },
      body: "{}",
    });
    await fetch(`${fake2.url}/api/v2/experiments/1`, {
      method: "PATCH",
      headers: { Authorization: OWNER_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Unrelated on server 2", body: "<p>other</p>", content_type: 1 }),
    });

    const appOtherServer = await createApp({ notesDir: root, baseUrl: fake2.url, apiKey: OWNER_KEY, ...nodeNet });
    cleanup = async () => {
      appOtherServer.close();
      await fake2.stop();
      await fake.stop();
    };

    expect(firstEntityId).toBe(1);
    expect(appOtherServer.binding(NOTE)).toBeNull();
    const revOn2 = await appOtherServer.call("publish.review", { path: NOTE });
    expect(revOn2.dest.entityId).toBeNull(); // never binds to server 2's unrelated experiment #1
    expect(appOtherServer.index.list("experiments")).toEqual([]);
    appOtherServer.close();

    const appPeerAccount = await createApp({
      notesDir: root,
      baseUrl: fake.url,
      apiKey: "elabox-contract-peer-key",
      ...nodeNet,
    });
    cleanup = async () => {
      appPeerAccount.close();
      await fake2.stop();
      await fake.stop();
    };
    expect(appPeerAccount.binding(NOTE)).toBeNull();
    expect(appPeerAccount.index.list("experiments")).toEqual([]);
  });

  test("S3 + S7 + S14 + S16: pre-existing conflict blocks approval; adoptRemote updates full base; permissions shown; asset edit marks modified", async () => {
    const { app, fake } = await start();
    const rev1 = await app.call("publish.review", { path: NOTE });
    const statusRightAfterApprove = await app.call("publish.approve", {
      reviewId: rev1.reviewId,
      approvalId: randomUUID(),
    });
    expect(statusRightAfterApprove.phase).not.toBe("idle");
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;

    // S16: changing referenced figure bytes without editing Markdown flips status to modified
    await app.ws.writeBytes("exp/assets/図 1 (試料).png", Buffer.concat([PNG, Buffer.from("v2")]));
    expect((await app.call("notes.list", {}))[0]!.status).toBe("modified");

    // S3 + S14: competing remote edit BEFORE opening review + declared permissions in frontmatter
    fake.entities.experiments.get(id)!.title = "Competing Web Title";
    fake.entities.experiments.get(id)!.body = "<p>Competing Web Body</p>";
    const opened = await app.call("notes.open", { path: NOTE });
    const withPerms = opened.text.replace(
      "title: Synthesis A",
      "title: Local Title\npermissions:\n  canread: '{\"base\":20}'\n  canwrite: '{\"base\":10}'",
    );
    await app.call("notes.save", { path: NOTE, text: withPerms, openSha256: opened.sha256 });

    const revConflict = await app.call("publish.review", { path: NOTE });
    expect(revConflict.blockers).toContainEqual({ kind: "remoteChanged" });
    expect(revConflict.bodyHtml.base).toContain("Synthesis A");
    expect(revConflict.fields.find((f) => f.field === "canread")?.local).toBe(
      '20 {"teams":[],"users":[],"teamgroups":[]}',
    );
    expect(revConflict.fields.find((f) => f.field === "canread")?.remote).toBe(
      '30 {"teams":[],"users":[],"teamgroups":[]}',
    );
    await expect(
      app.call("publish.approve", { reviewId: revConflict.reviewId, approvalId: randomUUID() }),
    ).rejects.toThrow(/remote entry changed/);

    // Adopt remote persists full BaseSnapshot so subsequent review unblocks and carries adopted base body
    await app.call("publish.resolve", { path: NOTE, action: "adoptRemote", approvalId: jobOf(app, NOTE) });
    const revAfterAdopt = await app.call("publish.review", { path: NOTE });
    expect(revAfterAdopt.blockers).toEqual([]);
    expect(revAfterAdopt.bodyHtml.base).toBe("<p>Competing Web Body</p>");
  });

  test("S4 + S11 + S12: checked draft Steps publish checked; live lock blocks Step toggle and addLocal; deadline & read failures recover", async () => {
    const { app, fake } = await start();
    await app.call("steps.addLocal", { path: NOTE, body: "step unchecked" });
    await app.call("steps.addLocal", { path: NOTE, body: "step pre-checked" });
    await app.call("steps.set", { path: NOTE, id: null, localIndex: 2, finished: true });

    const rev = await app.call("publish.review", { path: NOTE });
    expect(rev.steps).toEqual([
      { body: "step unchecked", finished: false },
      { body: "step pre-checked", finished: true },
    ]);
    await app.call("publish.approve", { reviewId: rev.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    expect(fake.steps.map((s) => [s.body, s.finished])).toEqual([
      ["step unchecked", 0],
      ["step pre-checked", 1],
    ]);

    const id = app.binding(NOTE)!.entityId!;
    const s1 = fake.steps[0]!;
    // Lock the entity after publish: both toggle and addLocal must observe live lock and refuse to write
    fake.entities.experiments.get(id)!.locked = 1;
    const writesBefore = fake.requests.filter((r) => r.method !== "GET").length;
    await app.call("steps.set", { path: NOTE, id: s1.id, localIndex: null, body: s1.body, finished: true });
    const afterLockAdd = await app.call("steps.addLocal", { path: NOTE, body: "must not post while locked" });
    expect(fake.requests.filter((r) => r.method !== "GET").length).toBe(writesBefore);
    expect(fake.steps).toHaveLength(2);
    expect(app.binding(NOTE)!.kernel.steps.find((x) => x.stepId === s1.id)?.phase).toBe("blockedLocked");
    expect(afterLockAdd.some((x) => x.phase === "blockedLocked")).toBe(true);

    // Unlock, but add a deadline to step 1: toggle stops in needsReconciliation rather than wiping deadline
    fake.entities.experiments.get(id)!.locked = 0;
    s1.deadline = "2026-12-31 00:00:00";
    await app.call("steps.set", { path: NOTE, id: s1.id, localIndex: null, body: s1.body, finished: true });
    expect(s1.finished).toBe(0);
    expect(s1.deadline).toBe("2026-12-31 00:00:00");
    const listedDeadline = await app.call("steps.list", { path: NOTE });
    const v1 = listedDeadline.find((x) => x.id === s1.id)!;
    expect(v1.phase).toBe("needsReconciliation");
    expect(v1.pending).toBe(false); // checkbox not stuck disabled

    // Failed step GET enters readFailed with pending=false
    void fake.hold((m, p) => m === "GET" && p.endsWith(`/experiments/${id}`), { processed: false, drop: true });
    await app.outbox.dispatch(app.binding(NOTE)!.id, { stepDesire: { stepId: s1.id, body: s1.body, finished: true } });
    expect(app.binding(NOTE)!.kernel.steps.find((x) => x.stepId === s1.id)?.phase).toBe("readFailed");
  });

  test("S5 + S15: failed entity GET stops in readFailed (no infinite loop); vanished bound upload stops in needsReconciliation", async () => {
    const { app, fake } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;

    // S15: upload disappears right before final preflight GET while body fingerprint still matches
    const opened = await app.call("notes.open", { path: NOTE });
    await app.call("notes.save", { path: NOTE, text: opened.text + "\nextra\n", openSha256: opened.sha256 });
    const rev = await app.call("publish.review", { path: NOTE });
    fake.uploads.splice(0, fake.uploads.length);
    await app.call("publish.approve", { reviewId: rev.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    // Because upload was planned as reuse at review, kernel sees missing upload and uploads it; now test disappearance after upload!
    expect(app.binding(NOTE)!.kernel.job).toBeNull();

    // S15: upload disappears AFTER upload completes, right before the preflight GET that precedes PATCH
    const newImg = Buffer.concat([PNG, Buffer.from("brand-new")]);
    await app.ws.writeBytes("exp/assets/図 1 (試料).png", newImg);
    const revVanish = await app.call("publish.review", { path: NOTE });
    const origEntity = app.client.entity.bind(app.client);
    let getCount = 0;
    app.client.entity = async (t, eid) => {
      getCount++;
      if (getCount === 2) fake.uploads.splice(0, fake.uploads.length); // vanish right before pre-PATCH GET
      return origEntity(t, eid);
    };
    await app.call("publish.approve", { reviewId: revVanish.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    app.client.entity = origEntity;
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("needsReconciliation");
    await app.call("publish.resolve", { path: NOTE, action: "cancel", approvalId: jobOf(app, NOTE) });

    // S5: delete remote entity (persistent 404) → preflight GET fails once, transitions to readFailed, cancel works immediately
    const o2 = await app.call("notes.open", { path: NOTE });
    await app.call("notes.save", { path: NOTE, text: o2.text + "\nmore\n", openSha256: o2.sha256 });
    const rev404 = await app.call("publish.review", { path: NOTE });
    fake.entities.experiments.delete(id);
    const reqsBefore = fake.requests.length;
    await app.call("publish.approve", { reviewId: rev404.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("readFailed");
    expect(fake.requests.length - reqsBefore).toBe(1);
    await app.call("publish.resolve", { path: NOTE, action: "cancel", approvalId: jobOf(app, NOTE) });
    expect(app.binding(NOTE)!.kernel.job).toBeNull();
  });

  test("S8 + S9 + S17: duplicate never overwrites existing assets on collision, binds duplicated figures on republish, and remote.view works offline from cache", async () => {
    const { app, fake } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;

    // S8: duplicating onto an existing note path fails BEFORE touching existing assets
    const sentinel = new TextEncoder().encode("do-not-overwrite");
    await app.ws.writeBytes("exp/synthesis.assets/図 1 (試料).png", sentinel);
    await expect(app.call("remote.duplicate", { entityType: "experiments", id, path: NOTE })).rejects.toThrow(
      /already exists/,
    );
    expect(new Uint8Array(await app.ws.readBytes("exp/synthesis.assets/図 1 (試料).png"))).toEqual(sentinel);

    // S8 + S9: duplicate to a new path when an asset name already exists in target folder → allocates collision-free name & republishes figure
    await app.ws.writeBytes("copy.assets/図 1 (試料).png", sentinel);
    const dup = await app.call("remote.duplicate", { entityType: "experiments", id, path: "copy.md" });
    expect(new Uint8Array(await app.ws.readBytes("copy.assets/図 1 (試料).png"))).toEqual(sentinel);
    expect(dup.text).toContain("copy.assets/");
    const dupReview = await app.call("publish.review", { path: "copy.md" });
    expect(dupReview.attachments.map((a) => a.action)).toEqual(["upload", "upload"]);

    // S17 + Phase 4 S1: even for an entry first discovered via remote.refresh (summary row without uploads/links),
    // the first online remote.view upgrades to full detail (proxying inline images & attachments), and offline falls back cleanly.
    const peerA = await fetch(`${fake.url}/api/v2/experiments`, {
      method: "POST",
      headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
      body: "{}",
    });
    const peerId = Number(peerA.headers.get("location")!.split("/").pop());
    const fd = new FormData();
    fd.set("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "peer.png", { type: "image/png" }));
    const upRes = await fetch(`${fake.url}/api/v2/experiments/${peerId}/uploads`, {
      method: "POST",
      headers: { Authorization: OWNER_KEY },
      body: fd,
    });
    const upId = Number(upRes.headers.get("location")!.split("/").pop());
    const upJson = (await (
      await fetch(`${fake.url}/api/v2/experiments/${peerId}/uploads/${upId}`, { headers: { Authorization: OWNER_KEY } })
    ).json()) as { long_name: string };
    await fetch(`${fake.url}/api/v2/experiments/${peerId}`, {
      method: "PATCH",
      headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Peer Summary First",
        content_type: 1,
        body: `<p><img src="app/download.php?f=${encodeURIComponent(upJson.long_name)}&amp;name=peer.png&amp;storage=1"></p>`,
      }),
    });
    const unviewedPeer = await fetch(`${fake.url}/api/v2/experiments`, {
      method: "POST",
      headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
      body: "{}",
    });
    const unviewedId = Number(unviewedPeer.headers.get("location")!.split("/").pop());
    await fetch(`${fake.url}/api/v2/experiments/${unviewedId}`, {
      method: "PATCH",
      headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Offline Summary Fallback",
        content_type: 1,
        body: "<p>Offline body survived</p>",
      }),
    });

    await app.call("remote.refresh", { entityType: "experiments" });
    const firstPeerView = await app.call("remote.view", { entityType: "experiments", id: peerId });
    expect(firstPeerView.entity.uploads?.map((u) => u.id)).toEqual([upId]);
    expect(firstPeerView.html).toContain(`/remote-upload/experiments/${peerId}/${upId}`);

    // Phase 4 S6: after detail is cached, an upstream edit adding a second inline image + remote.refresh invalidates detail freshness
    // so reopening remote.view refetches detail (proxying the new image) while still preserving the merged arrays for offline fallback.
    const fd2 = new FormData();
    fd2.set("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x02])], "peer2.png", { type: "image/png" }));
    const upRes2 = await fetch(`${fake.url}/api/v2/experiments/${peerId}/uploads`, {
      method: "POST",
      headers: { Authorization: OWNER_KEY },
      body: fd2,
    });
    const upId2 = Number(upRes2.headers.get("location")!.split("/").pop());
    const upJson2 = (await (
      await fetch(`${fake.url}/api/v2/experiments/${peerId}/uploads/${upId2}`, {
        headers: { Authorization: OWNER_KEY },
      })
    ).json()) as { long_name: string };
    await fetch(`${fake.url}/api/v2/experiments/${peerId}`, {
      method: "PATCH",
      headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Peer Summary Updated",
        content_type: 1,
        body: `<p><img src="app/download.php?f=${encodeURIComponent(upJson2.long_name)}&amp;name=peer2.png&amp;storage=1"></p>`,
      }),
    });
    await app.call("remote.refresh", { entityType: "experiments" });
    const updatedPeerView = await app.call("remote.view", { entityType: "experiments", id: peerId });
    expect(updatedPeerView.entity.uploads?.map((u) => u.id)).toEqual([upId, upId2]);
    expect(updatedPeerView.html).toContain(`/remote-upload/experiments/${peerId}/${upId2}`);

    // Phase 4 S8 + S9 + S10: adding a comment or standalone upload does NOT advance modified_at in eLabFTW 6.0.9.
    // Test S8 directly right after remote.refresh (before asset.get warms the cache), then refresh + add another upload to test S9 independently.
    await fetch(`${fake.url}/api/v2/experiments/${id}/comments`, {
      method: "POST",
      headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
      body: JSON.stringify({ comment: "Comment without body edit" }),
    });
    const fd3 = new FormData();
    fd3.set(
      "file",
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x03])], "standalone.png", { type: "image/png" }),
    );
    const upRes3 = await fetch(`${fake.url}/api/v2/experiments/${id}/uploads`, {
      method: "POST",
      headers: { Authorization: OWNER_KEY },
      body: fd3,
    });
    const upId3 = Number(upRes3.headers.get("location")!.split("/").pop());
    await app.call("remote.refresh", { entityType: "experiments" });
    expect((await app.call("comments.list", { path: NOTE })).map((c) => c.comment)).toContain(
      "Comment without body edit",
    );
    await app.call("remote.refresh", { entityType: "experiments" });
    expect((await app.call("attachments.list", { path: NOTE })).remote.map((u) => u.id)).toContain(upId3);

    const fd4 = new FormData();
    fd4.set(
      "file",
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x04])], "standalone2.png", { type: "image/png" }),
    );
    const upRes4 = await fetch(`${fake.url}/api/v2/experiments/${id}/uploads`, {
      method: "POST",
      headers: { Authorization: OWNER_KEY },
      body: fd4,
    });
    const upId4 = Number(upRes4.headers.get("location")!.split("/").pop());
    await app.call("remote.refresh", { entityType: "experiments" });
    expect((await app.call("asset.get", { entityType: "experiments", id, uploadId: upId4 })).type).toBe("image/png");

    // Refresh once more before going offline to prove summary-invalidated rows still preserve their merged arrays for offline fallback!
    await app.call("remote.refresh", { entityType: "experiments" });
    await fake.stop();
    const cachedView = await app.call("remote.view", { entityType: "experiments", id });
    expect(cachedView.entity.title).toBe("Synthesis A");
    expect(cachedView.html).toContain(`/remote-upload/experiments/${id}/`);
    expect((await app.call("comments.list", { path: NOTE })).map((c) => c.comment)).toContain(
      "Comment without body edit",
    );
    const summaryOffline = await app.call("remote.view", { entityType: "experiments", id: unviewedId });
    expect(summaryOffline.html).toContain("Offline body survived");
  });

  test("S11 + S19 + S21: a draft Step add/toggle after review rejects the stale approval and survives; locking after Step POST blocks finish PATCH; base/remote previews proxy uploads", async () => {
    const { app, fake } = await start();
    await app.call("steps.addLocal", { path: NOTE, body: "s1" });
    const rev1 = await app.call("publish.review", { path: NOTE });
    // After review opens, user checks s1 AND adds s2: rev1 no longer describes the note's Steps
    await app.call("steps.set", { path: NOTE, id: null, localIndex: 1, finished: true });
    await app.call("steps.addLocal", { path: NOTE, body: "s2" });
    await expect(app.call("publish.approve", { reviewId: rev1.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      "Note or attachments changed after review — please re-review",
    );
    expect(fake.steps).toEqual([]);
    expect(app.binding(NOTE)!.entityId).toBeNull();
    expect((await app.call("steps.list", { path: NOTE })).map((s) => [s.body, s.finished, s.phase])).toEqual([
      ["s1", true, "local"],
      ["s2", false, "local"],
    ]);

    // the fresh review publishes both Steps as they are now, then clears local_step
    const rev1b = await app.call("publish.review", { path: NOTE });
    expect(rev1b.steps).toEqual([
      { body: "s1", finished: true },
      { body: "s2", finished: false },
    ]);
    await app.call("publish.approve", { reviewId: rev1b.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    expect(fake.steps.map((s) => [s.body, s.finished])).toEqual([
      ["s1", 1],
      ["s2", 0],
    ]);
    expect(app.state.localSteps(app.binding(NOTE)!.id)).toEqual([]);

    // S21: second review rewrites app/download.php to /remote-upload/... in BOTH base (Last published) and remote (Remote now)
    const id = app.binding(NOTE)!.entityId!;
    const rev2 = await app.call("publish.review", { path: NOTE });
    expect(rev2.bodyHtml.base).toContain(`/remote-upload/experiments/${id}/`);
    expect(rev2.bodyHtml.base).not.toContain("app/download.php");
    expect(rev2.bodyHtml.remote).toContain(`/remote-upload/experiments/${id}/`);
    expect(rev2.steps).toEqual([]);

    // S19: on a fresh note with a checked draft Step, locking the entity right after POST /steps blocks the finish PATCH
    await app.call("notes.create", { path: "exp/locked-step.md", title: "Locked Step", entityType: "experiments" });
    await app.call("steps.addLocal", { path: "exp/locked-step.md", body: "checked draft" });
    await app.call("steps.set", { path: "exp/locked-step.md", id: null, localIndex: 1, finished: true });
    const revLock = await app.call("publish.review", { path: "exp/locked-step.md" });
    const origReq = app.client.request.bind(app.client);
    app.client.request = async (method, path, body, headers) => {
      const res = await origReq(method, path, body, headers);
      if (method === "POST" && path.endsWith("/steps")) {
        const eid = Number(path.split("/")[1]);
        fake.entities.experiments.get(eid)!.locked = 1; // lock right after POST /steps
      }
      return res;
    };
    await app.call("publish.approve", { reviewId: revLock.reviewId, approvalId: randomUUID() });
    await settle(app, "exp/locked-step.md");
    app.client.request = origReq;
    const createdStep = fake.steps.find((s) => s.body === "checked draft")!;
    expect(createdStep.finished).toBe(0); // never finished while entity was locked!
  });

  test("S20: a concurrent note creation/save during remote.duplicate attachment download is never deleted by cleanup", async () => {
    const { app } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;

    let releaseDownload!: () => void;
    let paused = false;
    const downloadStarted = new Promise<void>((hit) => {
      const origBin = app.client.binary.bind(app.client);
      app.client.binary = async (t, eid, uid) => {
        if (!paused) {
          paused = true;
          hit();
          await new Promise<void>((r) => {
            releaseDownload = r;
          });
        }
        return origBin(t, eid, uid);
      };
    });

    const dupPromise = app.call("remote.duplicate", { entityType: "experiments", id, path: "race.md" });
    await downloadStarted;
    // While attachment download is paused, user creates and saves race.md
    const created = await app.call("notes.create", { path: "race.md", title: "User Note", entityType: "experiments" });
    const saved = await app.call("notes.save", {
      path: "race.md",
      text: "# User Note\n\nkeep me\n",
      openSha256: created.sha256,
    });
    expect(saved.ok).toBe(true);
    releaseDownload();

    await expect(dupPromise).rejects.toThrow(/already exists/);
    expect((await app.ws.read("race.md")).text).toBe("# User Note\n\nkeep me\n");
  });

  test("S23 + S24 + S25 + S27 + S28: sequential job step goals preserve checkbox on lock+retry, never fire before conflict check, block double-review POST, check lock between goals, and recover lost finish before PATCH", async () => {
    const { app, fake } = await start();

    // S23: lock right after Step POST → blockedLocked; unlock + retry finishes the remote Step BEFORE completing & clearing local_step
    await app.call("steps.addLocal", { path: NOTE, body: "checked draft" });
    await app.call("steps.set", { path: NOTE, id: null, localIndex: 1, finished: true });
    const rev1 = await app.call("publish.review", { path: NOTE });
    const origReq = app.client.request.bind(app.client);
    let lockOnce = true;
    app.client.request = async (method, path, body, headers) => {
      const res = await origReq(method, path, body, headers);
      if (lockOnce && method === "POST" && path.endsWith("/steps")) {
        lockOnce = false;
        const eid = Number(path.split("/")[1]);
        fake.entities.experiments.get(eid)!.locked = 1;
      }
      return res;
    };
    await app.call("publish.approve", { reviewId: rev1.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    app.client.request = origReq;
    const id = app.binding(NOTE)!.entityId!;
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("blockedLocked");
    expect(fake.steps[0]!.finished).toBe(0);
    expect(app.state.localSteps(app.binding(NOTE)!.id)).toHaveLength(1); // NOT deleted before confirmation!

    fake.entities.experiments.get(id)!.locked = 0;
    await app.call("publish.resolve", { path: NOTE, action: "retry", approvalId: jobOf(app, NOTE) });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job).toBeNull();
    expect(fake.steps[0]!.finished).toBe(1); // finished on retry!
    expect(app.state.localSteps(app.binding(NOTE)!.id)).toEqual([]);

    // S25: two reviews opened on a bound note with one leftover local draft Step cannot POST it twice
    app.state.addLocalStep(app.binding(NOTE)!.id, "only once");
    const revA = await app.call("publish.review", { path: NOTE });
    const revB = await app.call("publish.review", { path: NOTE });
    expect(revB.reviewId).toBe(revA.reviewId); // content-addressed: same inputs, same review
    await app.call("publish.approve", { reviewId: revA.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    await expect(app.call("publish.approve", { reviewId: revB.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      /review expired/,
    );
    expect(fake.steps.filter((s) => s.body === "only once")).toHaveLength(1);

    // S24: stale approval with a stepGoal never toggles the Step when remote body changed after review
    const step2 = fake.steps.find((s) => s.body === "only once")!;
    app.state.addLocalStep(app.binding(NOTE)!.id, "only once");
    const ord2 = app.state.localSteps(app.binding(NOTE)!.id)[0]!.ordinal;
    app.state.linkLocalStep(app.binding(NOTE)!.id, ord2, step2.id);
    app.state.setLocalStep(app.binding(NOTE)!.id, ord2, true);
    const revStale = await app.call("publish.review", { path: NOTE });
    fake.entities.experiments.get(id)!.title = "Remote changed before approve";
    await app.call("publish.approve", { reviewId: revStale.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("conflict");
    expect(step2.finished).toBe(0); // NOT toggled before conflict check!
    await app.call("publish.resolve", { path: NOTE, action: "adoptRemote", approvalId: jobOf(app, NOTE) });

    // S27: two batched stepGoals check live lock before EACH toggle (locking after 1st toggle blocks 2nd)
    app.state.addLocalStep(app.binding(NOTE)!.id, "s3");
    const revCreate3 = await app.call("publish.review", { path: NOTE });
    await app.call("publish.approve", { reviewId: revCreate3.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    const step3 = fake.steps.find((s) => s.body === "s3")!;
    expect(step2.finished).toBe(1);
    expect(step3.finished).toBe(0);
    // Seed TWO goals into local_step: toggle step2 (1 -> 0) AND toggle step3 (0 -> 1)
    app.state.addLocalStep(app.binding(NOTE)!.id, "only once");
    app.state.addLocalStep(app.binding(NOTE)!.id, "s3");
    const [g1, g2] = app.state.localSteps(app.binding(NOTE)!.id);
    app.state.linkLocalStep(app.binding(NOTE)!.id, g1!.ordinal, step2.id);
    app.state.setLocalStep(app.binding(NOTE)!.id, g1!.ordinal, false);
    app.state.linkLocalStep(app.binding(NOTE)!.id, g2!.ordinal, step3.id);
    app.state.setLocalStep(app.binding(NOTE)!.id, g2!.ordinal, true);

    const revBatch = await app.call("publish.review", { path: NOTE });
    expect(revBatch.steps).toHaveLength(2);
    let toggledOnce = false;
    app.client.request = async (method, path, body, headers) => {
      const res = await origReq(method, path, body, headers);
      if (!toggledOnce && method === "PATCH" && path.includes("/steps/")) {
        toggledOnce = true;
        fake.entities.experiments.get(id)!.locked = 1; // lock immediately after 1st goal toggles
      }
      return res;
    };
    await app.call("publish.approve", { reviewId: revBatch.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    app.client.request = origReq;
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("blockedLocked");
    expect(step2.finished).toBe(0); // 1st goal toggled (1 -> 0)
    expect(step3.finished).toBe(0); // 2nd goal did NOT toggle while locked!

    // S28: unlock, then drop the response of the 2nd goal's finish PATCH AFTER server applied it → verifies via GET and completes body PATCH cleanly!
    fake.entities.experiments.get(id)!.locked = 0;
    void fake.hold((m, p) => m === "PATCH" && p.includes("/steps/"), { processed: true, drop: true });
    await app.call("publish.resolve", { path: NOTE, action: "retry", approvalId: jobOf(app, NOTE) });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job).toBeNull(); // completed cleanly, NOT stuck in needsReconciliation!
    expect(step3.finished).toBe(1);
    expect(app.state.localSteps(app.binding(NOTE)!.id)).toEqual([]);
  });

  test("S21 + S26: Markdown content_type:2 remote body_html proxies images in review & after adoptRemote; case-only asset collision allocates next suffix", async () => {
    const { app, fake } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;
    const up = fake.uploads[0]!;

    // Simulate a content_type:2 Markdown remote revision where body is raw Markdown and body_html is rendered HTML
    const origEntity = app.client.entity.bind(app.client);
    app.client.entity = async (t, eid) => {
      const e = await origEntity(t, eid);
      if (eid === id) {
        return {
          ...e,
          content_type: 2,
          body: `![md](app/download.php?f=${encodeURIComponent(up.long_name)})`,
          body_html: `<p><img src="app/download.php?f=${encodeURIComponent(up.long_name)}"></p>`,
        };
      }
      return e;
    };
    const revMd = await app.call("publish.review", { path: NOTE });
    expect(revMd.bodyHtml.remote).toContain(`/remote-upload/experiments/${id}/${up.id}`);
    await app.call("publish.resolve", { path: NOTE, action: "adoptRemote", approvalId: jobOf(app, NOTE) });
    const revAfterAdopt = await app.call("publish.review", { path: NOTE });
    expect(revAfterAdopt.bodyHtml.base).toContain(`/remote-upload/experiments/${id}/${up.id}`);
    app.client.entity = origEntity;

    // S26: case-only asset collision (`figure.png` on disk vs `Figure.png` upload) allocates `Figure-2.png` on APFS
    up.real_name = "Figure.png";
    await app.ws.writeBytes("casedup.assets/figure.png", new TextEncoder().encode("existing-lower"));
    const dup = await app.call("remote.duplicate", { entityType: "experiments", id, path: "casedup.md" });
    expect(dup.text).toMatch(/casedup\.assets\/Figure(-2)?\.png/);
    expect(new TextDecoder().decode(await app.ws.readBytes("casedup.assets/figure.png"))).toBe("existing-lower");

    // S30: directory case alias (`DirCollision.assets/` on disk vs duplicating to `dircollision.md`) fails immediately instead of looping
    await app.ws.writeBytes("DirCollision.assets/x.txt", new TextEncoder().encode("x"));
    if (await app.ws.exists("dircollision.assets")) {
      // Case-insensitive FS (APFS): directory alias must reject immediately
      await expect(
        app.call("remote.duplicate", { entityType: "experiments", id, path: "dircollision.md" }),
      ).rejects.toThrow(/alias/);
    }
  });

  test("S29: Step goals behind earlier writes are evaluated at queue head, and goals contradicted by final observation are preserved locally", async () => {
    const { app, fake } = await start();
    await app.call("steps.addLocal", { path: NOTE, body: "Step A" });
    await app.call("steps.set", { path: NOTE, id: null, localIndex: 1, finished: true });
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const stepA = fake.steps[0]!;
    expect(stepA.finished).toBe(1);

    // Seed local goal A=true (already checked remotely at first GET) + new draft Step B (POST runs before goal A!)
    const bid = app.binding(NOTE)!.id;
    app.state.addLocalStep(bid, "Step A");
    const ordA = app.state.localSteps(bid)[0]!.ordinal;
    app.state.linkLocalStep(bid, ordA, stepA.id);
    app.state.setLocalStep(bid, ordA, true);
    app.state.addLocalStep(bid, "Step B");

    const rev = await app.call("publish.review", { path: NOTE });
    const origReq = app.client.request.bind(app.client);
    app.client.request = async (method, path, body, headers) => {
      const res = await origReq(method, path, body, headers);
      // Remote edit unchecks Step A during Step B's POST (after first preflight GET already saw Step A checked!)
      if (method === "POST" && path.endsWith("/steps")) stepA.finished = 0;
      return res;
    };
    await app.call("publish.approve", { reviewId: rev.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    app.client.request = origReq;
    // Because goal A was evaluated when it reached the head AFTER Step B's POST, it re-checked Step A!
    expect(stepA.finished).toBe(1);
    expect(app.state.localSteps(bid)).toEqual([]);

    // Second part of S29: if a remote edit contradicts Goal A AFTER Goal A toggles (right before final PATCH), local goal A=true is preserved!
    stepA.finished = 0;
    app.state.addLocalStep(bid, "Step A");
    const ordA2 = app.state.localSteps(bid)[0]!.ordinal;
    app.state.linkLocalStep(bid, ordA2, stepA.id);
    app.state.setLocalStep(bid, ordA2, true);
    const rev2 = await app.call("publish.review", { path: NOTE });
    app.client.request = async (method, path, body, headers) => {
      const res = await origReq(method, path, body, headers);
      if (method === "PATCH" && path.includes("/steps/")) {
        stepA.finished = 0; // concurrent remote edit unchecks Step A right after our toggle, before final GET/PATCH!
      }
      return res;
    };
    await app.call("publish.approve", { reviewId: rev2.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    app.client.request = origReq;
    expect(stepA.finished).toBe(0);
    // Goal A=true was NOT deleted because final observation contradicted it!
    expect(app.state.localSteps(bid).map((s) => [s.body, s.finished, s.remoteStepId])).toEqual([
      ["Step A", true, stepA.id],
    ]);
    expect((await app.call("notes.list", {}))[0]!.status).toBe("modified");
  });

  test("a queued save or a draft Step edit during attachment scanning causes publish.approve to reject the older review; draft step edits emit publish.changed", async () => {
    const { app, fake } = await start();
    const events: string[] = [];
    app.events.on("event", (e: { type: string; path?: string }) => events.push(`${e.type}:${e.path ?? ""}`));
    await app.call("steps.addLocal", { path: NOTE, body: "Draft 1", draft: true });
    await app.call("steps.set", { path: NOTE, id: null, localIndex: 1, finished: false });
    expect(events).toEqual([`publish.changed:${NOTE}`, `publish.changed:${NOTE}`]);

    // 1. Draft Step mutated via steps.set during the single attachment scan inside publish.approve → rejected at durable approval boundary
    const rev1 = await app.call("publish.review", { path: NOTE });
    const origReadBytes = app.ws.readBytes.bind(app.ws);
    let reads = 0;
    app.ws.readBytes = async (rel: string) => {
      reads++;
      const bytes = await origReadBytes(rel);
      if (reads === 1) await app.call("steps.set", { path: NOTE, id: null, localIndex: 1, finished: true });
      return bytes;
    };
    await expect(app.call("publish.approve", { reviewId: rev1.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      /changed after review/,
    );
    app.ws.readBytes = origReadBytes;
    expect(reads).toBe(2); // single attachment pass across NOTE's 2 attachments (S10: 2 reads, not 4)
    expect(fake.entities.experiments.size).toBe(0);

    // 2. Save queued right before publish.approve takes the note lock → rejected
    const open = await app.call("notes.open", { path: NOTE });
    const rev2 = await app.call("publish.review", { path: NOTE });
    const pendingSave = app.call("notes.save", {
      path: NOTE,
      text: `${open.text}\nconcurrent edit\n`,
      openSha256: open.sha256,
    });
    await expect(app.call("publish.approve", { reviewId: rev2.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      /changed after review/,
    );
    await pendingSave;
    expect(fake.entities.experiments.size).toBe(0);
  });
});

describe("Round 1 regressions", () => {
  test("S1: comments.list sees a comment added upstream after Publish without any refresh, and falls back to the cache offline", async () => {
    const { app, fake } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;
    await fetch(`${fake.url}/api/v2/experiments/${id}/comments`, {
      method: "POST",
      headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
      body: JSON.stringify({ comment: "after publish" }),
    });
    const comments = async () => (await app.call("comments.list", { path: NOTE })).map((c) => c.comment);
    expect(await comments()).toEqual(["after publish"]);
    fake.users[0]!.key = "revoked"; // an explicit HTTP denial (401) surfaces instead of serving the stale cache
    await expect(comments()).rejects.toThrow(/401/);
    fake.users[0]!.key = OWNER_KEY;
    await fake.stop(); // a transport failure still falls back to the cache
    expect(await comments()).toEqual(["after publish"]);
  });

  test.skipIf(process.platform === "win32")(
    "S9: on POSIX a literal `\\` in a root note name never aliases a nested note's comments",
    async () => {
      const { app, fake, root } = await start();
      mkdirSync(join(root, "nested"));
      writeFileSync(join(root, "nested/same.md"), "# nested\n");
      writeFileSync(join(root, "nested\\same.md"), "# literal\n");
      await app.call("publish.approve", {
        reviewId: (await app.call("publish.review", { path: "nested/same.md" })).reviewId,
        approvalId: randomUUID(),
      });
      await settle(app, "nested/same.md");
      const id = app.binding("nested/same.md")!.entityId!;
      await fetch(`${fake.url}/api/v2/experiments/${id}/comments`, {
        method: "POST",
        headers: { Authorization: OWNER_KEY, "content-type": "application/json" },
        body: JSON.stringify({ comment: "nested only" }),
      });
      expect(await app.call("comments.list", { path: "nested/same.md" })).toHaveLength(1);
      expect(await app.call("comments.list", { path: "nested\\same.md" })).toEqual([]);
      const tool = TOOLS.find((t) => t.name === "comments_list")!;
      const call: RpcCaller = (m, p) => app.call(m, p);
      expect(await tool.run({ path: "nested\\same.md" }, call)).toEqual([]);
      expect(await tool.run({ path: "./nested/same.md" }, call)).toHaveLength(1);
    },
  );

  test("S3: closing right after a watched .md write never touches the closed index", async () => {
    const { app, root } = await start();
    cleanup = null; // closed below
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRejection);
    try {
      const watcher = app.watch();
      const changed = new Promise<void>((resolve) =>
        app.events.on("event", (e: { type: string; path?: string }) => {
          if (e.type !== "notes.changed" || e.path !== "late.md") return;
          watcher.close(); // the watcher's ws.read("late.md") is still in flight here
          app.close();
          resolve();
        }),
      );
      // poke until seen: macOS FSEvents can miss a write made before its stream finishes registering
      const poke = setInterval(() => writeFileSync(join(root, "late.md"), "# late\n"), 30);
      try {
        await changed;
      } finally {
        clearInterval(poke);
      }
      await new Promise((r) => setTimeout(r, 100));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });
});

describe("Round 3 regressions", () => {
  test("S10: attachments.list keeps local attachments and cached uploads when a stale detail's upstream GET fails", async () => {
    const fake = new FakeElabServer();
    await fake.start();
    let down = false;
    const app = await createApp({
      notesDir: tempWorkspace(files),
      baseUrl: fake.url,
      apiKey: OWNER_KEY,
      ...nodeNet,
      transport: (url, init) =>
        down && /\/api\/v2\/experiments\/\d+$/.test(new URL(url).pathname)
          ? Promise.resolve(new Response("{}", { status: 503 }))
          : fetch(url, init),
    });
    cleanup = async () => {
      app.close();
      await fake.stop();
    };
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    await app.call("remote.refresh", { entityType: "experiments" }); // detail cache goes stale
    down = true;
    const list = await app.call("attachments.list", { path: NOTE });
    expect(list.local.map((a) => a.relPath).sort()).toEqual(["exp/assets/run.csv", "exp/assets/図 1 (試料).png"]);
    expect(list.remote.map((u) => u.real_name).sort()).toEqual(["run.csv", "図 1 (試料).png"]);
  });
});

describe("Round 4 regressions", () => {
  test("a note path is canonical everywhere: ./note.md and sub/../note.md address the published binding", async () => {
    const { app } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;
    for (const alias of [`./${NOTE}`, `exp/../${NOTE}`]) {
      const r = await app.call("publish.review", { path: alias });
      expect(r.path).toBe(NOTE);
      expect(r.dest).toEqual({ entityType: "experiments", entityId: id });
      expect((await app.call("publish.status", { path: alias })).entityId).toBe(id);
    }
    expect(app.state.bindings(app.binding(NOTE)!.baseUrl, app.scope)).toHaveLength(1);
  });

  test("a new note never inherits a removed note's binding; a blank leftover row is retyped", async () => {
    const { app, root } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;
    rmSync(join(root, NOTE));
    await expect(app.call("notes.create", { path: NOTE, title: "New", entityType: "items" })).rejects.toThrow(
      new RegExp(`removed note \\(experiments/${id}\\)`),
    );
    await expect(app.call("remote.duplicate", { entityType: "experiments", id, path: `./${NOTE}` })).rejects.toThrow(
      /removed note/,
    );
    expect(app.binding(NOTE)!.entityId).toBe(id);
    // an unpublished note only leaves a blank row: recreating the path with another type is clean
    writeFileSync(join(root, "draft.md"), "# Draft\n");
    await app.call("publish.review", { path: "draft.md" });
    rmSync(join(root, "draft.md"));
    await app.call("notes.create", { path: "./draft.md", title: "Draft", entityType: "items" });
    expect(app.binding("draft.md")).toMatchObject({ entityType: "items", entityId: null });
  });

  test("../specimen.png from a root note is a missing attachment, never the workspace-root file", async () => {
    const { app, root } = await start();
    writeFileSync(join(root, "specimen.png"), PNG);
    writeFileSync(join(root, "root.md"), "# Root\n\n![x](../specimen.png)\n");
    const r = await app.call("publish.review", { path: "root.md" });
    expect(r.attachments.map((a) => [a.relPath, a.action])).toEqual([["../specimen.png", "missing"]]);
    expect(r.blockers).toContainEqual({ kind: "missingAttachment", path: "../specimen.png" });
  });

  test("remote.duplicate percent-encodes # in attachment file names so the copy re-resolves them", async () => {
    const { app, root } = await start();
    mkdirSync(join(root, "d"), { recursive: true });
    writeFileSync(join(root, "d/sample#2.csv"), "a,b\n1,2\n");
    writeFileSync(join(root, "d/src.md"), "# Src\n\n[data](sample%232.csv)\n");
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: "d/src.md" })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, "d/src.md");
    const id = app.binding("d/src.md")!.entityId!;
    const copy = await app.call("remote.duplicate", { entityType: "experiments", id, path: "d/copy.md" });
    expect(copy.text).toContain("[data](copy.assets/sample%232.csv)");
    const r = await app.call("publish.review", { path: "d/copy.md" });
    expect(r.attachments.map((a) => [a.relPath, a.action])).toEqual([["d/copy.assets/sample#2.csv", "upload"]]);
  });

  test("declared permissions are PATCHed before any upload; malformed or partial ones block the review", async () => {
    const { app, fake, root } = await start();
    const perms = 'permissions:\n  canread: {base: 10}\n  canwrite: \'{"base":10,"users":[2]}\'\n';
    writeFileSync(join(root, NOTE), text.replace("tags: [PCR]\n", `tags: [PCR]\n${perms}`));
    const r = await app.call("publish.review", { path: NOTE });
    expect(r.blockers).toEqual([]);
    expect(r.fields.find((f) => f.field === "canwrite")?.local).toBe('10 {"teams":[],"users":[2],"teamgroups":[]}');
    await app.call("publish.approve", { reviewId: r.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    const b = app.binding(NOTE)!;
    expect(b.kernel.job).toBeNull();
    const writes = fake.requests.filter((q) => q.method !== "GET").map((q) => `${q.method} ${q.path}`);
    const permsAt = writes.indexOf(`PATCH /api/v2/experiments/${b.entityId}`);
    expect(writes[0]).toBe("POST /api/v2/experiments");
    expect(permsAt).toBe(1);
    expect(writes.findIndex((w) => w.endsWith("/uploads"))).toBeGreaterThan(permsAt);
    expect(fake.entities.experiments.get(b.entityId!)).toMatchObject({
      canread_base: 10,
      canread: '{"teams": [], "users": [], "teamgroups": []}',
      canwrite_base: 10,
      canwrite: '{"teams": [], "users": [2], "teamgroups": []}',
    });
    const again = await app.call("publish.review", { path: NOTE });
    expect(again.blockers).toEqual([]); // the base carries the applied permissions: no false "remote changed"
    for (const bad of [
      "permissions:\n  canread: {base: 10}\n",
      "permissions:\n  canread: {base: 15}\n  canwrite: {base: 10}\n",
      "permissions:\n  canread: 'not json'\n  canwrite: {base: 10}\n",
      "permissions:\n  canread: {base: 10, users: [x]}\n  canwrite: {base: 10}\n",
      "permissions: owner\n",
    ]) {
      writeFileSync(join(root, NOTE), text.replace("tags: [PCR]\n", `tags: [PCR]\n${bad}`));
      const rb = await app.call("publish.review", { path: NOTE });
      expect(rb.blockers, bad).toContainEqual({ kind: "invalidPermissions" });
    }
  });

  test("a linked Step whose body was edited upstream blocks the review, and halts a running job without toggling or dropping the local text", async () => {
    const { app, fake } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const b = app.binding(NOTE)!;
    const created = await app.client.request("POST", `experiments/${b.entityId}/steps`, { body: "Measure A" });
    const sid = Number(created.headers.get("location")!.split("/").pop());
    app.state.addLocalStep(b.id, "Measure A");
    app.state.linkLocalStep(b.id, 1, sid);
    app.state.setLocalStep(b.id, 1, true);
    const remoteStep = fake.steps.find((s) => s.id === sid)!;
    remoteStep.body = "Measure B";
    const blocked = await app.call("publish.review", { path: NOTE });
    expect(blocked.blockers).toContainEqual({ kind: "stepEdited", body: "Measure A", remoteBody: "Measure B" });
    fake.steps.splice(fake.steps.indexOf(remoteStep), 1);
    expect((await app.call("publish.review", { path: NOTE })).blockers).toContainEqual({
      kind: "stepMissing",
      body: "Measure A",
    });
    fake.steps.push({ ...remoteStep, body: "Measure A" });
    const ok = await app.call("publish.review", { path: NOTE });
    expect(ok.blockers).toEqual([]);
    fake.steps.at(-1)!.body = "Measure B"; // edited between review and the job's step goal
    await app.call("publish.approve", { reviewId: ok.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("needsReconciliation");
    expect(fake.steps.at(-1)).toMatchObject({ body: "Measure B", finished: 0 });
    expect(app.state.localSteps(b.id)).toEqual([{ ordinal: 1, body: "Measure A", finished: true, remoteStepId: sid }]);
  });

  test("a draft Step body is stored as eLabFTW stores it, so its finish goal still matches after creation", async () => {
    const { app, fake } = await start();
    await app.call("steps.addLocal", { path: NOTE, body: "  weigh\n1.00 g  " });
    await app.call("steps.set", { path: NOTE, id: null, localIndex: 1, finished: true });
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job).toBeNull();
    expect(fake.steps.map((s) => [s.body, s.finished])).toEqual([["weigh 1.00 g", 1]]);
  });
});

describe("sol-loop Round 1 regressions", () => {
  /** An app whose every eLabFTW request first runs `before` (to race a colleague's edit against it). */
  async function startHooked(before: (method: string, path: string) => void | Promise<void>) {
    const fake = new FakeElabServer();
    await fake.start();
    const root = tempWorkspace(files);
    const app = await createApp({
      notesDir: root,
      baseUrl: fake.url,
      apiKey: OWNER_KEY,
      ...nodeNet,
      transport: async (url, init) => {
        await before(init.method ?? "GET", new URL(url).pathname);
        return fetch(url, init);
      },
    });
    cleanup = async () => {
      app.close();
      await fake.stop();
    };
    return { app, fake, root };
  }

  test("S1: a body edit landing during the permission PATCH halts the job instead of being overwritten", async () => {
    let race = true;
    const { app, fake, root } = await startHooked((m, p) => {
      const id = /^\/api\/v2\/experiments\/(\d+)$/.exec(p)?.[1];
      if (race && m === "PATCH" && id) {
        race = false;
        fake.entities.experiments.get(Number(id))!.body = "colleague edit";
      }
    });
    const perms = "permissions:\n  canread: {base: 10}\n  canwrite: {base: 10}\n";
    writeFileSync(join(root, NOTE), text.replace("tags: [PCR]\n", `tags: [PCR]\n${perms}`));
    const r = await app.call("publish.review", { path: NOTE });
    expect(r.blockers).toEqual([]);
    await app.call("publish.approve", { reviewId: r.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    const job = app.binding(NOTE)!.kernel.job!;
    expect(job.phase).toBe("needsReconciliation");
    expect(fake.entities.experiments.get(job.entityId!)!.body).toBe("colleague edit");
    expect(fake.requests.filter((q) => q.method === "PATCH")).toHaveLength(1); // only the permission PATCH
  });

  test("S2: present-but-empty permissions, malformed YAML and duplicate keys all block the review", async () => {
    const { app, root } = await start();
    const permsBlocker = { kind: "invalidPermissions" };
    const yamlBlocker = expect.objectContaining({ kind: "invalidFrontmatter" });
    for (const [front, blocker] of [
      ["tags: [PCR]\npermissions: null\n", permsBlocker],
      ["tags: [PCR]\npermissions:\n", permsBlocker],
      ["tags: [PCR]\npermissions: ''\n", permsBlocker],
      ["tags: [PCR\n", yamlBlocker],
      [
        "tags: [PCR]\npermissions:\n  canread: {base: 10}\n  canwrite: {base: 10}\npermissions:\n  canread: {base: 50}\n  canwrite: {base: 50}\n",
        yamlBlocker,
      ],
      // an alias key resolves to a duplicate the parser's uniqueKeys check never sees
      ["tags: [PCR]\n&k permissions: null\n*k : {canread: {base: 10}, canwrite: {base: 10}}\n", yamlBlocker],
      // an unresolved tag is only a warning and silently falls back to a mapping
      ["tags: [PCR]\npermissions: !!seq {canread: {base: 10}, canwrite: {base: 10}}\n", yamlBlocker],
      ["tags: [PCR]\n1: a\n'1': b\n", yamlBlocker],
      ["tags: [PCR]\na: &a [*a]\n", yamlBlocker],
      // an unresolved alias makes `toJS()` throw: it must surface as a blocker, never reject the RPC
      ["tags: [PCR]\npermissions: *missing\n", yamlBlocker],
      // a nested tag/link makes `String()` throw: it must surface as a blocker, never reject the RPC
      ["tags: [{toString: nope}]\n", yamlBlocker],
      ["tags: [PCR]\nlinks: [{toString: nope}]\n", yamlBlocker],
      ["tags: [[a]]\n", yamlBlocker],
    ] as const) {
      writeFileSync(join(root, NOTE), text.replace("tags: [PCR]\n", front));
      const r = await app.call("publish.review", { path: NOTE });
      expect(r.blockers, front).toContainEqual(blocker);
    }
    // half-typed YAML never breaks opening or listing the note
    const opened = await app.call("notes.open", { path: NOTE });
    expect(opened.meta).toEqual({});
    expect((await app.call("notes.list", {})).some((n) => n.path === NOTE)).toBe(true);
    // valid scalar lists keep working
    writeFileSync(join(root, NOTE), text.replace("tags: [PCR]\n", "tags: [PCR, 42]\n"));
    expect((await app.call("publish.review", { path: NOTE })).blockers).not.toContainEqual(yamlBlocker);
    expect((await app.call("notes.open", { path: NOTE })).meta.tags).toEqual(["PCR", "42"]);
    // The whole header: empty/comment-only is no metadata; an explicit null root or a non-plain mapping is not a mapping.
    const body = text.slice(text.indexOf("---\n", 4) + 4);
    for (const header of ["", "# just a comment\n"]) {
      writeFileSync(join(root, NOTE), `---\n${header}---\n${body}`);
      expect((await app.call("publish.review", { path: NOTE })).blockers, header).toEqual([]);
    }
    for (const header of [
      "null\n",
      "~\n",
      "!!set\n? permissions\n",
      "!!omap\n- permissions: x\n",
      "!!omap\n- a: 1\n- a: 2\n",
    ]) {
      writeFileSync(join(root, NOTE), `---\n${header}---\n${body}`);
      expect((await app.call("publish.review", { path: NOTE })).blockers, header).toContainEqual(yamlBlocker);
    }
  });

  test("S3: a review taken as experiments cannot approve the same bytes recreated as an item", async () => {
    const { app, root } = await start();
    await app.call("notes.create", { path: "a.md", title: "A", entityType: "experiments" });
    const r = await app.call("publish.review", { path: "a.md" });
    expect(r.blockers).toEqual([]);
    rmSync(join(root, "a.md"));
    await app.call("notes.create", { path: "a.md", title: "A", entityType: "items" });
    expect(app.binding("a.md")!.entityType).toBe("items");
    await expect(app.call("publish.approve", { reviewId: r.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      /entity type changed/,
    );
    expect(app.binding("a.md")!.kernel.job).toBeNull();
  });

  test("S4: a local Step added at the destination while remote.duplicate downloads is not inherited", async () => {
    let gate: Promise<void> | null = null;
    let release!: () => void;
    let reached!: () => void;
    const atDownload = new Promise<void>((res) => (reached = res));
    const { app, root } = await startHooked(async (m, p) => {
      if (gate && m === "GET" && /\/uploads\/\d+$/.test(p)) {
        const g = gate;
        gate = null;
        reached();
        await g;
      }
    });
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;
    gate = new Promise<void>((res) => (release = res));
    const dup = app.call("remote.duplicate", { entityType: "experiments", id, path: "copy.md" });
    await atDownload;
    await app.call("steps.addLocal", { path: "copy.md", body: "left behind" });
    release();
    await expect(dup).rejects.toThrow(/still carries the publish state/);
    expect(existsSync(join(root, "copy.md"))).toBe(false);
    expect(readdirSync(join(root, "copy.assets"))).toEqual([]);
    expect(app.state.localSteps(app.binding("copy.md")!.id)).toEqual([
      { ordinal: 1, body: "left behind", finished: false, remoteStepId: null },
    ]);
  });

  test("S5: a Step body edited upstream during the finish PATCH halts the job before the body PATCH", async () => {
    let race: number | null = null;
    const { app, fake } = await startHooked((m, p) => {
      if (race !== null && m === "PATCH" && p.endsWith(`/steps/${race}`)) {
        fake.steps.find((s) => s.id === race)!.body = "Measure B";
        race = null;
      }
    });
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const b = app.binding(NOTE)!;
    const created = await app.client.request("POST", `experiments/${b.entityId}/steps`, { body: "Measure A" });
    const sid = Number(created.headers.get("location")!.split("/").pop());
    app.state.addLocalStep(b.id, "Measure A");
    app.state.linkLocalStep(b.id, 1, sid);
    app.state.setLocalStep(b.id, 1, true);
    const ok = await app.call("publish.review", { path: NOTE });
    expect(ok.blockers).toEqual([]);
    const before = fake.requests.length;
    race = sid;
    await app.call("publish.approve", { reviewId: ok.reviewId, approvalId: randomUUID() });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("needsReconciliation");
    const writes = fake.requests.slice(before).filter((q) => q.method !== "GET");
    expect(writes.map((q) => `${q.method} ${q.path}`)).toEqual([
      `PATCH /api/v2/experiments/${b.entityId}/steps/${sid}`,
    ]);
    expect(app.state.localSteps(b.id)).toEqual([{ ordinal: 1, body: "Measure A", finished: true, remoteStepId: sid }]);
  });

  /** Publish once, then return the binding and the id of a fresh remote Step "weigh" (not linked locally). */
  async function publishedWithStep(app: Awaited<ReturnType<typeof startHooked>>["app"]) {
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const b = app.binding(NOTE)!;
    const created = await app.client.request("POST", `experiments/${b.entityId}/steps`, { body: "weigh" });
    return { b, sid: Number(created.headers.get("location")!.split("/").pop()) };
  }

  test("A1: an entity populated between our create POST and our first GET halts before any further write", async () => {
    let created = false;
    const { app, fake } = await startHooked((m, p) => {
      const id = /^\/api\/v2\/experiments\/(\d+)$/.exec(p)?.[1];
      if (m === "POST" && p === "/api/v2/experiments") created = true;
      else if (created && m === "GET" && id) {
        created = false;
        fake.entities.experiments.get(Number(id))!.body = "<p>colleague was first</p>";
      }
    });
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const job = app.binding(NOTE)!.kernel.job!;
    expect([job.phase, job.expectFp]).toEqual(["needsReconciliation", null]);
    expect(fake.requests.filter((q) => q.method !== "GET").map((q) => `${q.method} ${q.path}`)).toEqual([
      "POST /api/v2/experiments",
    ]);
    expect(fake.entities.experiments.get(job.entityId!)!.body).toBe("<p>colleague was first</p>");
  });

  test("A1: the guard also holds for the first successful GET after a failed one (retry from readFailed)", async () => {
    let failNext = false;
    const { app, fake } = await startHooked((m, p) => {
      const id = /^\/api\/v2\/experiments\/(\d+)$/.exec(p)?.[1];
      if (m === "POST" && p === "/api/v2/experiments") failNext = true;
      else if (failNext && m === "GET" && id) {
        failNext = false;
        fake.entities.experiments.get(Number(id))!.metadata = '{"extra_fields":{}}'; // edited while we could not read
        throw new TypeError("fetch failed");
      }
    });
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("readFailed");
    await app.call("publish.resolve", { path: NOTE, action: "retry", approvalId: jobOf(app, NOTE) });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job?.phase).toBe("needsReconciliation");
    expect(fake.requests.filter((q) => q.method !== "GET")).toHaveLength(1); // the create POST only
  });

  test("A2: a published Step edited upstream after it was shown is never toggled by steps.set", async () => {
    const { app, fake } = await startHooked(() => {});
    const { b, sid } = await publishedWithStep(app);
    const shown = (await app.call("steps.list", { path: NOTE })).find((s) => s.id === sid)!;
    expect(shown.body).toBe("weigh");
    fake.steps.find((s) => s.id === sid)!.body = "stir"; // a colleague repurposes the Step
    const before = fake.requests.length;
    const after = await app.call("steps.set", {
      path: NOTE,
      id: sid,
      localIndex: null,
      body: shown.body,
      finished: true,
    });
    expect(fake.requests.slice(before).every((q) => q.method === "GET")).toBe(true);
    expect(fake.steps.find((s) => s.id === sid)!.finished).toBe(0);
    expect(after.find((s) => s.id === sid)).toMatchObject({
      body: "stir",
      finished: false,
      phase: "needsReconciliation",
    });
    // once confirmed for "stir", a later upstream rename to "quench" does not inherit "confirmed"
    await app.call("steps.set", { path: NOTE, id: sid, localIndex: null, body: "stir", finished: true });
    fake.steps.find((s) => s.id === sid)!.body = "quench";
    expect((await app.call("steps.list", { path: NOTE })).find((s) => s.id === sid)?.phase).toBe("remote");
    expect(b.id).toBe(app.binding(NOTE)!.id);
  });

  test("A2: a toggle answer for an upstream-edited Step body is never confirmed", async () => {
    let race: number | null = null;
    const { app, fake } = await startHooked((m, p) => {
      if (race !== null && m === "PATCH" && p.endsWith(`/steps/${race}`)) {
        fake.steps.find((s) => s.id === race)!.body = "stir"; // edited between our GET and our toggle
        race = null;
      }
    });
    const { sid } = await publishedWithStep(app);
    race = sid;
    await app.call("steps.set", { path: NOTE, id: sid, localIndex: null, body: "weigh", finished: true });
    expect(app.binding(NOTE)!.kernel.steps.find((s) => s.stepId === sid)?.phase).toBe("needsReconciliation");
  });

  test("A4: a linked Step whose finish toggle would clear its deadline blocks the review before any write", async () => {
    const { app, fake } = await startHooked(() => {});
    const { b, sid } = await publishedWithStep(app);
    app.state.addLocalStep(b.id, "weigh");
    app.state.linkLocalStep(b.id, 1, sid);
    app.state.setLocalStep(b.id, 1, true);
    fake.steps.find((s) => s.id === sid)!.deadline = "2026-12-31 00:00:00";
    const before = fake.requests.length;
    const r = await app.call("publish.review", { path: NOTE });
    expect(r.blockers).toContainEqual({ kind: "stepHasDeadline", body: "weigh" });
    await expect(app.call("publish.approve", { reviewId: r.reviewId, approvalId: randomUUID() })).rejects.toThrow(
      /deadline/,
    );
    expect(fake.requests.slice(before).every((q) => q.method === "GET")).toBe(true);
    // a goal the Step already meets toggles nothing, so its deadline does not block
    app.state.setLocalStep(b.id, 1, false);
    expect((await app.call("publish.review", { path: NOTE })).blockers).toEqual([]);
  });

  test("A5: a throwing change subscriber neither fails a durable approval nor stalls the job", async () => {
    const { app, fake } = await startHooked(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    app.events.on("event", (e: { type: string }) => {
      if (e.type === "publish.changed") throw new Error("subscriber bug");
    });
    try {
      const status = await app.call("publish.approve", {
        reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
        approvalId: randomUUID(),
      });
      expect(status.phase).not.toBe("idle");
      await settle(app, NOTE);
      expect(app.binding(NOTE)!.kernel.job).toBeNull();
      expect(fake.entities.experiments.get(app.binding(NOTE)!.entityId!)!.title).toBe("Synthesis A");
      expect(err).toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });

  test("B1: an existing-entity approval is refused unless the reviewed fingerprint is the kernel's recorded base", async () => {
    const { app, fake } = await startHooked(() => {});
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const b = app.binding(NOTE)!;
    app.state.saveKernel(b.id, { ...b.kernel, base: null }); // a base never recorded (e.g. a job cancelled before its PATCH)
    const o = await app.call("notes.open", { path: NOTE });
    await app.call("notes.save", { path: NOTE, text: o.text + "\nmore\n", openSha256: o.sha256 });
    const before = fake.requests.length;
    await expect(
      app.call("publish.approve", {
        reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
        approvalId: randomUUID(),
      }),
    ).rejects.toThrow(/rejected by the kernel/);
    expect(fake.requests.slice(before).every((q) => q.method === "GET")).toBe(true);
    await app.call("publish.resolve", { path: NOTE, action: "adoptRemote", approvalId: jobOf(app, NOTE) }); // the explicit human adopt records it
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    expect(app.binding(NOTE)!.kernel.job).toBeNull();
    expect(fake.entities.experiments.get(b.entityId!)!.body).toContain("more");
  });

  test("B2: the body PATCH sends exactly the typed fields; an undeclared status is left out, never nulled", async () => {
    const { app, fake, root } = await startHooked(() => {});
    writeFileSync(join(root, NOTE), text.replace("tags: [PCR]\n", "tags: [PCR]\ncategory: Synthesis\n"));
    const sent: Record<string, unknown>[] = [];
    const orig = app.client.request.bind(app.client);
    app.client.request = async (method, path, body, headers) => {
      if (method === "PATCH" && body && typeof body === "object" && "body" in body) sent.push({ ...body });
      return orig(method, path, body, headers);
    };
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const b = app.binding(NOTE)!;
    expect(b.kernel.job).toBeNull();
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0]!).sort()).toEqual(["body", "category", "content_type", "title"]);
    expect(sent[0]).toMatchObject({ title: "Synthesis A", category: 1, content_type: 1 });
    fake.entities.experiments.get(b.entityId!)!.status = 1; // set upstream, then adopted as the base
    await app.call("publish.resolve", { path: NOTE, action: "adoptRemote", approvalId: jobOf(app, NOTE) });
    const o = await app.call("notes.open", { path: NOTE });
    await app.call("notes.save", { path: NOTE, text: o.text + "\nmore\n", openSha256: o.sha256 });
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    expect(sent[1]).not.toHaveProperty("status");
    expect(fake.entities.experiments.get(b.entityId!)!.status).toBe(1);
  });
});

describe("content and index caches never serve stale state", () => {
  test("remote.refresh of an unchanged entry still ends detail freshness, keeping the cached detail and its search row", async () => {
    const { app } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const id = app.binding(NOTE)!.entityId!;
    await app.call("remote.view", { entityType: "experiments", id, refresh: true });
    expect(app.index.hasFreshDetail("experiments", id)).toBe(true);
    const { title, modified_at, body, uploads, steps } = app.index.entity("experiments", id)!;
    expect(uploads).toHaveLength(2);
    const remoteHits = async () => (await app.call("search", { q: "Synthesis" })).filter((h) => h.kind === "remote");
    expect(await remoteHits()).toMatchObject([{ ref: `experiments/${id}`, title }]);
    for (let i = 0; i < 2; i++) {
      // the second refresh merges to byte-identical JSON and writes nothing
      await app.call("remote.refresh", { entityType: "experiments" });
      expect(app.index.hasFreshDetail("experiments", id)).toBe(false);
      expect(app.index.entity("experiments", id)).toMatchObject({ title, modified_at, body, uploads, steps });
      expect(await remoteHits()).toMatchObject([{ ref: `experiments/${id}`, title }]);
    }
  });

  test("an attachment edited on disk flips a published note to modified at once, and back when restored", async () => {
    const { app, root } = await start();
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await settle(app, NOTE);
    const status = async () => (await app.call("notes.list", {}))[0]!.status;
    const csvHash = async () =>
      (await app.call("notes.open", { path: NOTE })).assets.find((a) => a.relPath === "exp/assets/run.csv")!.sha256;
    expect(await status()).toBe("published");
    expect(await csvHash()).toBe(sha256("t,v\n1,2\n"));
    const csv = join(root, "exp/assets/run.csv");
    writeFileSync(csv, "t,v\n1,3\n"); // same size and inode: only mtime/ctime tell
    expect(await status()).toBe("modified");
    expect(await csvHash()).toBe(sha256("t,v\n1,3\n"));
    writeFileSync(csv, "t,v\n1,2\n");
    expect(await status()).toBe("published");
  });
});
