import { wallHere, wallMinute, type Booking, type RpcMethods, type ServerEvent } from "@elabox/protocol";
import { assertId, ElabClient, HttpError, LostResponse } from "./elab.ts";
import type { IndexStore } from "./store.ts";

export interface BookingsDeps {
  client: ElabClient;
  index: IndexStore;
  userid: number;
  ensureVerified: () => Promise<void>;
  emit: (e: ServerEvent) => void;
}

export function createBookings(d: BookingsDeps) {
  const { client, index, userid, ensureVerified, emit } = d;

  /** Everybody's bookings of the resources that can be booked, between two times. */
  async function bookings(from: string, to: string): Promise<Booking[]> {
    const rows = await client.events(index.bookableItems(), from, to);
    return rows
      .map((e) => ({
        id: e.id,
        itemId: e.items_id,
        itemTitle: e.item_title,
        title: e.title_only,
        start: wallMinute(e.start),
        end: wallMinute(e.end),
        userid: e.userid,
        fullname: e.fullname,
        experiment: e.experiment ? { id: e.experiment, title: e.experiment_title ?? "" } : null,
      }))
      .filter((b) => b.start < to && b.end > from) // eLabFTW also lists what only touches the span
      .sort((a, b) => a.start.localeCompare(b.start) || a.id - b.id);
  }

  const bookedTime = (from: string, to: string) => {
    const time = { start: wallMinute(from), end: wallMinute(to) };
    if (time.end <= time.start) throw new Error("a booking must end after it starts");
    return time;
  };

  /** Send a change of a booking once. When the answer is lost, what eLabFTW has now says whether it arrived. */
  async function changeBooking(send: () => Promise<unknown>, arrived: () => Promise<boolean>): Promise<{ ok: true }> {
    await ensureVerified();
    try {
      await send();
    } catch (e) {
      if (e instanceof HttpError) throw new Error(e.reason, { cause: e });
      if (!(e instanceof LostResponse)) throw e;
      if (!(await arrived().catch(() => false)))
        throw new Error("eLabFTW から応答がなく、反映を確かめられません。一覧を見てからやり直してください", {
          cause: e,
        });
    } finally {
      emit({ type: "remote.changed" });
    }
    return { ok: true };
  }

  const handlers = {
    "bookings.list": async ({ from, to, live: requireLive, checkId }: RpcMethods["bookings.list"]["params"]) => {
      const span = [wallMinute(from), wallMinute(to)] as const;
      try {
        const read = { at: wallHere(), bookings: await bookings(...span) };
        index.putBookings(span.join("/"), read);
        if (checkId === undefined) return read;
        const present = await client.request("GET", `event/${assertId(checkId, "checkId")}`).then(
          () => true,
          (e) => {
            if (e instanceof HttpError && e.status === 404) return false;
            throw e;
          },
        );
        return { ...read, present };
      } catch (e) {
        const kept =
          !requireLive && checkId === undefined && e instanceof LostResponse && index.bookings(span.join("/"));
        if (!kept) throw e;
        return kept;
      }
    },
    "bookings.create": async ({ itemId, title, start: from, end: to }: RpcMethods["bookings.create"]["params"]) => {
      const id = assertId(itemId, "itemId");
      const name = String(title);
      const { start, end } = bookedTime(from, to);
      const had = await bookings(start, end).then(
        (l) => new Set(l.map((b) => b.id)),
        () => null,
      );
      return changeBooking(
        () => client.request("POST", `events/${id}`, { title: name, start, end }),
        async () =>
          had !== null &&
          (await bookings(start, end)).some(
            (b) =>
              !had.has(b.id) &&
              b.itemId === id &&
              b.userid === userid &&
              b.start === start &&
              b.end === end &&
              b.title === name,
          ),
      );
    },
    "bookings.update": async ({ id, ...p }: RpcMethods["bookings.update"]["params"]) => {
      const event = `event/${assertId(id)}`;
      const change: Record<string, unknown> =
        p.target === "datetime"
          ? { ...bookedTime(p.start, p.end), ...(p.title !== undefined && { title: p.title }) }
          : p.target === "title"
            ? { title: p.title }
            : { id: p.entityId === null ? null : assertId(p.entityId, "entityId") };
      return changeBooking(
        () => client.request("PATCH", event, { target: p.target, ...change }),
        async () => {
          const now = (await client.request("GET", event)).json;
          const same = { ...now, start: wallMinute(now.start), end: wallMinute(now.end), id: now[p.target] };
          return Object.entries(change).every(([k, v]) => same[k] === v);
        },
      );
    },
    "bookings.delete": async ({ id }: RpcMethods["bookings.delete"]["params"]) => {
      const event = `event/${assertId(id)}`;
      return changeBooking(
        () => client.request("DELETE", event),
        () =>
          client.request("GET", event).then(
            () => false,
            (e) => e instanceof HttpError && e.status === 404,
          ),
      );
    },
  };

  return { handlers };
}
