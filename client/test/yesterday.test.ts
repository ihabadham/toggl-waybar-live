import type { NormalizedEntry } from "@toggl-waybar-live/shared";
import { describe, expect, it } from "vitest";

import { controlYesterdayProjectionSchema } from "../src/control-protocol.js";
import { dayWindowAt, instantBelongsToDay } from "../src/day-window.js";
import { projectDetailsFrom } from "../src/project-details.js";
import {
  unavailableYesterdaySource,
  type YesterdaySource,
  yesterdayProjection,
  yesterdayWindowAt,
} from "../src/yesterday.js";

function entry(
  overrides: Partial<NormalizedEntry> & { projectColor?: string | null; taskName?: string | null },
): NormalizedEntry {
  return {
    id: "1",
    workspaceId: "2",
    userId: "3",
    projectId: "4",
    projectName: "Internal",
    description: "Review",
    start: "2026-08-26T08:00:00Z",
    stop: "2026-08-26T09:00:00Z",
    durationSeconds: 3_600,
    ...overrides,
  } as NormalizedEntry;
}

function source(entries: NormalizedEntry[], overrides: Partial<YesterdaySource> = {}) {
  return {
    availability: "ready" as const,
    partial: false,
    synchronizedAt: "2026-08-27T09:00:00Z",
    entries,
    ...overrides,
  };
}

const window = yesterdayWindowAt("2026-08-27T12:00:00Z", "Africa/Cairo");

describe("yesterday window", () => {
  it("covers the previous local calendar day", () => {
    expect(window).toEqual({
      dayKey: "2026-08-26",
      start: "2026-08-25T21:00:00.000Z",
      end: "2026-08-26T21:00:00.000Z",
    });
  });

  it("keeps the local day's real length across a DST change", () => {
    expect(yesterdayWindowAt("2026-10-26T10:00:00Z", "Europe/Athens")).toEqual({
      dayKey: "2026-10-25",
      start: "2026-10-24T21:00:00.000Z",
      end: "2026-10-25T22:00:00.000Z",
    });
  });
});

describe("yesterday window across a skipped midnight", () => {
  it("ends where today starts when DST skips local midnight", () => {
    expect(yesterdayWindowAt("2026-04-25T08:00:00Z", "Africa/Cairo")).toEqual({
      dayKey: "2026-04-24",
      start: "2026-04-23T22:00:00.000Z",
      end: "2026-04-24T21:00:00.000Z",
    });
  });
});

describe("yesterday window across a repeated midnight", () => {
  it("keeps the previous calendar day when local midnight repeats", () => {
    expect(yesterdayWindowAt("2026-10-25T12:00:00Z", "Atlantic/Azores")).toMatchObject({
      dayKey: "2026-10-24",
      end: "2026-10-25T00:00:00.000Z",
    });
  });
});

describe("today and yesterday across a repeated midnight", () => {
  it("leaves no gap between yesterday's end and today's start", () => {
    const instant = "2026-10-25T12:00:00Z";
    const today = dayWindowAt(instant, "Atlantic/Azores");
    const yesterday = yesterdayWindowAt(instant, "Atlantic/Azores");
    expect(today.dayKey).toBe("2026-10-25");
    expect(today.start).toBe(yesterday.end);
    expect(instantBelongsToDay("2026-10-25T00:30:00Z", today)).toBe(true);
  });

  it("starts the next day where today ends across a skipped midnight", () => {
    const today = dayWindowAt("2026-04-23T12:00:00Z", "Africa/Cairo");
    const tomorrow = dayWindowAt("2026-04-24T12:00:00Z", "Africa/Cairo");
    expect(today.end).toBe(tomorrow.start);
  });
});

