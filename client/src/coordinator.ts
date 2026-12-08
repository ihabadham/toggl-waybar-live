import type { NormalizedEntry, RelayMessage } from "@toggl-waybar-live/shared";

import {
  type CommandResult,
  type ControlErrorCode,
  type ControlRequest,
  type ControlSnapshot,
  type ControlYesterdayProjection,
  controlFrameBytes,
} from "./control-protocol.js";
import {
  boundedControlSnapshot,
  type ControlSnapshotBase,
  chronologicalTodayEntries,
  maximumProjectedControlSnapshotBytes,
} from "./control-snapshot.js";
import { type DayWindow, dayWindowAt } from "./day-window.js";
import { dailyAverage, MonthHistory } from "./month-history.js";
import {
  advanceMonth,
  applyMonthEntry,
  applyMonthRelayMessage,
  completedMonthSeconds,
  completedWeekSeconds,
  createMonthState,
  type MonthState,
  markMonthRefreshFailed,
  replaceReconciledMonthEntries,
} from "./month-state.js";
import type { MonthWindow } from "./month-window.js";
import {
  instantBelongsToMonth,
  instantBelongsToWeek,
  type PeriodWindow,
  periodWindowAt,
} from "./period-window.js";
import {
  activityFromPreset,
  mergePresets,
  type ResumeActivity,
  type ResumePreset,
  upsertPresets,
} from "./presets.js";
import type { ProjectColor } from "./project-color.js";
import { fetchedDetails, type ProjectDetails, projectDetailsFrom } from "./project-details.js";
import type { QuotaGate } from "./quota-gate.js";
import {
  advanceDay as advanceClientDay,
  applyConfirmedCurrent,
  applyConfirmedStoppedId,
  applyRelayMessage,
  applyRichCreateResult,
  applyRichStopResult,
  type ClientState,
  type CurrentEntry,
  completedSeconds,
  createState,
  fitsRuntimeState,
  type RendererState,
  replaceReconciledEntries,
  setConnection,
  setPending,
  toRendererState,
} from "./state.js";
import type { ApiResult, RichTogglEntry, TogglApi } from "./toggl-api.js";
import type { CoordinatorRequestScheduler } from "./toggl-request-scheduler.js";
import {
  type EndedWithoutStop,
  unavailableYesterdaySource,
  type YesterdaySource,
  yesterdayProjection,
  yesterdayWindowAt,
} from "./yesterday.js";

const toggleSuppressionMilliseconds = 800;
const monthRefreshIntervalMilliseconds = 60 * 60 * 1_000;

type CommandRequest = Exclude<ControlRequest, { type: "watch" }>;
type Confidence = "confirmed" | "uncertain";
type ReconciliationKind = "current" | "full";
export type ReconciliationOutcome = "completed" | "failed" | "skipped";
type RelayChangeMessage = Extract<RelayMessage, { type: "entry.changed" }>;
type RelaySnapshotMessage = Extract<RelayMessage, { type: "snapshot" }>;

interface RelayCursor {
  eventCreatedAt: string;
  eventId: string;
}

type CoordinatorQuotaGate = Pick<QuotaGate, "record"> &
  Partial<Pick<QuotaGate, "allowsRequest" | "recordAttempt">>;

export interface CoordinatorApi {
  createRunningEntry(activity: ResumeActivity, start: string): Promise<ApiResult<RichTogglEntry>>;
  fetchCurrent(): Promise<ApiResult<RichTogglEntry | null>>;
  fetchMonth(window: MonthWindow): Promise<ApiResult<RichTogglEntry[]>>;
  fetchToday(window: DayWindow): Promise<ApiResult<RichTogglEntry[]>>;
  stopTimeEntry(workspaceId: string, entryId: string): Promise<ApiResult<RichTogglEntry>>;
}

export interface ClientCoordinatorOptions {
  api: CoordinatorApi | TogglApi;
  initialConfidence?: Confidence;
  initialMonthState?: MonthState;
  initialPresets?: readonly ResumePreset[];
  initialState?: ClientState;
  log?: (event: string, error?: unknown) => void;
  monotonicNow?: () => number;
  now?: () => Date;
  persistPresets?: (presets: readonly ResumePreset[]) => Promise<void>;
  publish?: (snapshot: ControlSnapshot, rendererState: RendererState) => void;
  quotaGate: CoordinatorQuotaGate;
  requestScheduler: CoordinatorRequestScheduler;
  timezone: string;
  weekStart: number;
}

type Subscriber = (snapshot: ControlSnapshot) => void;

function commandResult(
  outcome: CommandResult["outcome"],
  error: ControlErrorCode | null = null,
): CommandResult {
  return { version: 1, type: "result", outcome, error };
}

function apiError(result: Extract<ApiResult<unknown>, { ok: false }>): ControlErrorCode {
  return result.error;
}

