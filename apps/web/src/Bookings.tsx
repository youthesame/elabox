import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { addMinutes, minutesBetween, type Booking } from "@elabox/protocol";
import {
  STEP,
  bookingsOf,
  dayOf,
  isLoose,
  lanes,
  linkBooking,
  minutesOn,
  nextDay,
  nextSlot,
  sendOnce,
  slotOf,
  spanText,
  useBookings,
  useNow,
  type Bookable,
  type Session,
  type Slot,
} from "./bookings.ts";
import { shortDate, type Item, type RemoteRef, type RecordRef, type Target } from "./library.ts";
import { peekOn } from "./PeekCard.tsx";
import { rpc } from "./rpc.ts";
import { Section } from "./Sections.tsx";
import { Calendar } from "./SheetHead.tsx";
import {
  Floating,
  Icon,
  IconButton,
  MenuItem,
  PopButton,
  isEnter,
  store,
  toast,
  useAccess,
  type Anchor,
} from "./ui.tsx";
import { dot, plural, tr, trError } from "./i18n.ts";

/** Below this a day has no room to be pointed at. */
const LINE_WIDTH = 640;
const HOURS = [0, 3, 6, 9, 12, 15, 18, 21];
const LANE_PX = 24;
const WEEK = 7;
const asOf = (time: string) => tr(`${time} 時点`, `As of ${time}`);

let popSeq = 0;
const pops = store<{ token: number; anchor: Anchor; slot: Slot; booking: Booking | null }>();
const openPop = (p: { anchor: Anchor; slot: Slot; booking: Booking | null }) => pops.set({ token: ++popSeq, ...p });
const closePop = () => {
  ++popSeq;
  pops.set(null);
};
const experimentOf = (b: Booking): RemoteRef | null =>
  b.experiment && { entityType: "experiments", id: b.experiment.id };

/** Why nothing can be booked now is said by the sheet around it. */
const useCanBook = (session: Session | null) => useAccess() !== "read" && session?.online === true;

// ---------- one booking ----------

/** One's own booking opens to be changed; a colleague's leads to its experiment, or says what it is. */
function openBooking(e: MouseEvent, b: Booking, session: Session | null, onOpen: (t: Target) => void) {
  const experiment = experimentOf(b);
  if (experiment && b.userid !== session?.userid) return onOpen(experiment);
  openPop({ anchor: e.currentTarget.getBoundingClientRect(), slot: b, booking: b });
}
/** Resting on a booking shows the experiment it is for. */
const peekProps = (b: Booking) => ({
  onMouseOver: (e: MouseEvent) => peekOn(e.nativeEvent, () => experimentOf(b)),
  onMouseOut: (e: MouseEvent) => peekOn(e.nativeEvent, () => experimentOf(b)),
});

function BookingLine({
  booking: b,
  day,
  session,
  onOpen,
  children,
}: {
  booking: Booking;
  /** The day that goes without saying. */
  day: string;
  session: Session | null;
  onOpen: (t: Target) => void;
  children?: ReactNode;
}) {
  return (
    <div className="line">
      <button type="button" className="nm num" onClick={(e) => openBooking(e, b, session, onOpen)} {...peekProps(b)}>
        {spanText(b, day)}
      </button>
      <span className="m el">{[b.fullname, b.title].filter(Boolean).join(dot())}</span>
      <span className="sp" />
      {children}
    </div>
  );
}

const BookButton = ({ item, day, now, bare }: { item: Bookable; day: string; now: string; bare?: boolean }) => (
  <button
    type="button"
    className={bare ? "ib" : "tb"}
    title={tr(`${item.title} を予約`, `Book ${item.title}`)}
    aria-label={tr(`${item.title} を予約`, `Book ${item.title}`)}
    onClick={(e) =>
      openPop({ anchor: e.currentTarget.getBoundingClientRect(), slot: nextSlot(item, day, now), booking: null })
    }
  >
    <Icon name="plus" />
    {!bare && tr("予約", "Book")}
  </button>
);

const toInput = (wall: string) => wall.slice(0, 16).replace(" ", "T");
const toWall = (input: string) => `${input.replace("T", " ")}:00`;

interface PopEnv {
  session: Session | null;
  bookables: Bookable[];
  /** The local notes a booking may be for. */
  notes: Item[];
  /** Open an entry: its local note to write in, or else what eLabFTW has, on the right. */
  onNote: (t: RecordRef) => void;
  /** Start a note for a booking. */
  onCreate: (b: Booking) => void;
}