describe("yesterday projection", () => {
  it("totals completed entries that started yesterday, newest first", () => {
    const projection = yesterdayProjection(
      window,
      source([
        entry({
          id: "10",
          start: "2026-08-25T21:30:00Z",
          stop: "2026-08-25T22:00:00Z",
          durationSeconds: 1_800,
        }),
        entry({
          id: "11",
          start: "2026-08-26T10:00:00Z",
          stop: "2026-08-26T11:00:00Z",
          durationSeconds: 3_600,
        }),
        entry({
          id: "12",
          start: "2026-08-25T20:30:00Z",
          stop: "2026-08-25T21:30:00Z",
          durationSeconds: 3_600,
        }),
        entry({
          id: "13",
          start: "2026-08-26T21:00:00Z",
          stop: "2026-08-26T22:00:00Z",
          durationSeconds: 3_600,
        }),
        entry({ id: "14", start: "2026-08-26T12:00:00Z", stop: null, durationSeconds: null }),
      ]),
      null,
    );

    expect(controlYesterdayProjectionSchema.parse(projection)).toEqual(projection);
    expect(projection).toMatchObject({
      availability: "stale",
      key: "2026-08-26",
      completedSeconds: 5_400,
      currentContributes: false,
      entryCount: 2,
      entriesOmitted: 0,
      synchronizedAt: "2026-08-27T09:00:00Z",
    });
    expect(projection.entries.map((row) => row.id)).toEqual(["11", "10"]);
  });

  it("keeps fetched colors and task names and borrows a project's color for relay updates", () => {
    const entries = [
      entry({ id: "20", projectColor: "#c9806b", taskName: "Controls" }),
      entry({
        id: "21",
        start: "2026-08-26T10:00:00Z",
        stop: "2026-08-26T10:30:00Z",
        durationSeconds: 1_800,
      }),
      entry({
        id: "22",
        projectId: "99",
        start: "2026-08-26T11:00:00Z",
        stop: "2026-08-26T11:30:00Z",
        durationSeconds: 1_800,
      }),
    ];
    const today = [
      entry({ id: "30", projectId: "99", projectColor: "#4dc3ff", start: "2026-08-27T08:00:00Z" }),
    ];
    const projection = yesterdayProjection(
      window,
      source(entries),
      null,
      projectDetailsFrom([entries, today]),
    );

    expect(projection.entries).toEqual([
      expect.objectContaining({ id: "22", projectColor: "#4dc3ff", taskName: null }),
      expect.objectContaining({ id: "21", projectColor: "#c9806b", taskName: null }),
      expect.objectContaining({ id: "20", projectColor: "#c9806b", taskName: "Controls" }),
    ]);
  });

  it("does not borrow an implausibly long project name", () => {
    const details = projectDetailsFrom([
      [entry({ id: "90", projectId: "77", projectName: "P".repeat(256) })],
      [entry({ id: "91", projectId: "78", projectName: "P".repeat(255) })],
    ]);
    expect(details.name("77", null)).toBeNull();
    expect(details.name("78", null)).toHaveLength(255);
  });

  it("includes a timer still running from yesterday without adding it to the completed total", () => {
    const projection = yesterdayProjection(window, source([entry({ id: "40" })]), {
      id: "41",
      description: "Late work",
      projectId: null,
      projectName: null,
      projectColor: null,
      taskName: null,
      start: "2026-08-26T20:00:00Z",
    });

    expect(projection).toMatchObject({
      completedSeconds: 3_600,
      currentContributes: true,
      entryCount: 2,
    });
    expect(projection.entries[0]).toMatchObject({ id: "41", stop: null, durationSeconds: null });
  });

  it("fills a running timer's missing project name and color from its project's entries", () => {
    const projection = yesterdayProjection(
      window,
      source([entry({ id: "50", projectColor: "#e36a00", projectName: "Weekly" })]),
      {
        id: "51",
        description: "Late work",
        projectId: "4",
        projectName: null,
        projectColor: null,
        taskName: null,
        start: "2026-08-26T20:00:00Z",
      },
    );
    expect(projection.entries[0]).toMatchObject({
      id: "51",
      projectName: "Weekly",
      projectColor: "#e36a00",
    });
  });

  it("counts a running timer once when the cache also holds a completed copy", () => {
    const projection = yesterdayProjection(
      window,
      source([
        entry({
          id: "60",
          start: "2026-08-26T20:00:00Z",
          stop: "2026-08-26T20:30:00Z",
          durationSeconds: 1_800,
        }),
      ]),
      {
        id: "60",
        description: "Late work",
        projectId: "4",
        projectName: "Internal",
        projectColor: null,
        taskName: null,
        start: "2026-08-26T20:00:00Z",
      },
    );
    expect(projection).toMatchObject({
      completedSeconds: 0,
      currentContributes: true,
      entryCount: 1,
    });
    expect(projection.entries[0]).toMatchObject({ id: "60", stop: null });
  });

  it("shows a timer running since yesterday before yesterday's entries synchronize", () => {
    const projection = yesterdayProjection(window, unavailableYesterdaySource, {
      id: "70",
      description: "Late work",
      projectId: null,
      projectName: null,
      projectColor: null,
      taskName: null,
      start: "2026-08-26T20:00:00Z",
    });
    expect(projection).toMatchObject({
      availability: "unavailable",
      currentContributes: true,
      entryCount: 1,
      entries: [{ id: "70", stop: null }],
    });
  });

  it("keeps the running row when later completed entries fill the 30 slots", () => {
    const later = Array.from({ length: 31 }, (_, index) =>
      entry({
        id: String(300 + index),
        start: new Date(Date.parse("2026-08-26T20:10:00Z") + index * 60_000).toISOString(),
        stop: new Date(Date.parse("2026-08-26T20:10:30Z") + index * 60_000).toISOString(),
        durationSeconds: 30,
      }),
    );
    const projection = yesterdayProjection(window, source(later), {
      id: "running",
      description: "Late work",
      projectId: null,
      projectName: null,
      projectColor: null,
      taskName: null,
      start: "2026-08-26T20:00:00Z",
    });
    expect(projection.entries).toHaveLength(30);
    expect(projection.entries.some((row) => row.id === "running")).toBe(true);
    expect(projection).toMatchObject({ entryCount: 32, entriesOmitted: 2 });
  });

  it("marks the day synchronized only when the source was read after it ended", () => {
    expect(
      yesterdayProjection(window, source([], { synchronizedAt: "2026-08-26T20:45:00Z" }), null),
    ).toMatchObject({ daySynchronized: false, availability: "stale" });
    expect(
      yesterdayProjection(window, source([], { synchronizedAt: "2026-08-26T21:00:00Z" }), null)
        .daySynchronized,
    ).toBe(true);
  });

  it("marks the day unsynchronized while a cached running row ended elsewhere", () => {
    const projection = yesterdayProjection(
      window,
      source([
        entry({ id: "80", start: "2026-08-26T10:00:00Z", stop: null, durationSeconds: null }),
      ]),
      null,
    );
    expect(projection).toMatchObject({
      availability: "stale",
      daySynchronized: false,
      entryCount: 0,
    });
  });

  it("ignores a timer that started today", () => {
    const projection = yesterdayProjection(window, source([]), {
      id: "42",
      description: "Now",
      projectId: null,
      projectName: null,
      projectColor: null,
      taskName: null,
      start: "2026-08-27T06:00:00Z",
    });
    expect(projection).toMatchObject({ currentContributes: false, entryCount: 0, entries: [] });
  });

  it("bounds the listed entries and counts the rest", () => {
    const entries = Array.from({ length: 35 }, (_, index) =>
      entry({
        id: String(100 + index),
        start: new Date(Date.parse("2026-08-26T00:00:00Z") + index * 60_000).toISOString(),
        stop: new Date(Date.parse("2026-08-26T00:00:30Z") + index * 60_000).toISOString(),
        durationSeconds: 30,
      }),
    );
    const projection = yesterdayProjection(window, source(entries), null);

    expect(controlYesterdayProjectionSchema.parse(projection)).toEqual(projection);
    expect(projection).toMatchObject({
      entryCount: 35,
      entriesOmitted: 5,
      completedSeconds: 1_050,
    });
    expect(projection.entries).toHaveLength(30);
    expect(projection.entries[0]?.id).toBe("134");
  });

  it("passes stale and partial sources through and reports unavailable data as empty", () => {
    expect(
      yesterdayProjection(
        window,
        source([entry({})], { availability: "stale", partial: true }),
        null,
      ),
    ).toMatchObject({ availability: "stale", partial: true, completedSeconds: 3_600 });
    expect(yesterdayProjection(window, unavailableYesterdaySource, null)).toEqual({
      availability: "unavailable",
      partial: false,
      key: "2026-08-26",
      completedSeconds: 0,
      currentContributes: false,
      entryCount: 0,
      entries: [],
      entriesOmitted: 0,
      synchronizedAt: null,
    });
  });
});
