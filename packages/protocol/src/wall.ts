export const wallMs = (wall: string) => Date.parse(`${wall.replace(" ", "T")}Z`);
export const wallAt = (ms: number) => new Date(ms).toLocaleString("sv-SE", { timeZone: "UTC" });
export const addMinutes = (wall: string, n: number) => wallAt(wallMs(wall) + n * 60_000);
export const minutesBetween = (from: string, to: string) => (wallMs(to) - wallMs(from)) / 60_000;
/** Midnight at the start of `day` (`YYYY-MM-DD`), `n` days later. */
export const midnight = (day: string, n = 0) => addMinutes(`${day} 00:00:00`, n * 1440);

/** What the clock of this computer shows. */
export const wallHere = (d = new Date()) => d.toLocaleString("sv-SE");
/** What the clock of the host shows, seen from a device in any time zone. */
export const wallOn = (host: { utcOffset: number }, ms = Date.now()) => wallAt(ms + host.utcOffset * 60_000);

/** `wall` as a time that exists, to the minute: eLabFTW stores a booking from midnight as `00:00:01`. */
export function wallMinute(wall: unknown): string {
  if (typeof wall !== "string" || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(wall))
    throw new Error("a time must be YYYY-MM-DD HH:mm:ss, without an offset");
  const ms = wallMs(wall);
  if (Number.isNaN(ms) || wallAt(ms) !== wall) throw new Error("a time must be YYYY-MM-DD HH:mm:ss, without an offset");
  return `${wall.slice(0, 16)}:00`;
}
