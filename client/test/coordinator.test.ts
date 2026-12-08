import type { RelayMessage } from "@toggl-waybar-live/shared";
import { describe, expect, it, vi } from "vitest";
import { type ControlSnapshot, controlFrameBytes } from "../src/control-protocol.js";
import { maximumProjectedControlSnapshotBytes } from "../src/control-snapshot.js";
import {
  ClientCoordinator,
  type ClientCoordinatorOptions,
  type CoordinatorApi,
} from "../src/coordinator.js";
import { drawerView } from "../src/drawer-view.js";
import type { ResumePreset } from "../src/presets.js";
import { createState, fitsRuntimeState, setConnection } from "../src/state.js";
import { type ApiResult, type RichTogglEntry, TogglApi } from "../src/toggl-api.js";
import {
  type CoordinatorRequestScheduler,
  TogglRequestScheduler,
} from "../src/toggl-request-scheduler.js";

const presetId = "11111111-1111-4111-8111-111111111111";
const now = new Date("2026-08-27T12:00:00Z");
const quota = { remaining: 50, resetsInSeconds: 600 };

function entry(overrides: Partial<RichTogglEntry> = {}): RichTogglEntry {
  return {
    id: "101",
    workspaceId: "202",
    userId: "303",
    projectId: "404",
    projectColor: "#c9806b",
    projectName: "Internal",
    description: "Review",
    start: now.toISOString(),
    stop: null,
    durationSeconds: null,
    taskId: null,
    taskName: null,
    tagIds: ["505"],
    tags: ["focus"],
    billable: false,
    updatedAt: null,
    ...overrides,
  };
}

function preset(overrides: Partial<ResumePreset> = {}): ResumePreset {
  return {
    id: presetId,
    workspaceId: "202",
    description: "Review",
    projectId: "404",
    taskId: null,
    tagIds: ["505"],
    tags: ["focus"],
    billable: false,
    projectColor: "#c9806b",
    projectName: "Internal",
    taskName: null,
    lastUsedAt: "2026-08-27T10:00:00Z",
    ...overrides,
  };
}

function success<T>(data: T): ApiResult<T> {
  return { ok: true, data, quota };
}