function BookingCard({
  token,
  slot,
  booking,
  session,
  bookables,
  notes,
  onNote,
  onCreate,
}: PopEnv & { token: number; slot: Slot; booking: Booking | null }) {
  const canEdit = useAccess() !== "read";
  const canBook = useCanBook(session);
  const own = booking === null || booking.userid === session?.userid;
  const item = bookables.find((i) => i.id === slot.itemId);
  const [start, setStart] = useState(toInput(slot.start));
  const [end, setEnd] = useState(toInput(slot.end));
  const [title, setTitle] = useState(booking?.title ?? "");
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const acRef = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      acRef.current?.abort();
    };
  }, []);
  const time = { start: toWall(start), end: toWall(end) };
  const valid = start !== "" && end !== "" && start < end;
  const moved = booking === null || time.start !== booking.start || time.end !== booking.end;
  const named = title.trim() !== (booking?.title ?? "");
  const { got: knownSpan } = useBookings(own && !booking && valid ? dayOf(time.start) : null);

  const run = async (
    done: string,
    during: { start: string; end: string; checkId?: number },
    send: () => Promise<unknown>,
    arrived: (now: Booking[], present?: boolean) => boolean,
  ) => {
    acRef.current?.abort();
    const ac = new AbortController();
    acRef.current = ac;
    setBusy(true);
    setError(null);
    try {
      await sendOnce(
        send,
        during,
        arrived,
        () =>
          mounted.current &&
          setError(
            tr(
              "接続が切れました。戻りしだい、届いたかどうかを確かめます",
              "Disconnected. Once back, elabox checks whether the change arrived",
            ),
          ),
        ac.signal,
      );
      if (popSeq === token) closePop();
      toast(done);
    } catch (e) {
      if (ac.signal.aborted || !mounted.current) return;
      setError((e as Error).message);
      setBusy(false);
      setSure(false);
    }
  };
  const save = () => {
    if (!valid || busy || !canBook || !(moved || named)) return;
    const trimmed = title.trim();
    const same = (b: Booking) => b.start === time.start && b.end === time.end;
    if (!booking) {
      const beforeIds = knownSpan ? new Set(knownSpan.bookings.map((b) => b.id)) : null;
      return void run(
        tr("予約しました", "Booked"),
        time,
        () => rpc("bookings.create", { itemId: slot.itemId, title: trimmed, ...time }),
        (now) =>
          beforeIds !== null &&
          now.some(
            (b) =>
              !beforeIds.has(b.id) &&
              b.itemId === slot.itemId &&
              b.userid === session?.userid &&
              same(b) &&
              b.title === trimmed,
          ),
      );
    }
    const { id } = booking;
    void run(
      tr("予約を変更しました", "Booking changed"),
      time,
      () =>
        rpc(
          "bookings.update",
          moved ? { id, target: "datetime", ...time, title: trimmed } : { id, target: "title", title: trimmed },
        ),
      (now) => now.some((b) => b.id === id && same(b) && b.title === trimmed),
    );
  };
  const remove = () =>
    void run(
      tr("予約を削除しました", "Booking deleted"),
      { ...booking!, checkId: booking!.id },
      () => rpc("bookings.delete", { id: booking!.id }),
      (_now, present) => present === false,
    );
  const move = (value: string) => {
    // the booking keeps its length
    if (value && valid) setEnd(toInput(addMinutes(toWall(value), minutesBetween(time.start, time.end))));
    setStart(value);
  };

  const experiment = booking && experimentOf(booking);
  const matching = booking && isLoose(booking, session) ? notes.filter((n) => bookingsOf(n, [booking]).length > 0) : [];
  const go = (f: () => void) => () => {
    closePop();
    f();
  };
  return (
    <>
      <div className="pad">
        <b className="el">{item?.title ?? booking?.itemTitle}</b>
        {own ? (
          <>
            <label className="when">
              <span>{tr("開始", "Start")}</span>
              <input
                type="datetime-local"
                value={start}
                disabled={!canBook || busy}
                onChange={(e) => move(e.target.value)}
              />
            </label>
            <label className="when">
              <span>{tr("終了", "End")}</span>
              <input
                type="datetime-local"
                value={end}
                disabled={!canBook || busy}
                onChange={(e) => setEnd(e.target.value)}
              />
            </label>
            <input
              className="in"
              value={title}
              placeholder={tr("メモ", "Note")}
              aria-label={tr("メモ", "Note")}
              disabled={!canBook || busy}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => isEnter(e) && save()}
            />
            {item !== undefined && item.maxMinutes > 0 && (
              <p className="m">
                {tr(`1 回 ${item.maxMinutes} 分まで`, `Up to ${plural(item.maxMinutes, "minute")} at a time`)}
              </p>
            )}
          </>
        ) : (
          <>
            <p className="num">{spanText(booking, dayOf(booking.start))}</p>
            <p className="m">{[booking.fullname, booking.title].filter(Boolean).join(dot())}</p>
          </>
        )}
        {error && (
          <p className="error" role="alert">
            {trError(error)}
          </p>
        )}
        {own && !canBook && (
          <p className="m">
            {canEdit
              ? tr("オフラインのあいだは変更できません", "No changes while offline")
              : tr("閲覧のみ", "Read only")}
          </p>
        )}
      </div>
      {own && canEdit && (
        <footer>
          {booking && (
            <button
              type="button"
              className="tb"
              disabled={!canBook || busy}
              onClick={sure ? remove : () => setSure(true)}
            >
              {sure ? tr("本当に削除する", "Really delete") : tr("削除", "Delete")}
            </button>
          )}
          <span className="sp" />
          <button
            type="button"
            className="ink"
            disabled={!canBook || busy || !valid || !(moved || named)}
            onClick={save}
          >
            {busy ? tr("送信中", "Sending") : booking ? tr("変更", "Save") : tr("予約", "Book")}
          </button>
        </footer>
      )}
      {experiment && (
        <>
          <hr />
          <MenuItem icon="note" onClick={go(() => onNote(experiment))}>
            {tr("ノートを開く", "Open note")}
          </MenuItem>
        </>
      )}
      {booking && isLoose(booking, session) && (matching.length > 0 || canEdit) && (
        <>
          <hr />
          {matching.map((n) => (
            <MenuItem
              key={(n.target as { path: string }).path}
              icon="note"
              aside={n.entity ? `#${n.entity.id}` : tr("下書き", "Draft")}
              onClick={go(() => onNote(n.target))}
            >
              {tr(`${n.title || "無題"} を開く`, `Open ${n.title || "Untitled"}`)}
            </MenuItem>
          ))}
          {!matching.length && (
            <MenuItem icon="plus" onClick={go(() => onCreate(booking))}>
              {tr("この予約でノートを作成", "Create a note for this booking")}
            </MenuItem>
          )}
        </>
      )}
    </>
  );
}

