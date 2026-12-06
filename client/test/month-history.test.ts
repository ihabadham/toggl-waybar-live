import type { NormalizedEntry } from "@toggl-waybar-live/shared";
import { describe, expect, it } from "vitest";
import { dailyAverage, MonthHistory, previousMonthWindows } from "../src/month-history.js";
import type { ApiResult, RichTogglEntry } from "../src/toggl-api.js";
import { TogglRequestScheduler } from "../src/toggl-request-scheduler.js";

function entry(id: string, start: string, seconds = 3_600): RichTogglEntry {
  return {
    id,
    start,
    stop: new Date(Date.parse(start) + seconds * 1000).toISOString(),
    durationSeconds: seconds,
    workspaceId: "1",
    userId: "2",
    projectId: null,
    projectName: null,
    description: "",
    billable: false,
    projectColor: null,
    tagIds: [],
    tags: [],
    taskId: null,
    taskName: null,
    updatedAt: null,
  };
}
function harness() {
  let now = new Date("2026-12-01T00:00:00Z");
  let allowed = true;
  let result: ApiResult<RichTogglEntry[]> = {
    ok: true,
    data: [],
    quota: { remaining: 50, resetsInSeconds: 600 },
  };
  const requests: string[] = [];
  const history = new MonthHistory({
    timezone: "Africa/Cairo",
    now: () => now,
    scheduler: new TogglRequestScheduler({ minimumStartIntervalMilliseconds: 0 }),
    allowsRequest: () => allowed,
    recordQuota: () => {},
    publish: () => {},
    fetchMonth: async (window) => {
      requests.push(window.monthKey);
      return result;
    },
  });
  return {
    history,
    requests,
    setNow: (value: string) => {
      now = new Date(value);
    },
    block: () => {
      allowed = false;
    },
    setResult: (value: typeof result) => {
      result = value;
    },
  };
}

