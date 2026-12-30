import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { wallAt, wallHere, wallMinute, wallOn, type RemoteSummary } from "@elabox/protocol";
import type { App } from "../src/app.ts";
import { setup } from "./helpers.ts";

const TZ = process.env.TZ;
const PEER_KEY = "elabox-contract-peer-key";
const DAY = { from: "2030-01-10 00:00:00", to: "2030-01-11 00:00:00" };
const slot = (start: string, end: string) => ({ start: `2030-01-10 ${start}:00`, end: `2030-01-10 ${end}:00` });

let env: Awaited<ReturnType<typeof setup>>;
let running = false;
beforeEach(async () => {
  process.env.TZ = "Asia/Tokyo"; // the clock of the lab is not UTC
  env = await setup();
  running = true;
});
const stop = async () => {
  if (running) await env.fake.stop();
  running = false;
};
afterEach(async () => {
  env.app.close();
  await stop();
  if (TZ === undefined) delete process.env.TZ;
  else process.env.TZ = TZ;
});

/** Straight to eLabFTW, as somebody at its web page. */
const web = async (method: string, path: string, body: object = {}, key = "elabox-contract-owner-key") => {
  const r = await fetch(`${env.fake.url}/api/v2/${path}`, {
    method,
    headers: { Authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(r.status).toBeLessThan(300);
  return Number(r.headers.get("location")?.split("/").pop());
};
const device = async (title: string, more: object = {}) => {
  const id = await web("POST", "items");
  await web("PATCH", `items/${id}`, { title, is_bookable: 1, ...more });
  return id;
};
const refresh = (app: App) => app.call("remote.refresh", { entityType: "items" });
const day = async () => (await env.app.call("bookings.list", DAY)).bookings;
const writes = () => env.fake.requests.filter((r) => /\/events?\b/.test(r.path) && r.method !== "GET");

describe("wall-clock times", () => {
  test("are the host's clock wherever the device is, and never carry an offset", async () => {
    expect(new Date(0).getTimezoneOffset()).toBe(-540); // the zone really is Tokyo here
    const { utcOffset } = await env.app.call("session.info", {});
    expect(utcOffset).toBe(540);
    const now = Date.UTC(2030, 0, 9, 16, 30);
    expect([wallOn({ utcOffset }, now), wallHere(new Date(now)), wallAt(now)]).toEqual([
      "2030-01-10 01:30:00",
      "2030-01-10 01:30:00",
      "2030-01-09 16:30:00",
    ]);
    for (const bad of [
      "2030-01-10T10:00:00+09:00",
      "2030-01-10T10:00:00Z",
      "2030-01-10 25:00:00",
      "2030-01-10 24:00:00",
      "2030-02-30 10:00:00",
      "2030-01-10",
      null,
    ])
      expect(() => wallMinute(bad), String(bad)).toThrow("without an offset");
  });

  test("a booking is stored and listed as it was asked for", async () => {
    const itemId = await device("Rigaku SmartLab");
    await refresh(env.app);
    await env.app.call("bookings.create", { itemId, title: "膜 3", ...slot("13:00", "15:00") });
    expect(env.fake.events).toMatchObject([slot("13:00", "15:00")]);
    expect(await day()).toEqual([
      {
        id: env.fake.events[0]!.id,
        itemId,
        itemTitle: "Rigaku SmartLab",
        title: "膜 3",
        ...slot("13:00", "15:00"),
        userid: 1,
        fullname: "Owner Contract",
        experiment: null,
      },
    ]);
    await expect(
      env.app.call("bookings.create", { itemId, title: "", start: "2030-01-10T13:00:00+09:00", end: DAY.to }),
    ).rejects.toThrow("without an offset");
    await expect(env.app.call("bookings.create", { itemId, title: "", ...slot("15:00", "15:00") })).rejects.toThrow(
      "end after it starts",
    );
    expect(writes()).toHaveLength(1);
  });

  test("midnight is midnight, though eLabFTW keeps it a second late", async () => {
    const itemId = await device("XRD");
    await refresh(env.app);
    await env.app.call("bookings.create", { itemId, title: "", ...slot("00:00", "01:00") });
    expect(env.fake.events[0]!.start).toBe("2030-01-10 00:00:01");
    expect((await day())[0]!.start).toBe("2030-01-10 00:00:00");
  });
});

describe("whose bookings are listed", () => {
  test("everybody's, by naming every bookable resource, even when the account shows only its own", async () => {
    env.fake.users[0]!.scope_events = 1;
    const [xrd, sem] = [await device("XRD"), await device("SEM")];
    const plain = await web("POST", "items");
    await web("POST", `events/${sem}`, slot("09:00", "10:00"), PEER_KEY);
    await web("POST", `events/${sem}`, { start: "2030-01-11 00:00:00", end: "2030-01-11 01:00:00" }, PEER_KEY);
    await refresh(env.app);
    const rows = await env.app.call("remote.list", { entityType: "items" });
    const bookable = (id: number) => rows.find((r: RemoteSummary) => r.id === id)!.bookable;
    expect([bookable(xrd), bookable(plain)]).toEqual([{ maxMinutes: 0 }, null]);

    expect(await day()).toMatchObject([{ itemId: sem, fullname: "Peer Contract" }]);
    const { query } = env.fake.requests.findLast((r) => r.path === "/api/v2/events")!;
    expect(query).toBe(`?items[]=${xrd}&items[]=${sem}&start=2030-01-10 00:00:00&end=2030-01-11 00:00:00`);
  });

  test("nothing is asked while nothing can be booked", async () => {
    await web("POST", "items");
    await refresh(env.app);
    expect(await day()).toEqual([]);
    expect(env.fake.requests.some((r) => r.path === "/api/v2/events")).toBe(false);
  });

  test("offline, what was read last with the time it was read; a day never read is an error", async () => {
    const itemId = await device("XRD");
    await web("POST", `events/${itemId}`, slot("09:00", "10:00"));
    await refresh(env.app);
    const read = await env.app.call("bookings.list", DAY);
    expect(read.at.slice(0, 13)).toBe(wallHere().slice(0, 13));
    await stop();
    expect(await env.app.call("bookings.list", DAY)).toEqual(read);
    await expect(env.app.call("bookings.list", { ...DAY, live: true })).rejects.toThrow();
    await expect(env.app.call("bookings.list", { from: DAY.to, to: "2030-01-12 00:00:00" })).rejects.toThrow();
    await expect(env.app.call("bookings.create", { itemId, title: "", ...slot("11:00", "12:00") })).rejects.toThrow(
      "応答がなく",
    );
  });
});

describe("changes", () => {
  const booked = async (more: object = {}) => {
    const itemId = await device("XRD", more);
    await refresh(env.app);
    await env.app.call("bookings.create", { itemId, title: "memo", ...slot("13:00", "15:00") });
    return { itemId, id: env.fake.events[0]!.id };
  };

  test("move, rename, link and remove", async () => {
    const { id } = await booked();
    const exp = await web("POST", "experiments");
    await web("PATCH", `experiments/${exp}`, { title: "焼成" });
    const update = (p: object) => env.app.call("bookings.update", { id, ...p } as never);
    await update({ target: "datetime", ...slot("14:00", "16:00"), title: "moved" });
    expect(await day()).toMatchObject([{ ...slot("14:00", "16:00"), title: "moved" }]);
    await update({ target: "title", title: "again" });
    await update({ target: "experiment", entityId: exp });
    expect(await day()).toMatchObject([
      { ...slot("14:00", "16:00"), title: "again", experiment: { id: exp, title: "焼成" } },
    ]);
    await update({ target: "item_link", entityId: env.fake.events[0]!.item });
    expect(env.fake.events[0]!.item_link).toBe(env.fake.events[0]!.item);
    await env.app.call("bookings.delete", { id });
    expect(await day()).toEqual([]);
  });

  test("a refusal is passed on in eLabFTW's own words", async () => {
    const { itemId } = await booked({ book_can_overlap: 0 });
    const over = env.app.call("bookings.create", { itemId, title: "", ...slot("14:00", "16:00") });
    await expect(over).rejects.toThrow(/^Overlapping booking slots is not permitted\.$/);
    env.fake.users[0]!.admin = false;
    env.fake.entities.items.get(itemId)!.booking.book_is_cancellable = 0;
    const gone = env.app.call("bookings.delete", { id: env.fake.events[0]!.id });
    await expect(gone).rejects.toThrow(/^Event cancellation is not permitted\.$/);
    expect(await day()).toHaveLength(1);
  });

  test("an answer that is lost is never sent again: what eLabFTW lists says whether it arrived", async () => {
    const { itemId, id } = await booked();
    const lose = (method: string, processed: boolean) => {
      const before = writes().length;
      void env.fake.hold((m, p) => m === method && /\/events?\//.test(p), { processed, drop: true });
      return () => expect(writes().length - before).toBe(1);
    };
    const midnight = { itemId, title: "", ...slot("00:00", "01:00") };
    let once = lose("POST", true);
    expect(await env.app.call("bookings.create", midnight)).toEqual({ ok: true }); // though listed as 00:00:01 there
    once();
    // An existing booking at the same time with another title never masks a dropped POST
    await env.app.call("bookings.create", { itemId, title: "one", ...slot("20:00", "21:00") });
    once = lose("POST", false);
    await expect(env.app.call("bookings.create", { itemId, title: "two", ...slot("20:00", "21:00") })).rejects.toThrow(
      "応答がなく",
    );
    once();
    once = lose("PATCH", true);
    await env.app.call("bookings.update", { id, target: "datetime", ...slot("16:00", "17:00"), title: "late" });
    once();
    once = lose("PATCH", false);
    await expect(env.app.call("bookings.update", { id, target: "title", title: "never" })).rejects.toThrow();
    once();
    once = lose("DELETE", true);
    await env.app.call("bookings.delete", { id });
    once();
    expect(await day()).toMatchObject([slot("00:00", "01:00"), { ...slot("20:00", "21:00"), title: "one" }]);
  });

  test("an experiment that may not be read looks like none, and no program changes a booking over the socket", async () => {
    const { id } = await booked();
    const secret = await web("POST", "experiments", {}, PEER_KEY);
    await web("PATCH", `experiments/${secret}`, { canread_base: 10 }, PEER_KEY);
    env.fake.events[0]!.experiment = secret;
    expect((await day())[0]!.experiment).toBeNull();
    for (const method of ["bookings.list", "bookings.create", "bookings.update", "bookings.delete"])
      await expect(env.app.socketCall(method as never, { id } as never)).rejects.toThrow("not allowed");
  });
});