/** Draws the panel of the time or the booking that was pressed, wherever that was. */
export function BookingHost(env: PopEnv) {
  const pop = pops.use();
  useEffect(() => closePop, []);
  if (!pop) return null;
  return (
    <Floating anchor={pop.anchor} className="popv booking" onClose={closePop}>
      <BookingCard key={pop.token} token={pop.token} slot={pop.slot} booking={pop.booking} {...env} />
    </Floating>
  );
}

// ---------- under a resource and under a note ----------

/** The next bookings of one resource. */
export function ItemBookings({
  item,
  session,
  onOpen,
}: {
  item: Bookable;
  session: Session | null;
  onOpen: (t: Target) => void;
}) {
  const now = useNow(session);
  const today = now && dayOf(now);
  const { got, error } = useBookings(today, WEEK);
  const canBook = useCanBook(session);
  const next = got?.bookings.filter((b) => b.itemId === item.id && b.end > now!);
  return (
    <Section
      title={tr("予約", "Bookings")}
      action={now && canBook && <BookButton item={item} day={dayOf(now)} now={now} />}
    >
      {next?.map((b) => (
        <BookingLine key={b.id} booking={b} day={today!} session={session} onOpen={onOpen} />
      ))}
      {next?.length === 0 && (
        <p className="m">{tr(`${WEEK} 日以内の予約はありません`, `No bookings in the next ${WEEK} days`)}</p>
      )}
      {error && <p className="error">{trError(error)}</p>}
      {got && session?.online === false && (
        <p className="m num">{asOf(`${shortDate(dayOf(got.at))} ${got.at.slice(11, 16)}`)}</p>
      )}
    </Section>
  );
}