describe("historical months", () => {
  it("uses the two completed local calendar months across year and DST boundaries", () => {
    expect(previousMonthWindows(new Date("2026-12-01T00:00:00Z"), "Africa/Cairo")).toEqual([
      { monthKey: "2026-11", start: "2026-10-31T22:00:00.000Z", end: "2026-11-30T22:00:00.000Z" },
      { monthKey: "2026-10", start: "2026-09-30T21:00:00.000Z", end: "2026-10-31T22:00:00.000Z" },
    ]);
    expect(
      previousMonthWindows(new Date("2027-01-01T00:00:00Z"), "Africa/Cairo").map((w) => w.monthKey),
    ).toEqual(["2026-12", "2026-11"]);
  });
  it("distinguishes unavailable from a successful empty month and caches concurrent refreshes", async () => {
    const h = harness();
    expect(h.history.snapshot()[0]?.availability).toBe("unavailable");
    await Promise.all([h.history.refresh(), h.history.refresh()]);
    expect(h.requests).toEqual(["2026-11", "2026-10"]);
    expect(h.history.snapshot()[0]).toMatchObject({
      availability: "ready",
      completedSeconds: 0,
      trackedDays: 0,
      averageDailySeconds: 0,
    });
    await h.history.refresh();
    expect(h.requests).toHaveLength(2);
    h.setNow("2026-12-01T01:00:00Z");
    await h.history.refresh();
    expect(h.requests).toHaveLength(4);
  });
  it("withholds a capped month's lower bound after a relay edit until the next read", async () => {
    const h = harness();
    const rows = Array.from({ length: 1_000 }, (_, index) =>
      entry(`cap-${index}`, "2026-11-02T10:00:00Z", 60),
    );
    h.setResult({ ok: true, data: rows, quota: { remaining: 50, resetsInSeconds: 600 } });
    await h.history.refresh();
    expect(h.history.snapshot()[0]).toMatchObject({ partial: true, completedSeconds: 60_000 });

    h.history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "updated", entry: entry("cap-1", "2026-11-02T10:00:00Z", 36_000) },
    });
    expect(h.history.snapshot()[0]).toMatchObject({
      availability: "unavailable",
      partial: true,
    });

    h.setNow("2026-12-01T01:01:00Z");
    h.setResult({
      ok: false,
      error: "request_failed",
      mayHaveSucceeded: false,
      permanent: false,
      quota: { remaining: 50, resetsInSeconds: 600 },
      status: 500,
    });
    await h.history.refresh();
    expect(h.history.snapshot()[0]).toMatchObject({ availability: "unavailable" });
  });

  it("keeps a month stale when its running timer ends during a read", async () => {
    let resolve!: (value: ApiResult<RichTogglEntry[]>) => void;
    let started!: () => void;
    const start = new Promise<void>((r) => {
      started = r;
    });
    const result = new Promise<ApiResult<RichTogglEntry[]>>((r) => {
      resolve = r;
    });
    const history = new MonthHistory({
      timezone: "Africa/Cairo",
      now: () => new Date("2026-12-01T00:00:00Z"),
      scheduler: new TogglRequestScheduler({ minimumStartIntervalMilliseconds: 0 }),
      allowsRequest: () => true,
      recordQuota: () => {},
      publish: () => {},
      fetchMonth: async () => {
        started();
        return result;
      },
    });
    const pending = history.refresh();
    await start;
    history.markEntryChanged("7");
    resolve({
      ok: true,
      data: [{ ...entry("7", "2026-11-30T20:00:00Z"), stop: null, durationSeconds: null }],
      quota: { remaining: 50, resetsInSeconds: 600 },
    });
    await pending;
    expect(history.snapshot()[0]?.availability).toBe("stale");
  });

  it("keeps a read ready when it already holds the ended timer's final duration", async () => {
    let resolve!: (value: ApiResult<RichTogglEntry[]>) => void;
    let started!: () => void;
    const start = new Promise<void>((r) => {
      started = r;
    });
    const result = new Promise<ApiResult<RichTogglEntry[]>>((r) => {
      resolve = r;
    });
    const history = new MonthHistory({
      timezone: "Africa/Cairo",
      now: () => new Date("2026-12-01T00:00:00Z"),
      scheduler: new TogglRequestScheduler({ minimumStartIntervalMilliseconds: 0 }),
      allowsRequest: () => true,
      recordQuota: () => {},
      publish: () => {},
      fetchMonth: async () => {
        started();
        return result;
      },
    });
    const pending = history.refresh();
    await start;
    history.markEntryChanged("8");
    resolve({
      ok: true,
      data: [entry("8", "2026-11-30T20:00:00Z", 3_600)],
      quota: { remaining: 50, resetsInSeconds: 600 },
    });
    await pending;
    expect(history.snapshot()[0]).toMatchObject({ availability: "ready", completedSeconds: 3_600 });

    history.markEntryChanged("8");
    expect(history.snapshot()[0]).toMatchObject({ availability: "ready" });
  });

  it("ignores a relay echo of a row a capped month already holds", async () => {
    const h = harness();
    const rows = Array.from({ length: 1_000 }, (_, index) =>
      entry(`echo-${index}`, "2026-11-02T10:00:00Z", 60),
    );
    h.setResult({ ok: true, data: rows, quota: { remaining: 50, resetsInSeconds: 600 } });
    await h.history.refresh();
    h.history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "updated", entry: entry("echo-1", "2026-11-02T10:00:00Z", 60) },
    });
    expect(h.history.snapshot()[0]).toMatchObject({ availability: "ready", partial: true });
    const echoed = entry("echo-2", "2026-11-02T10:00:00Z", 60);
    h.history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: {
        action: "updated",
        entry: {
          ...echoed,
          start: "2026-11-02T10:00:00.000Z",
          stop: new Date(Date.parse(echoed.stop ?? "")).toISOString(),
        },
      },
    });
    expect(h.history.snapshot()[0]).toMatchObject({ availability: "ready", partial: true });
  });

  it("keeps fetched project details when an update lacks them", async () => {
    const h = harness();
    const rich = { ...entry("9", "2026-11-30T20:00:00Z", 3_600), projectColor: "#e36a00" };
    h.setResult({ ok: true, data: [rich], quota: { remaining: 50, resetsInSeconds: 600 } });
    await h.history.refresh();
    h.history.applyConfirmedEntry({
      ...entry("9", "2026-11-30T20:00:00Z", 7_200),
      projectName: null,
    } as never);
    const cached = h.history.entries().find((row) => row.id === "9");
    expect(cached).toMatchObject({ projectName: rich.projectName, projectColor: "#e36a00" });
  });

  it("keeps history to two reads an hour across a month rollover", async () => {
    const h = harness();
    h.setNow("2026-11-30T21:30:00Z");
    await h.history.refresh();
    expect(h.requests).toEqual(["2026-10", "2026-09"]);

    h.setNow("2026-11-30T22:20:00Z");
    await h.history.refresh();
    expect(h.requests).toHaveLength(2);

    h.setNow("2026-11-30T22:31:00Z");
    await h.history.refresh();
    expect(h.requests.slice(2)).toEqual(["2026-11", "2026-10"]);
  });

  it("preserves cached totals on failure and respects the quota gate", async () => {
    const h = harness();
    h.setResult({
      ok: true,
      data: [entry("1", "2026-11-02T10:00:00Z", 7_200)],
      quota: { remaining: 50, resetsInSeconds: 600 },
    });
    await h.history.refresh();
    h.setNow("2026-12-01T01:00:00Z");
    h.setResult({
      ok: false,
      error: "request_failed",
      mayHaveSucceeded: false,
      permanent: false,
      quota: { remaining: 50, resetsInSeconds: 600 },
      status: 500,
    });
    await h.history.refresh();
    expect(h.history.snapshot()[0]).toMatchObject({
      availability: "stale",
      completedSeconds: 7_200,
    });
    h.block();
    h.setNow("2026-12-01T02:00:00Z");
    await h.history.refresh();
    expect(h.requests).toHaveLength(4);
  });
  it("does not show a complete average for a capped response", async () => {
    const h = harness();
    h.setResult({
      ok: true,
      data: Array.from({ length: 1000 }, (_, i) => entry(String(i), "2026-11-02T10:00:00Z")),
      quota: { remaining: 50, resetsInSeconds: 600 },
    });
    await h.history.refresh();
    expect(h.history.snapshot()[0]).toMatchObject({ partial: true, averageDailySeconds: null });
  });
  it("updates edits, removes moved/deleted entries, and never labels old totals as a new month", async () => {
    const h = harness();
    h.setResult({
      ok: true,
      data: [entry("1", "2026-11-02T10:00:00Z")],
      quota: { remaining: 50, resetsInSeconds: 600 },
    });
    await h.history.refresh();
    h.history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "updated", entry: entry("1", "2026-10-02T10:00:00Z", 7_200) },
    });
    expect(h.history.snapshot().map((m) => m.completedSeconds)).toEqual([0, 7_200]);
    h.history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "deleted", entry: { id: "1", workspaceId: "1", userId: "2" } },
    });
    expect(h.history.snapshot().map((m) => m.completedSeconds)).toEqual([0, 0]);
    h.setNow("2027-01-01T00:00:00Z");
    expect(h.history.snapshot()[0]).toMatchObject({
      key: "2026-12",
      availability: "unavailable",
      completedSeconds: 0,
    });
  });
  it("applies a confirmed stop to the month that holds the entry and keeps it ready", async () => {
    const h = harness();
    const running = { ...entry("7", "2026-11-30T20:00:00Z"), stop: null, durationSeconds: null };
    h.setResult({ ok: true, data: [running], quota: { remaining: 50, resetsInSeconds: 600 } });
    await h.history.refresh();
    expect(h.history.snapshot()[0]).toMatchObject({ availability: "ready", completedSeconds: 0 });

    h.history.applyConfirmedEntry(entry("7", "2026-11-30T20:00:00Z", 7_200));
    expect(h.history.snapshot()[0]).toMatchObject({
      availability: "ready",
      completedSeconds: 7_200,
      trackedDays: 1,
    });
  });

  it("keeps a month ready when a delete names an entry it never held", async () => {
    const h = harness();
    h.setResult({
      ok: true,
      data: [entry("1", "2026-11-02T10:00:00Z")],
      quota: { remaining: 50, resetsInSeconds: 600 },
    });
    await h.history.refresh();
    h.history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "deleted", entry: { id: "99", workspaceId: "1", userId: "2" } },
    });
    expect(h.history.snapshot().map((m) => [m.availability, m.completedSeconds])).toEqual([
      ["ready", 3_600],
      ["ready", 0],
    ]);
    h.history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "deleted", entry: { id: "1", workspaceId: "1", userId: "2" } },
    });
    expect(h.history.snapshot().map((m) => [m.availability, m.completedSeconds])).toEqual([
      ["stale", 0],
      ["ready", 0],
    ]);
  });

  it("does not replace a completed history entry with a late running update", async () => {
    const h = harness();
    h.setResult({
      ok: true,
      data: [entry("1", "2026-11-02T10:00:00Z", 7_200)],
      quota: { remaining: 50, resetsInSeconds: 600 },
    });
    await h.history.refresh();
    h.history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: {
        action: "updated",
        entry: { ...entry("1", "2026-11-02T10:00:00Z"), stop: null, durationSeconds: null },
      },
    });
    expect(h.history.snapshot()[0]).toMatchObject({
      completedSeconds: 7_200,
      trackedDays: 1,
      averageDailySeconds: 7_200,
    });
  });

  it("replays an in-flight edit onto the fetched baseline and keeps the hourly read schedule", async () => {
    let resolve!: (value: ApiResult<RichTogglEntry[]>) => void;
    let started!: () => void;
    let fetches = 0;
    const start = new Promise<void>((r) => {
      started = r;
    });
    const result = new Promise<ApiResult<RichTogglEntry[]>>((r) => {
      resolve = r;
    });
    const history = new MonthHistory({
      timezone: "Africa/Cairo",
      now: () => new Date("2026-12-01T00:00:00Z"),
      scheduler: new TogglRequestScheduler({ minimumStartIntervalMilliseconds: 0 }),
      allowsRequest: () => true,
      recordQuota: () => {},
      publish: () => {},
      fetchMonth: async () => {
        fetches += 1;
        started();
        return result;
      },
    });
    const pending = history.refresh();
    await start;
    history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "updated", entry: entry("1", "2026-11-02T10:00:00Z", 7_200) },
    });
    history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "updated", entry: entry("today", "2026-12-01T00:00:00Z") },
    });
    history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "deleted", entry: { id: "2", workspaceId: "1", userId: "2" } },
    });
    history.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "updated", entry: entry("3", "2026-12-01T00:00:00Z") },
    });
    resolve({
      ok: true,
      data: [
        entry("1", "2026-11-02T10:00:00Z"),
        entry("2", "2026-11-03T10:00:00Z"),
        entry("3", "2026-11-04T10:00:00Z"),
      ],
      quota: { remaining: 50, resetsInSeconds: 600 },
    });
    await pending;
    expect(history.snapshot()[0]?.availability).toBe("stale");
    expect(history.snapshot()[0]?.completedSeconds).toBe(7_200);

    await history.refresh();
    expect(fetches).toBe(2);
    expect(history.snapshot()[0]?.availability).toBe("stale");
  });
});

describe("daily average", () => {
  it("counts local dates with completed tracked time, including weekends, only once", () => {
    const entries: NormalizedEntry[] = [
      entry("1", "2026-11-07T20:00:00Z", 7_200),
      entry("2", "2026-11-07T21:00:00Z", 3_600),
      entry("3", "2026-11-07T22:30:00Z", 3_600),
      { ...entry("4", "2026-11-09T10:00:00Z"), stop: null, durationSeconds: null },
    ];
    expect(dailyAverage([entry("zero", "2026-11-01T10:00:00Z", 0)], "Africa/Cairo")).toEqual({
      trackedDays: 0,
      averageDailySeconds: 0,
    });
    expect(
      dailyAverage(
        [entry("a", "2026-11-02T08:00:00Z", 7_200), entry("zero", "2026-11-03T08:00:00Z", 0)],
        "Africa/Cairo",
      ),
    ).toEqual({ trackedDays: 1, averageDailySeconds: 7_200 });
    expect(dailyAverage(entries, "Africa/Cairo")).toEqual({
      trackedDays: 2,
      averageDailySeconds: 7_200,
    });
    expect(dailyAverage([], "Africa/Cairo")).toEqual({ trackedDays: 0, averageDailySeconds: 0 });
  });
});
