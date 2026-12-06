import {
  type ControlSnapshot,
  type ControlTodayEntry,
  controlFrameBytes,
} from "./control-protocol.js";
import type { ClientState } from "./state.js";

export const maximumProjectedControlSnapshotBytes = 48 * 1_024;
const maximumTodayEntries = 50;

export type ControlSnapshotBase = Omit<
  ControlSnapshot,
  "todayEntries" | "todayEntryCount" | "todayEntriesOmitted"
>;

export function compareEntryIds(left: string, right: string): number {
  if (left.length !== right.length) {
    return left.length - right.length;
  }
  return left.localeCompare(right);
}

export function chronologicalTodayEntries(state: ClientState): ControlTodayEntry[] {
  const rows = new Map<string, ControlTodayEntry>();
  for (const entry of state.entries.values()) {
    rows.set(entry.id, {
      id: entry.id,
      description: entry.description,
      projectId: entry.projectId,
      projectName: entry.projectName,
      projectColor: entry.projectColor,
      taskName: entry.taskName,
      start: entry.start,
      stop: entry.stop,
      durationSeconds: entry.durationSeconds,
    });
  }

  const current = state.current;
  if (current !== null && state.currentContributesToToday) {
    rows.set(current.id, {
      id: current.id,
      description: current.description,
      projectId: current.projectId,
      projectName: current.projectName,
      projectColor: current.projectColor,
      taskName: current.taskName,
      start: current.start,
      stop: null,
      durationSeconds: null,
    });
  }

  return [...rows.values()].sort((left, right) => {
    const timeDifference = Date.parse(right.start) - Date.parse(left.start);
    return timeDifference === 0 ? compareEntryIds(right.id, left.id) : timeDifference;
  });
}

// Yesterday's running row is reserved first, then Today's rows are packed, and
// Yesterday's completed rows fill the remaining budget, so neither timeline
// can push a frame past the wire limit.
export function boundedControlSnapshot(
  base: ControlSnapshotBase,
  entries: readonly ControlTodayEntry[],
  maximumBytes = maximumProjectedControlSnapshotBytes,
): ControlSnapshot {
  const snapshot = packedControlSnapshot(base, entries, maximumBytes);
  const { yesterday: _omitted, ...withoutYesterday } = base;
  // Yesterday must never make a snapshot undeliverable. When the rest of the
  // snapshot leaves no room even for Yesterday's empty summary, it is left out
  // and the drawer shows Yesterday as unavailable.
  if (snapshot.yesterday !== undefined && controlFrameBytes(snapshot) > maximumBytes) {
    return packedControlSnapshot(withoutYesterday, entries, maximumBytes);
  }
  // An unavailable Yesterday with no rows at all shows the same waiting state
  // as no Yesterday, so it must not take room from Today's rows. One whose
  // running row was left out for size still carries that omission.
  if (snapshot.yesterday?.availability === "unavailable" && snapshot.yesterday.entryCount === 0) {
    const without = packedControlSnapshot(withoutYesterday, entries, maximumBytes);
    if (without.todayEntries.length > snapshot.todayEntries.length) return without;
  }
  return snapshot;
}

function packedControlSnapshot(
  base: ControlSnapshotBase,
  entries: readonly ControlTodayEntry[],
  maximumBytes: number,
): ControlSnapshot {
  const yesterday = base.yesterday;
  // A timer still running from yesterday is live state, so its row is kept
  // ahead of Today's rows; completed Yesterday rows fill what remains.
  const runningRows = yesterday?.entries.filter((row) => row.stop === null) ?? [];
  // A running row is dropped only if it alone would exceed the frame budget.
  const yesterdayRunning =
    yesterday !== undefined &&
    controlFrameBytes({
      ...base,
      yesterday: {
        ...yesterday,
        entries: runningRows,
        entriesOmitted: yesterday.entryCount - runningRows.length,
      },
      todayEntries: [],
      todayEntryCount: entries.length,
      todayEntriesOmitted: entries.length,
    }) <= maximumBytes
      ? runningRows
      : [];
  const todayBase: ControlSnapshotBase =
    yesterday === undefined
      ? base
      : {
          ...base,
          yesterday: {
            ...yesterday,
            entries: yesterdayRunning,
            entriesOmitted: yesterday.entryCount - yesterdayRunning.length,
          },
        };
  const todayEntryCount = entries.length;
  let snapshot: ControlSnapshot = {
    ...todayBase,
    todayEntries: [],
    todayEntryCount,
    todayEntriesOmitted: todayEntryCount,
  };
  const selected: ControlTodayEntry[] = [];
  for (const entry of entries.slice(0, maximumTodayEntries)) {
    const nextEntries = [...selected, entry];
    const candidate: ControlSnapshot = {
      ...todayBase,
      todayEntries: nextEntries,
      todayEntryCount,
      todayEntriesOmitted: todayEntryCount - nextEntries.length,
    };
    if (controlFrameBytes(candidate) > maximumBytes) {
      break;
    }
    selected.push(entry);
    snapshot = candidate;
  }
  if (yesterday === undefined) {
    return snapshot;
  }

  const yesterdayRows: ControlTodayEntry[] = [...yesterdayRunning];
  for (const row of yesterday.entries.filter((entry) => entry.stop !== null)) {
    const nextRows = [...yesterdayRows, row];
    const candidate: ControlSnapshot = {
      ...snapshot,
      yesterday: {
        ...yesterday,
        entries: nextRows,
        entriesOmitted: yesterday.entryCount - nextRows.length,
      },
    };
    if (controlFrameBytes(candidate) > maximumBytes) {
      break;
    }
    yesterdayRows.push(row);
    snapshot = candidate;
  }
  // The running row was reserved first; list the kept rows newest first.
  const keep = new Set(snapshot.yesterday?.entries ?? []);
  return snapshot.yesterday === undefined
    ? snapshot
    : {
        ...snapshot,
        yesterday: {
          ...snapshot.yesterday,
          entries: yesterday.entries.filter((row) => keep.has(row)),
        },
      };
}