function failure(
  overrides: Partial<Extract<ApiResult<never>, { ok: false }>> = {},
): Extract<ApiResult<never>, { ok: false }> {
  return {
    ok: false,
    error: "request_failed",
    mayHaveSucceeded: false,
    permanent: false,
    quota,
    status: 500,
    ...overrides,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

function runningSnapshot(
  value: RichTogglEntry,
  eventCreatedAt = "2026-08-27T12:00:01Z",
  eventId = "10",
): RelayMessage {
  return {
    version: 1,
    type: "snapshot",
    snapshot: {
      status: "running",
      entryId: value.id,
      workspaceId: value.workspaceId,
      projectId: value.projectId,
      description: value.description,
      start: value.start,
      eventId,
      eventCreatedAt,
    },
  };
}

function idleSnapshot(eventCreatedAt: string, eventId = "11"): RelayMessage {
  return {
    version: 1,
    type: "snapshot",
    snapshot: {
      status: "idle",
      updatedAt: eventCreatedAt,
      eventId,
      eventCreatedAt,
    },
  };
}

function changed(value: RichTogglEntry, action: "created" | "updated" = "updated"): RelayMessage {
  return {
    version: 1,
    type: "entry.changed",
    change: { action, entry: value },
  };
}

function api(overrides: Partial<CoordinatorApi> = {}): CoordinatorApi {
  return {
    fetchToday: vi.fn(async () => success([])),
    fetchMonth: vi.fn(async () => success([])),
    fetchCurrent: vi.fn(async () => success(null)),
    createRunningEntry: vi.fn(async () => success(entry())),
    stopTimeEntry: vi.fn(async (_workspaceId, entryId) =>
      success(
        entry({
          id: entryId,
          stop: "2026-08-27T12:10:00Z",
          durationSeconds: 600,
        }),
      ),
    ),
    ...overrides,
  };
}

function immediateScheduler(): CoordinatorRequestScheduler {
  return {
    runControl: (operation) => operation(),
    runBackground: async (operation, stillRelevant) =>
      stillRelevant() ? { status: "completed", value: await operation() } : { status: "skipped" },
    drain: async () => undefined,
  };
}

function coordinator(
  apiValue: CoordinatorApi,
  options: {
    connected?: boolean;
    confidence?: "confirmed" | "uncertain";
    initialPresets?: ResumePreset[];
    initialCurrent?: RichTogglEntry | null;
    monotonicNow?: () => number;
    persistPresets?: (presets: readonly ResumePreset[]) => Promise<void>;
    quotaGate?: ClientCoordinatorOptions["quotaGate"];
    quotaRecord?: (result: ApiResult<unknown>, now: number) => void;
    requestScheduler?: CoordinatorRequestScheduler;
    now?: () => Date;
    weekStart?: number;
  } = {},
): ClientCoordinator {
  let initialState = createState("2026-08-27");
  if (options.connected ?? true) {
    initialState = setConnection(initialState, "connected");
  }
  const instance = new ClientCoordinator({
    api: apiValue,
    timezone: "Africa/Cairo",
    weekStart: options.weekStart ?? 0,
    quotaGate: options.quotaGate ?? { record: options.quotaRecord ?? vi.fn() },
    requestScheduler: options.requestScheduler ?? immediateScheduler(),
    now: options.now ?? (() => now),
    ...(options.monotonicNow === undefined ? {} : { monotonicNow: options.monotonicNow }),
    initialState,
    initialConfidence: options.confidence ?? "confirmed",
    initialPresets: options.initialPresets ?? [preset()],
    ...(options.persistPresets === undefined ? {} : { persistPresets: options.persistPresets }),
  });
  if (options.initialCurrent) {
    instance.applyRelay(runningSnapshot(options.initialCurrent));
  }
  return instance;
}

describe("client coordinator", () => {
  it("projects timezone, Today history, and locally observed week and month totals", async () => {
    const original = entry({
      id: "700",
      description: "Implement drawer",
      start: "2026-08-27T11:30:00Z",
      taskName: "Controls",
    });
    const stopped = entry({
      ...original,
      stop: "2026-08-27T12:00:00Z",
      durationSeconds: 1_800,
    });
    const instance = coordinator(api({ stopTimeEntry: vi.fn(async () => success(stopped)) }), {
      initialCurrent: original,
    });

    await expect(instance.stop()).resolves.toMatchObject({ outcome: "stopped" });

    expect(instance.snapshot()).toMatchObject({
      timezone: "Africa/Cairo",
      completedTodaySeconds: 1_800,
      todayEntries: [
        {
          id: "700",
          description: "Implement drawer",
          projectId: "404",
          projectName: "Internal",
          projectColor: "#c9806b",
          taskName: "Controls",
          start: "2026-08-27T11:30:00Z",
          stop: "2026-08-27T12:00:00Z",
          durationSeconds: 1_800,
        },
      ],
      todayEntryCount: 1,
      todayEntriesOmitted: 0,
      month: {
        availability: "unavailable",
        partial: false,
        key: "2026-08",
        completedSeconds: 1_800,
        currentContributes: false,
        synchronizedAt: null,
      },
      week: {
        availability: "unavailable",
        partial: false,
        key: "2026-08-23",
        completedSeconds: 1_800,
        currentContributes: false,
        synchronizedAt: null,
      },
    });
  });

  it("marks disconnected relay state unconfirmed until REST or relay confirms it", () => {
    const instance = coordinator(api());
    instance.setConnection("stale");
    expect(instance.snapshot().confidence).toBe("uncertain");
    instance.applyRelay(runningSnapshot(entry()));
    expect(instance.snapshot().confidence).toBe("confirmed");
  });

  it.each([
    ["running", runningSnapshot(entry(), "2026-08-27T12:00:01Z", "20")],
    ["idle", idleSnapshot("2026-08-27T12:00:01Z", "20")],
  ])("reconfirms ordinary %s state from the equal reconnect snapshot", (status, message) => {
    const fetchCurrent = vi.fn(async () => success(null));
    const instance = coordinator(api({ fetchCurrent }));

    instance.applyRelay(message);
    instance.setConnection("stale");
    instance.setConnection("connected");
    instance.applyRelay(message);

    expect(instance.snapshot()).toMatchObject({ status, confidence: "confirmed" });
    expect(fetchCurrent).not.toHaveBeenCalled();
  });

  it("suppresses Toggle from ingress monotonic time", async () => {
    const create = deferred<ApiResult<RichTogglEntry>>();
    const createRunningEntry = vi.fn(() => create.promise);
    const times = [100, 200];
    const instance = coordinator(api({ createRunningEntry }), {
      monotonicNow: () => times.shift() ?? 200,
    });

    const first = instance.toggle();
    const second = instance.toggle();
    await vi.waitFor(() => expect(createRunningEntry).toHaveBeenCalledTimes(1));
    create.resolve(success(entry()));

    await expect(first).resolves.toMatchObject({ outcome: "resumed" });
    await expect(second).resolves.toMatchObject({ outcome: "duplicate_suppressed" });
    expect(createRunningEntry).toHaveBeenCalledTimes(1);
  });

  it("rejects a concurrent worst-case command without adding it to the drain backlog", async () => {
    const initialCurrent = deferred<ApiResult<RichTogglEntry | null>>();
    const create = deferred<ApiResult<RichTogglEntry>>();
    const createConfirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi
      .fn()
      .mockImplementationOnce(() => initialCurrent.promise)
      .mockImplementationOnce(() => createConfirmation.promise);
    const createRunningEntry = vi.fn(() => create.promise);
    const stopTimeEntry = vi.fn();
    const times = [0, 1_000];
    const instance = coordinator(api({ fetchCurrent, createRunningEntry, stopTimeEntry }), {
      connected: false,
      confidence: "uncertain",
      monotonicNow: () => times.shift() ?? 1_000,
    });

    const first = instance.toggle();
    const second = instance.toggle();
    let drained = false;
    const draining = instance.drain().then(() => {
      drained = true;
    });

    await expect(second).resolves.toMatchObject({ outcome: "failed", error: "command_busy" });
    expect(drained).toBe(false);
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(1));
    initialCurrent.resolve(success(null));
    await vi.waitFor(() => expect(createRunningEntry).toHaveBeenCalledTimes(1));
    create.resolve(failure({ mayHaveSucceeded: true, status: null }));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(2));
    createConfirmation.resolve(success(entry()));

    await expect(first).resolves.toMatchObject({ outcome: "resumed" });
    await draining;
    expect(fetchCurrent).toHaveBeenCalledTimes(2);
    expect(createRunningEntry).toHaveBeenCalledTimes(1);
    expect(stopTimeEntry).not.toHaveBeenCalled();
  });

  it("responds before preset persistence settles while drain still waits for it", async () => {
    const persisted = deferred<void>();
    const persistPresets = vi.fn(() => persisted.promise);
    const instance = coordinator(api(), { persistPresets });

    const command = instance.resume();
    await vi.waitFor(() => expect(persistPresets).toHaveBeenCalledTimes(1));
    await expect(command).resolves.toMatchObject({ outcome: "resumed", error: null });

    let drained = false;
    const draining = instance.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    persisted.resolve(undefined);
    await draining;
    expect(drained).toBe(true);
  });

  it("drains an in-flight relay conflict confirmation", async () => {
    const confirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(null))
      .mockImplementationOnce(() => confirmation.promise);
    const instance = coordinator(api({ fetchCurrent }), {
      connected: false,
      confidence: "uncertain",
    });

    await instance.reconcile("current");
    instance.applyRelay(runningSnapshot(entry({ id: "700" }), "2026-08-27T12:00:01Z", "20"));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(2));

    let drained = false;
    const draining = instance.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    confirmation.resolve(success(null));
    await draining;
    expect(drained).toBe(true);
  });

  it("drains a mutation when Toggl never settles its requests", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const apiValue = new TogglApi(
        "private-test-token",
        async () => new Promise<Response>(() => undefined),
        "https://api.track.toggl.com",
        25,
      );
      const instance = coordinator(apiValue);

      const command = instance.resume();
      const draining = instance.drain();
      await vi.advanceTimersByTimeAsync(50);

      await expect(command).resolves.toMatchObject({
        outcome: "failed",
        error: "ambiguous_create",
      });
      await expect(draining).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("confirms stale state before choosing the Toggle action", async () => {
    const current = entry({ id: "400" });
    const confirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi.fn(() => confirmation.promise);
    const stopTimeEntry = vi.fn(async () =>
      success(entry({ ...current, stop: now.toISOString() })),
    );
    const instance = coordinator(api({ fetchCurrent, stopTimeEntry }), {
      connected: false,
      confidence: "uncertain",
    });

    const command = instance.toggle();
    expect(stopTimeEntry).not.toHaveBeenCalled();
    confirmation.resolve(success(current));
    await expect(command).resolves.toMatchObject({ outcome: "stopped" });
    expect(fetchCurrent).toHaveBeenCalledTimes(1);
    expect(stopTimeEntry).toHaveBeenCalledWith("202", "400");
  });

  it("uses a newer relay timer when stale Toggle confirmation resolves late", async () => {
    const confirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi.fn(() => confirmation.promise);
    const stopTimeEntry = vi.fn(async (_workspaceId, entryId) =>
      success(
        entry({
          id: entryId,
          stop: "2026-08-27T12:10:00Z",
          durationSeconds: 600,
        }),
      ),
    );
    const createRunningEntry = vi.fn(async () => success(entry()));
    const instance = coordinator(api({ fetchCurrent, stopTimeEntry, createRunningEntry }), {
      connected: false,
      confidence: "uncertain",
    });

    const command = instance.toggle();
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(1));
    instance.applyRelay(runningSnapshot(entry({ id: "700", description: "External" })));
    confirmation.resolve(success(null));

    await expect(command).resolves.toMatchObject({ outcome: "stopped" });
    expect(stopTimeEntry).toHaveBeenCalledWith("202", "700");
    expect(createRunningEntry).not.toHaveBeenCalled();
  });

  it("returns skipped when a relay or command supersedes background timer data", async () => {
    const first = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi.fn(() => first.promise);
    const instance = coordinator(api({ fetchCurrent }), { initialPresets: [] });
    const reconciliation = instance.reconcile("current");
    instance.applyRelay(runningSnapshot(entry({ id: "external" })));
    first.resolve(success(null));
    await expect(reconciliation).resolves.toBe("skipped");
    expect(instance.snapshot().current?.id).toBe("external");

    const second = deferred<ApiResult<RichTogglEntry | null>>();
    fetchCurrent.mockImplementationOnce(() => second.promise);
    const nextReconciliation = instance.reconcile("current");
    const stop = instance.stop();
    second.resolve(success(null));
    await expect(nextReconciliation).resolves.toBe("skipped");
    await stop;
  });

  it("does not start background reconciliation while a mutation is accepted", async () => {
    const created = deferred<ApiResult<RichTogglEntry>>();
    const fetchCurrent = vi.fn(async () => success(null));
    const instance = coordinator(
      api({ createRunningEntry: vi.fn(() => created.promise), fetchCurrent }),
    );

    const command = instance.resume();
    await vi.waitFor(() => expect(instance.snapshot().pending).toBe("resuming"));
    await expect(instance.reconcile("current")).resolves.toBe("skipped");
    expect(fetchCurrent).not.toHaveBeenCalled();
    created.resolve(success(entry()));
    await command;
  });

  it("rejects a stale idle snapshot with an equal server timestamp after a successful create", async () => {
    const created = entry();
    const createRunningEntry = vi.fn(async () => success(created));
    const instance = coordinator(
      api({ createRunningEntry, fetchCurrent: vi.fn(async () => success(created)) }),
    );

    await expect(instance.resume()).resolves.toMatchObject({ outcome: "resumed" });
    instance.applyRelay(idleSnapshot("2026-08-27T12:00:00Z"));

    expect(instance.snapshot().current?.id).toBe("101");
    await expect(instance.resume()).resolves.toMatchObject({ outcome: "already_running" });
    expect(createRunningEntry).toHaveBeenCalledTimes(1);
  });

  it("rejects a stale running snapshot and its pair despite a later server timestamp", async () => {
    const created = entry();
    const createRunningEntry = vi.fn(async () => success(entry()));
    const stale = entry({
      id: "700",
      description: "Earlier external timer",
      start: "2026-08-27T11:00:00Z",
    });
    const instance = coordinator(
      api({ createRunningEntry, fetchCurrent: vi.fn(async () => success(created)) }),
    );

    await instance.resume();
    instance.applyRelay(runningSnapshot(stale, "2026-08-27T13:00:00Z"));
    instance.applyRelay(changed(stale, "created"));

    expect(instance.snapshot().current?.id).toBe("101");
    await expect(instance.resume()).resolves.toMatchObject({ outcome: "already_running" });
    expect(createRunningEntry).toHaveBeenCalledTimes(1);
  });

  it("confirms a running snapshot after authoritative startup idle before applying it", async () => {
    const stale = entry({ id: "700", description: "Delayed stale timer" });
    const genuine = entry({ id: "800", description: "New external timer" });
    const staleConfirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const genuineConfirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(null))
      .mockImplementationOnce(() => staleConfirmation.promise)
      .mockImplementationOnce(() => genuineConfirmation.promise);
    const instance = coordinator(api({ fetchCurrent }), {
      connected: false,
      confidence: "uncertain",
    });

    await instance.reconcile("current");
    instance.setConnection("connected");
    instance.applyRelay(runningSnapshot(stale, "2026-08-27T12:00:01Z", "20"));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(2));
    expect(instance.snapshot()).toMatchObject({ current: null, confidence: "uncertain" });

    staleConfirmation.resolve(success(null));
    await vi.waitFor(() =>
      expect(instance.snapshot()).toMatchObject({ current: null, confidence: "confirmed" }),
    );
    instance.applyRelay(runningSnapshot(stale, "2026-08-27T12:00:01Z", "20"));
    await Promise.resolve();
    expect(fetchCurrent).toHaveBeenCalledTimes(2);

    instance.applyRelay(runningSnapshot(genuine, "2026-08-27T12:00:02Z", "21"));
    instance.applyRelay(changed(genuine, "created"));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(3));
    expect(instance.snapshot()).toMatchObject({ current: null, confidence: "uncertain" });

    genuineConfirmation.resolve(success(genuine));
    await vi.waitFor(() =>
      expect(instance.snapshot()).toMatchObject({
        current: { id: genuine.id },
        confidence: "confirmed",
      }),
    );
    expect(fetchCurrent).toHaveBeenCalledTimes(3);
  });

  it("releases an authoritative idle fence when the relay echoes idle", async () => {
    const original = entry({ id: "700", description: "Previous timer" });
    const external = entry({ id: "800", description: "New external timer" });
    const fetchCurrent = vi.fn(async () => success(null));
    const instance = coordinator(api({ fetchCurrent }), {
      connected: false,
      confidence: "uncertain",
    });

    instance.applyRelay(runningSnapshot(original, "2026-08-27T12:00:00Z", "19"));
    await instance.reconcile("current");
    instance.setConnection("connected");
    instance.applyRelay(idleSnapshot("2026-08-27T12:00:01Z", "20"));
    instance.applyRelay(runningSnapshot(external, "2026-08-27T12:00:02Z", "21"));
    instance.applyRelay(changed(external, "created"));

    expect(instance.snapshot()).toMatchObject({
      current: { id: external.id },
      confidence: "confirmed",
    });
    expect(fetchCurrent).toHaveBeenCalledTimes(1);
  });

  it("does not re-arm a healthy relay-ordered idle state during REST reconciliation", async () => {
    const external = entry({ id: "800", description: "New external timer" });
    const fetchCurrent = vi.fn(async () => success(null));
    const instance = coordinator(api({ fetchCurrent }));

    instance.applyRelay(idleSnapshot("2026-08-27T12:00:01Z", "20"));
    await instance.reconcile("current");
    instance.applyRelay(runningSnapshot(external, "2026-08-27T12:00:02Z", "21"));

    expect(instance.snapshot().current?.id).toBe(external.id);
    expect(fetchCurrent).toHaveBeenCalledTimes(1);
  });

  it("fences a disconnected REST match before accepting a newer relay snapshot", async () => {
    const original = entry({ id: "700", description: "Original" });
    const delayed = entry({ id: "800", description: "Delayed timer" });
    const confirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(original))
      .mockImplementationOnce(() => confirmation.promise);
    const instance = coordinator(api({ fetchCurrent }), { initialCurrent: original });

    instance.setConnection("stale");
    await instance.reconcile("current");
    instance.setConnection("connected");
    instance.applyRelay(runningSnapshot(delayed, "2026-08-27T12:00:02Z", "21"));

    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(2));
    expect(instance.snapshot()).toMatchObject({
      current: { id: original.id },
      confidence: "uncertain",
    });
    confirmation.resolve(success(original));
    await vi.waitFor(() =>
      expect(instance.snapshot()).toMatchObject({
        current: { id: original.id },
        confidence: "confirmed",
      }),
    );
  });

  it("releases a disconnected REST fence on the equal running relay echo", async () => {
    const original = entry({ id: "700", description: "Original" });
    const replacement = entry({ id: "800", description: "Replacement" });
    const fetchCurrent = vi.fn(async () => success(original));
    const instance = coordinator(api({ fetchCurrent }), { initialCurrent: original });

    instance.setConnection("stale");
    await instance.reconcile("current");
    instance.setConnection("connected");
    instance.applyRelay(runningSnapshot(original));
    instance.applyRelay(runningSnapshot(replacement, "2026-08-27T12:00:02Z", "21"));

    expect(instance.snapshot()).toMatchObject({
      current: { id: replacement.id },
      confidence: "confirmed",
    });
    expect(fetchCurrent).toHaveBeenCalledTimes(1);
  });

  it("coalesces an in-flight conflict check onto the newest relay candidate", async () => {
    const first = entry({ id: "700", description: "First candidate" });
    const latest = entry({ id: "800", description: "Latest candidate" });
    const firstConfirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const latestConfirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(null))
      .mockImplementationOnce(() => firstConfirmation.promise)
      .mockImplementationOnce(() => latestConfirmation.promise);
    const instance = coordinator(api({ fetchCurrent }), {
      connected: false,
      confidence: "uncertain",
    });

    await instance.reconcile("current");
    instance.applyRelay(runningSnapshot(first, "2026-08-27T12:00:01Z", "20"));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(2));
    instance.applyRelay(runningSnapshot(latest, "2026-08-27T12:00:02Z", "21"));

    firstConfirmation.resolve(success(first));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(3));
    latestConfirmation.resolve(success(latest));

    await vi.waitFor(() =>
      expect(instance.snapshot()).toMatchObject({
        current: { id: latest.id },
        confidence: "confirmed",
      }),
    );
    expect(fetchCurrent).toHaveBeenCalledTimes(3);
  });

  it("does not retry a failed confirmation for the same relay cursor", async () => {
    const stale = entry({ id: "700", description: "Delayed stale timer" });
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(null))
      .mockResolvedValueOnce(failure())
      .mockResolvedValueOnce(success(null));
    const instance = coordinator(api({ fetchCurrent }), {
      connected: false,
      confidence: "uncertain",
    });

    await instance.reconcile("current");
    instance.setConnection("connected");
    const delayed = runningSnapshot(stale, "2026-08-27T12:00:01Z", "20");
    instance.applyRelay(delayed);
    await vi.waitFor(() => expect(instance.snapshot().error).toBe("request_failed"));

    instance.applyRelay(delayed);
    instance.setConnection("stale");
    instance.setConnection("connected");
    await Promise.resolve();
    expect(fetchCurrent).toHaveBeenCalledTimes(2);

    await expect(instance.stop()).resolves.toMatchObject({ outcome: "already_idle" });
    expect(fetchCurrent).toHaveBeenCalledTimes(3);
  });

  it("does not auto-retry after a command shares a failed confirmation", async () => {
    const stale = entry({ id: "700", description: "Delayed stale timer" });
    const automatic = deferred<ApiResult<RichTogglEntry | null>>();
    const explicit = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(null))
      .mockImplementationOnce(() => automatic.promise)
      .mockImplementationOnce(() => explicit.promise);
    const instance = coordinator(api({ fetchCurrent }), {
      connected: false,
      confidence: "uncertain",
    });

    await instance.reconcile("current");
    instance.setConnection("connected");
    instance.applyRelay(runningSnapshot(stale, "2026-08-27T12:00:01Z", "20"));
    const command = instance.stop();
    automatic.resolve(failure());
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(3));
    explicit.resolve(failure());

    await expect(command).resolves.toMatchObject({ outcome: "failed", error: "state_unconfirmed" });
    await instance.drain();
    expect(fetchCurrent).toHaveBeenCalledTimes(3);
  });

  it("blocks Resume after a bare protected-current stop until confirmation", async () => {
    const original = entry({ id: "600", description: "Original" });
    const confirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(original))
      .mockImplementationOnce(() => confirmation.promise);
    const createRunningEntry = vi.fn(async () => success(entry()));
    const instance = coordinator(api({ fetchCurrent, createRunningEntry }), {
      connected: false,
      confidence: "uncertain",
    });

    await instance.reconcile("current");
    instance.setConnection("connected");
    instance.applyRelay(
      changed({ ...original, stop: "2026-08-27T12:10:00Z", durationSeconds: 600 }),
    );
    const command = instance.resume();
    expect(instance.snapshot().confidence).toBe("uncertain");
    expect(createRunningEntry).not.toHaveBeenCalled();
    confirmation.resolve(failure());

    await expect(command).resolves.toMatchObject({ outcome: "failed", error: "state_unconfirmed" });
    expect(createRunningEntry).not.toHaveBeenCalled();
  });

  it("does not spend the quota reserve on relay conflict confirmation", async () => {
    const stale = entry({ id: "700", description: "Delayed stale timer" });
    const fetchCurrent = vi.fn(async () => success(null));
    const allowsRequest = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const recordAttempt = vi.fn();
    const instance = coordinator(api({ fetchCurrent }), {
      connected: false,
      confidence: "uncertain",
      quotaGate: { allowsRequest, record: vi.fn(), recordAttempt },
    });

    await instance.reconcile("current");
    const delayed = runningSnapshot(stale, "2026-08-27T12:00:01Z", "20");
    instance.applyRelay(delayed);
    instance.applyRelay(delayed);

    expect(instance.snapshot()).toMatchObject({
      current: null,
      confidence: "uncertain",
      error: "quota_exhausted",
    });
    expect(fetchCurrent).toHaveBeenCalledTimes(1);
    expect(allowsRequest).toHaveBeenCalledTimes(2);
    expect(recordAttempt).not.toHaveBeenCalled();
  });

  it.each([
    ["standalone reconnect", false],
    ["create-before-stop", true],
  ])("retains a %s switch candidate until REST confirms it", async (_scenario, includeCreate) => {
    const original = entry({ id: "600", description: "Original" });
    const replacement = entry({ id: "700", description: "Replacement" });
    const preStopConfirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const switchConfirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(original))
      .mockImplementationOnce(() => preStopConfirmation.promise)
      .mockImplementationOnce(() => switchConfirmation.promise);
    const instance = coordinator(api({ fetchCurrent }), {
      connected: false,
      confidence: "uncertain",
    });

    await instance.reconcile("current");
    instance.setConnection("connected");
    instance.applyRelay(runningSnapshot(replacement, "2026-08-27T12:10:00Z", "30"));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(2));
    if (includeCreate) {
      instance.applyRelay(changed(replacement, "created"));
    }
    instance.applyRelay(
      changed(
        entry({
          ...original,
          stop: "2026-08-27T12:10:00Z",
          durationSeconds: 600,
        }),
      ),
    );

    expect(instance.snapshot()).toMatchObject({ current: null, confidence: "uncertain" });

    preStopConfirmation.resolve(success(original));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(3));
    switchConfirmation.resolve(success(replacement));
    await vi.waitFor(() =>
      expect(instance.snapshot()).toMatchObject({
        current: { id: replacement.id },
        confidence: "confirmed",
      }),
    );
    instance.applyRelay(runningSnapshot(replacement, "2026-08-27T12:10:00Z", "30"));
    expect(fetchCurrent).toHaveBeenCalledTimes(3);
  });

  it("shares an active relay confirmation with an admitted command", async () => {
    const original = entry({ id: "600", description: "Original" });
    const replacement = entry({ id: "700", description: "Replacement" });
    const confirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(original))
      .mockImplementationOnce(() => confirmation.promise);
    const stopTimeEntry = vi.fn(async (_workspaceId, entryId) =>
      success(
        entry({
          id: entryId,
          stop: "2026-08-27T12:11:00Z",
          durationSeconds: 60,
        }),
      ),
    );
    const instance = coordinator(api({ fetchCurrent, stopTimeEntry }), {
      connected: false,
      confidence: "uncertain",
    });

    await instance.reconcile("current");
    instance.setConnection("connected");
    instance.applyRelay(runningSnapshot(replacement, "2026-08-27T12:10:00Z", "30"));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(2));

    const command = instance.toggle();
    confirmation.resolve(success(replacement));

    await expect(command).resolves.toMatchObject({ outcome: "stopped" });
    expect(fetchCurrent).toHaveBeenCalledTimes(2);
    expect(stopTimeEntry).toHaveBeenCalledWith(replacement.workspaceId, replacement.id);
  });

  it("does not hold a command behind confirmations for newer relay candidates", async () => {
    const original = entry({ id: "600", description: "Original" });
    const first = entry({ id: "700", description: "First candidate" });
    const second = entry({ id: "800", description: "Second candidate" });
    const latest = entry({ id: "900", description: "Latest candidate" });
    const joined = deferred<ApiResult<RichTogglEntry | null>>();
    const explicit = deferred<ApiResult<RichTogglEntry | null>>();
    const trailing = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(original))
      .mockImplementationOnce(() => joined.promise)
      .mockImplementationOnce(() => explicit.promise)
      .mockImplementationOnce(() => trailing.promise);
    const stopTimeEntry = vi.fn();
    const instance = coordinator(api({ fetchCurrent, stopTimeEntry }), {
      connected: false,
      confidence: "uncertain",
    });

    await instance.reconcile("current");
    instance.setConnection("connected");
    instance.applyRelay(runningSnapshot(first, "2026-08-27T12:10:00Z", "30"));
    const command = instance.toggle();
    instance.applyRelay(runningSnapshot(second, "2026-08-27T12:10:01Z", "31"));
    joined.resolve(success(first));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(3));
    instance.applyRelay(runningSnapshot(latest, "2026-08-27T12:10:02Z", "32"));
    explicit.resolve(success(second));

    await expect(command).resolves.toMatchObject({ outcome: "failed", error: "state_unconfirmed" });
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(4));
    expect(stopTimeEntry).not.toHaveBeenCalled();
    trailing.resolve(success(latest));
    await instance.drain();
    expect(instance.snapshot().current?.id).toBe(latest.id);
  });

  it("accepts a newer relay echo after a successful create", async () => {
    const created = entry();
    const instance = coordinator(api({ createRunningEntry: vi.fn(async () => success(created)) }));

    await instance.resume();
    instance.setConnection("stale");
    instance.applyRelay(runningSnapshot(created, "2026-08-27T12:00:01Z"));

    expect(instance.snapshot()).toMatchObject({
      confidence: "confirmed",
      current: { id: created.id },
    });
  });

  it("does not re-arm a local create after its relay echo already arrived", async () => {
    const created = entry();
    const external = entry({ id: "700", description: "Later external timer" });
    const creation = deferred<ApiResult<RichTogglEntry>>();
    const fetchCurrent = vi.fn(async () => success(external));
    const instance = coordinator(
      api({ createRunningEntry: vi.fn(() => creation.promise), fetchCurrent }),
    );

    instance.applyRelay(idleSnapshot("2026-08-27T11:59:59Z", "19"));
    const command = instance.resume();
    await vi.waitFor(() => expect(instance.snapshot().pending).toBe("resuming"));
    instance.applyRelay(runningSnapshot(created, "2026-08-27T12:00:01Z", "20"));
    creation.resolve(success(created));
    await command;

    instance.applyRelay(runningSnapshot(external, "2026-08-27T12:00:02Z", "21"));
    expect(instance.snapshot().current?.id).toBe(external.id);
    expect(fetchCurrent).not.toHaveBeenCalled();
  });

  it("re-arms a local create fence when its relay echo predates a disconnect", async () => {
    const created = entry();
    const external = entry({ id: "700", description: "Delayed external timer" });
    const creation = deferred<ApiResult<RichTogglEntry>>();
    const confirmation = deferred<ApiResult<RichTogglEntry | null>>();
    const fetchCurrent = vi.fn(() => confirmation.promise);
    const instance = coordinator(
      api({ createRunningEntry: vi.fn(() => creation.promise), fetchCurrent }),
    );

    const command = instance.resume();
    await vi.waitFor(() => expect(instance.snapshot().pending).toBe("resuming"));
    instance.applyRelay(runningSnapshot(created, "2026-08-27T12:00:01Z", "20"));
    instance.setConnection("stale");
    creation.resolve(success(created));
    await command;
    instance.setConnection("connected");
    instance.applyRelay(runningSnapshot(external, "2026-08-27T12:00:02Z", "21"));

    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(1));
    expect(instance.snapshot()).toMatchObject({
      current: { id: created.id },
      confidence: "uncertain",
    });
    confirmation.resolve(success(created));
    await instance.drain();
    expect(instance.snapshot().current?.id).toBe(created.id);
  });

  it("does not re-arm a local stop after its relay echo already arrived", async () => {
    const original = entry();
    const stopped = entry({
      stop: "2026-08-27T12:10:00Z",
      durationSeconds: 600,
    });
    const external = entry({ id: "700", description: "Later external timer" });
    const stopResult = deferred<ApiResult<RichTogglEntry>>();
    const fetchCurrent = vi.fn(async () => success(external));
    const instance = coordinator(
      api({ stopTimeEntry: vi.fn(() => stopResult.promise), fetchCurrent }),
    );

    instance.applyRelay(runningSnapshot(original, "2026-08-27T12:00:00Z", "19"));
    const command = instance.stop();
    await vi.waitFor(() => expect(instance.snapshot().pending).toBe("stopping"));
    instance.applyRelay(idleSnapshot("2026-08-27T12:00:01Z", "20"));
    instance.applyRelay(changed(stopped));
    stopResult.resolve(success(stopped));
    await command;

    instance.applyRelay(runningSnapshot(external, "2026-08-27T12:00:02Z", "21"));
    expect(instance.snapshot().current?.id).toBe(external.id);
    expect(fetchCurrent).not.toHaveBeenCalled();
  });

  it("uses the matching echo cursor to accept a later realtime switch", async () => {
    const created = entry();
    const external = entry({
      id: "700",
      description: "Later external timer",
      start: "2026-08-27T12:10:00Z",
    });
    const instance = coordinator(
      api({
        createRunningEntry: vi.fn(async () => success(created)),
        fetchCurrent: vi.fn(async () => success(created)),
      }),
    );

    await instance.resume();
    instance.applyRelay(runningSnapshot(created, "2026-08-27T12:05:00Z", "20"));
    await instance.reconcile("current");
    instance.applyRelay(runningSnapshot(external, "2026-08-27T12:05:00Z", "21"));
    instance.applyRelay(changed(external, "created"));

    expect(instance.snapshot().current?.id).toBe(external.id);
  });

  it("fences conflicting snapshots after a successful REST current check without comparing clocks", async () => {
    const current = entry({ id: "800", description: "REST current" });
    const instance = coordinator(api({ fetchCurrent: vi.fn(async () => success(current)) }), {
      connected: false,
      confidence: "uncertain",
    });

    await expect(instance.reconcile("current")).resolves.toBe("completed");
    instance.applyRelay(idleSnapshot("2099-08-27T11:59:59Z"));

    expect(instance.snapshot().current?.id).toBe(current.id);
  });

  it("tombstones the prior current when REST confirms idle", async () => {
    const current = entry({ id: "800", description: "REST current" });
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(success(current))
      .mockResolvedValueOnce(success(null));
    const instance = coordinator(api({ fetchCurrent }), {
      connected: false,
      confidence: "uncertain",
    });

    await instance.reconcile("current");
    await instance.reconcile("current");
    instance.applyRelay(runningSnapshot(current, "2099-08-27T11:59:59Z", "999"));

    expect(instance.snapshot().current).toBeNull();
  });

  it("preserves an externally started timer across a late local stop result", async () => {
    const stopped = deferred<ApiResult<RichTogglEntry>>();
    const original = entry({ id: "101" });
    const external = entry({ id: "202", description: "External" });
    const instance = coordinator(api({ stopTimeEntry: vi.fn(() => stopped.promise) }), {
      initialCurrent: original,
    });

    const command = instance.stop();
    await vi.waitFor(() => expect(instance.snapshot().pending).toBe("stopping"));
    instance.applyRelay(runningSnapshot(external, "2026-08-27T12:00:02Z", "11"));
    instance.applyRelay(changed(external, "created"));
    stopped.resolve(success(entry({ ...original, stop: now.toISOString(), durationSeconds: 1 })));

    await expect(command).resolves.toMatchObject({ outcome: "stopped" });
    expect(instance.snapshot().current?.id).toBe("202");
  });

  it("discards conflict reconciliation when a newer relay timer arrives", async () => {
    const created = deferred<ApiResult<RichTogglEntry>>();
    const reconciliation = deferred<ApiResult<RichTogglEntry | null>>();
    const external = entry({ id: "202", description: "External" });
    const newer = entry({ id: "203", description: "Newer external" });
    const fetchCurrent = vi.fn(() => reconciliation.promise);
    const instance = coordinator(
      api({ createRunningEntry: vi.fn(() => created.promise), fetchCurrent }),
    );

    const command = instance.resume();
    await vi.waitFor(() => expect(instance.snapshot().pending).toBe("resuming"));
    instance.applyRelay(runningSnapshot(external));
    created.resolve(success(entry({ id: "303" })));
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(1));
    instance.applyRelay(runningSnapshot(newer, "2026-08-27T12:00:02Z", "11"));
    instance.applyRelay(changed(newer, "created"));
    reconciliation.resolve(success(external));

    await expect(command).resolves.toMatchObject({ outcome: "resumed" });
    expect(instance.snapshot().current?.id).toBe("203");
    expect(fetchCurrent).toHaveBeenCalledTimes(1);
  });

  it("lets a stop webhook beat a delayed successful create response", async () => {
    const created = deferred<ApiResult<RichTogglEntry>>();
    const running = entry({ id: "303" });
    const instance = coordinator(api({ createRunningEntry: vi.fn(() => created.promise) }));

    const command = instance.resume();
    await vi.waitFor(() => expect(instance.snapshot().pending).toBe("resuming"));
    instance.applyRelay(
      changed({
        ...running,
        stop: "2026-08-27T12:00:01Z",
        durationSeconds: 1,
      }),
    );
    created.resolve(success(running));

    await expect(command).resolves.toMatchObject({ outcome: "resumed" });
    expect(instance.snapshot()).toMatchObject({
      current: null,
      month: { completedSeconds: 1 },
    });
    instance.applyRelay(changed(running));
    expect(instance.snapshot()).toMatchObject({
      current: null,
      month: { completedSeconds: 1 },
    });
    instance.applyRelay(runningSnapshot(running));
    expect(instance.snapshot()).toMatchObject({
      current: null,
      month: { completedSeconds: 1 },
    });
  });

  it("makes webhook echoes idempotent and rejects late resurrection after local stop", async () => {
    const original = entry();
    const instance = coordinator(api(), { initialCurrent: original });
    await instance.stop();
    expect(instance.snapshot().current).toBeNull();

    instance.applyRelay(runningSnapshot(original));
    expect(instance.snapshot().current).toBeNull();
  });

  it.each([409, 404])("converges stop status %i through its required path", async (status) => {
    const fetchCurrent = vi.fn(async () => success(null));
    const stopTimeEntry = vi.fn(async () => failure({ status }));
    const instance = coordinator(api({ fetchCurrent, stopTimeEntry }), {
      initialCurrent: entry(),
    });

    await expect(instance.stop()).resolves.toMatchObject({ outcome: "stopped", error: null });
    expect(instance.snapshot().current).toBeNull();
    expect(fetchCurrent).toHaveBeenCalledTimes(status === 404 ? 1 : 0);
  });

  it("tombstones Stop 404 when current reconciliation finds a different timer", async () => {
    const current = deferred<ApiResult<RichTogglEntry | null>>();
    const original = entry({ id: "101" });
    const external = entry({ id: "202", description: "External" });
    const instance = coordinator(
      api({
        stopTimeEntry: vi.fn(async () => failure({ status: 404 })),
        fetchCurrent: vi.fn(() => current.promise),
      }),
      { initialCurrent: original },
    );

    const command = instance.stop();
    await vi.waitFor(() => expect(instance.snapshot().pending).toBe("stopping"));
    current.resolve(success(external));

    await expect(command).resolves.toMatchObject({ outcome: "stopped", error: null });
    expect(instance.snapshot().current?.id).toBe("202");
    instance.applyRelay(runningSnapshot(original));
    expect(instance.snapshot().current?.id).toBe("202");
  });

  it("fails Stop 404 when current reconciliation still finds the target", async () => {
    const original = entry({ id: "101" });
    const instance = coordinator(
      api({
        stopTimeEntry: vi.fn(async () => failure({ status: 404 })),
        fetchCurrent: vi.fn(async () => success(original)),
      }),
      { initialCurrent: original },
    );

    await expect(instance.stop()).resolves.toMatchObject({
      outcome: "failed",
      error: "request_failed",
    });
    expect(instance.snapshot().current?.id).toBe("101");
  });

  it("discards a late Stop 404 current result after a newer relay timer", async () => {
    const current = deferred<ApiResult<RichTogglEntry | null>>();
    const original = entry({ id: "101" });
    const external = entry({ id: "202", description: "External" });
    const instance = coordinator(
      api({
        stopTimeEntry: vi.fn(async () => failure({ status: 404 })),
        fetchCurrent: vi.fn(() => current.promise),
      }),
      { initialCurrent: original },
    );

    const command = instance.stop();
    await vi.waitFor(() => expect(instance.snapshot().pending).toBe("stopping"));
    instance.applyRelay(runningSnapshot(external, "2026-08-27T12:00:02Z", "11"));
    instance.applyRelay(changed(external, "created"));
    current.resolve(success(null));

    await expect(command).resolves.toMatchObject({ outcome: "stopped", error: null });
    expect(instance.snapshot().current?.id).toBe("202");
    instance.applyRelay(runningSnapshot(original));
    expect(instance.snapshot().current?.id).toBe("202");
  });

  it("checks an ambiguous create exactly once and accepts a matching running activity", async () => {
    const matching = entry();
    const fetchCurrent = vi.fn(async () => success(matching));
    const createRunningEntry = vi.fn(async () => failure({ mayHaveSucceeded: true, status: null }));
    const instance = coordinator(api({ createRunningEntry, fetchCurrent }));

    await expect(instance.resume()).resolves.toMatchObject({ outcome: "resumed" });
    expect(fetchCurrent).toHaveBeenCalledTimes(1);
    expect(instance.snapshot()).toMatchObject({ confidence: "confirmed", error: null });
  });

  it("discards ambiguous-create confirmation after a newer relay timer", async () => {
    const current = deferred<ApiResult<RichTogglEntry | null>>();
    const external = entry({ id: "999", description: "External" });
    const instance = coordinator(
      api({
        createRunningEntry: vi.fn(async () => failure({ mayHaveSucceeded: true })),
        fetchCurrent: vi.fn(() => current.promise),
      }),
    );

    const command = instance.resume();
    await vi.waitFor(() => expect(instance.snapshot().pending).toBe("resuming"));
    instance.applyRelay(runningSnapshot(external));
    current.resolve(success(entry()));

    await expect(command).resolves.toMatchObject({
      outcome: "failed",
      error: "request_failed",
    });
    expect(instance.snapshot().current?.id).toBe("999");
  });

  it("trusts a different current after ambiguous create", async () => {
    const external = entry({ id: "999", description: "External" });
    const instance = coordinator(
      api({
        createRunningEntry: vi.fn(async () => failure({ mayHaveSucceeded: true })),
        fetchCurrent: vi.fn(async () => success(external)),
      }),
    );

    await expect(instance.resume()).resolves.toMatchObject({
      outcome: "failed",
      error: "request_failed",
    });
    expect(instance.snapshot()).toMatchObject({
      confidence: "confirmed",
      current: { id: "999" },
    });
  });

  it("blocks another resume after an unresolved ambiguous create until REST reconciliation", async () => {
    const fetchCurrent = vi
      .fn()
      .mockResolvedValueOnce(failure())
      .mockResolvedValueOnce(success(null));
    const createRunningEntry = vi
      .fn()
      .mockResolvedValueOnce(failure({ mayHaveSucceeded: true }))
      .mockResolvedValueOnce(success(entry()));
    const instance = coordinator(api({ createRunningEntry, fetchCurrent }));

    await expect(instance.resume()).resolves.toMatchObject({ error: "ambiguous_create" });
    await expect(instance.resume()).resolves.toMatchObject({ error: "ambiguous_create" });
    expect(createRunningEntry).toHaveBeenCalledTimes(1);
    await expect(instance.reconcile("current")).resolves.toBe("completed");
    await instance.resume();
    expect(createRunningEntry).toHaveBeenCalledTimes(2);
  });

  it("records quota headers for every interactive API call", async () => {
    const record = vi.fn();
    const instance = coordinator(api(), { quotaRecord: record, initialCurrent: entry() });
    await instance.stop();
    await instance.resume();
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls.every((call) => call[0].quota === quota)).toBe(true);
  });

  it("reconciles full state in Today, current, then month order without overlap", async () => {
    const order: string[] = [];
    let active = 0;
    let maximumActive = 0;
    async function requested<T>(name: string, result: T): Promise<T> {
      order.push(name);
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await Promise.resolve();
      active -= 1;
      return result;
    }
    const instance = coordinator(
      api({
        fetchToday: vi.fn(() => requested("today", success([]))),
        fetchCurrent: vi.fn(() => requested("current", success(null))),
        fetchMonth: vi.fn(() => requested("month", success([]))),
      }),
    );

    await expect(instance.reconcile("full")).resolves.toBe("completed");

    expect(order).toEqual(["today", "current", "month"]);
    expect(maximumActive).toBe(1);
  });

  it("refreshes the month at startup and again only after one hour", async () => {
    let clock = new Date("2026-08-27T12:00:00Z");
    const fetchMonth = vi.fn(async () => success([]));
    const instance = coordinator(api({ fetchMonth }), { now: () => clock });

    await expect(instance.reconcile("full")).resolves.toBe("completed");
    clock = new Date("2026-08-27T12:59:59.999Z");
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(fetchMonth).toHaveBeenCalledTimes(1);

    clock = new Date("2026-08-27T13:00:00Z");
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(fetchMonth).toHaveBeenCalledTimes(2);
  });

  it("does not let reconnect refresh requests bypass the hourly month guard", async () => {
    let clock = new Date("2026-08-27T12:00:00Z");
    const fetchMonth = vi.fn(async () => success([]));
    const instance = coordinator(api({ fetchMonth }), { now: () => clock });

    await instance.reconcile("full");
    instance.setConnection("stale");
    instance.setConnection("connected");
    clock = new Date("2026-08-27T12:30:00Z");
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(1);

    clock = new Date("2026-08-27T13:00:00Z");
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(2);
  });

  it("reads the new month once at rollover, then keeps the hourly guard", async () => {
    let clock = new Date("2026-08-31T20:30:00Z");
    const fetchMonth = vi.fn(async (_window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      success([]),
    );
    const instance = coordinator(api({ fetchMonth }), { now: () => clock });

    await instance.reconcile("full");
    // Local midnight in Cairo: a new day owes one read past the hourly guard.
    clock = new Date("2026-08-31T21:01:00Z");
    instance.advanceCalendar();
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(2);

    clock = new Date("2026-08-31T21:30:00Z");
    instance.advanceCalendar();
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(2);

    clock = new Date("2026-08-31T22:01:00Z");
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(3);
    expect(fetchMonth.mock.calls.map(([window]) => window.monthKey)).toEqual([
      "2026-08",
      "2026-09",
      "2026-09",
    ]);
  });

  it("confirms Yesterday with one month read soon after midnight", async () => {
    let clock = new Date("2026-08-26T20:30:00Z");
    const earlier = entry({
      id: "y-earlier",
      start: "2026-08-26T06:00:00Z",
      stop: "2026-08-26T08:00:00Z",
      durationSeconds: 7_200,
    });
    const fetchMonth = vi.fn(async () => success([earlier]));
    const instance = coordinator(
      api({ fetchToday: vi.fn(async () => success([earlier])), fetchMonth }),
      { now: () => clock },
    );
    await instance.reconcile("full");

    // Before any read after midnight, the day's last entries could be missing.
    clock = new Date("2026-08-26T21:00:30Z");
    instance.advanceCalendar();
    expect(instance.snapshot().yesterday).toMatchObject({
      key: "2026-08-26",
      availability: "stale",
    });

    clock = new Date("2026-08-26T21:05:00Z");
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(2);
    expect(instance.snapshot().yesterday).toMatchObject({
      key: "2026-08-26",
      availability: "ready",
      completedSeconds: 7_200,
    });

    // The same day does not earn another read before the hour is up.
    clock = new Date("2026-08-26T21:40:00Z");
    instance.advanceCalendar();
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(2);
  });

  it("does not add a second read when the hourly read already started after midnight", async () => {
    let clock = new Date("2026-08-26T20:00:00Z");
    const fetchMonth = vi.fn(async () => success([]));
    const instance = coordinator(api({ fetchMonth }), { now: () => clock });
    await instance.reconcile("full");

    // Maintenance advances the calendar just before midnight, and its hourly
    // read starts just after.
    clock = new Date("2026-08-26T20:59:59Z");
    instance.advanceCalendar();
    clock = new Date("2026-08-26T21:00:30Z");
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(2);

    clock = new Date("2026-08-26T21:10:30Z");
    instance.advanceCalendar();
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(2);
  });

  it("retries a failed post-midnight read on the hourly pace", async () => {
    let clock = new Date("2026-08-26T20:30:00Z");
    const fetchMonth = vi
      .fn<CoordinatorApi["fetchMonth"]>()
      .mockResolvedValueOnce(success([]))
      .mockResolvedValueOnce(failure())
      .mockResolvedValue(success([]));
    const instance = coordinator(api({ fetchMonth }), { now: () => clock });
    await instance.reconcile("full");

    clock = new Date("2026-08-26T21:05:00Z");
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(2);

    clock = new Date("2026-08-26T21:15:00Z");
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(2);

    clock = new Date("2026-08-26T22:05:00Z");
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(3);
  });

  it("owes the new day's read when the daemon started shortly before midnight", async () => {
    let clock = new Date("2026-08-26T20:59:50Z");
    const fetchMonth = vi.fn(async () => success([]));
    const instance = coordinator(api({ fetchMonth }), { now: () => clock });
    await instance.reconcile("full");

    clock = new Date("2026-08-26T21:00:20Z");
    instance.advanceCalendar();
    await instance.reconcile("full");
    expect(fetchMonth).toHaveBeenCalledTimes(2);
  });

  it("skips the optional month read when the quota reserve is reached after core reads", async () => {
    const fetchCurrent = vi.fn(async () => success(null));
    const fetchMonth = vi.fn(async () => success([]));
    const allowsRequest = vi.fn(() => fetchCurrent.mock.calls.length === 0);
    const instance = coordinator(api({ fetchCurrent, fetchMonth }), {
      quotaGate: { allowsRequest, record: vi.fn() },
    });

    await expect(instance.reconcile("full")).resolves.toBe("completed");

    expect(fetchCurrent).toHaveBeenCalledTimes(1);
    expect(fetchMonth).not.toHaveBeenCalled();
    expect(instance.snapshot()).toMatchObject({ error: null });
  });

  it("keeps a successful core refresh and prior month data when the optional month read fails", async () => {
    let clock = new Date("2026-08-27T12:00:00Z");
    const prior = entry({
      id: "month-prior",
      start: "2026-08-10T08:00:00Z",
      stop: "2026-08-10T08:20:00Z",
      durationSeconds: 1_200,
    });
    const recent = entry({
      id: "today-recent",
      start: "2026-08-27T11:55:00Z",
      stop: "2026-08-27T12:00:00Z",
      durationSeconds: 300,
    });
    let refresh = 0;
    const fetchToday = vi.fn(async () => success(refresh === 0 ? [] : [recent]));
    const fetchMonth = vi.fn(async () => (refresh++ === 0 ? success([prior]) : failure()));
    const instance = coordinator(api({ fetchToday, fetchMonth }), { now: () => clock });

    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot().month).toMatchObject({
      availability: "ready",
      completedSeconds: 1_200,
    });

    clock = new Date("2026-08-27T13:00:00Z");
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot()).toMatchObject({
      completedTodaySeconds: 300,
      error: null,
      month: {
        availability: "stale",
        completedSeconds: 1_500,
        partial: false,
      },
    });
  });

  it("projects yesterday from the current period's entries with their own colors", async () => {
    const earlyYesterday = entry({
      id: "y-1",
      start: "2026-08-25T21:30:00Z",
      stop: "2026-08-25T22:00:00Z",
      durationSeconds: 1_800,
      taskName: "Controls",
    });
    const lateYesterday = entry({
      id: "y-2",
      projectColor: null,
      start: "2026-08-26T15:00:00Z",
      stop: "2026-08-26T16:00:00Z",
      durationSeconds: 3_600,
    });
    const dayBefore = entry({
      id: "y-0",
      start: "2026-08-25T20:00:00Z",
      stop: "2026-08-25T20:30:00Z",
      durationSeconds: 1_800,
    });
    const instance = coordinator(
      api({ fetchMonth: vi.fn(async () => success([dayBefore, earlyYesterday, lateYesterday])) }),
    );

    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "unavailable",
      key: "2026-08-26",
    });
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "ready",
      key: "2026-08-26",
      completedSeconds: 5_400,
      entryCount: 2,
      entries: [
        { id: "y-2", projectColor: null, taskName: null },
        { id: "y-1", projectColor: "#c9806b", taskName: "Controls" },
      ],
    });
  });

  it("projects yesterday from cached history on the first day of a month and week", async () => {
    const clock = new Date("2026-11-01T10:00:00Z");
    const lastDay = entry({
      id: "oct-31",
      start: "2026-10-31T09:00:00Z",
      stop: "2026-10-31T11:00:00Z",
      durationSeconds: 7_200,
    });
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      success(window.monthKey === "2026-10" ? [lastDay] : []),
    );
    const instance = coordinator(api({ fetchMonth }), { now: () => clock });

    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "unavailable",
      key: "2026-10-31",
    });
    await instance.refreshHistory();
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "ready",
      key: "2026-10-31",
      completedSeconds: 7_200,
      entryCount: 1,
      entries: [{ id: "oct-31" }],
    });
  });

  it("fills a timer running since yesterday with its project and totals it toward yesterday", async () => {
    const earlier = entry({
      id: "y-earlier",
      start: "2026-08-26T06:00:00Z",
      stop: "2026-08-26T08:00:00Z",
      durationSeconds: 7_200,
    });
    const running = entry({
      id: "y-running",
      projectName: null,
      projectColor: null,
      start: "2026-08-26T20:00:00Z",
    });
    const instance = coordinator(
      api({
        fetchMonth: vi.fn(async () => success([earlier])),
        fetchCurrent: vi.fn(async () => success(running)),
      }),
      { initialCurrent: running },
    );

    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot().current).toMatchObject({
      id: "y-running",
      projectName: "Internal",
      projectColor: "#c9806b",
    });
    expect(instance.rendererState()).toMatchObject({
      projectName: "Internal",
      runningContributesToToday: false,
      runningContributesToYesterday: true,
      todayTrackedSeconds: 0,
      yesterdayTrackedSeconds: 7_200 + 16 * 3_600,
    });
  });

  it("moves a running timer from Today to Yesterday in a snapshot taken just after midnight", async () => {
    let clock = new Date("2026-08-26T20:30:00Z");
    const earlier = entry({
      id: "y-earlier",
      start: "2026-08-26T06:00:00Z",
      stop: "2026-08-26T08:00:00Z",
      durationSeconds: 7_200,
    });
    const running = entry({ id: "y-running", start: "2026-08-26T20:00:00Z" });
    const instance = coordinator(
      api({
        fetchToday: vi.fn(async () => success([earlier, running])),
        fetchMonth: vi.fn(async () => success([earlier])),
        fetchCurrent: vi.fn(async () => success(running)),
      }),
      { initialCurrent: running, now: () => clock },
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");

    // Local midnight passes before the daemon's next day update.
    clock = new Date("2026-08-26T21:30:00Z");
    const snapshot = instance.snapshot();
    expect(snapshot).toMatchObject({
      completedTodaySeconds: 0,
      currentContributesToToday: false,
      todayEntries: [],
      yesterday: { key: "2026-08-26", currentContributes: true, completedSeconds: 7_200 },
    });
    expect(instance.rendererState()).toMatchObject({
      runningContributesToToday: false,
      runningContributesToYesterday: true,
      todayTrackedSeconds: 0,
    });
  });

  it("keeps Waybar on yesterday's total when the control frame has no room for Yesterday", async () => {
    const earlier = entry({
      id: "y-earlier",
      start: "2026-08-26T06:00:00Z",
      stop: "2026-08-26T08:00:00Z",
      durationSeconds: 7_200,
    });
    const build = (description: string) => {
      const running = entry({ id: "y-running", description, start: "2026-08-26T20:00:00Z" });
      return coordinator(
        api({
          fetchMonth: vi.fn(async () => success([earlier])),
          fetchCurrent: vi.fn(async () => success(running)),
        }),
        { initialCurrent: running },
      );
    };
    const frameWithoutYesterday = async (length: number) => {
      const probe = build("y".repeat(length));
      await expect(probe.reconcile("full")).resolves.toBe("completed");
      const { yesterday: _yesterday, ...rest } = probe.snapshot();
      return controlFrameBytes(rest);
    };
    // The description appears in more than one place, so measure its cost per
    // character and leave the frame a few bytes short of room for Yesterday.
    const base = await frameWithoutYesterday(1);
    const perCharacter = ((await frameWithoutYesterday(1_001)) - base) / 1_000;
    const padding = Math.floor((maximumProjectedControlSnapshotBytes - base - 40) / perCharacter);
    const instance = build("y".repeat(1 + padding));
    await expect(instance.reconcile("full")).resolves.toBe("completed");

    const snapshot = instance.snapshot();
    expect(snapshot.yesterday).toBeUndefined();
    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(maximumProjectedControlSnapshotBytes);
    expect(instance.rendererState()).toMatchObject({
      runningContributesToYesterday: true,
      yesterdayTrackedSeconds: 7_200 + 16 * 3_600,
    });
  });

  it.each([
    ["another entry of its project", false],
    ["the running entry's own cached row", true],
  ])(
    "drops a cached project name from %s that would push the snapshot past its size limit",
    async (_source, own) => {
      const earlier = entry({
        id: "y-earlier",
        projectName: "P".repeat(250),
        start: "2026-08-26T06:00:00Z",
        stop: "2026-08-26T08:00:00Z",
        durationSeconds: 7_200,
      });
      const build = (description: string) => {
        const running = entry({
          id: "y-running",
          description,
          projectName: null,
          start: "2026-08-26T20:00:00Z",
        });
        const ownRow = { ...running, description: "Own", projectName: "P".repeat(250) };
        return coordinator(
          api({
            fetchMonth: vi.fn(async () => success(own ? [ownRow] : [earlier])),
            fetchCurrent: vi.fn(async () => success(running)),
          }),
          { initialCurrent: running },
        );
      };
      // Frame size with the timer's own details and no Yesterday summary.
      const plainFrame = async (length: number) => {
        const probe = build("y".repeat(length));
        await expect(probe.reconcile("full")).resolves.toBe("completed");
        const { yesterday: _yesterday, ...rest } = probe.snapshot();
        return controlFrameBytes({
          ...rest,
          current: rest.current === null ? null : { ...rest.current, projectName: null },
        });
      };
      const base = await plainFrame(1);
      const perCharacter = ((await plainFrame(1_001)) - base) / 1_000;
      // Leave room for the timer's own details but not for the borrowed name.
      const padding = Math.floor(
        (maximumProjectedControlSnapshotBytes - base - 100) / perCharacter,
      );
      const instance = build("y".repeat(1 + padding));
      await expect(instance.reconcile("full")).resolves.toBe("completed");

      const snapshot = instance.snapshot();
      expect(snapshot.current).toMatchObject({ id: "y-running", projectName: null });
      expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(maximumProjectedControlSnapshotBytes);
      // Waybar's file has its own, larger limit and keeps the name.
      expect(instance.rendererState().projectName).toHaveLength(250);
    },
  );

  it("drops a borrowed project name that would make Waybar's file unreadable", async () => {
    // An entry today names the project; the timer, started yesterday and
    // reported only by the relay, is not among the presets, so its
    // description appears once in the drawer snapshot but twice in Waybar's file.
    const named = entry({
      id: "t-named",
      projectName: "P".repeat(200),
      start: "2026-08-27T06:00:00Z",
      stop: "2026-08-27T07:00:00Z",
      durationSeconds: 3_600,
    });
    const started = async (description: string) => {
      const running = entry({
        id: "y-running",
        description,
        projectName: null,
        start: "2026-08-26T20:00:00Z",
      });
      const instance = coordinator(api(), { initialCurrent: running });
      instance.applyRelay(changed(named, "created"));
      return instance;
    };
    const plainBytes = async (length: number) =>
      Buffer.byteLength(
        JSON.stringify({
          ...(await started("y".repeat(length))).rendererState(),
          projectName: null,
        }),
        "utf8",
      );
    const base = await plainBytes(1);
    const perCharacter = ((await plainBytes(1_001)) - base) / 1_000;
    // Leave room for the timer's own details but not for the borrowed name.
    const padding = Math.floor((64 * 1_024 - base - 100) / perCharacter);
    const instance = await started("y".repeat(1 + padding));

    expect(instance.snapshot().current?.projectName).toHaveLength(200);
    const renderer = instance.rendererState();
    expect(renderer.projectName).toBeNull();
    expect(fitsRuntimeState(renderer)).toBe(true);
  });

  it("writes what older daemons wrote when Yesterday's total would overflow Waybar's file", async () => {
    const earlier = entry({
      id: "y-earlier",
      start: "2026-08-26T06:00:00Z",
      stop: "2026-08-26T08:00:00Z",
      durationSeconds: 7_200,
    });
    const build = async (description: string) => {
      const running = entry({ id: "y-running", description, start: "2026-08-26T20:00:00Z" });
      const instance = coordinator(
        api({
          fetchMonth: vi.fn(async () => success([earlier])),
          fetchCurrent: vi.fn(async () => success(running)),
        }),
        { initialCurrent: running },
      );
      await expect(instance.reconcile("full")).resolves.toBe("completed");
      return instance;
    };
    // Runtime file size without the Yesterday fields.
    const olderBytes = async (length: number) => {
      const {
        yesterdayTrackedSeconds: _seconds,
        runningContributesToYesterday: _contributes,
        ...older
      } = (await build("y".repeat(length))).rendererState();
      return Buffer.byteLength(JSON.stringify(older), "utf8");
    };
    const base = await olderBytes(1);
    const perCharacter = ((await olderBytes(1_001)) - base) / 1_000;
    // Leave room for the older fields but not for Yesterday's.
    const padding = Math.floor((64 * 1_024 - base - 20) / perCharacter);
    const renderer = (await build("y".repeat(1 + padding))).rendererState();

    expect(renderer).not.toHaveProperty("yesterdayTrackedSeconds");
    expect(renderer).not.toHaveProperty("runningContributesToYesterday");
    expect(fitsRuntimeState(renderer)).toBe(true);
  });

  it("prefers the running entry's own cached details over another entry of its project", async () => {
    const olderToday = entry({
      id: "t-older",
      projectName: "Old name",
      projectColor: "#111111",
      start: "2026-08-27T06:00:00Z",
      stop: "2026-08-27T07:00:00Z",
      durationSeconds: 3_600,
    });
    const ownRow = entry({
      id: "y-running",
      projectName: "New name",
      projectColor: "#222222",
      start: "2026-08-26T20:00:00Z",
    });
    const narrow = { ...ownRow, projectName: null, projectColor: null };
    const instance = coordinator(
      api({
        fetchToday: vi.fn(async () => success([olderToday])),
        fetchMonth: vi.fn(async () => success([olderToday, ownRow])),
        fetchCurrent: vi.fn(async () => success(narrow)),
      }),
      { initialCurrent: narrow },
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");

    expect(instance.snapshot().current).toMatchObject({
      projectName: "New name",
      projectColor: "#222222",
    });
    expect(instance.snapshot().yesterday?.entries[0]).toMatchObject({
      id: "y-running",
      projectName: "New name",
      projectColor: "#222222",
    });
    expect(instance.rendererState().projectName).toBe("New name");
  });

  it("keeps Yesterday's total in Waybar's file when only a cached project name does not fit", async () => {
    const earlier = entry({
      id: "y-earlier",
      projectName: "P".repeat(250),
      start: "2026-08-26T06:00:00Z",
      stop: "2026-08-26T08:00:00Z",
      durationSeconds: 7_200,
    });
    const build = async (description: string) => {
      const running = entry({
        id: "y-running",
        description,
        projectName: null,
        start: "2026-08-26T20:00:00Z",
      });
      const instance = coordinator(
        api({
          fetchMonth: vi.fn(async () => success([earlier])),
          fetchCurrent: vi.fn(async () => success(running)),
        }),
        { initialCurrent: running },
      );
      await expect(instance.reconcile("full")).resolves.toBe("completed");
      return instance;
    };
    // Runtime file size with Yesterday's fields but without the cached name.
    const withoutName = async (length: number) =>
      Buffer.byteLength(
        JSON.stringify({ ...(await build("y".repeat(length))).rendererState(), projectName: null }),
        "utf8",
      );
    const base = await withoutName(1);
    const perCharacter = ((await withoutName(1_001)) - base) / 1_000;
    // Leave room for Yesterday's fields but not for the cached name.
    const padding = Math.floor((64 * 1_024 - base - 100) / perCharacter);
    const renderer = (await build("y".repeat(1 + padding))).rendererState();

    expect(renderer).toMatchObject({ projectName: null, runningContributesToYesterday: true });
    expect(fitsRuntimeState(renderer)).toBe(true);
  });

  it("keeps Yesterday in the drawer frame ahead of a cached project name", async () => {
    const earlier = entry({
      id: "y-earlier",
      projectName: "P".repeat(250),
      start: "2026-08-26T06:00:00Z",
      stop: "2026-08-26T08:00:00Z",
      durationSeconds: 7_200,
    });
    const build = async (description: string) => {
      const running = entry({
        id: "y-running",
        description,
        projectName: null,
        start: "2026-08-26T20:00:00Z",
      });
      const instance = coordinator(
        api({
          fetchMonth: vi.fn(async () => success([earlier])),
          fetchCurrent: vi.fn(async () => success(running)),
        }),
        { initialCurrent: running },
      );
      await expect(instance.reconcile("full")).resolves.toBe("completed");
      return instance;
    };
    // Frame size with Yesterday's summary (no rows) and the stored details.
    const plainFrame = async (length: number) => {
      const snapshot = (await build("y".repeat(length))).snapshot();
      return controlFrameBytes({
        ...snapshot,
        current: snapshot.current === null ? null : { ...snapshot.current, projectName: null },
        yesterday:
          snapshot.yesterday === undefined
            ? undefined
            : {
                ...snapshot.yesterday,
                entries: [],
                entriesOmitted: snapshot.yesterday.entryCount,
              },
      });
    };
    const base = await plainFrame(1);
    const perCharacter = ((await plainFrame(1_001)) - base) / 1_000;
    // Room for Yesterday's summary with the stored details, not with the name.
    const padding = Math.floor((maximumProjectedControlSnapshotBytes - base - 100) / perCharacter);
    const snapshot = (await build("y".repeat(1 + padding))).snapshot();

    expect(snapshot.yesterday).toMatchObject({ key: "2026-08-26", completedSeconds: 7_200 });
    expect(snapshot.current?.projectName).toBeNull();
    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(maximumProjectedControlSnapshotBytes);
  });

  it("keeps Yesterday's running row ahead of cached project details in the drawer frame", async () => {
    // The named entry is from the day before yesterday, so Yesterday lists
    // only the running row.
    const earlier = entry({
      id: "y-earlier",
      projectName: "P".repeat(250),
      start: "2026-08-25T06:00:00Z",
      stop: "2026-08-25T08:00:00Z",
      durationSeconds: 7_200,
    });
    const build = async (description: string) => {
      const running = entry({
        id: "y-running",
        description,
        projectName: null,
        start: "2026-08-26T20:00:00Z",
      });
      const instance = coordinator(
        api({
          fetchMonth: vi.fn(async () => success([earlier])),
          fetchCurrent: vi.fn(async () => success(running)),
        }),
        { initialCurrent: running },
      );
      await expect(instance.reconcile("full")).resolves.toBe("completed");
      return instance;
    };
    // Frame size with every row listed and only the details entries carry.
    const plainFrame = async (length: number) => {
      const snapshot = (await build("y".repeat(length))).snapshot();
      return controlFrameBytes({
        ...snapshot,
        current: snapshot.current === null ? null : { ...snapshot.current, projectName: null },
        yesterday:
          snapshot.yesterday === undefined
            ? undefined
            : {
                ...snapshot.yesterday,
                entries: snapshot.yesterday.entries.map((row) =>
                  row.stop === null ? { ...row, projectName: null } : row,
                ),
              },
      });
    };
    const base = await plainFrame(1);
    const perCharacter = ((await plainFrame(1_001)) - base) / 1_000;
    // Room for the running row with stored details, not with the cached name.
    const padding = Math.floor((maximumProjectedControlSnapshotBytes - base - 300) / perCharacter);
    const snapshot = (await build("y".repeat(1 + padding))).snapshot();

    expect(snapshot.yesterday?.entries).toContainEqual(
      expect.objectContaining({ id: "y-running", stop: null, projectName: null }),
    );
    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(maximumProjectedControlSnapshotBytes);
  });

  it("keeps a Today row ahead of cached project details in the drawer frame", async () => {
    const named = entry({
      id: "y-named",
      projectName: "P".repeat(250),
      start: "2026-08-25T06:00:00Z",
      stop: "2026-08-25T08:00:00Z",
      durationSeconds: 7_200,
    });
    // A short completed row yesterday, and a larger completed row today.
    const shortYesterday = entry({
      id: "y-short",
      projectId: "500",
      projectName: null,
      description: "S",
      start: "2026-08-26T09:00:00Z",
      stop: "2026-08-26T09:30:00Z",
      durationSeconds: 1_800,
    });
    const largeToday = entry({
      id: "t-large",
      projectId: "500",
      projectName: null,
      description: "L".repeat(1_000),
      start: "2026-08-27T06:00:00Z",
      stop: "2026-08-27T07:00:00Z",
      durationSeconds: 3_600,
    });
    const build = async (description: string) => {
      const running = entry({
        id: "y-running",
        description,
        projectName: null,
        start: "2026-08-26T20:00:00Z",
      });
      const instance = coordinator(
        api({
          fetchToday: vi.fn(async () => success([largeToday])),
          fetchMonth: vi.fn(async () => success([named, shortYesterday, largeToday])),
          fetchCurrent: vi.fn(async () => success(running)),
        }),
        { initialCurrent: running },
      );
      await expect(instance.reconcile("full")).resolves.toBe("completed");
      return instance;
    };
    const strip = (snapshot: ControlSnapshot) => ({
      ...snapshot,
      current: snapshot.current === null ? null : { ...snapshot.current, projectName: null },
      yesterday:
        snapshot.yesterday === undefined
          ? undefined
          : {
              ...snapshot.yesterday,
              entries: snapshot.yesterday.entries
                .filter((row) => row.stop === null)
                .map((row) => ({ ...row, projectName: null })),
              entriesOmitted: snapshot.yesterday.entryCount - 1,
            },
    });
    // Frame size with the running row and the Today row, stored details only.
    const plainFrame = async (length: number) =>
      controlFrameBytes(strip((await build("y".repeat(length))).snapshot()));
    const base = await plainFrame(1);
    const perCharacter = ((await plainFrame(1_001)) - base) / 1_000;
    // Room for the Today row with stored details; with the cached name on both
    // copies only the short Yesterday row would fit.
    const padding = Math.floor((maximumProjectedControlSnapshotBytes - base - 150) / perCharacter);
    const snapshot = (await build("y".repeat(1 + padding))).snapshot();

    expect(snapshot.todayEntries.map((row) => row.id)).toEqual(["t-large"]);
    expect(snapshot.current?.projectName).toBeNull();
    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(maximumProjectedControlSnapshotBytes);
  });

  it("shows a running timer started today with the same details in its timeline row", async () => {
    const rich = entry({ id: "t-running", start: "2026-08-27T10:00:00Z" });
    const narrow = { ...rich, projectName: null, projectColor: null };
    const instance = coordinator(
      api({
        fetchToday: vi.fn(async () => success([rich])),
        fetchMonth: vi.fn(async () => success([rich])),
        fetchCurrent: vi.fn(async () => success(narrow)),
      }),
      { initialCurrent: narrow },
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");

    const snapshot = instance.snapshot();
    expect(snapshot.current).toMatchObject({ projectName: "Internal", projectColor: "#c9806b" });
    expect(snapshot.todayEntries).toContainEqual(
      expect.objectContaining({
        id: "t-running",
        projectName: "Internal",
        projectColor: "#c9806b",
      }),
    );
  });

  it("updates last month's history when a timer that started then is stopped", async () => {
    const running = entry({ id: "july-late", start: "2026-07-31T10:00:00Z" });
    const stopped = entry({
      ...running,
      stop: "2026-08-27T12:00:00Z",
      durationSeconds: 3_600,
    });
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      success(window.monthKey === "2026-07" ? [running] : []),
    );
    const instance = coordinator(
      api({
        fetchMonth,
        fetchCurrent: vi.fn(async () => success(running)),
        stopTimeEntry: vi.fn(async () => success(stopped)),
      }),
      { initialCurrent: running },
    );

    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();
    expect(instance.snapshot().history?.[0]).toMatchObject({
      key: "2026-07",
      availability: "ready",
      completedSeconds: 0,
    });

    instance.setConnection("offline");
    await expect(instance.stop()).resolves.toMatchObject({ outcome: "stopped" });
    expect(instance.snapshot().history?.[0]).toMatchObject({
      key: "2026-07",
      availability: "ready",
      completedSeconds: 3_600,
    });
  });

  it("reads yesterday from history when the week's cache has not synchronized", async () => {
    const clock = new Date("2026-11-01T10:00:00Z");
    const lastDay = entry({
      id: "oct-31",
      start: "2026-10-31T09:00:00Z",
      stop: "2026-10-31T10:00:00Z",
      durationSeconds: 3_600,
    });
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      window.monthKey === "2026-10"
        ? success([lastDay])
        : window.monthKey === "2026-11"
          ? failure()
          : success([]),
    );
    const instance = coordinator(api({ fetchMonth }), { now: () => clock, weekStart: 1 });

    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "ready",
      key: "2026-10-31",
      completedSeconds: 3_600,
    });
  });

  it("prefers complete history over a capped week cache for yesterday", async () => {
    const clock = new Date("2026-11-01T10:00:00Z");
    const lastDay = entry({
      id: "oct-31",
      start: "2026-10-31T09:00:00Z",
      stop: "2026-10-31T10:00:00Z",
      durationSeconds: 3_600,
    });
    const filler = Array.from({ length: 1_000 }, (_, index) =>
      entry({
        id: `nov-${index}`,
        start: "2026-11-01T06:00:00Z",
        stop: "2026-11-01T06:01:00Z",
        durationSeconds: 60,
      }),
    );
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      success(
        window.monthKey === "2026-10" ? [lastDay] : window.monthKey === "2026-11" ? filler : [],
      ),
    );
    const instance = coordinator(api({ fetchMonth }), { now: () => clock, weekStart: 1 });

    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "ready",
      partial: false,
      completedSeconds: 3_600,
    });
  });

  it("prefers synchronized history over a stale week cache for yesterday", async () => {
    let clock = new Date("2026-10-31T20:00:00Z");
    const early = entry({
      id: "oct-31-early",
      start: "2026-10-31T09:00:00Z",
      stop: "2026-10-31T10:00:00Z",
      durationSeconds: 3_600,
    });
    const late = entry({
      id: "oct-31-late",
      start: "2026-10-31T12:00:00Z",
      stop: "2026-10-31T13:00:00Z",
      durationSeconds: 3_600,
    });
    let monthCalls = 0;
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) => {
      monthCalls += 1;
      if (window.monthKey === "2026-10" && monthCalls === 1) return success([early]);
      if (window.monthKey === "2026-11") return failure();
      return success(window.monthKey === "2026-10" ? [early, late] : []);
    });
    const instance = coordinator(api({ fetchMonth }), { now: () => clock, weekStart: 1 });
    await expect(instance.reconcile("full")).resolves.toBe("completed");

    clock = new Date("2026-11-01T10:00:00Z");
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();
    expect(instance.snapshot().yesterday).toMatchObject({
      key: "2026-10-31",
      availability: "ready",
      completedSeconds: 7_200,
    });
  });

  it("uses the more recently synchronized cache for yesterday when both are ready", async () => {
    let clock = new Date("2026-11-01T10:00:00Z");
    const early = entry({
      id: "oct-31-early",
      start: "2026-10-31T09:00:00Z",
      stop: "2026-10-31T10:00:00Z",
      durationSeconds: 3_600,
    });
    const late = entry({
      id: "oct-31-late",
      start: "2026-10-31T12:00:00Z",
      stop: "2026-10-31T13:00:00Z",
      durationSeconds: 3_600,
    });
    let periodReady = false;
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) => {
      if (window.monthKey === "2026-10") return success([early]);
      if (window.monthKey === "2026-11") return periodReady ? success([early, late]) : failure();
      return success([]);
    });
    const instance = coordinator(api({ fetchMonth }), { now: () => clock, weekStart: 1 });

    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();
    expect(instance.snapshot().yesterday).toMatchObject({ completedSeconds: 3_600 });

    periodReady = true;
    clock = new Date("2026-11-01T11:05:00Z");
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "ready",
      completedSeconds: 7_200,
    });
  });

  it("does not treat a cache last synced before yesterday as covering it", async () => {
    let clock = new Date("2026-10-31T12:00:00Z");
    let periodOk = true;
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      window.monthKey === "2026-11" && !periodOk ? failure() : success([]),
    );
    const instance = coordinator(api({ fetchMonth }), { now: () => clock, weekStart: 1 });
    await expect(instance.reconcile("full")).resolves.toBe("completed");

    periodOk = false;
    clock = new Date("2026-11-02T10:00:00Z");
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot().yesterday).toMatchObject({
      key: "2026-11-01",
      availability: "unavailable",
      entryCount: 0,
    });
  });

  it("keeps a stale complete history total over a ready capped week cache", async () => {
    let clock = new Date("2026-11-01T06:00:00Z");
    const lastDay = entry({
      id: "oct-31",
      start: "2026-10-31T09:00:00Z",
      stop: "2026-10-31T10:00:00Z",
      durationSeconds: 3_600,
    });
    const filler = Array.from({ length: 1_000 }, (_, index) =>
      entry({
        id: `nov-${index}`,
        start: "2026-11-01T05:00:00Z",
        stop: "2026-11-01T05:01:00Z",
        durationSeconds: 60,
      }),
    );
    let periodReady = false;
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) => {
      if (window.monthKey === "2026-10") return success([lastDay]);
      if (window.monthKey === "2026-11") return periodReady ? success(filler) : failure();
      return success([]);
    });
    const instance = coordinator(api({ fetchMonth }), { now: () => clock, weekStart: 1 });
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();

    periodReady = true;
    clock = new Date("2026-11-01T07:30:00Z");
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "stale",
      partial: false,
      completedSeconds: 3_600,
    });
  });

  it("does not count a read that began before midnight as covering yesterday", async () => {
    let clock = new Date("2026-08-26T20:59:00Z");
    const fetchMonth = vi.fn(async () => {
      clock = new Date("2026-08-26T21:01:00Z");
      return success([]);
    });
    const instance = coordinator(api({ fetchMonth }), { now: () => clock });
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot().yesterday).toMatchObject({
      key: "2026-08-26",
      daySynchronized: false,
      availability: "stale",
    });
  });

  it("keeps a timer stopped after midnight on yesterday's timeline across a month boundary", async () => {
    const clock = new Date("2026-11-01T10:00:00Z");
    const running = entry({ id: "oct-late", start: "2026-10-31T20:00:00Z" });
    const stopped = entry({ ...running, stop: "2026-11-01T10:00:00Z", durationSeconds: 50_400 });
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      success(window.monthKey === "2026-10" ? [running] : []),
    );
    const instance = coordinator(
      api({
        fetchMonth,
        fetchCurrent: vi.fn(async () => success(running)),
        stopTimeEntry: vi.fn(async () => success(stopped)),
      }),
      { now: () => clock, initialCurrent: running },
    );

    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();
    expect(instance.snapshot().yesterday).toMatchObject({
      currentContributes: true,
      entryCount: 1,
    });

    await expect(instance.stop()).resolves.toMatchObject({ outcome: "stopped" });
    expect(instance.snapshot().yesterday).toMatchObject({
      currentContributes: false,
      completedSeconds: 50_400,
      entries: [{ id: "oct-late", durationSeconds: 50_400 }],
    });
  });

  it("marks last month stale when a timer that started then was already stopped elsewhere", async () => {
    const running = entry({ id: "july-elsewhere", start: "2026-07-31T10:00:00Z" });
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      success(window.monthKey === "2026-07" ? [running] : []),
    );
    const instance = coordinator(
      api({
        fetchMonth,
        fetchCurrent: vi.fn(async () => success(running)),
        stopTimeEntry: vi.fn(async () => failure({ status: 409 })),
      }),
      { initialCurrent: running },
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();
    expect(instance.snapshot().history?.[0]).toMatchObject({
      key: "2026-07",
      availability: "ready",
    });

    await expect(instance.stop()).resolves.toMatchObject({ outcome: "stopped" });
    expect(instance.snapshot().history?.[0]).toMatchObject({
      key: "2026-07",
      availability: "stale",
    });
  });

  it("does not call yesterday empty after its only timer ends without a stop entry", async () => {
    let clock = new Date("2026-08-27T12:00:00Z");
    const startedToday = entry({ id: "y-known", start: "2026-08-27T06:00:00Z" });
    // Edited elsewhere to have started yesterday, learned only by a current read.
    const movedToYesterday = { ...startedToday, start: "2026-08-26T20:00:00Z" };
    const completed = {
      ...movedToYesterday,
      stop: "2026-08-27T12:00:00Z",
      durationSeconds: 57_600,
    };
    let current: RichTogglEntry | null = startedToday;
    let monthRows: RichTogglEntry[] = [startedToday];
    const instance = coordinator(
      api({
        fetchToday: vi.fn(async () =>
          success(monthRows.filter((row) => row.start >= "2026-08-26T21")),
        ),
        fetchMonth: vi.fn(async () => success(monthRows)),
        fetchCurrent: vi.fn(async () => success(current)),
        stopTimeEntry: vi.fn(async () => failure({ status: 409 })),
      }),
      { initialCurrent: startedToday, now: () => clock },
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    current = movedToYesterday;
    await expect(instance.reconcile("current")).resolves.toBe("completed");
    expect(instance.snapshot().yesterday).toMatchObject({
      currentContributes: true,
      entries: [{ id: "y-known", stop: null }],
    });

    current = null;
    await expect(instance.stop()).resolves.toMatchObject({ outcome: "stopped" });
    expect(instance.snapshot().yesterday).toMatchObject({ daySynchronized: false });
    expect(drawerView(instance.snapshot()).yesterday.confirmedEmpty).toBe(false);

    // The next list read returns the completed row.
    clock = new Date("2026-08-27T13:00:00Z");
    monthRows = [completed];
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "ready",
      daySynchronized: true,
      completedSeconds: 57_600,
      entries: [{ id: "y-known", stop: "2026-08-27T12:00:00Z" }],
    });
  });

  it("remembers a timer that ended without a stop entry across a 25-hour yesterday", async () => {
    // Athens repeats an hour on 2026-10-25, so that day lasts 25 hours.
    let clock = new Date("2026-10-26T10:00:00Z");
    const first = entry({ id: "y-first", start: "2026-10-24T21:10:00Z" });
    const second = entry({ id: "t-second", start: "2026-10-26T20:00:00Z" });
    let current: RichTogglEntry | null = null;
    const instance = new ClientCoordinator({
      api: api({
        fetchToday: vi.fn(async () => success([])),
        fetchMonth: vi.fn(async () => success([])),
        fetchCurrent: vi.fn(async () => success(current)),
        stopTimeEntry: vi.fn(async () => failure({ status: 409 })),
      }),
      timezone: "Europe/Athens",
      weekStart: 0,
      quotaGate: { record: vi.fn() },
      requestScheduler: immediateScheduler(),
      now: () => clock,
      initialState: setConnection(createState("2026-10-26"), "connected"),
    });
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    // The first timer is learned only by a current read, so no cache holds it.
    current = first;
    await expect(instance.reconcile("current")).resolves.toBe("completed");
    current = null;
    await expect(instance.stop()).resolves.toMatchObject({ outcome: "stopped" });

    // 48 hours and 20 minutes after the first timer started, still yesterday
    // by the local calendar, a second timer ends without a stop entry.
    clock = new Date("2026-10-26T21:30:00Z");
    current = second;
    await expect(instance.reconcile("current")).resolves.toBe("completed");
    current = null;
    await expect(instance.stop()).resolves.toMatchObject({ outcome: "stopped" });

    expect(instance.snapshot().yesterday).toMatchObject({
      key: "2026-10-25",
      daySynchronized: false,
    });
  });

  it("confirms an empty yesterday once a timer that ended without a stop entry is deleted", async () => {
    const running = entry({ id: "y-deleted", start: "2026-08-26T20:00:00Z" });
    let current: RichTogglEntry | null = null;
    const instance = coordinator(
      api({
        fetchMonth: vi.fn(async () => success([])),
        fetchCurrent: vi.fn(async () => success(current)),
        stopTimeEntry: vi.fn(async () => failure({ status: 409 })),
      }),
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    current = running;
    await expect(instance.reconcile("current")).resolves.toBe("completed");
    current = null;
    await expect(instance.stop()).resolves.toMatchObject({ outcome: "stopped" });
    expect(instance.snapshot().yesterday?.daySynchronized).toBe(false);

    instance.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "deleted", entry: running },
    });
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "ready",
      daySynchronized: true,
      entryCount: 0,
    });
  });

  it("confirms an empty yesterday when its running timer is deleted while current", async () => {
    const running = entry({ id: "y-deleted-live", start: "2026-08-26T20:00:00Z" });
    let current: RichTogglEntry | null = null;
    const instance = coordinator(
      api({
        fetchMonth: vi.fn(async () => success([])),
        fetchCurrent: vi.fn(async () => success(current)),
      }),
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    current = running;
    await expect(instance.reconcile("current")).resolves.toBe("completed");
    expect(instance.snapshot().current?.id).toBe("y-deleted-live");

    instance.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "deleted", entry: running },
    });
    expect(instance.snapshot().current).toBeNull();
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "ready",
      daySynchronized: true,
      entryCount: 0,
    });
  });

  it("confirms an empty yesterday on the 1st when history's only running row is deleted", async () => {
    const clock = new Date("2026-11-01T10:00:00Z");
    const running = entry({ id: "oct-31-running", start: "2026-10-31T20:00:00Z" });
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      success(window.monthKey === "2026-10" ? [running] : []),
    );
    const instance = coordinator(
      api({ fetchMonth, fetchCurrent: vi.fn(async () => success(running)) }),
      { initialCurrent: running, now: () => clock },
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();
    expect(instance.snapshot().yesterday).toMatchObject({
      key: "2026-10-31",
      entries: [{ id: "oct-31-running", stop: null }],
    });

    instance.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "deleted", entry: running },
    });
    expect(instance.snapshot().yesterday).toMatchObject({
      availability: "ready",
      daySynchronized: true,
      entryCount: 0,
    });
    expect(drawerView(instance.snapshot()).yesterday.confirmedEmpty).toBe(true);
  });

  it("confirms an empty yesterday on the 1st when the relay reports idle before the deletion", async () => {
    const clock = new Date("2026-11-01T10:00:00Z");
    const running = entry({ id: "1031", start: "2026-10-31T20:00:00Z" });
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      success(window.monthKey === "2026-10" ? [running] : []),
    );
    const instance = coordinator(
      api({ fetchMonth, fetchCurrent: vi.fn(async () => success(running)) }),
      { initialCurrent: running, now: () => clock },
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();

    instance.applyRelay({
      version: 1,
      type: "snapshot",
      snapshot: {
        status: "idle",
        updatedAt: "2026-11-01T10:00:00Z",
        eventId: "20",
        eventCreatedAt: "2026-11-01T10:00:00Z",
      },
    });
    expect(instance.snapshot().yesterday?.daySynchronized).toBe(false);
    instance.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "deleted", entry: running },
    });
    expect(instance.snapshot().history?.[0]).toMatchObject({ availability: "ready" });
    expect(drawerView(instance.snapshot()).yesterday.confirmedEmpty).toBe(true);
  });

  it("keeps history stale for an unrelated edit when an ended timer is then deleted", async () => {
    const clock = new Date("2026-11-01T10:00:00Z");
    const running = entry({ id: "1032", start: "2026-10-31T20:00:00Z" });
    const other = entry({
      id: "1033",
      start: "2026-10-30T08:00:00Z",
      stop: "2026-10-30T09:00:00Z",
      durationSeconds: 3_600,
    });
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      success(window.monthKey === "2026-10" ? [running, other] : []),
    );
    const instance = coordinator(
      api({ fetchMonth, fetchCurrent: vi.fn(async () => success(running)) }),
      { initialCurrent: running, now: () => clock },
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();

    instance.applyRelay({
      version: 1,
      type: "snapshot",
      snapshot: {
        status: "idle",
        updatedAt: "2026-11-01T10:00:00Z",
        eventId: "21",
        eventCreatedAt: "2026-11-01T10:00:00Z",
      },
    });
    instance.applyRelay(
      changed({ ...other, stop: "2026-10-30T10:00:00Z", durationSeconds: 7_200 }),
    );
    instance.applyRelay({
      version: 1,
      type: "entry.changed",
      change: { action: "deleted", entry: running },
    });
    expect(instance.snapshot().history?.[0]).toMatchObject({ availability: "stale" });
  });

  it("marks last month stale when a refresh finds its running timer gone", async () => {
    const running = entry({ id: "july-gone", start: "2026-07-31T10:00:00Z" });
    let currentRunning = true;
    const fetchMonth = vi.fn(async (window: Parameters<CoordinatorApi["fetchMonth"]>[0]) =>
      success(window.monthKey === "2026-07" ? [running] : []),
    );
    const instance = coordinator(
      api({
        fetchMonth,
        fetchCurrent: vi.fn(async () => success(currentRunning ? running : null)),
      }),
      { initialCurrent: running },
    );
    await expect(instance.reconcile("full")).resolves.toBe("completed");
    await instance.refreshHistory();
    expect(instance.snapshot().history?.[0]).toMatchObject({
      key: "2026-07",
      availability: "ready",
    });

    currentRunning = false;
    instance.setConnection("offline");
    await expect(instance.stop()).resolves.toMatchObject({ outcome: "already_idle" });
    expect(instance.snapshot().history?.[0]).toMatchObject({
      key: "2026-07",
      availability: "stale",
    });
  });

  it("marks a 1,000-row month response partial", async () => {
    const monthEntries = Array.from({ length: 1_000 }, (_, index) =>
      entry({
        id: `month-${index}`,
        start: "2026-08-10T08:00:00Z",
        stop: "2026-08-10T08:01:00Z",
        durationSeconds: 60,
      }),
    );
    const instance = coordinator(api({ fetchMonth: vi.fn(async () => success(monthEntries)) }));

    await expect(instance.reconcile("full")).resolves.toBe("completed");
    expect(instance.snapshot().month).toMatchObject({
      availability: "ready",
      completedSeconds: 60_000,
      partial: true,
    });
  });

  it("does not let a stale month result overwrite a webhook mutation", async () => {
    const monthResult = deferred<ApiResult<RichTogglEntry[]>>();
    const webhookEntry = entry({
      id: "webhook-entry",
      start: "2026-08-27T11:53:00Z",
      stop: "2026-08-27T12:00:00Z",
      durationSeconds: 420,
    });
    const staleEntry = entry({
      id: "stale-month-entry",
      start: "2026-08-10T08:00:00Z",
      stop: "2026-08-10T10:00:00Z",
      durationSeconds: 7_200,
    });
    const fetchMonth = vi.fn(() => monthResult.promise);
    const instance = coordinator(api({ fetchMonth }));

    const reconciliation = instance.reconcile("full");
    await vi.waitFor(() => expect(fetchMonth).toHaveBeenCalledTimes(1));
    instance.applyRelay(changed(webhookEntry));
    monthResult.resolve(success([staleEntry]));

    await expect(reconciliation).resolves.toBe("completed");
    expect(instance.snapshot()).toMatchObject({
      completedTodaySeconds: 420,
      month: { completedSeconds: 420 },
    });
  });

  it("discards a month result after a relay snapshot changes the current timer", async () => {
    const monthResult = deferred<ApiResult<RichTogglEntry[]>>();
    const replacement = entry({ id: "replacement", description: "Replacement timer" });
    const staleEntry = entry({
      id: "stale-month-entry",
      start: "2026-08-10T08:00:00Z",
      stop: "2026-08-10T10:00:00Z",
      durationSeconds: 7_200,
    });
    const fetchMonth = vi.fn(() => monthResult.promise);
    const instance = coordinator(api({ fetchMonth }));
    instance.applyRelay(idleSnapshot("2026-08-27T11:59:59Z", "9"));

    const reconciliation = instance.reconcile("full");
    await vi.waitFor(() => expect(fetchMonth).toHaveBeenCalledTimes(1));
    instance.applyRelay(runningSnapshot(replacement));
    monthResult.resolve(success([staleEntry]));

    await expect(reconciliation).resolves.toBe("completed");
    expect(instance.snapshot()).toMatchObject({
      current: { id: replacement.id },
      month: { availability: "unavailable", completedSeconds: 0 },
    });
  });

  it("does not let a stale month result overwrite an accepted local stop", async () => {
    const original = entry({ id: "local-entry", start: "2026-08-27T11:50:00Z" });
    const stopped = entry({
      ...original,
      stop: "2026-08-27T12:00:00Z",
      durationSeconds: 600,
    });
    const staleEntry = entry({
      id: "stale-month-entry",
      start: "2026-08-10T08:00:00Z",
      stop: "2026-08-10T10:00:00Z",
      durationSeconds: 7_200,
    });
    const monthResult = deferred<ApiResult<RichTogglEntry[]>>();
    const fetchMonth = vi.fn(() => monthResult.promise);
    const instance = coordinator(
      api({
        fetchCurrent: vi.fn(async () => success(original)),
        fetchMonth,
        stopTimeEntry: vi.fn(async () => success(stopped)),
      }),
      {
        initialCurrent: original,
        requestScheduler: new TogglRequestScheduler({
          minimumStartIntervalMilliseconds: 0,
        }),
      },
    );

    const reconciliation = instance.reconcile("full");
    await vi.waitFor(() => expect(fetchMonth).toHaveBeenCalledTimes(1));
    const stop = instance.stop();
    expect(instance.snapshot().pending).toBeNull();
    monthResult.resolve(success([staleEntry]));

    await expect(reconciliation).resolves.toBe("completed");
    await expect(stop).resolves.toMatchObject({ outcome: "stopped" });
    expect(instance.snapshot()).toMatchObject({
      completedTodaySeconds: 600,
      month: { completedSeconds: 600 },
    });
  });

  it("refreshes and persists presets only when rich REST data changes the list", async () => {
    const persist = vi.fn(async () => undefined);
    const instance = coordinator(api(), { initialPresets: [], persistPresets: persist });
    await instance.reconcile("full");
    expect(persist).not.toHaveBeenCalled();

    const rich = entry({ start: "2026-08-27T11:00:00Z" });
    const filled = coordinator(
      api({
        fetchToday: vi.fn(async () => success([rich])),
        fetchCurrent: vi.fn(async () => success(null)),
      }),
      { initialPresets: [], persistPresets: persist },
    );
    await filled.reconcile("full");
    expect(persist).toHaveBeenCalledTimes(1);
    expect(filled.snapshot().presets[0]).toMatchObject({ description: "Review" });

    const beforeToday = entry({
      id: "808",
      description: "Overnight",
      start: "2026-08-26T20:00:00Z",
    });
    const overnight = coordinator(
      api({
        fetchToday: vi.fn(async () => success([])),
        fetchCurrent: vi.fn(async () => success(beforeToday)),
      }),
      { initialPresets: [] },
    );
    await overnight.reconcile("full");
    expect(overnight.snapshot().presets[0]).toMatchObject({
      description: "Overnight",
      lastUsedAt: "2026-08-26T20:00:00Z",
    });
  });

  it("preserves an existing preset UUID when an over-cap unordered batch matches it last", async () => {
    const existing = preset({ lastUsedAt: "2026-08-27T08:00:00Z" });
    const newEntries = [4, 1, 8, 3, 6, 2, 7, 5].map((hour) =>
      entry({
        id: `90${hour}`,
        description: `New activity ${hour}`,
        start: `2026-08-27T${String(8 + hour).padStart(2, "0")}:00:00Z`,
      }),
    );
    const matchingEntry = entry({ start: "2026-08-27T17:00:00Z" });
    const instance = coordinator(
      api({
        fetchToday: vi.fn(async () => success([...newEntries, matchingEntry])),
        fetchCurrent: vi.fn(async () => success(null)),
      }),
      { initialPresets: [existing] },
    );

    await instance.reconcile("full");

    const refreshed = instance.snapshot().presets;
    expect(refreshed).toHaveLength(8);
    expect(refreshed.find(({ description }) => description === "Review")?.id).toBe(existing.id);
  });

  it("surfaces preset persistence failure without rolling back timer state", async () => {
    const log = vi.fn();
    const instance = new ClientCoordinator({
      api: api(),
      timezone: "Africa/Cairo",
      weekStart: 0,
      quotaGate: { record: vi.fn() },
      requestScheduler: immediateScheduler(),
      now: () => now,
      initialState: setConnection(createState("2026-08-27"), "connected"),
      initialConfidence: "confirmed",
      initialPresets: [preset()],
      persistPresets: async () => {
        throw new Error("disk full");
      },
      log,
    });

    await expect(instance.resume()).resolves.toMatchObject({ outcome: "resumed" });
    expect(instance.snapshot()).toMatchObject({
      status: "running",
      current: { id: "101" },
      error: "request_failed",
    });
    expect(log).toHaveBeenCalledWith("preset_persist_failed", expect.any(Error));
  });
});
