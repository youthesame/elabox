import { afterAll, beforeAll, expect, test } from "vitest";
import { api, contractSuite } from "../src/contract.ts";
import { FakeElabServer, filterBody, loadBodyFixtures } from "../src/fake.ts";

const fake = new FakeElabServer();
beforeAll(() => fake.start());
afterAll(() => fake.stop());

const target = () => ({ url: fake.url, ownerKey: "elabox-contract-owner-key", peerKey: "elabox-contract-peer-key" });
contractSuite("FakeElabServer", target);

test("the fake's rule-based Filter::body() reproduces every golden fixture captured from 6.0.9", () => {
  const fixtures = loadBodyFixtures();
  expect(fixtures.size).toBeGreaterThan(0);
  for (const [input, stored] of fixtures) expect(filterBody(input)).toBe(stored);
});

test("catalog FK traps and scope=1/2 filtering match measured 6.0.9 server behaviour", async () => {
  const owner = api(target());
  expect((await owner.get("teams/1/items_types")).status).toBe(400);

  const id = await owner.create("items");
  // String category/status names are ignored; unknown numeric IDs 500 on FK constraint; valid IDs populate *_title
  expect((await owner.patch(`items/${id}`, { category: "Default", status: "Available" })).json).toMatchObject({
    category: null,
    status: null,
  });
  expect((await owner.patch(`items/${id}`, { category: 999 })).status).toBe(500);
  expect((await owner.patch(`items/${id}`, { status: 999 })).status).toBe(500);
  expect((await owner.patch(`items/${id}`, { category: 1, status: 1 })).json).toMatchObject({
    category: 1,
    category_title: "Default",
    status: 1,
    status_title: "Available",
  });
});
