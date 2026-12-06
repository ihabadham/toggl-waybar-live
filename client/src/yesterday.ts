import type { NormalizedEntry } from "@toggl-waybar-live/shared";
import { DateTime } from "luxon";

import {
  type ControlTodayEntry,
  type ControlYesterdayProjection,
  maximumYesterdayEntries,
} from "./control-protocol.js";
import { compareEntryIds } from "./control-snapshot.js";
import { type DayWindow, instantBelongsToDay } from "./day-window.js";
import { firstInstantOfDay } from "./month-window.js";
import type { ProjectColor } from "./project-color.js";
import { fetchedDetails, type ProjectDetails, projectDetailsFrom } from "./project-details.js";

export interface YesterdaySource {
  availability: ControlYesterdayProjection["availability"];
  partial: boolean;
  synchronizedAt: string | null;
  entries: readonly NormalizedEntry[];
}

export interface YesterdayRunningEntry {
  id: string;
  description: string;
  projectId: string | null;
  projectName: string | null;
  projectColor: ProjectColor | null;
  taskName: string | null;
  start: string;
}

// A timer that ended without a confirmed stop entry: its final row is
// unknown until a cache read that started after it ended.
export interface EndedWithoutStop {
  id: string;
  start: string;
  endedAt: string;
}

export const unavailableYesterdaySource: YesterdaySource = {
  availability: "unavailable",
  partial: false,
  synchronizedAt: null,
  entries: [],
};

// Yesterday ends where today starts. Deriving the end from yesterday's start
// would overlap today when a DST jump skips local midnight.
export function yesterdayWindowAt(instant: string | Date, timezone: string): DayWindow {
  const local =
    instant instanceof Date
      ? DateTime.fromJSDate(instant, { zone: timezone })
      : DateTime.fromISO(instant, { setZone: true }).setZone(timezone);
  if (!local.isValid) {
    throw new Error("Cannot derive yesterday from the supplied instant and timezone");
  }
  // Both boundaries are the first instant of their local day, so a repeated
  // midnight cannot shift yesterday into today.
  const start = firstInstantOfDay(local.minus({ days: 1 }));
  const end = firstInstantOfDay(local);
  const dayKey = start.toISODate();
  const startUtc = start.toUTC().toISO();
  const endUtc = end.toUTC().toISO();
  if (dayKey === null || startUtc === null || endUtc === null) {
    throw new Error("Cannot serialize yesterday's boundaries");
  }
  return { dayKey, start: startUtc, end: endUtc };
}

function completedDuration(entry: NormalizedEntry): number {
  return (
    entry.durationSeconds ??
    (entry.stop === null
      ? 0
      : Math.max(0, (Date.parse(entry.stop) - Date.parse(entry.start)) / 1_000))
  );
}

export function yesterdayProjection(
  window: DayWindow,
  source: YesterdaySource,
  current: YesterdayRunningEntry | null,
  projects: ProjectDetails = projectDetailsFrom([source.entries]),
  ended: readonly EndedWithoutStop[] = [],
): ControlYesterdayProjection {
  // A timer confirmed running since yesterday is shown even before yesterday's
  // completed entries have synchronized.
  const currentContributes = current !== null && instantBelongsToDay(current.start, window);
  const runningRow = (running: YesterdayRunningEntry): ControlTodayEntry => ({
    id: running.id,
    description: running.description,
    projectId: running.projectId,
    projectName: projects.name(running.projectId, running.projectName),
    projectColor: projects.color(running.projectId, running.projectColor),
    taskName: running.taskName,
    start: running.start,
    stop: null,
    durationSeconds: null,
  });
  if (source.availability === "unavailable") {
    const entries = current !== null && currentContributes ? [runningRow(current)] : [];
    return {
      availability: "unavailable",
      partial: false,
      key: window.dayKey,
      completedSeconds: 0,
      currentContributes,
      entryCount: entries.length,
      entries,
      entriesOmitted: 0,
      synchronizedAt: null,
    };
  }

  // The running timer is authoritative: a completed copy of it can reach the
  // cache when a refresh races an external stop, and must not count twice.
  const days = source.entries.filter(
    (entry) =>
      entry.stop !== null && entry.id !== current?.id && instantBelongsToDay(entry.start, window),
  );

  let completedSeconds = 0;
  const rows = new Map<string, ControlTodayEntry>();
  for (const entry of days) {
    completedSeconds += completedDuration(entry);
    // Completed rows show only the details they carry, as Today's rows do;
    // only the running timer borrows from other entries of its project.
    const details = fetchedDetails(entry);
    rows.set(entry.id, {
      id: entry.id,
      description: entry.description,
      projectId: entry.projectId,
      projectName: entry.projectName,
      projectColor: details.projectColor,
      taskName: details.taskName,
      start: entry.start,
      stop: entry.stop,
      durationSeconds: entry.durationSeconds,
    });
  }

  // A timer started yesterday and still running belongs to yesterday, as in
  // Toggl's reports; its live duration is added by the drawer.
  if (current !== null && currentContributes) {
    rows.set(current.id, runningRow(current));
  }

  const ordered = [...rows.values()].sort((left, right) => {
    const difference = Date.parse(right.start) - Date.parse(left.start);
    return difference === 0 ? compareEntryIds(right.id, left.id) : difference;
  });
  // The running row is always listed; completed rows fill the remaining slots.
  const running = ordered.filter((row) => row.stop === null);
  const listed = new Set([
    ...running,
    ...ordered
      .filter((row) => row.stop !== null)
      .slice(0, maximumYesterdayEntries - running.length),
  ]);
  const entries = ordered.filter((row) => listed.has(row));
  // A cached row still running that is no longer the current timer ended
  // somewhere else; its duration is unknown until the cache hears of it.
  const endedElsewhere =
    source.entries.some(
      (entry) =>
        entry.stop === null && entry.id !== current?.id && instantBelongsToDay(entry.start, window),
    ) ||
    // A timer from this day that ended without a stop entry and that no read
    // started after its end has returned completed: its duration is missing.
    ended.some(
      (timer) =>
        timer.id !== current?.id &&
        instantBelongsToDay(timer.start, window) &&
        !source.entries.some((entry) => entry.id === timer.id && entry.stop !== null) &&
        (source.synchronizedAt === null ||
          Date.parse(source.synchronizedAt) <= Date.parse(timer.endedAt)),
    );
  const daySynchronized =
    !endedElsewhere &&
    source.synchronizedAt !== null &&
    Date.parse(source.synchronizedAt) >= Date.parse(window.end);
  return {
    // A read from before yesterday ended may miss its last entries, so it is
    // shown stale until a later read covers the whole day.
    availability:
      source.availability === "ready" && !daySynchronized ? "stale" : source.availability,
    partial: source.partial,
    key: window.dayKey,
    completedSeconds,
    currentContributes,
    entryCount: ordered.length,
    entries,
    entriesOmitted: ordered.length - entries.length,
    synchronizedAt: source.synchronizedAt,
    daySynchronized,
  };
}
