import type { NormalizedEntry, RelayMessage } from "@toggl-waybar-live/shared";
import { DateTime } from "luxon";
import type { ControlMonthProjection } from "./control-protocol.js";
import { withKnownDetails } from "./month-state.js";
import { instantBelongsToMonth, type MonthWindow, monthWindowAt } from "./month-window.js";
import type { ApiResult, RichTogglEntry } from "./toggl-api.js";
import type { CoordinatorRequestScheduler } from "./toggl-request-scheduler.js";
import type { YesterdaySource } from "./yesterday.js";

const refreshIntervalMilliseconds = 60 * 60 * 1_000;
const maximumReadsPerHour = 2;

export function previousMonthWindows(now: Date, timezone: string): MonthWindow[] {
  const month = DateTime.fromJSDate(now, { zone: timezone }).startOf("month");
  return [1, 2].map((offset) =>
    monthWindowAt(month.minus({ months: offset }).toJSDate(), timezone),
  );
}

export function dailyAverage(
  entries: Iterable<NormalizedEntry>,
  timezone: string,
): { trackedDays: number; averageDailySeconds: number | null } {
  const dates = new Set<string>();
  let seconds = 0;
  for (const entry of entries) {
    if (entry.stop === null) continue;
    const duration =
      entry.durationSeconds ??
      Math.max(0, (Date.parse(entry.stop) - Date.parse(entry.start)) / 1_000);
    // Only days with tracked time count, matching the drawer's wording.
    if (duration <= 0) continue;
    seconds += duration;
    dates.add(DateTime.fromISO(entry.start, { setZone: true }).setZone(timezone).toISODate() ?? "");
  }
  return {
    trackedDays: dates.size,
    averageDailySeconds: dates.size === 0 ? 0 : seconds / dates.size,
  };
}

interface CachedMonth {
  window: MonthWindow;
  entries: Map<string, NormalizedEntry>;
  availability: ControlMonthProjection["availability"];
  partial: boolean;
  synchronizedAt: string | null;
  attemptedAt: number | null;
  pendingChanges: Extract<RelayMessage, { type: "entry.changed" }>["change"][] | null;
  // Timers that ended without a known duration while a read was in flight.
  pendingEnded: string[] | null;
  // Timers whose unknown end alone made the month stale, and the state to
  // restore if each of them turns out deleted.
  staleForEnded: { ids: Set<string>; previous: ControlMonthProjection["availability"] } | null;
}

interface MonthHistoryOptions {
  timezone: string;
  now: () => Date;
  fetchMonth: (window: MonthWindow) => Promise<ApiResult<RichTogglEntry[]>>;
  scheduler: CoordinatorRequestScheduler;
  allowsRequest: () => boolean;
  recordQuota: (result: ApiResult<unknown>) => void;
  publish: () => void;
}

// REST and webhook payloads spell the same instant differently, such as with
// or without milliseconds.
function sameInstant(left: string | null, right: string | null): boolean {
  return left === null || right === null ? left === right : Date.parse(left) === Date.parse(right);
}

export class MonthHistory {
  private readonly months = new Map<string, CachedMonth>();
  private refreshing: Promise<void> | null = null;
  // Start times of recent reads. A month rollover brings a month with no read
  // yet, so the hourly limit is also kept across months, not only per month.
  private readStarts: number[] = [];

  constructor(private readonly options: MonthHistoryOptions) {}

  private currentMonths(): CachedMonth[] {
    const windows = previousMonthWindows(this.options.now(), this.options.timezone);
    for (const key of this.months.keys()) {
      if (!windows.some((window) => window.monthKey === key)) this.months.delete(key);
    }
    return windows.map((window) => {
      let month = this.months.get(window.monthKey);
      if (!month) {
        month = {
          window,
          entries: new Map(),
          availability: "unavailable",
          partial: false,
          synchronizedAt: null,
          attemptedAt: null,
          pendingChanges: null,
          pendingEnded: null,
          staleForEnded: null,
        };
        this.months.set(window.monthKey, month);
      }
      return month;
    });
  }