/** On the day of a note, the bookings of the resources it links to; its own can be linked to it once it is published. */
export function NoteBookings({
  items,
  date,
  experiment,
  session,
  onOpen,
}: {
  items: Bookable[];
  date: string;
  /** The entry of the note, when that is an experiment. */
  experiment: number | null;
  session: Session | null;
  onOpen: (t: Target) => void;
}) {
  const now = useNow(session);
  const { got, error } = useBookings(date);
  const canBook = useCanBook(session);
  const [busy, setBusy] = useState(false);
  const link = async (b: Booking) => {
    setBusy(true);
    try {
      await linkBooking(b, experiment!);
      toast(tr("予約に紐づけました", "Linked to the booking"));
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return items.map((item) => (
    <Section
      key={item.id}
      title={tr(`${item.title} の予約`, `Bookings of ${item.title}`)}
      count={shortDate(date)}
      action={now && canBook && <BookButton item={item} day={date} now={now} />}
    >
      {got?.bookings
        .filter((b) => b.itemId === item.id)
        .map((b) => (
          <BookingLine key={b.id} booking={b} day={date} session={session} onOpen={onOpen}>
            {experiment !== null && canBook && isLoose(b, session) && (
              <button type="button" className="tb" disabled={busy} onClick={() => void link(b)}>
                {tr("紐づける", "Link")}
              </button>
            )}
          </BookingLine>
        ))}
      {got && !got.bookings.some((b) => b.itemId === item.id) && (
        <p className="m">{tr("この日の予約はありません", "No bookings on this day")}</p>
      )}
      {error && <p className="error">{trError(error)}</p>}
    </Section>
  ));
}

// ---------- the day of every resource ----------

const percent = (minutes: number) => `${(minutes / 1440) * 100}%`;
const place = ([from, to]: [number, number], lane = 0): CSSProperties => ({
  left: percent(from),
  width: percent(to - from),
  top: 3 + lane * LANE_PX,
});

/** The day of one resource as a line: pressing or dragging on it chooses a time, which is booked in the panel. */
function DayLine({
  item,
  day,
  bookings,
  now,
  session,
  canBook,
  onOpen,
}: {
  item: Bookable;
  day: string;
  bookings: Booking[];
  now: string;
  session: Session | null;
  canBook: boolean;
  onOpen: (t: Target) => void;
}) {
  const [drag, setDrag] = useState<[number, number] | null>(null);
  const pop = pops.use();
  const { count, of } = lanes(bookings);
  const at = (e: PointerEvent) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    const minutes = ((e.clientX - left) / width) * 1440;
    return Math.max(0, Math.min(1440, Math.round(minutes / STEP) * STEP));
  };
  const chosen = drag
    ? slotOf(item, day, ...drag)
    : pop?.booking === null && pop.slot.itemId === item.id && dayOf(pop.slot.start) === day
      ? pop.slot
      : null;
  return (
    <div
      className="day"
      style={{ height: count * LANE_PX + 4 }}
      onPointerDown={(e) => {
        // a finger scrolls; the button in front books for it
        if (!canBook || e.button !== 0 || e.pointerType === "touch" || e.target !== e.currentTarget) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrag([at(e), at(e)]);
      }}
      onPointerMove={(e) => drag && setDrag([drag[0], at(e)])}
      onPointerCancel={() => setDrag(null)}
      onPointerUp={(e) => {
        if (!drag) return;
        setDrag(null);
        const slot = slotOf(item, day, drag[0], at(e));
        const { left, width, top, bottom } = e.currentTarget.getBoundingClientRect();
        const [from, to] = minutesOn(day, slot);
        openPop({
          anchor: { left: left + (from / 1440) * width, right: left + (to / 1440) * width, top, bottom },
          slot,
          booking: null,
        });
      }}
    >
      {bookings.map((b) => {
        const text = [spanText(b, day), b.fullname, b.title].filter(Boolean).join(" ");
        return (
          <button
            key={b.id}
            type="button"
            className={`slot el${b.userid === session?.userid ? " own" : ""}`}
            style={place(minutesOn(day, b), of.get(b.id))}
            title={text}
            onClick={(e) => openBooking(e, b, session, onOpen)}
            {...peekProps(b)}
          >
            {[b.fullname, b.title].filter(Boolean).join(" ")}
          </button>
        );
      })}
      {chosen && (
        <span className="slot new el num" style={{ ...place(minutesOn(day, chosen)), height: count * LANE_PX - 2 }}>
          {spanText(chosen, day)}
        </span>
      )}
      {day === dayOf(now) && (
        <i className="now" style={{ left: percent(minutesOn(day, { start: now, end: now })[0]) }} />
      )}
    </div>
  );
}

/** Every resource that can be booked, over one day. */
export function BookingView({
  bookables,
  session,
  lead,
  onOpen,
}: {
  bookables: Bookable[];
  session: Session | null;
  lead: ReactNode;
  onOpen: (t: Target) => void;
}) {
  const now = useNow(session);
  const today = now && dayOf(now);
  const canEdit = useAccess() !== "read";
  const canBook = useCanBook(session);
  /** `null`: today, also after midnight. */
  const [picked, setPicked] = useState<string | null>(null);
  const day = picked ?? today;
  const { got, error } = useBookings(day);
  const ref = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState(false);
  useEffect(() => {
    const fit = () => setLines(ref.current!.clientWidth >= LINE_WIDTH && !matchMedia("(hover: none)").matches);
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const seen = new ResizeObserver(fit);
    seen.observe(ref.current!);
    return () => seen.disconnect();
  }, []);
  const go = (to: string) => {
    closePop();
    setPicked(to === today ? null : to);
  };
  const rows = got && bookables.map((item) => ({ item, list: got.bookings.filter((b) => b.itemId === item.id) }));
  return (
    <>
      <div className="bar">
        {lead}
        <span className="id">
          <b>{tr("予約", "Bookings")}</b>
        </span>
        <span className="sp" />
        {day && today && (
          <>
            {day !== today && (
              <button type="button" className="tb" onClick={() => go(today)}>
                {tr("今日へ戻る", "Back to today")}
              </button>
            )}
            <IconButton icon="chevronLeft" label={tr("前の日", "Previous day")} onClick={() => go(nextDay(day, -1))} />
            <PopButton
              className="tb num"
              title={tr("日付を選ぶ", "Choose a day")}
              content={(close) => (
                <Calendar
                  value={day}
                  onPick={(d) => {
                    close();
                    go(d);
                  }}
                />
              )}
            >
              {shortDate(day)}
              {day === today && tr("・今日", " · Today")}
            </PopButton>
            <IconButton icon="chevronRight" label={tr("次の日", "Next day")} onClick={() => go(nextDay(day))} />
          </>
        )}
      </div>
      <div className="scroll bookings" ref={ref}>
        {error && <p className="error">{trError(error)}</p>}
        {!rows && !error && <p className="m">{tr("読み込んでいます", "Loading")}</p>}
        {rows && lines && (
          <div className="days">
            <span />
            <div className="hours num" aria-hidden="true">
              {HOURS.map((h) => (
                <span key={h} style={{ left: percent(h * 60) }}>
                  {h}:00
                </span>
              ))}
            </div>
            {rows.map(({ item, list }) => (
              <div key={item.id} className="res">
                <span className="who">
                  <button type="button" className="nm el" onClick={() => onOpen({ entityType: "items", id: item.id })}>
                    {item.title}
                  </button>
                  {canBook && <BookButton item={item} day={day!} now={now!} bare />}
                </span>
                <DayLine
                  item={item}
                  day={day!}
                  bookings={list}
                  now={now!}
                  session={session}
                  canBook={canBook}
                  onOpen={onOpen}
                />
              </div>
            ))}
          </div>
        )}
        {rows &&
          !lines &&
          rows.map(({ item, list }) => (
            <Section
              key={item.id}
              title={item.title}
              action={canBook && <BookButton item={item} day={day!} now={now!} />}
            >
              {list.map((b) => (
                <BookingLine key={b.id} booking={b} day={day!} session={session} onOpen={onOpen} />
              ))}
              {!list.length && <p className="m">{tr("この日の予約はありません", "No bookings on this day")}</p>}
            </Section>
          ))}
        {got && (
          <p className="m num asof">
            {asOf(`${dayOf(got.at) === today ? "" : `${shortDate(dayOf(got.at))} `}${got.at.slice(11, 16)}`)}
            {session?.online === false &&
              canEdit &&
              tr("・オフラインのあいだは予約できません", " · No booking while offline")}
          </p>
        )}
      </div>
    </>
  );
}
