import { randomUUID } from "node:crypto";
/** Lab Note Acceptance (server side): open, review and publish never change a byte of the note. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { LAB_NOTE, LAB_NOTE_FIGURE, LAB_NOTE_PATH } from "@elabox/testkit/labnote";
import { PNG, settle, setup } from "./helpers.ts";

let stop: (() => Promise<void>) | null = null;
afterEach(async () => {
  await stop?.();
  stop = null;
});

test("view → review → publish leaves the .md byte-identical and publishes the traps correctly", async () => {
  const { app, fake, root } = await setup({ [LAB_NOTE_PATH]: LAB_NOTE, [LAB_NOTE_FIGURE]: PNG });
  stop = async () => {
    app.close();
    await fake.stop();
  };
  const bytes = () => readFileSync(join(root, LAB_NOTE_PATH));
  const before = bytes();
  expect((await app.call("notes.open", { path: LAB_NOTE_PATH })).text).toBe(LAB_NOTE);
  const review = await app.call("publish.review", { path: LAB_NOTE_PATH });
  expect(review.blockers).toEqual([]);
  await app.call("publish.approve", { reviewId: review.reviewId, approvalId: randomUUID() });
  await settle(app, LAB_NOTE_PATH);
  expect(app.binding(LAB_NOTE_PATH)!.kernel.job).toBeNull();
  expect(bytes().equals(before)).toBe(true);
  const body = [...fake.entities.experiments.values()][0]!.body!;
  expect(body).toContain("H<sub>2</sub>O");
  expect(body).toContain("line 1<br>line 2");
  expect(body).toContain("<code>$PATH</code>");
  expect(body).toContain("\\$100");
  expect(body).toContain("$a*b*c$");
  expect(body).toContain("<details>");
  expect(body).toContain("<p>The paragraph right after details.</p>");
  expect(body).toMatch(
    /<img src="app\/download\.php\?f=[^"]+&amp;name=%E5%9B%B3%201%20\(%E8%A9%A6%E6%96%99\)\.png&amp;storage=1" width="60%"/,
  );
  expect(fake.uploads.map((u) => u.real_name)).toEqual(["図 1 (試料).png"]);
});