function canonicalValues(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function matchesActivity(
  entry: RichTogglEntry,
  activity: ResumeActivity,
  expectedStart: string,
): boolean {
  return (
    entry.stop === null &&
    entry.start === expectedStart &&
    entry.workspaceId === activity.workspaceId &&
    entry.description === activity.description &&
    entry.projectId === activity.projectId &&
    entry.taskId === activity.taskId &&
    entry.billable === activity.billable &&
    JSON.stringify(canonicalValues(entry.tagIds)) ===
      JSON.stringify(canonicalValues(activity.tagIds)) &&
    JSON.stringify(canonicalValues(entry.tags)) === JSON.stringify(canonicalValues(activity.tags))
  );
}

function timerStateValue(state: ClientState): string {
  return JSON.stringify({
    dayKey: state.dayKey,
    current: state.current,
    currentContributesToToday: state.currentContributesToToday,
    entries: [...state.entries.entries()].sort(([left], [right]) => left.localeCompare(right)),
    stoppedEntryIds: [...state.stoppedEntryIds].sort(),
  });
}

function compareRelayCursors(left: RelayCursor, right: RelayCursor): number {
  const timeDifference = Date.parse(left.eventCreatedAt) - Date.parse(right.eventCreatedAt);
  if (timeDifference !== 0) {
    return Math.sign(timeDifference);
  }
  const leftId = BigInt(left.eventId);
  const rightId = BigInt(right.eventId);
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

function relayCursor(message: RelaySnapshotMessage): RelayCursor {
  return {
    eventCreatedAt: message.snapshot.eventCreatedAt,
    eventId: message.snapshot.eventId,
  };
}

function changeEndsEntry(message: RelayChangeMessage, entryId: string): boolean {
  return (
    message.change.entry.id === entryId &&
    (message.change.action === "deleted" || message.change.entry.stop !== null)
  );
}

// What a packed frame lists, by kind: Yesterday's summary, its running row,
// Today's rows and Yesterday's completed rows.
function listedContent(snapshot: ControlSnapshot): number[] {
  const rows = snapshot.yesterday?.entries ?? [];
  return [
    snapshot.yesterday === undefined ? 0 : 1,
    rows.filter((row) => row.stop === null).length,
    snapshot.todayEntries.length,
    rows.filter((row) => row.stop !== null).length,
  ];
}

// Whether the first frame lists at least as much of every kind as the second.
function listsAllOf(first: ControlSnapshot, second: ControlSnapshot): boolean {
  const listed = listedContent(first);
  return listedContent(second).every((count, index) => (listed[index] ?? 0) >= count);
}

// Leaves every entry with only the project details it carries itself.
const ownDetailsOnly: ProjectDetails = {
  color: (_projectId, known) => known,
  name: (_projectId, known) => known,
};

interface CurrentDetails {
  projectColor: ProjectColor | null;
  projectName: string | null;
}

export class ClientCoordinator {
  private ambiguousCreateUnresolved = false;
  private authoritativeIdle = false;
  private readonly api: CoordinatorApi;
  private commandActive = false;
  private confidence: Confidence;
  private error: ControlErrorCode | null = null;
  private lastMonthAttemptAt: number | null = null;
  private lastToggleArrival: number | null = null;
  private monthRefreshRequested = true;
  // The local day the calendar last advanced to, and whether the read owed
  // for a new day has started. Yesterday stays stale until a read started
  // after midnight, so each new day gets one month read past the hourly guard.
  private calendarDayKey: string;
  private dayChangeReadOwed = false;
  private confirmedStopId: string | null = null;
  // Timers that ended without a confirmed stop entry, so Yesterday does not
  // claim a complete day before a read returns their final rows.
  private endedWithoutStop: EndedWithoutStop[] = [];
  // Recently deleted entries leave no final row to wait for.
  private deletedEntryIds = new Set<string>();
  private monthRevision = 0;
  private monthState: MonthState;
  private readonly history: MonthHistory;
  private mutationActive = false;
  private mutationEpoch = 0;
  private mutationTail: Promise<void> = Promise.resolve();
  private persistenceTail: Promise<void> = Promise.resolve();
  private presets: ResumePreset[];
  private pendingRelaySnapshot: RelaySnapshotMessage | null = null;
  private protectedCurrentId: string | null = null;
  private relayConflictGeneration = 0;
  private relayConflictUnresolved = false;
  private relayConfirmationActive = false;
  private relayConfirmationRequested = false;
  private relayConfirmationTail: Promise<void> = Promise.resolve();
  private relayCursor: RelayCursor | null = null;
  private state: ClientState;
  private readonly subscribers = new Set<Subscriber>();
  private timerRevision = 0;

  constructor(private readonly options: ClientCoordinatorOptions) {
    this.api = options.api;
    this.confidence = options.initialConfidence ?? "uncertain";
    this.presets = mergePresets(options.initialPresets ?? []);
    const now = this.now();
    this.state = options.initialState ?? createState(this.window(now).dayKey);
    this.calendarDayKey = this.window(now).dayKey;
    this.monthState = options.initialMonthState ?? createMonthState(this.periodWindow(now));
    this.history = new MonthHistory({
      timezone: options.timezone,
      now: () => this.now(),
      fetchMonth: (window) => this.api.fetchMonth(window),
      scheduler: options.requestScheduler,
      allowsRequest: () => this.quotaAllowsRequest(),
      recordQuota: (result) => this.recordQuota(result),
      publish: () => this.commit(this.state),
    });
  }

  snapshot(): ControlSnapshot {
    return this.viewAt(this.timestamp()).snapshot;
  }

  // Today and Yesterday must agree on the day boundary. A snapshot taken after
  // midnight but before the daemon advances its day uses the new day for both.
  private stateAt(generatedAt: string): ClientState {
    return advanceClientDay(this.state, this.window(new Date(generatedAt)));
  }

  // The renderer reads Yesterday from the unpacked projection, so trimming
  // the control frame to its size limit never changes Waybar's total.
  private viewAt(generatedAt: string): {
    snapshot: ControlSnapshot;
    yesterday: ControlYesterdayProjection;
    details: CurrentDetails | null;
  } {
    const state = this.stateAt(generatedAt);
    const current = this.withOwnCachedDetails(state.current);
    const monthWindow = this.periodWindow(generatedAt);
    const yesterday = this.yesterdayAt(generatedAt, monthWindow, true);
    const projects = this.projectDetails();
    // Each output applies its own size limit to these details, so Waybar is
    // not limited by what the drawer frame had room for.
    const details: CurrentDetails | null =
      current === null
        ? null
        : {
            projectColor: projects.color(current.projectId, current.projectColor),
            projectName: projects.name(current.projectId, current.projectName),
          };
    const base: ControlSnapshotBase = {
      version: 1,
      type: "snapshot",
      status: state.connection === "offline" ? "offline" : current === null ? "idle" : "running",
      connection: state.connection,
      confidence: this.confidence,
      pending: state.pending,
      current:
        current === null
          ? null
          : {
              id: current.id,
              workspaceId: current.workspaceId,
              description: current.description,
              projectId: current.projectId,
              projectColor: details?.projectColor ?? null,
              projectName: details?.projectName ?? null,
              start: current.start,
              taskName: current.taskName,
            },
      timezone: this.options.timezone,
      completedTodaySeconds: completedSeconds(state.entries),
      currentContributesToToday: state.currentContributesToToday,
      history: this.history.snapshot(),
      yesterday,
      month: {
        ...this.periodAverage((start) => instantBelongsToMonth(start, monthWindow)),
        availability: this.monthState.availability,
        partial: this.monthState.partial,
        key: this.monthState.monthKey,
        completedSeconds: completedMonthSeconds(this.monthState, monthWindow),
        currentContributes:
          current !== null &&
          this.monthState.monthKey === monthWindow.monthKey &&
          instantBelongsToMonth(current.start, monthWindow),
        synchronizedAt: this.monthState.synchronizedAt,
      },
      week: {
        ...this.periodAverage((start) => instantBelongsToWeek(start, monthWindow)),
        availability: this.monthState.availability,
        partial: this.monthState.partial,
        key: monthWindow.weekKey,
        completedSeconds: completedWeekSeconds(this.monthState, monthWindow),
        currentContributes: current !== null && instantBelongsToWeek(current.start, monthWindow),
        synchronizedAt: this.monthState.synchronizedAt,
      },
      presets: [...this.presets],
      generatedAt,
      lastSynchronizedAt: state.lastSynchronizedAt,
      error: this.error,
    };
    // Today's running row shows the same details as the current activity.
    const todayEntries = chronologicalTodayEntries(
      state.current === null || details === null
        ? state
        : { ...state, current: { ...state.current, ...details } },
    );
    let snapshot = boundedControlSnapshot(base, todayEntries);
    // Details filled in from caches are optional. The frame is also packed
    // with only the details entries carry themselves, and the enriched frame
    // is kept only when it fits and lists everything the plain one lists.
    const stored = state.current;
    const plainCurrent =
      base.current === null || stored === null
        ? base.current
        : {
            ...base.current,
            projectColor: stored.projectColor,
            projectName: stored.projectName,
          };
    const plainYesterday = this.yesterdayAt(generatedAt, monthWindow, false);
    if (
      JSON.stringify(plainCurrent) !== JSON.stringify(base.current) ||
      JSON.stringify(plainYesterday.entries) !== JSON.stringify(yesterday.entries)
    ) {
      const plain = boundedControlSnapshot(
        { ...base, current: plainCurrent, yesterday: plainYesterday },
        chronologicalTodayEntries(state),
      );
      if (
        controlFrameBytes(snapshot) > maximumProjectedControlSnapshotBytes ||
        !listsAllOf(snapshot, plain)
      ) {
        snapshot = plain;
      }
    }
    return { snapshot, yesterday, details };
  }

  rendererState(): RendererState {
    const generatedAt = this.timestamp();
    return this.rendererStateFrom(this.viewAt(generatedAt), generatedAt);
  }

  // Waybar shows the running timer's project and, while a timer started
  // yesterday keeps running, yesterday's total in place of today's.
  private rendererStateFrom(
    {
      details,
      yesterday,
    }: { details: CurrentDetails | null; yesterday: ControlYesterdayProjection },
    generatedAt: string,
  ): RendererState {
    const viewed = this.stateAt(generatedAt);
    const current = viewed.current;
    const state =
      current === null || details === null
        ? viewed
        : {
            ...viewed,
            current: {
              ...current,
              ...details,
            },
          };
    // A capped day's total is not shown, so Waybar keeps today's total.
    const yesterdaySeconds =
      yesterday.currentContributes && yesterday.availability !== "unavailable" && !yesterday.partial
        ? yesterday.completedSeconds
        : null;
    // Waybar's file must stay readable. Cached project details go first, as
    // Yesterday's total matters more; if even that does not fit, Waybar gets
    // exactly what older daemons wrote: stored details and today's total.
    const candidates = [
      () => toRendererState(state, generatedAt, yesterdaySeconds),
      () => toRendererState(viewed, generatedAt, yesterdaySeconds),
    ];
    for (const candidate of candidates) {
      const renderer = candidate();
      if (fitsRuntimeState(renderer)) return renderer;
    }
    return toRendererState(this.state, generatedAt, null);
  }

  subscribe(subscriber: Subscriber): () => void {
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  handle(request: ControlRequest): Promise<CommandResult | ControlSnapshot> {
    return request.type === "watch" ? Promise.resolve(this.snapshot()) : this.command(request);
  }

  command(request: CommandRequest): Promise<CommandResult> {
    const arrival = this.monotonicNow();
    const duplicateToggle =
      request.type === "toggle" &&
      this.lastToggleArrival !== null &&
      arrival - this.lastToggleArrival < toggleSuppressionMilliseconds;
    if (request.type === "toggle") {
      this.lastToggleArrival = arrival;
    }

    if (duplicateToggle) {
      this.commit(this.state);
      return Promise.resolve(commandResult("duplicate_suppressed"));
    }
    if (this.commandActive) {
      this.commit(this.state, { error: "command_busy" });
      return Promise.resolve(commandResult("failed", "command_busy"));
    }

    return this.startMutation(async () => {
      if (request.type === "toggle") {
        return this.toggleNow();
      }
      if (request.type === "stop") {
        return this.stopNow();
      }
      return this.resumeNow(request.presetId);
    });
  }

  toggle(): Promise<CommandResult> {
    return this.command({ version: 1, type: "toggle" });
  }

  stop(): Promise<CommandResult> {
    return this.command({ version: 1, type: "stop" });
  }

  resume(presetId: string | null = null): Promise<CommandResult> {
    return this.command({ version: 1, type: "resume", presetId });
  }

  setConnection(connection: ClientState["connection"]): void {
    if ((this.state.connection === "connected") !== (connection === "connected")) {
      this.monthRefreshRequested = true;
    }
    this.commit(setConnection(this.state, connection), {
      ...(connection === "connected" ? {} : { confidence: "uncertain" as const }),
    });
  }

  advanceCalendar(): void {
    const now = this.now();
    const dayKey = this.window(now).dayKey;
    if (this.calendarDayKey !== dayKey) {
      this.dayChangeReadOwed = true;
    }
    this.calendarDayKey = dayKey;
    const monthState = advanceMonth(this.monthState, this.periodWindow(now));
    if (monthState !== this.monthState) {
      this.monthRefreshRequested = true;
      this.updateMonthState(monthState);
    }
    this.commit(advanceClientDay(this.state, this.window(now)));
  }

  applyRelay(message: RelayMessage): void {
    this.history.applyRelay(message);
    // A deleted timer has no final row to wait for.
    if (message.type === "entry.changed" && message.change.action === "deleted") {
      const deletedId = message.change.entry.id;
      this.endedWithoutStop = this.endedWithoutStop.filter((timer) => timer.id !== deletedId);
      if (this.deletedEntryIds.size >= 100) this.deletedEntryIds.clear();
      this.deletedEntryIds.add(deletedId);
    }
    const window = this.window(this.now());
    if (message.type === "snapshot") {
      const cursor = relayCursor(message);
      const matchesProtectedCurrent =
        message.snapshot.status === "running" &&
        message.snapshot.entryId === this.protectedCurrentId;
      const matchesCurrent =
        message.snapshot.status === "running"
          ? message.snapshot.entryId === this.state.current?.id
          : this.state.current === null;
      if (this.relayCursor !== null) {
        const comparison = compareRelayCursors(cursor, this.relayCursor);
        if (comparison <= 0) {
          if (
            comparison === 0 &&
            !this.relayConflictUnresolved &&
            ((this.authoritativeIdle && message.snapshot.status === "idle") ||
              matchesProtectedCurrent ||
              (!this.authoritativeIdle && this.protectedCurrentId === null && matchesCurrent))
          ) {
            this.protectedCurrentId = null;
            this.authoritativeIdle = false;
            this.commitRelayMessage(message, window);
          }
          return;
        }
      }
      if (
        this.pendingRelaySnapshot !== null &&
        compareRelayCursors(cursor, relayCursor(this.pendingRelaySnapshot)) <= 0
      ) {
        return;
      }
      if (matchesProtectedCurrent) {
        this.recordRelayCursor(cursor);
        this.protectedCurrentId = null;
        this.authoritativeIdle = false;
        this.resolveRelayConflict();
        this.commitRelayMessage(message, window);
        return;
      }
      if (
        this.relayConflictUnresolved ||
        this.protectedCurrentId !== null ||
        (this.authoritativeIdle && message.snapshot.status === "running")
      ) {
        this.deferRelayConflict(message);
        return;
      }

      this.recordRelayCursor(cursor);
      this.authoritativeIdle = false;
      this.commitRelayMessage(message, window);
      return;
    }

    const endsProtectedCurrent =
      this.protectedCurrentId !== null && changeEndsEntry(message, this.protectedCurrentId);
    if (endsProtectedCurrent) {
      this.protectedCurrentId = null;
      this.relayConflictUnresolved = true;
      this.relayConflictGeneration += 1;
    }
    this.commitRelayMessage(message, window);
    if (endsProtectedCurrent) {
      this.requestRelayConfirmation();
    }
  }

  async reconcile(kind: ReconciliationKind): Promise<ReconciliationOutcome> {
    if (this.commandActive || this.relayConfirmationActive) {
      return "skipped";
    }
    const revision = this.timerRevision;
    const epoch = this.mutationEpoch;
    const relayGeneration = this.relayConflictGeneration;
    const now = this.now();
    const window = this.window(now);

    if (kind === "current") {
      const scheduled = await this.options.requestScheduler.runBackground(
        () => this.api.fetchCurrent(),
        () => this.backgroundRelevant(revision, epoch, relayGeneration),
      );
      if (scheduled.status === "skipped") {
        return "skipped";
      }
      const current = scheduled.value;
      this.recordQuota(current);
      if (this.stale(revision, epoch, relayGeneration)) {
        return "skipped";
      }
      if (!current.ok) {
        this.commit(this.state, { error: apiError(current) });
        return "failed";
      }
      this.commitRestCurrent(current.data, window);
      return "completed";
    }

    const scheduledToday = await this.options.requestScheduler.runBackground(
      () => this.api.fetchToday(window),
      () => this.backgroundRelevant(revision, epoch, relayGeneration),
    );
    if (scheduledToday.status === "skipped") {
      return "skipped";
    }
    const today = scheduledToday.value;
    this.recordQuota(today);
    if (this.stale(revision, epoch, relayGeneration)) {
      return "skipped";
    }
    if (!today.ok && !this.quotaAllowsRequest()) {
      this.commit(this.state, { error: apiError(today) });
      return "failed";
    }

    const scheduledCurrent = await this.options.requestScheduler.runBackground(
      () => this.api.fetchCurrent(),
      () => this.backgroundRelevant(revision, epoch, relayGeneration),
    );
    if (scheduledCurrent.status === "skipped") {
      return "skipped";
    }
    const current = scheduledCurrent.value;
    this.recordQuota(current);
    if (this.stale(revision, epoch, relayGeneration)) {
      return "skipped";
    }

    if (!today.ok) {
      this.commit(this.state, { error: apiError(today) });
      return "failed";
    }
    if (!current.ok) {
      this.commit(this.state, { error: apiError(current) });
      return "failed";
    }

    const synchronizedAt = this.timestamp();
    let next = replaceReconciledEntries(
      this.state,
      today.data,
      current.data,
      window,
      synchronizedAt,
    );
    if (next.connection === "offline") {
      next = setConnection(next, "stale");
    }
    next = this.confirmRestCurrent(next, current.data);
    this.ambiguousCreateUnresolved = false;
    this.mergeMonthEntries(
      [...today.data, ...(current.data === null ? [] : [current.data])],
      this.periodWindow(now),
    );
    this.commit(next, { confidence: "confirmed", error: null });
    await this.refreshPresets([...today.data, ...(current.data === null ? [] : [current.data])]);

    const monthNow = this.now();
    const monthWindow = this.periodWindow(monthNow);
    if (!this.monthRefreshDue(monthNow.getTime()) || !this.quotaAllowsRequest()) {
      return "completed";
    }
    const monthRevision = this.monthRevision;
    const monthTimerRevision = this.timerRevision;
    const monthEpoch = this.mutationEpoch;
    const monthRelayGeneration = this.relayConflictGeneration;
    const scheduledMonth = await this.options.requestScheduler.runBackground(
      () => {
        this.lastMonthAttemptAt = this.now().getTime();
        // One attempt settles the new day's read; a failure retries hourly.
        this.dayChangeReadOwed = false;
        return this.api.fetchMonth(monthWindow);
      },
      () =>
        this.monthResultRelevant(
          monthWindow,
          monthRevision,
          monthTimerRevision,
          monthEpoch,
          monthRelayGeneration,
        ) && this.quotaAllowsRequest(),
    );
    if (scheduledMonth.status === "skipped") {
      return "completed";
    }
    const month = scheduledMonth.value;
    this.recordQuota(month);
    if (
      !this.monthResultRelevant(
        monthWindow,
        monthRevision,
        monthTimerRevision,
        monthEpoch,
        monthRelayGeneration,
      )
    ) {
      return "completed";
    }
    if (!month.ok) {
      this.monthRefreshRequested = true;
      this.updateMonthState(markMonthRefreshFailed(this.monthState, monthWindow));
      this.commit(this.state);
      return "completed";
    }

    let reconciledMonth = replaceReconciledMonthEntries(
      this.monthState,
      month.data,
      monthWindow,
      // The read's start, not its return, bounds what it can have seen.
      new Date(this.lastMonthAttemptAt ?? this.now().getTime()).toISOString(),
      month.data.length >= 1_000,
    );
    if (current.data !== null) {
      reconciledMonth = applyMonthEntry(reconciledMonth, current.data, monthWindow);
    }
    this.monthRefreshRequested = false;
    this.updateMonthState(reconciledMonth);
    this.commit(this.state);
    return "completed";
  }

  refreshHistory(): Promise<void> {
    return this.history.refresh();
  }

  private yesterdayAt(generatedAt: string, periodWindow: PeriodWindow, enrich: boolean) {
    const window = yesterdayWindowAt(generatedAt, this.options.timezone);
    // On a month's first day yesterday can sit in both caches when the week
    // started last month; use whichever has synchronized.
    const sources: YesterdaySource[] = [];
    if (Date.parse(window.start) >= Date.parse(periodWindow.start)) {
      sources.push({
        availability: this.monthState.availability,
        partial: this.monthState.partial,
        synchronizedAt: this.monthState.synchronizedAt,
        entries: [...this.monthState.entries.values()],
      });
    }
    const history = this.history.sourceContaining(window.start);
    if (history !== null) sources.push(history);
    // Prefer complete over capped, then the most recent read, since either
    // cache can hold the newer edit regardless of how each ages.
    const rank = (candidate: YesterdaySource) => (candidate.partial ? 0 : 1);
    // A cache last synchronized before yesterday began never covered it.
    const source =
      sources
        .filter(
          (candidate) =>
            candidate.availability !== "unavailable" &&
            candidate.synchronizedAt !== null &&
            Date.parse(candidate.synchronizedAt) >= Date.parse(window.start),
        )
        .sort(
          (left, right) =>
            rank(right) - rank(left) ||
            Date.parse(right.synchronizedAt ?? "") - Date.parse(left.synchronizedAt ?? "") ||
            0,
        )[0] ?? unavailableYesterdaySource;
    return yesterdayProjection(
      window,
      source,
      enrich ? this.withOwnCachedDetails(this.state.current) : this.state.current,
      enrich ? this.projectDetails(source.entries) : ownDetailsOnly,
      this.endedWithoutStop,
    );
  }

  // A cached row for the running entry itself, in the same project, is the
  // best source for details the running-timer record omits; other entries of
  // the project are consulted only after it, as they may predate a rename.
  private withOwnCachedDetails<T extends CurrentEntry>(current: T | null): T | null {
    if (current === null || (current.projectName !== null && current.projectColor !== null)) {
      return current;
    }
    const rows = [
      this.state.entries.get(current.id),
      this.monthState.entries.get(current.id),
      ...this.history.entries(),
    ].filter(
      (row): row is NormalizedEntry =>
        row !== undefined && row.id === current.id && row.projectId === current.projectId,
    );
    let { projectName, projectColor } = current;
    for (const row of rows) {
      projectName ??= row.projectName;
      projectColor ??= fetchedDetails(row).projectColor;
    }
    return { ...current, projectName, projectColor };
  }

  private projectDetails(extra: Iterable<NormalizedEntry> = []): ProjectDetails {
    return projectDetailsFrom([
      this.state.entries.values(),
      this.monthState.entries.values(),
      this.history.entries(),
      extra,
    ]);
  }

  private periodAverage(includes: (start: string) => boolean) {
    const average = dailyAverage(
      [...this.monthState.entries.values()].filter((entry) => includes(entry.start)),
      this.options.timezone,
    );
    return {
      ...average,
      averageDailySeconds: this.monthState.partial ? null : average.averageDailySeconds,
    };
  }

  async drain(): Promise<void> {
    while (true) {
      await this.mutationTail;
      const confirmation = this.relayConfirmationTail;
      await confirmation;
      if (
        confirmation === this.relayConfirmationTail &&
        !this.commandActive &&
        !this.mutationActive &&
        !this.relayConfirmationActive
      ) {
        break;
      }
    }
    await this.options.requestScheduler.drain();
    await this.persistenceTail;
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  private monotonicNow(): number {
    return (this.options.monotonicNow ?? (() => performance.now()))();
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private window(now: Date): DayWindow {
    return dayWindowAt(now, this.options.timezone);
  }

  private periodWindow(now: string | Date): PeriodWindow {
    return periodWindowAt(now, this.options.timezone, this.options.weekStart);
  }

  private quotaAllowsRequest(): boolean {
    return this.options.quotaGate.allowsRequest?.(this.now().getTime()) !== false;
  }

  private backgroundRelevant(revision: number, epoch: number, relayGeneration: number): boolean {
    return this.quotaAllowsRequest() && !this.stale(revision, epoch, relayGeneration);
  }

  private monthRefreshDue(now: number): boolean {
    if (this.dayChangeReadOwed) {
      return true;
    }
    if (this.lastMonthAttemptAt === null) {
      return this.monthRefreshRequested;
    }
    return now - this.lastMonthAttemptAt >= monthRefreshIntervalMilliseconds;
  }

  private monthResultRelevant(
    window: PeriodWindow,
    revision: number,
    timerRevision: number,
    epoch: number,
    relayGeneration: number,
  ): boolean {
    return (
      !this.commandActive &&
      revision === this.monthRevision &&
      timerRevision === this.timerRevision &&
      epoch === this.mutationEpoch &&
      relayGeneration === this.relayConflictGeneration &&
      window.monthKey === this.monthState.monthKey
    );
  }

  private mergeMonthEntries(entries: readonly RichTogglEntry[], window: PeriodWindow): void {
    let next = this.monthState;
    for (const entry of entries) {
      next = applyMonthEntry(next, entry, window);
    }
    this.updateMonthState(next);
  }

  private updateMonthState(next: MonthState): void {
    if (next === this.monthState) {
      return;
    }
    this.monthState = next;
    this.monthRevision += 1;
  }

  private stale(revision: number, epoch: number, relayGeneration: number): boolean {
    return (
      this.commandActive ||
      revision !== this.timerRevision ||
      epoch !== this.mutationEpoch ||
      relayGeneration !== this.relayConflictGeneration
    );
  }

  private currentId(): string | null {
    return this.state.current?.id ?? null;
  }

  private recordQuota(result: ApiResult<unknown>): void {
    this.options.quotaGate.record(result, this.now().getTime());
  }

  private deferRelayConflict(message: RelaySnapshotMessage): void {
    this.pendingRelaySnapshot = message;
    this.relayConflictUnresolved = true;
    this.relayConflictGeneration += 1;
    this.commit(this.state, { confidence: "uncertain" });
    this.requestRelayConfirmation();
  }

  private resolveRelayConflict(): void {
    if (!this.relayConflictUnresolved && this.pendingRelaySnapshot === null) {
      return;
    }
    this.pendingRelaySnapshot = null;
    this.relayConflictUnresolved = false;
    this.relayConfirmationRequested = false;
    this.relayConflictGeneration += 1;
  }

  private commitRelayMessage(message: RelayMessage, window: DayWindow): void {
    this.updateMonthState(
      applyMonthRelayMessage(this.monthState, message, this.periodWindow(this.now())),
    );
    const next = applyRelayMessage(this.state, message, window);
    const confidence =
      this.ambiguousCreateUnresolved || this.relayConflictUnresolved ? "uncertain" : "confirmed";
    this.commit(next, { confidence });
  }

  private recordRelayCursor(cursor: RelayCursor): void {
    if (this.relayCursor === null || compareRelayCursors(cursor, this.relayCursor) > 0) {
      this.relayCursor = cursor;
    }
  }

  private confirmRestCurrent(nextState: ClientState, current: RichTogglEntry | null): ClientState {
    const previousCurrentId = this.state.current?.id ?? null;
    const pending = this.pendingRelaySnapshot;
    if (pending !== null) {
      this.recordRelayCursor(relayCursor(pending));
    }
    const currentId = current?.id ?? null;
    const alreadyOrderedByRelay =
      this.state.connection === "connected" &&
      this.confidence === "confirmed" &&
      this.protectedCurrentId === null &&
      !this.authoritativeIdle &&
      this.relayCursor !== null &&
      pending === null &&
      previousCurrentId === currentId;
    const pendingConfirmsCurrent =
      current !== null &&
      pending?.snapshot.status === "running" &&
      pending.snapshot.entryId === current.id;
    this.protectedCurrentId =
      alreadyOrderedByRelay || pendingConfirmsCurrent ? null : (current?.id ?? null);
    this.authoritativeIdle = current === null && !alreadyOrderedByRelay;
    this.resolveRelayConflict();
    return current === null && previousCurrentId !== null
      ? applyConfirmedStoppedId(nextState, previousCurrentId)
      : nextState;
  }

  private confirmLocalCurrent(nextState: ClientState, current: RichTogglEntry): void {
    const pending = this.pendingRelaySnapshot;
    const pendingConfirmsCurrent =
      pending?.snapshot.status === "running" && pending.snapshot.entryId === current.id;
    const alreadyOrderedByRelay =
      this.state.connection === "connected" &&
      this.confidence === "confirmed" &&
      pending === null &&
      !this.relayConflictUnresolved &&
      this.relayCursor !== null &&
      this.state.current?.id === current.id;
    this.authoritativeIdle = false;
    this.protectedCurrentId = pendingConfirmsCurrent || alreadyOrderedByRelay ? null : current.id;
    if (pendingConfirmsCurrent && pending !== null) {
      this.recordRelayCursor(relayCursor(pending));
      this.resolveRelayConflict();
    }
    if (nextState.current?.id !== current.id) {
      this.requestRelayConfirmation();
    }
  }

  private confirmStoppedEntry(entryId: string, nextState: ClientState): void {
    const alreadyOrderedByRelay =
      this.state.connection === "connected" &&
      this.confidence === "confirmed" &&
      nextState.current === null &&
      this.state.current === null &&
      !this.relayConflictUnresolved &&
      this.relayCursor !== null;
    if (this.protectedCurrentId === entryId) {
      this.protectedCurrentId = null;
    }
    this.authoritativeIdle = nextState.current === null && !alreadyOrderedByRelay;
    if (this.relayConflictUnresolved) {
      this.requestRelayConfirmation();
    }
  }

  private requestRelayConfirmation(): void {
    if (!this.relayConflictUnresolved) {
      return;
    }
    this.relayConfirmationRequested = true;
    if (this.commandActive || this.mutationActive || this.relayConfirmationActive) {
      return;
    }

    const requestedAt = this.now().getTime();
    if (this.options.quotaGate.allowsRequest?.(requestedAt) === false) {
      this.relayConfirmationRequested = false;
      this.commit(this.state, { confidence: "uncertain", error: "quota_exhausted" });
      return;
    }
    this.options.quotaGate.recordAttempt?.("current", requestedAt);
    this.relayConfirmationRequested = false;
    this.relayConfirmationActive = true;
    const mutationEpoch = this.mutationEpoch;
    const relayGeneration = this.relayConflictGeneration;
    const confirmation = Promise.resolve()
      .then(() => this.options.requestScheduler.runControl(() => this.api.fetchCurrent()))
      .then((current) => {
        this.recordQuota(current);
        if (
          mutationEpoch !== this.mutationEpoch ||
          relayGeneration !== this.relayConflictGeneration
        ) {
          this.relayConfirmationRequested = this.relayConflictUnresolved;
          return;
        }
        if (!current.ok) {
          this.relayConfirmationRequested = false;
          this.commit(this.state, { confidence: "uncertain", error: apiError(current) });
          return;
        }
        this.commitRestCurrent(current.data, this.window(this.now()));
      })
      .catch((error: unknown) => {
        this.options.log?.("relay_confirmation_failed", error);
        this.commit(this.state, { confidence: "uncertain", error: "request_failed" });
      })
      .finally(() => {
        this.relayConfirmationActive = false;
        if (this.relayConfirmationRequested) {
          this.requestRelayConfirmation();
        }
      });
    this.relayConfirmationTail = confirmation;
  }

  private commit(
    nextState: ClientState,
    updates: { confidence?: Confidence; error?: ControlErrorCode | null } = {},
  ): void {
    if (timerStateValue(this.state) !== timerStateValue(nextState)) {
      this.timerRevision += 1;
    }
    // A timer that ends without a confirmed stop entry here (stopped elsewhere,
    // found gone by a read) leaves its final duration unknown, so a previous
    // month that cached it running needs its next read.
    const endedId = this.state.current?.id;
    if (endedId !== undefined && nextState.current?.id !== endedId) {
      if (this.confirmedStopId !== endedId) {
        this.history.markEntryChanged(endedId);
        const ended = this.state.current;
        if (ended !== null && !this.deletedEntryIds.has(ended.id)) {
          // Only timers that started yesterday or later can still matter.
          const since = Date.parse(
            yesterdayWindowAt(this.timestamp(), this.options.timezone).start,
          );
          this.endedWithoutStop = [
            ...this.endedWithoutStop.filter((timer) => Date.parse(timer.start) >= since),
            { id: ended.id, start: ended.start, endedAt: this.timestamp() },
          ];
        }
      }
      this.confirmedStopId = null;
    }
    this.state = nextState;
    if (updates.confidence !== undefined) {
      this.confidence = updates.confidence;
    }
    if (updates.error !== undefined) {
      this.error = updates.error;
    }
    const generatedAt = this.timestamp();
    const view = this.viewAt(generatedAt);
    const snapshot = view.snapshot;
    const renderer = this.rendererStateFrom(view, generatedAt);
    try {
      this.options.publish?.(snapshot, renderer);
    } catch (error) {
      this.options.log?.("coordinator_publish_failed", error);
    }
    for (const subscriber of this.subscribers) {
      try {
        subscriber(snapshot);
      } catch (error) {
        this.options.log?.("coordinator_subscriber_failed", error);
      }
    }
  }

  private startMutation(work: () => Promise<CommandResult>): Promise<CommandResult> {
    this.commandActive = true;
    const result = Promise.resolve()
      .then(() => this.beginMutation())
      .then(work)
      .then((command) => {
        if (this.error === "command_busy") {
          this.commit(this.state, { error: command.error });
        }
        return command;
      });
    const settled = result.finally(() => {
      this.mutationActive = false;
      this.commandActive = false;
      if (this.relayConfirmationRequested) {
        this.requestRelayConfirmation();
      }
    });
    this.mutationTail = settled.then(
      () => undefined,
      () => undefined,
    );
    return settled;
  }

  private async beginMutation(): Promise<void> {
    if (this.relayConfirmationActive) {
      await this.relayConfirmationTail;
    }
    this.mutationEpoch += 1;
    this.mutationActive = true;
  }

  private async toggleNow(): Promise<CommandResult> {
    if (!(await this.ensureTrustedCurrent())) {
      return commandResult("failed", this.error ?? "state_unconfirmed");
    }
    return this.state.current === null ? this.resumeNow(null) : this.stopNow(true);
  }

  private async ensureTrustedCurrent(): Promise<boolean> {
    if (
      this.state.connection === "connected" &&
      this.confidence === "confirmed" &&
      !this.relayConflictUnresolved
    ) {
      return true;
    }
    const revision = this.timerRevision;
    const relayGeneration = this.relayConflictGeneration;
    const current = await this.options.requestScheduler.runControl(() => this.api.fetchCurrent());
    this.recordQuota(current);
    if (revision !== this.timerRevision || relayGeneration !== this.relayConflictGeneration) {
      const trusted = this.confidence === "confirmed" && !this.relayConflictUnresolved;
      if (!trusted) {
        this.commit(this.state, { error: "state_unconfirmed" });
      }
      return trusted;
    }
    if (!current.ok) {
      this.commit(this.state, {
        confidence: "uncertain",
        error: current.error === "request_failed" ? "state_unconfirmed" : apiError(current),
      });
      return false;
    }
    this.commitRestCurrent(current.data, this.window(this.now()));
    return true;
  }

  private commitRestCurrent(current: RichTogglEntry | null, window: DayWindow): void {
    let next = applyConfirmedCurrent(this.state, current, window, this.timestamp());
    if (next.connection === "offline") {
      next = setConnection(next, "stale");
    }
    next = this.confirmRestCurrent(next, current);
    this.ambiguousCreateUnresolved = false;
    this.commit(next, { confidence: "confirmed", error: null });
  }

  private async stopNow(alreadyTrusted = false): Promise<CommandResult> {
    if (!alreadyTrusted && !(await this.ensureTrustedCurrent())) {
      return commandResult("failed", this.error ?? "state_unconfirmed");
    }
    const target = this.state.current;
    if (target === null) {
      this.commit(this.state, { error: null });
      return commandResult("already_idle");
    }

    this.commit(setPending(this.state, "stopping"), { error: null });
    const stopped = await this.options.requestScheduler.runControl(() =>
      this.api.stopTimeEntry(target.workspaceId, target.id),
    );
    this.recordQuota(stopped);
    const window = this.window(this.now());
    if (stopped.ok) {
      this.updateMonthState(
        applyMonthEntry(this.monthState, stopped.data, this.periodWindow(this.now())),
      );
      this.history.applyConfirmedEntry(stopped.data);
      this.confirmedStopId = stopped.data.id;
      const next = setPending(applyRichStopResult(this.state, stopped.data, window), null);
      this.confirmStoppedEntry(target.id, next);
      this.commit(next, {
        confidence: this.relayConflictUnresolved ? "uncertain" : "confirmed",
        error: null,
      });
      void this.refreshPresets([stopped.data]);
      return commandResult("stopped");
    }

    if (stopped.status === 409) {
      const next = setPending(applyConfirmedStoppedId(this.state, target.id), null);
      this.confirmStoppedEntry(target.id, next);
      this.commit(next, {
        confidence: this.relayConflictUnresolved ? "uncertain" : "confirmed",
        error: null,
      });
      return commandResult("stopped");
    }

    if (stopped.status === 404) {
      const revision = this.timerRevision;
      const relayGeneration = this.relayConflictGeneration;
      const current = await this.options.requestScheduler.runControl(() => this.api.fetchCurrent());
      this.recordQuota(current);
      if (revision !== this.timerRevision || relayGeneration !== this.relayConflictGeneration) {
        return this.finishMissingStopFromCurrentState(target.id);
      }
      if (current.ok) {
        if (current.data?.id === target.id) {
          this.commitRestCurrent(current.data, window);
          this.commit(setPending(this.state, null), { error: "request_failed" });
          return commandResult("failed", "request_failed");
        }
        this.commitRestCurrent(current.data, window);
        const next = setPending(applyConfirmedStoppedId(this.state, target.id), null);
        this.commit(next, { error: null });
        return commandResult("stopped");
      }
      const error = current.error === "request_failed" ? "state_unconfirmed" : apiError(current);
      this.commit(setPending(this.state, null), { confidence: "uncertain", error });
      return commandResult("failed", error);
    }

    const error = apiError(stopped);
    this.commit(setPending(this.state, null), {
      ...(stopped.mayHaveSucceeded ? { confidence: "uncertain" as const } : {}),
      error,
    });
    return commandResult("failed", error);
  }

  private finishMissingStopFromCurrentState(entryId: string): CommandResult {
    if (this.state.current?.id === entryId) {
      this.commit(setPending(this.state, null), { error: "request_failed" });
      return commandResult("failed", "request_failed");
    }
    const next = setPending(applyConfirmedStoppedId(this.state, entryId), null);
    this.confirmStoppedEntry(entryId, next);
    this.commit(next, { error: null });
    return commandResult("stopped");
  }

  private async resumeNow(presetId: string | null): Promise<CommandResult> {
    if (this.state.current !== null) {
      this.commit(this.state, {
        ...(this.relayConflictUnresolved ? {} : { error: null }),
      });
      return commandResult("already_running");
    }
    if (this.confidence !== "confirmed" || this.relayConflictUnresolved) {
      const error = this.ambiguousCreateUnresolved ? "ambiguous_create" : "state_unconfirmed";
      this.commit(this.state, { error });
      return commandResult("failed", error);
    }
    const preset =
      presetId === null
        ? this.presets[0]
        : this.presets.find((candidate) => candidate.id === presetId);
    if (!preset) {
      const missingSelection = presetId !== null;
      this.commit(this.state, { error: missingSelection ? "preset_not_found" : null });
      return commandResult(
        missingSelection ? "failed" : "drawer_required",
        missingSelection ? "preset_not_found" : null,
      );
    }

    this.commit(setPending(this.state, "resuming"), { error: null });
    const activity = activityFromPreset(preset);
    const start = this.timestamp();
    const created = await this.options.requestScheduler.runControl(() =>
      this.api.createRunningEntry(activity, start),
    );
    this.recordQuota(created);
    const window = this.window(this.now());

    if (created.ok) {
      const currentId = this.currentId();
      const conflictingCurrent = currentId !== null && currentId !== created.data.id;
      const next = setPending(applyRichCreateResult(this.state, created.data, window), null);
      if (next.current?.id === created.data.id) {
        this.updateMonthState(
          applyMonthEntry(this.monthState, created.data, this.periodWindow(this.now())),
        );
        this.confirmLocalCurrent(next, created.data);
      }
      this.commit(next, {
        confidence: this.relayConflictUnresolved ? "uncertain" : "confirmed",
        error: null,
      });
      void this.refreshPresets([created.data]);
      if (conflictingCurrent) {
        await this.reconcileCurrentWithinMutation();
      }
      return commandResult("resumed");
    }

    if (!created.mayHaveSucceeded) {
      const error = apiError(created);
      this.commit(setPending(this.state, null), { error });
      return commandResult("failed", error);
    }

    const revision = this.timerRevision;
    const relayGeneration = this.relayConflictGeneration;
    const current = await this.options.requestScheduler.runControl(() => this.api.fetchCurrent());
    this.recordQuota(current);
    if (revision !== this.timerRevision || relayGeneration !== this.relayConflictGeneration) {
      if (this.confidence !== "confirmed") {
        this.ambiguousCreateUnresolved = true;
      }
      this.commit(setPending(this.state, null), {
        error: this.confidence === "confirmed" ? "request_failed" : "ambiguous_create",
      });
      if (this.confidence !== "confirmed") {
        return commandResult("failed", "ambiguous_create");
      }
      return commandResult("failed", "request_failed");
    }
    if (!current.ok) {
      this.ambiguousCreateUnresolved = true;
      this.commit(setPending(this.state, null), {
        confidence: "uncertain",
        error: "ambiguous_create",
      });
      return commandResult("failed", "ambiguous_create");
    }

    const matching = current.data !== null && matchesActivity(current.data, activity, start);
    this.commitRestCurrent(current.data, window);
    this.commit(setPending(this.state, null), { error: matching ? null : "request_failed" });
    if (matching && current.data !== null) {
      void this.refreshPresets([current.data]);
      return commandResult("resumed");
    }
    return commandResult("failed", "request_failed");
  }

  private async reconcileCurrentWithinMutation(): Promise<void> {
    const revision = this.timerRevision;
    const relayGeneration = this.relayConflictGeneration;
    const current = await this.options.requestScheduler.runControl(() => this.api.fetchCurrent());
    this.recordQuota(current);
    if (revision !== this.timerRevision || relayGeneration !== this.relayConflictGeneration) {
      return;
    }
    if (current.ok) {
      this.commitRestCurrent(current.data, this.window(this.now()));
    } else {
      this.commit(this.state, { confidence: "uncertain", error: apiError(current) });
    }
  }

  private async refreshPresets(entries: readonly RichTogglEntry[]): Promise<void> {
    const next = upsertPresets(
      this.presets,
      entries.map((entry) => ({ activity: entry, lastUsedAt: entry.start })),
    );
    if (JSON.stringify(next) === JSON.stringify(this.presets)) {
      return;
    }
    this.presets = next;
    this.commit(this.state);
    await this.persistPresetList(this.presets);
  }

  private persistPresetList(presets: readonly ResumePreset[]): Promise<void> {
    const saved = [...presets];
    const persistence = this.persistenceTail.then(() => this.options.persistPresets?.(saved));
    this.persistenceTail = persistence.then(
      () => undefined,
      () => undefined,
    );
    return persistence.catch((error: unknown) => {
      this.options.log?.("preset_persist_failed", error);
      if (JSON.stringify(saved) === JSON.stringify(this.presets)) {
        this.commit(this.state, { error: "request_failed" });
      }
    });
  }
}