  private projectedAvailability(month: CachedMonth): ControlMonthProjection["availability"] {
    const expired =
      month.synchronizedAt !== null &&
      this.options.now().getTime() - Date.parse(month.synchronizedAt) >=
        refreshIntervalMilliseconds;
    return month.availability === "ready" && expired ? "stale" : month.availability;
  }

  // Supplies yesterday's entries when yesterday fell in a completed month.
  sourceContaining(instant: string): YesterdaySource | null {
    const month = this.currentMonths().find((candidate) =>
      instantBelongsToMonth(instant, candidate.window),
    );
    if (month === undefined) return null;
    return {
      availability: this.projectedAvailability(month),
      partial: month.partial,
      synchronizedAt: month.synchronizedAt,
      entries: [...month.entries.values()],
    };
  }

  // Every cached entry, for borrowing project names and colors.
  entries(): NormalizedEntry[] {
    return this.currentMonths().flatMap((month) => [...month.entries.values()]);
  }

  snapshot(): ControlMonthProjection[] {
    return this.currentMonths().map((month) => {
      let completedSeconds = 0;
      for (const entry of month.entries.values()) {
        if (entry.stop !== null) {
          completedSeconds +=
            entry.durationSeconds ??
            Math.max(0, (Date.parse(entry.stop) - Date.parse(entry.start)) / 1_000);
        }
      }
      const average = dailyAverage(month.entries.values(), this.options.timezone);
      return {
        availability: this.projectedAvailability(month),
        partial: month.partial,
        key: month.window.monthKey,
        completedSeconds,
        currentContributes: false,
        synchronizedAt: month.synchronizedAt,
        trackedDays: average.trackedDays,
        averageDailySeconds: month.partial ? null : average.averageDailySeconds,
      };
    });
  }

  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.refreshMonths().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  // A failed read keeps a month that was waiting for sync waiting, so a capped
  // month's invalidated bound does not come back as stale.
  private failedAvailability(month: CachedMonth): ControlMonthProjection["availability"] {
    return month.synchronizedAt === null || month.availability === "unavailable"
      ? "unavailable"
      : "stale";
  }

  private readsInLastHour(): number {
    const now = this.options.now().getTime();
    this.readStarts = this.readStarts.filter((start) => now - start < refreshIntervalMilliseconds);
    return this.readStarts.length;
  }

  private async refreshMonths(): Promise<void> {
    for (const month of this.currentMonths()) {
      const due = () =>
        this.months.get(month.window.monthKey) === month &&
        previousMonthWindows(this.options.now(), this.options.timezone).some(
          (w) => w.monthKey === month.window.monthKey,
        ) &&
        (month.attemptedAt === null ||
          this.options.now().getTime() - month.attemptedAt >= refreshIntervalMilliseconds) &&
        this.readsInLastHour() < maximumReadsPerHour &&
        this.options.allowsRequest();
      if (!due()) continue;
      try {
        const scheduled = await this.options.scheduler.runBackground(async () => {
          month.attemptedAt = this.options.now().getTime();
          this.readStarts.push(month.attemptedAt);
          month.pendingChanges = [];
          month.pendingEnded = [];
          return this.options.fetchMonth(month.window);
        }, due);
        if (scheduled.status === "skipped") continue;
        const result = scheduled.value;
        this.options.recordQuota(result);
        if (!result.ok) {
          month.availability = this.failedAvailability(month);
        } else {
          month.entries = new Map(
            result.data
              .filter((e) => instantBelongsToMonth(e.start, month.window))
              .map((e) => [e.id, e]),
          );
          // Relay changes carry no time to order against the fetched list, so a
          // month they touched stays stale until its next hourly read.
          month.partial = result.data.length >= 1_000;
          // A capped list is a lower bound; replaying an older, longer edit could
          // lift it above the real total, so capped months skip the replay.
          let replayed = false;
          for (const change of month.pendingChanges ?? []) {
            replayed ||= this.affectsTotals(month, change);
            if (!month.partial) this.applyChange(month, change);
          }
          // Only a row still running lacks the duration of a timer that ended.
          replayed ||= (month.pendingEnded ?? []).some(
            (id) => month.entries.get(id)?.stop === null,
          );
          // A capped list cannot take the edit, so its lower bound may no longer
          // hold; it shows as unsynchronized until the next read.
          month.availability = !replayed ? "ready" : month.partial ? "unavailable" : "stale";
          // The read's start, not its return, bounds what it can have seen.
          month.synchronizedAt = new Date(
            month.attemptedAt ?? this.options.now().getTime(),
          ).toISOString();
        }
      } catch {
        month.availability = this.failedAvailability(month);
      } finally {
        month.pendingChanges = null;
        month.pendingEnded = null;
        month.staleForEnded = null;
      }
      this.options.publish();
    }
  }

