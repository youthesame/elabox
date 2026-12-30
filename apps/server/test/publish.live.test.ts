import { randomUUID } from "node:crypto";
/** End-to-end Publish of the Lab Note through the real server stack against the local 6.0.9 container (`pnpm contract`). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { LAB_NOTE, LAB_NOTE_FIGURE, LAB_NOTE_PATH } from "@elabox/testkit/labnote";
import { createApp } from "../src/app.ts";
import { undiciNet } from "../src/transport.ts";
import { sha256 } from "../src/util.ts";
import { PNG, settle, tempWorkspace } from "./helpers.ts";

const url = process.env.ELAB_URL;
if (url && !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
  throw new Error(`live tests only talk to a local container, got ${url}`);

describe.skipIf(!url)("live publish (elabftw/elabimg:6.0.9)", () => {
  test("the Lab Note publishes byte-safely through undici; a re-review shows no conflict and reuses the upload", async () => {
    const root = tempWorkspace({ [LAB_NOTE_PATH]: LAB_NOTE, [LAB_NOTE_FIGURE]: PNG });
    const app = await createApp({
      notesDir: root,
      baseUrl: url!,
      apiKey: process.env.ELAB_OWNER_KEY!,
      ...undiciNet(),
    });
    try {
      const review = await app.call("publish.review", { path: LAB_NOTE_PATH });
      expect(review.blockers).toEqual([]);
      await app.call("publish.approve", { reviewId: review.reviewId, approvalId: randomUUID() });
      await settle(app, LAB_NOTE_PATH);
      const b = app.binding(LAB_NOTE_PATH)!;
      expect(b.kernel.job).toBeNull();
      const e = await app.client.entity("experiments", b.entityId!);
      expect(e.title).toBe("水の電気分解");
      expect(e.uploads.map((u) => [u.real_name, u.hash])).toEqual([["図 1 (試料).png", sha256(PNG)]]);
      expect(e.body).toContain("H<sub>2</sub>O");
      expect(e.body).toContain("\\$100");
      expect(e.body).toContain("<details>");
      expect(e.body).toContain(`f=${encodeURIComponent(e.uploads[0]!.long_name)}`);
      expect(e.tags_decoded?.map((t) => t.tag)).toEqual(["electrolysis"]);
      expect(readFileSync(join(root, LAB_NOTE_PATH), "utf8")).toBe(LAB_NOTE);
      const again = await app.call("publish.review", { path: LAB_NOTE_PATH });
      expect(again.fields.filter((f) => f.conflict)).toEqual([]);
      expect(again.attachments.map((a) => a.action)).toEqual(["reuse"]);
      expect((await app.call("notes.list", {}))[0]!.status).toBe("published");
    } finally {
      app.close();
    }
  });
});
