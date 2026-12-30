import { randomUUID } from "node:crypto";
/**
 * Real-SQLite process-kill tests: a worker subprocess (`bin.ts drain`) runs the Outbox and is SIGKILLed
 * while a request is in flight — before the server processed it, or after the server processed it but
 * before the worker committed the response (incl. the final PATCH, i.e. before the base update).
 * A fresh worker then recovers from `state.sqlite` alone.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeElabServer, type HoldMode } from "@elabox/testkit";
import { compile, splitFrontmatter } from "@elabox/notemd";
import { createApp } from "../src/app.ts";
import { step } from "../src/kernel.ts";
import { StateStore } from "../src/store.ts";
import { DATA_DIR } from "../src/workspace.ts";
import { jobOf, nodeNet, OWNER_KEY, PNG, settle, tempWorkspace } from "./helpers.ts";

const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const NOTE = "n.md";

function worker(root: string, url: string) {
  const p = spawn(process.execPath, [BIN, "drain", "--workspace", root, "--base-url", url], {
    env: { ...process.env, ELAB_API_KEY: OWNER_KEY },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const exited = new Promise<number | null>((r) => p.on("exit", (code, sig) => r(sig ? null : code)));
  return { p, exited };
}

let fake: FakeElabServer;
afterEach(() => fake?.stop());

/**
 * Commit an approval durably in-process (as `publish.approve` + the first kernel checkpoint do), leaving
 * all HTTP to worker subprocesses. With `revision`, the note is first published once in-process and then
 * edited, so the job targets an existing entity.
 */
async function approved(files: Record<string, string | Uint8Array>, revision?: string) {
  fake = new FakeElabServer();
  await fake.start();
  const root = tempWorkspace(files);
  const app = await createApp({ notesDir: root, baseUrl: fake.url, apiKey: OWNER_KEY, ...nodeNet });
  if (revision !== undefined) {
    await app.call("publish.approve", {
      reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
      approvalId: randomUUID(),
    });
    await app.outbox.dispatch(app.binding(NOTE)!.id, "tick");
    const o = await app.call("notes.open", { path: NOTE });
    await app.call("notes.save", { path: NOTE, text: o.text + revision, openSha256: o.sha256 });
  }
  const review = await app.call("publish.review", { path: NOTE });
  const b = app.binding(NOTE)!;
  for (const a of review.attachments) app.state.putBlob(a.sha256, await app.ws.readBytes(a.relPath));
  const text = (await app.ws.read(NOTE)).text;
  const approval = app.state.addApproval(
    b.id,
    {
      template: compile(splitFrontmatter(text).body, "").template,
      slots: review.attachments.map((a) => ({
        slotId: a.slotId,
        relPath: a.relPath,
        realName: a.realName,
        sha256: a.sha256,
      })),
      dest: b.entityId === null ? "createNew" : { existing: { entityId: b.entityId } },
      fields: { title: "Crash note", category: null, status: null },
      tags: [],
      links: [],
      steps: [],
      stepGoals: [],
      perms: null,
      remoteFp: review.fields.at(-1)!.remote,
    },
    text,
    randomUUID(),
  );
  app.state.saveKernel(b.id, step(b.kernel, { approve: { a: approval } })[0]);
  app.close();
  return root;
}

function job(root: string) {
  const s = new StateStore(join(root, DATA_DIR));
  const b = s.binding(fake.url, "1@1", NOTE)!;
  s.close();
  return b;
}

async function killDuring(root: string, match: (m: string, p: string) => boolean, mode: HoldMode) {
  const held = fake.hold(match, mode);
  const w = worker(root, fake.url);
  await held;
  w.p.kill("SIGKILL");
  expect(await w.exited).toBeNull();
  return job(root).kernel.job!;
}

async function restart(root: string) {
  expect(await worker(root, fake.url).exited).toBe(0);
  return job(root);
}

const files = {
  [NOTE]: '# Crash note\n\n<figure><img src="fig.png" width="50%"><figcaption>F</figcaption></figure>\n',
  "fig.png": PNG,
};
const hang = (processed: boolean): HoldMode => ({ processed, drop: false });