  private applyChange(
    month: CachedMonth,
    change: Extract<RelayMessage, { type: "entry.changed" }>["change"],
  ): void {
    const { action, entry } = change;
    const existing = month.entries.get(entry.id);
    if (action !== "deleted" && entry.stop === null && existing?.stop != null) return;
    month.entries.delete(entry.id);
    if (action !== "deleted" && instantBelongsToMonth(entry.start, month.window)) {
      // Keep fetched project details the update lacks, as the week cache does.
      month.entries.set(entry.id, withKnownDetails(entry, existing));
    }
  }

  // A stop confirmed by Toggl is authoritative, so it updates the month that
  // holds the entry without marking it stale; it also replays over a refresh
  // already in flight.
  markEntryChanged(id: string): void {
    for (const month of this.currentMonths()) {
      // A read in flight may return the entry still running; its result is
      // checked against this list before it is marked ready.
      month.pendingEnded?.push(id);
      // A cached row that already stopped holds the final duration.
      if (month.entries.get(id)?.stop !== null || month.synchronizedAt === null) continue;
      month.staleForEnded ??= { ids: new Set(), previous: month.availability };
      month.staleForEnded.ids.add(id);
      month.availability = month.partial ? "unavailable" : "stale";
    }
  }

  applyConfirmedEntry(entry: NormalizedEntry): void {
    const change = { action: "updated" as const, entry };
    for (const month of this.currentMonths()) {
      month.pendingChanges?.push(change);
      if (month.entries.has(entry.id) || instantBelongsToMonth(entry.start, month.window)) {
        this.applyChange(month, change);
      }
    }
  }

  // Whether a change can alter this month's totals: an echo of a row the month
  // already holds with the same start, stop and duration cannot.
  private affectsTotals(
    month: CachedMonth,
    change: Extract<RelayMessage, { type: "entry.changed" }>["change"],
  ): boolean {
    const existing = month.entries.get(change.entry.id);
    // Running rows count toward no total, so deleting one changes none.
    if (change.action === "deleted") return existing !== undefined && existing.stop !== null;
    if (
      existing !== undefined &&
      sameInstant(existing.start, change.entry.start) &&
      sameInstant(existing.stop, change.entry.stop) &&
      existing.durationSeconds === change.entry.durationSeconds
    ) {
      return false;
    }
    return existing !== undefined || instantBelongsToMonth(change.entry.start, month.window);
  }

  applyRelay(message: RelayMessage): void {
    if (message.type !== "entry.changed") return;
    for (const month of this.currentMonths()) {
      const { action, entry } = message.change;
      const known = month.entries.has(entry.id);
      const belongs = action !== "deleted" && instantBelongsToMonth(entry.start, month.window);
      month.pendingChanges?.push(message.change);
      if (!known && !belongs && action !== "deleted") continue;
      const affects = this.affectsTotals(month, message.change);
      if (!month.partial) this.applyChange(month, message.change);
      // A delete of an entry this month never held, or an echo of a row it
      // already holds, leaves its totals intact; deletes are still applied so
      // an in-flight refresh can replay them.
      if (affects && month.synchronizedAt !== null) {
        month.availability = month.partial ? "unavailable" : "stale";
        month.staleForEnded = null;
      }
      // A deleted timer has no final duration to wait for; when only such
      // timers made the month stale, it returns to its earlier state.
      const ended = month.staleForEnded;
      if (action === "deleted" && ended?.ids.delete(entry.id) && ended.ids.size === 0) {
        month.availability = ended.previous;
        month.staleForEnded = null;
      }
    }
  }
}
