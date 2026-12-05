import type { NormalizedEntry } from "@toggl-waybar-live/shared";

import {
  type ControlTodayEntry,
  type ControlYesterdayProjection,
  maximumYesterdayEntries,
} from "./control-protocol.js";
import { compareEntryIds } from "./control-snapshot.js";
import { type DayWindow, dayWindowAt, instantBelongsToDay } from "./day-window.js";
import { type ProjectColor, projectColor } from "./project-color.js";

export interface YesterdaySource {
  availability: ControlYesterdayProjection["availability"];
  partial: boolean;
  synchronizedAt: string | null;
  entries: Iterable<NormalizedEntry>;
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

export const unavailableYesterdaySource: YesterdaySource = {
  availability: "unavailable",
  partial: false,
  synchronizedAt: null,
  entries: [],
};

export function yesterdayWindowAt(instant: string | Date, timezone: string): DayWindow {
  const today = dayWindowAt(instant, timezone);
  return dayWindowAt(new Date(Date.parse(today.start) - 1), timezone);
}

// Entries fetched from Toggl carry the project color and task name, while relay
// updates and some running timers lack them. Read the details when present and
// fall back to the project's name and color from another of its entries.
function fetchedDetails(entry: NormalizedEntry): {
  projectColor: ProjectColor | null;
  taskName: string | null;
} {
  const details = entry as NormalizedEntry & { projectColor?: unknown; taskName?: unknown };
  return {
    projectColor: projectColor(details.projectColor),
    taskName: typeof details.taskName === "string" ? details.taskName : null,
  };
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
  colorSources: Iterable<Iterable<NormalizedEntry>> = [],
): ControlYesterdayProjection {
  if (source.availability === "unavailable") {
    return {
      availability: "unavailable",
      partial: false,
      key: window.dayKey,
      completedSeconds: 0,
      currentContributes: false,
      entryCount: 0,
      entries: [],
      entriesOmitted: 0,
      synchronizedAt: null,
    };
  }

  const colors = new Map<string, ProjectColor>();
  const names = new Map<string, string>();
  const rememberColor = (entry: NormalizedEntry) => {
    if (entry.projectId === null) return;
    const color = fetchedDetails(entry).projectColor;
    if (color !== null && !colors.has(entry.projectId)) {
      colors.set(entry.projectId, color);
    }
    if (entry.projectName !== null && !names.has(entry.projectId)) {
      names.set(entry.projectId, entry.projectName);
    }
  };
  const projectName = (projectId: string | null, name: string | null) =>
    name ?? (projectId === null ? null : (names.get(projectId) ?? null));
  const projectColorFor = (projectId: string | null, color: ProjectColor | null) =>
    color ?? (projectId === null ? null : (colors.get(projectId) ?? null));

  const days: NormalizedEntry[] = [];
  for (const entry of source.entries) {
    rememberColor(entry);
    if (entry.stop !== null && instantBelongsToDay(entry.start, window)) {
      days.push(entry);
    }
  }
  for (const entries of colorSources) {
    for (const entry of entries) {
      rememberColor(entry);
    }
  }

  let completedSeconds = 0;
  const rows = new Map<string, ControlTodayEntry>();
  for (const entry of days) {
    completedSeconds += completedDuration(entry);
    const details = fetchedDetails(entry);
    rows.set(entry.id, {
      id: entry.id,
      description: entry.description,
      projectId: entry.projectId,
      projectName: projectName(entry.projectId, entry.projectName),
      projectColor: projectColorFor(entry.projectId, details.projectColor),
      taskName: details.taskName,
      start: entry.start,
      stop: entry.stop,
      durationSeconds: entry.durationSeconds,
    });
  }

  // A timer started yesterday and still running belongs to yesterday, as in
  // Toggl's reports; its live duration is added by the drawer.
  const currentContributes = current !== null && instantBelongsToDay(current.start, window);
  if (current !== null && currentContributes) {
    rows.set(current.id, {
      id: current.id,
      description: current.description,
      projectId: current.projectId,
      projectName: projectName(current.projectId, current.projectName),
      projectColor: projectColorFor(current.projectId, current.projectColor),
      taskName: current.taskName,
      start: current.start,
      stop: null,
      durationSeconds: null,
    });
  }

  const ordered = [...rows.values()].sort((left, right) => {
    const difference = Date.parse(right.start) - Date.parse(left.start);
    return difference === 0 ? compareEntryIds(right.id, left.id) : difference;
  });
  const entries = ordered.slice(0, maximumYesterdayEntries);
  return {
    availability: source.availability,
    partial: source.partial,
    key: window.dayKey,
    completedSeconds,
    currentContributes,
    entryCount: ordered.length,
    entries,
    entriesOmitted: ordered.length - entries.length,
    synchronizedAt: source.synchronizedAt,
  };
}
