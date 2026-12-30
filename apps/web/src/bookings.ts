import { useEffect, useState } from "react";
import {
  addMinutes,
  midnight,
  minutesBetween,
  wallAt,
  wallMs,
  wallOn,
  type Booking,
  type RpcResult,
} from "@elabox/protocol";
import { shortDate, type Item } from "./library.ts";
import { Disconnected, onServerEvent, rpc } from "./rpc.ts";
import { useRefresh } from "./ui.tsx";
import { tr } from "./i18n.ts";

export type Session = RpcResult<"session.info">;
/** A time on a resource, before it is booked. */
export interface Slot {
  itemId: number;
  start: string;
  end: string;
}
/** A resource that can be booked. */
export interface Bookable {
  id: number;
  title: string;
  maxMinutes: number;
}

/** Times are chosen in steps of this many minutes. */
export const STEP = 15;
const DAY = 1440;
const DEFAULT_MINUTES = 60;
const RELOAD_MS = 5 * 60_000;
const TICK_MS = 30_000;

export const dayOf = (wall: string) => wall.slice(0, 10);
export const nextDay = (day: string, n = 1) => dayOf(midnight(day, n));
const touches = (b: { start: string; end: string }, from: string, to: string) => b.start < to && b.end > from;
export const onDay = (b: Booking, day: string) => touches(b, midnight(day), midnight(day, 1));

/** `15:00`, with its day unless that is `day`, which ends at `24:00`. */
const clock = (wall: string, day: string) =>
  wall === midnight(day, 1)
    ? "24:00"
    : `${dayOf(wall) === day ? "" : `${shortDate(dayOf(wall))} `}${wall.slice(11, 16)}`;
/** `13:00–15:00`, naming a day that is not `day` once. */
export const spanText = ({ start, end }: { start: string; end: string }, day: string) =>
  `${clock(start, day)}–${clock(end, end > midnight(dayOf(start), 1) ? day : dayOf(start))}`;
/** Who uses each resource now, as its row says it. */
export const inUse = (list: Booking[], now: string) =>
  new Map(
    list
      .filter((b) => b.start <= now && b.end > now)
      .map((b) => [
        b.itemId,
        tr(`${clock(b.end, dayOf(now))} まで ${b.fullname}`, `${b.fullname} until ${clock(b.end, dayOf(now))}`),
      ]),
  );

/** Where a booking lies on a day's line, in minutes from its midnight. */
export const minutesOn = (day: string, { start, end }: { start: string; end: string }): [number, number] => [
  Math.max(0, minutesBetween(midnight(day), start)),
  Math.min(DAY, minutesBetween(midnight(day), end)),
];

/** Bookings that overlap each get a line of their own; `list` is in the order they start. */
export function lanes(list: Booking[]): { count: number; of: Map<number, number> } {
  const ends: string[] = [];
  const of = new Map<number, number>();
  for (const b of list) {
    const free = ends.findIndex((end) => end <= b.start);
    const lane = free < 0 ? ends.length : free;
    ends[lane] = b.end;
    of.set(b.id, lane);
  }
  return { count: Math.max(1, ends.length), of };
}

/** The slot between two points of a day's line: a click takes the usual time from there on. */
export function slotOf(item: Bookable, day: string, a: number, b: number): Slot {
  const max = item.maxMinutes || Infinity;
  const from = Math.min(a, b, DAY - STEP);
  const length = Math.min(Math.abs(a - b) || DEFAULT_MINUTES, max, DAY - from);
  const start = addMinutes(midnight(day), from);
  return { itemId: item.id, start, end: addMinutes(start, length) };
}
/** What is offered without pointing at a time: from now on today, the morning of any other day. */
export function nextSlot(item: Bookable, day: string, now: string): Slot {
  const step = STEP * 60_000;
  const from = day === dayOf(now) ? minutesBetween(midnight(day), wallAt(Math.ceil(wallMs(now) / step) * step)) : 540;
  return from >= DAY ? slotOf(item, nextDay(day), 0, 0) : slotOf(item, day, from, from);
}

/** The bookings of the resources a note links to, on its day. */
export const bookingsOf = (note: Pick<Item, "refs" | "date">, list: Booking[]) =>
  list.filter((b) => note.refs.includes(`items/${b.itemId}`) && onDay(b, note.date));
/** One's own bookings without an experiment, as far as this account can see. */
export const isLoose = (b: Booking, session: Session | null) => b.userid === session?.userid && b.experiment === null;

/** What the clock of the host shows, to the minute. */
export function useNow(session: Session | null): string | null {
  const [minute, setMinute] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    const t = setInterval(() => setMinute(Math.floor(Date.now() / 60_000)), TICK_MS);
    return () => clearInterval(t);
  }, []);
  return session && `${wallOn(session, minute * 60_000).slice(0, 16)}:00`;
}

/** Everybody's bookings of `days` days from `day` on; `null` until they are known, never an empty list instead. */
export function useBookings(day: string | null, days = 1) {
  const [got, reload, error] = useRefresh(
    async () =>
      day === null
        ? null
        : { day, days, ...(await rpc("bookings.list", { from: midnight(day), to: midnight(day, days) })) },
    [day, days],
    (ev) => ev.type === "remote.changed",
  );
  useEffect(() => {
    if (day === null) return;
    const t = setInterval(reload, RELOAD_MS); // what others book is not announced
    return () => clearInterval(t);
  }, [day, reload]);
  return { got: got?.day === day && got.days === days ? got : null, error };
}

/**
 * Send a change of a booking once. If the connection to the host breaks before the answer, the bookings between
 * `from` and `to` tell after it is back whether the change `arrived`; it is never sent again by itself.
 */
export async function sendOnce(
  send: () => Promise<unknown>,
  { start: from, end: to, checkId }: { start: string; end: string; checkId?: number },
  arrived: (now: Booking[], present?: boolean) => boolean,
  onLost = () => {},
  signal?: AbortSignal,
): Promise<void> {
  try {
    await send();
  } catch (e) {
    if (!(e instanceof Disconnected)) throw e;
    onLost();
    await new Promise<void>((back, stop) => {
      if (signal?.aborted) return stop(e);
      let off = () => {};
      const abort = () => {
        off();
        stop(e);
      };
      signal?.addEventListener("abort", abort, { once: true });
      off = onServerEvent((ev) => {
        if (ev.type !== "resync") return;
        signal?.removeEventListener("abort", abort);
        off();
        back();
      });
    });
    const { bookings, present } = await rpc(
      "bookings.list",
      { from, to, live: true, ...(checkId !== undefined && { checkId }) },
      { fresh: true },
    );
    if (!arrived(bookings, present))
      throw new Error("変更は届いていませんでした。もう一度送ってください", { cause: e });
  }
}

export const linkBooking = async (b: Booking, experiment: number) => {
  const { bookings } = await rpc("bookings.list", { from: b.start, to: b.end, live: true }, { fresh: true });
  const cur = bookings.find((x) => x.id === b.id);
  if (!cur) throw new Error("予約が見つかりません");
  if (cur.experiment !== null && cur.experiment.id !== experiment)
    throw new Error(`すでに #${cur.experiment.id} に紐づいています`);
  await sendOnce(
    () => rpc("bookings.update", { id: b.id, target: "experiment", entityId: experiment }),
    b,
    (now) => now.some((x) => x.id === b.id && x.experiment?.id === experiment),
  );
};
