import { afterEach, describe, expect, it } from "vitest";
import type { Booking, ServerEvent } from "@elabox/protocol";
import { inUse, lanes, minutesOn, nextSlot, sendOnce, slotOf, spanText } from "../src/bookings.ts";
import { Disconnected, setTransport, type RpcTransport } from "../src/rpc.ts";

const DAY = "2026-12-29";
const booking = (id: number, start: string, end: string): Booking => ({
  id,
  itemId: 7,
  itemTitle: "XRD",
  title: "",
  start: `${start}:00`,
  end: `${end}:00`,
  userid: 1,
  fullname: "Owner",
  experiment: null,
});
const xrd = { id: 7, title: "XRD", maxMinutes: 0 };

describe("times of a day", () => {
  it("names a day only where it is another one", () => {
    expect(spanText(booking(1, "2026-12-29 13:00", "2026-12-29 15:00"), DAY)).toBe("13:00–15:00");
    expect(spanText(booking(1, "2026-12-29 22:00", "2026-12-30 00:00"), DAY)).toBe("22:00–24:00");
    expect(spanText(booking(1, "2026-12-29 22:00", "2026-12-30 08:00"), DAY)).toMatch(/^22:00–.*12月30日 08:00$/);
    expect(spanText(booking(1, "2026-12-29 22:00", "2026-12-30 02:00"), "2026-12-30")).toMatch(/12月29日 22:00–02:00$/);
    expect(spanText(booking(1, "2026-12-31 09:00", "2026-12-31 10:00"), DAY)).toMatch(/12月31日 09:00–10:00$/);
    expect(minutesOn(DAY, booking(1, "2026-12-28 22:00", "2026-12-30 08:00"))).toEqual([0, 1440]);
  });

  it("puts bookings that overlap on lines of their own and uses a line again", () => {
    const list = [
      booking(1, "2026-12-29 09:00", "2026-12-29 12:00"),
      booking(2, "2026-12-29 10:00", "2026-12-29 11:00"),
      booking(3, "2026-12-29 11:00", "2026-12-29 13:00"),
      booking(4, "2026-12-29 12:00", "2026-12-29 13:00"),
    ];
    const { count, of } = lanes(list);
    expect([count, ...list.map((b) => of.get(b.id))]).toEqual([2, 0, 1, 1, 0]);
    expect(lanes([]).count).toBe(1);
  });

  it("chooses a slot inside the day and no longer than allowed", () => {
    const at = (a: number, b: number, maxMinutes = 0) => spanText(slotOf({ ...xrd, maxMinutes }, DAY, a, b), DAY);
    expect(at(600, 600)).toBe("10:00–11:00");
    expect(at(720, 600)).toBe("10:00–12:00");
    expect(at(600, 900, 30)).toBe("10:00–10:30");
    expect(at(1440, 1440)).toBe("23:45–24:00");
    expect(spanText(nextSlot(xrd, DAY, `${DAY} 14:05:00`), DAY)).toBe("14:15–15:15");
    expect(spanText(nextSlot(xrd, "2026-12-30", `${DAY} 14:05:00`), "2026-12-30")).toBe("09:00–10:00");
  });

  it("a booking is over the minute it ends", () => {
    const list = [booking(1, "2026-12-29 13:00", "2026-12-29 15:00")];
    expect([...inUse(list, `${DAY} 14:59:00`).values()]).toEqual(["15:00 まで Owner"]);
    expect(inUse(list, `${DAY} 15:00:00`).size).toBe(0);
  });
});

describe("a change whose answer is lost", () => {
  afterEach(() => setTransport(null));
  const span = { start: "2026-12-29 13:00:00", end: "2026-12-29 15:00:00" };

  it("is never sent twice: after the connection is back the bookings say whether it arrived", async () => {
    let listener: (e: ServerEvent) => void = () => {};
    let there: Booking[] = [];
    let asked: unknown[] = [];
    const transport = {
      call: async (method: string, params: unknown, fresh?: boolean) => {
        asked.push([method, params, fresh]);
        return { at: "", bookings: there };
      },
      subscribe: (f: typeof listener) => {
        listener = f;
        return () => {};
      },
    };
    setTransport(transport as unknown as RpcTransport);
    let sent = 0;
    let lost = 0;
    const go = () =>
      sendOnce(
        async () => {
          sent++;
          throw new Disconnected("gone");
        },
        span,
        (now) => now.length > 0,
        () => lost++,
      );
    const first = go();
    await Promise.resolve();
    expect([sent, lost, asked.length]).toEqual([1, 1, 0]);
    there = [booking(1, "2026-12-29 13:00", "2026-12-29 15:00")];
    listener({ type: "resync" });
    await first;
    expect(asked).toEqual([["bookings.list", { from: span.start, to: span.end, live: true }, true]]);

    asked = [];
    there = [];
    const second = go();
    await Promise.resolve();
    listener({ type: "resync" });
    await expect(second).rejects.toThrow("届いていませんでした");
    expect(sent).toBe(2);
    expect(nextSlot(xrd, "2026-12-29", "2026-12-29 23:50:00")).toEqual({
      itemId: 7,
      start: "2026-12-30 00:00:00",
      end: "2026-12-30 01:00:00",
    });
  });
});
