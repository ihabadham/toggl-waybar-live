import { DateTime } from "luxon";

export interface MonthWindow {
  end: string;
  monthKey: string;
  start: string;
}

// A repeated local midnight resolves to its later instant, which would leave a
// gap after the previous period's end. Step back to the first instant of the
// local day so adjacent periods share one boundary.
export function firstInstantOfDay(value: DateTime): DateTime {
  const start = value.startOf("day");
  const earlier = start.minus({ hours: 1 });
  return earlier.toISODate() === start.toISODate() ? earlier : start;
}

export function monthWindowAt(instant: string | Date, timezone: string): MonthWindow {
  const local =
    instant instanceof Date
      ? DateTime.fromJSDate(instant, { zone: timezone })
      : DateTime.fromISO(instant, { setZone: true }).setZone(timezone);
  if (!local.isValid) {
    throw new Error("Cannot derive local month from the supplied instant and timezone");
  }

  const start = firstInstantOfDay(local.startOf("month"));
  // When DST skips local midnight, a month starts at 01:00; adding a month to
  // that start would run an hour into the next month, so end at its start.
  const end = firstInstantOfDay(start.plus({ months: 1 }).startOf("month"));
  const monthKey = start.toFormat("yyyy-MM");
  const startUtc = start.toUTC().toISO();
  const endUtc = end.toUTC().toISO();
  if (startUtc === null || endUtc === null) {
    throw new Error("Cannot serialize local month boundaries");
  }

  return { monthKey, start: startUtc, end: endUtc };
}

export function instantBelongsToMonth(instant: string, window: MonthWindow): boolean {
  const timestamp = Date.parse(instant);
  return timestamp >= Date.parse(window.start) && timestamp < Date.parse(window.end);
}