describe("SIGKILL mid-Outbox, then restart", () => {
  test("killed right after the create checkpoint, before POST /experiments left → NeedsReconciliation, nothing created", async () => {
    const root = await approved(files);
    expect(job(root).kernel.job!.inflight).toBe("create"); // checkpointed before the request may leave
    const b = await restart(root);
    expect(b.kernel.job?.phase).toBe("needsReconciliation");
    expect(fake.entities.experiments.size).toBe(0);
    expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
  }, 60_000);

  test("killed after the server stored the upload, before the local commit → NeedsReconciliation, exactly one upload", async () => {
    const root = await approved(
      { ...files, "fig2.png": Buffer.concat([PNG, Buffer.from("2")]) },
      '\n<figure><img src="fig2.png"><figcaption>G</figcaption></figure>\n',
    );
    const j = await killDuring(root, (m, p) => m === "POST" && p.endsWith("/uploads"), hang(true));
    expect(j.inflight).toEqual({ upload: { slotId: 2 } });
    const b = await restart(root);
    expect(b.kernel.job?.phase).toBe("needsReconciliation");
    expect(fake.uploads.map((u) => u.real_name)).toEqual(["fig.png", "fig2.png"]);
  }, 60_000);

  test("killed after the server applied the final PATCH, before the base update → re-read, NeedsReconciliation (no blind resend)", async () => {
    const root = await approved(files, "\nsecond revision\n");
    const j = await killDuring(root, (m, p) => m === "PATCH" && /^\/api\/v2\/experiments\/\d+$/.test(p), hang(true));
    expect(j.inflight).toBe("patch");
    const patches = fake.requests.filter((r) => r.method === "PATCH").length;
    const b = await restart(root);
    expect(b.kernel.job?.phase).toBe("needsReconciliation");
    expect(fake.requests.filter((r) => r.method === "PATCH").length).toBe(patches);
    expect([...fake.entities.experiments.values()][0]!.body).toContain("second revision");
    expect(b.baseSource).not.toContain("second revision"); // base not advanced without a recorded response
  }, 60_000);

  test("killed before the server saw the idempotent PATCH → GET-verified resend completes the publish", async () => {
    const root = await approved(files, "\nsecond revision\n");
    const j = await killDuring(root, (m, p) => m === "PATCH" && /^\/api\/v2\/experiments\/\d+$/.test(p), hang(false));
    expect(j.inflight).toBe("patch");
    const b = await restart(root);
    expect(b.kernel.job).toBeNull();
    expect(b.baseSource).toContain("second revision");
    expect([...fake.entities.experiments.values()][0]!.body).toContain("second revision");
    expect(fake.uploads).toHaveLength(1); // the figure was reused by SHA-256, never re-uploaded
  }, 60_000);
});

describe("a throw outside the request never wedges the Outbox", () => {
  const open = (root: string) => createApp({ notesDir: root, baseUrl: fake.url, apiKey: OWNER_KEY, ...nodeNet });

  test("missing pinned blob throws synchronously inside perform() → needsReconciliation with no upload POST; cancel clears", async () => {
    const root = await approved(
      { ...files, "fig2.png": Buffer.concat([PNG, Buffer.from("2")]) },
      '\n<figure><img src="fig2.png"><figcaption>G</figcaption></figure>\n',
    );
    const app = await open(root);
    app.state.db.prepare("DELETE FROM blob").run();
    await app.outbox.recover();
    const j = app.binding(NOTE)!.kernel.job!;
    expect([j.phase, j.inflight]).toEqual(["needsReconciliation", null]);
    expect(fake.uploads.map((u) => u.real_name)).toEqual(["fig.png"]); // second upload never left
    await app.call("publish.resolve", { path: NOTE, action: "cancel", approvalId: jobOf(app, NOTE) });
    expect(app.binding(NOTE)!.kernel.job).toBeNull();
    app.close();
  });

  test("recover() skips an undecodable binding row and still recovers the healthy busy one after it", async () => {
    const root = await approved(files);
    const app = await open(root);
    expect(app.binding(NOTE)!.kernel.job?.inflight).toBe("create");
    const bad = app.state.createBinding("a.md", fake.url, app.binding(NOTE)!.scope, "experiments"); // sorts first
    app.state.db.prepare("UPDATE binding SET kernel = ? WHERE id = ?").run("{corrupt", bad.id);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(app.outbox.recover()).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledOnce();
    err.mockRestore();
    const j = app.binding(NOTE)!.kernel.job!;
    expect([j.phase, j.inflight]).toEqual(["needsReconciliation", null]);
    app.close();
  });

  test("adopt is refused while a job is running and leaves base_remote untouched", async () => {
    const root = await approved(files, "\nsecond revision\n");
    const app = await open(root);
    const before = app.binding(NOTE)!;
    expect(before.kernel.job?.phase).toBe("running");
    await expect(app.outbox.adopt(before.id)).rejects.toThrow(/running/);
    const after = app.binding(NOTE)!;
    expect(after.baseRemote).toEqual(before.baseRemote);
    expect(after.kernel).toEqual(before.kernel);
    app.close();
  });
});

describe("adopt racing an in-flight PATCH", () => {
  test("adopt queued behind a paused final PATCH fetches the post-PATCH remote: base_remote never rewinds", async () => {
    fake = new FakeElabServer();
    await fake.start();
    const root = tempWorkspace(files);
    const app = await createApp({ notesDir: root, baseUrl: fake.url, apiKey: OWNER_KEY, ...nodeNet });
    try {
      await app.call("publish.approve", {
        reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
        approvalId: randomUUID(),
      });
      await settle(app, NOTE);
      await app.ws.save(NOTE, `${files[NOTE]}\nsecond revision\n`, (await app.ws.read(NOTE)).sha256);
      // pause the final body PATCH until the adopt request is underway
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let paused!: () => void;
      const reached = new Promise<void>((r) => (paused = r));
      const orig = app.client.request.bind(app.client);
      app.client.request = async (method, path, body, headers) => {
        if (method === "PATCH" && body && typeof body === "object" && "body" in body) {
          paused();
          await gate;
        }
        return orig(method, path, body, headers);
      };
      await app.call("publish.approve", {
        reviewId: (await app.call("publish.review", { path: NOTE })).reviewId,
        approvalId: randomUUID(),
      });
      await reached;
      const adopt = app.outbox.adopt(app.binding(NOTE)!.id);
      await new Promise((r) => setTimeout(r, 50)); // the adopt is queued while the PATCH is still in flight
      release();
      await adopt;
      const b = app.binding(NOTE)!;
      expect(b.kernel.job).toBeNull();
      expect(b.baseRemote?.body).toContain("second revision");
      expect(b.baseRemote?.fp).toBe(b.kernel.base);
    } finally {
      app.close();
    }
  });
});
