import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";

import { firstInstantOfDay, instantBelongsToMonth, monthWindowAt } from "../src/month-window.js";

describe("local month windows", () => {
  it("uses local Cairo boundaries across the spring DST transition", () => {
    expect(monthWindowAt("2026-04-15T12:00:00Z", "Africa/Cairo")).toEqual({
      monthKey: "2026-04",
      start: "2026-03-31T22:00:00.000Z",
      end: "2026-04-30T21:00:00.000Z",
    });
  });

  it("uses local Cairo boundaries across the autumn DST transition", () => {
    expect(monthWindowAt("2026-10-15T12:00:00Z", "Africa/Cairo")).toEqual({
      monthKey: "2026-10",
      start: "2026-09-30T21:00:00.000Z",
      end: "2026-10-31T22:00:00.000Z",
    });
  });

  it("ends a month at the next month's start when DST skipped its local midnight", () => {
    const october = monthWindowAt("2023-10-15T12:00:00Z", "America/Asuncion");
    const november = monthWindowAt("2023-11-15T12:00:00Z", "America/Asuncion");
    expect(october).toEqual({
      monthKey: "2023-10",
      start: "2023-10-01T04:00:00.000Z",
      end: "2023-11-01T03:00:00.000Z",
    });
    expect(october.end).toBe(november.start);
  });

  it("shares one boundary when local midnight repeats at a month start", () => {
    const october = monthWindowAt("2020-10-15T12:00:00Z", "America/Havana");
    const november = monthWindowAt("2020-11-15T12:00:00Z", "America/Havana");
    expect(october.end).toBe("2020-11-01T04:00:00.000Z");
    expect(november.start).toBe(october.end);
    expect(instantBelongsToMonth("2020-11-01T04:30:00Z", november)).toBe(true);
  });

  it("starts a day at its first midnight when a rollback crosses the date", () => {
    const day = firstInstantOfDay(
      DateTime.fromISO("2010-03-05T12:00:00Z").setZone("Antarctica/Casey"),
    );
    expect(day.toUTC().toISO()).toBe("2010-03-04T13:00:00.000Z");
  });

  it("uses start-inclusive and end-exclusive membership", () => {
    const window = monthWindowAt("2026-08-15T12:00:00Z", "Africa/Cairo");

    expect(instantBelongsToMonth(window.start, window)).toBe(true);
    expect(instantBelongsToMonth("2026-08-31T20:59:59.999Z", window)).toBe(true);
    expect(instantBelongsToMonth(window.end, window)).toBe(false);
  });
});
