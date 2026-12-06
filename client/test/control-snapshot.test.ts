import { describe, expect, it } from "vitest";

import {
  type ControlSnapshot,
  type ControlTodayEntry,
  controlFrameBytes,
  controlSnapshotSchema,
} from "../src/control-protocol.js";
import {
  boundedControlSnapshot,
  type ControlSnapshotBase,
  chronologicalTodayEntries,
} from "../src/control-snapshot.js";
import { type ClientEntry, type ClientState, createState } from "../src/state.js";

function entry(id: string, start: string, description = "Review"): ClientEntry {
  return {
    id,
    workspaceId: "202",
    userId: "303",
    projectId: "404",
    projectName: "Internal",
    projectColor: "#c9806b",
    taskName: "PR review",
    description,
    start,
    stop: "2026-08-27T11:00:00Z",
    durationSeconds: 1_800,
  };
}

function base(overrides: Partial<ControlSnapshotBase> = {}): ControlSnapshotBase {
  return {
    version: 1,
    type: "snapshot",
    status: "idle",
    connection: "connected",
    confidence: "confirmed",
    pending: null,
    current: null,
    timezone: "Africa/Cairo",
    completedTodaySeconds: 3_600,
    currentContributesToToday: false,
    month: {
      availability: "ready",
      partial: false,
      key: "2026-08",
      completedSeconds: 7_200,
      currentContributes: false,
      synchronizedAt: "2026-08-27T11:00:00Z",
    },
    presets: [],
    generatedAt: "2026-08-27T12:00:00Z",
    lastSynchronizedAt: "2026-08-27T11:00:00Z",
    error: null,
    ...overrides,
  };
}

describe("bounded control snapshots", () => {
  it("keeps chronological segments distinct and unions the current row by ID", () => {
    const initial = createState("2026-08-27");
    const state: ClientState = {
      ...initial,
      current: {
        id: "103",
        workspaceId: "202",
        description: "Review",
        projectId: "404",
        projectName: "Internal",
        projectColor: "#c9806b",
        taskName: "PR review",
        start: "2026-08-27T11:30:00Z",
      },
      currentContributesToToday: true,
      entries: new Map([
        ["101", entry("101", "2026-08-27T09:00:00Z")],
        ["102", entry("102", "2026-08-27T10:00:00Z")],
        ["103", entry("103", "2026-08-27T08:00:00Z", "Stale row")],
      ]),
    };

    const rows = chronologicalTodayEntries(state);

    expect(rows.map(({ id }) => id)).toEqual(["103", "102", "101"]);
    expect(rows.filter(({ description }) => description === "Review")).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      id: "103",
      description: "Review",
      start: "2026-08-27T11:30:00Z",
      stop: null,
    });
  });

  it("caps visible history at 50 rows and accounts for every omission", () => {
    const rows = Array.from({ length: 55 }, (_, index) => ({
      ...entry(String(1_000 + index), `2026-08-27T${String(index % 24).padStart(2, "0")}:00:00Z`),
      stop: null,
    }));

    const snapshot = boundedControlSnapshot(base(), rows, Number.POSITIVE_INFINITY);

    expect(snapshot.todayEntries).toHaveLength(50);
    expect(snapshot.todayEntryCount).toBe(55);
    expect(snapshot.todayEntriesOmitted).toBe(5);
  });

  it("uses UTF-8 frame bytes and never truncates an included label", () => {
    const first: ControlTodayEntry = entry("101", "2026-08-27T10:00:00Z", "Complete label");
    const second: ControlTodayEntry = entry("102", "2026-08-27T09:00:00Z", "🔥".repeat(2_000));
    const oneRow: ControlSnapshot = {
      ...base(),
      todayEntries: [first],
      todayEntryCount: 2,
      todayEntriesOmitted: 1,
    };

    const snapshot = boundedControlSnapshot(base(), [first, second], controlFrameBytes(oneRow));

    expect(snapshot.todayEntries).toEqual([first]);
    expect(snapshot.todayEntries[0]?.description).toBe("Complete label");
    expect(snapshot.todayEntriesOmitted).toBe(1);
    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(controlFrameBytes(oneRow));
  });

  it("packs Yesterday rows into the budget left after Today and accounts for the rest", () => {
    const long = (id: string, start: string): ControlTodayEntry => {
      const {
        workspaceId: _workspace,
        userId: _user,
        ...row
      } = entry(id, start, "x".repeat(2_300));
      return row;
    };
    const yesterdayRows = Array.from({ length: 30 }, (_, index) =>
      long(String(2_000 + index), `2026-08-26T${String(index % 24).padStart(2, "0")}:00:00Z`),
    );
    const todayRows = [long("3000", "2026-08-27T10:00:00Z"), long("3001", "2026-08-27T09:00:00Z")];
    const snapshot = boundedControlSnapshot(
      base({
        yesterday: {
          availability: "ready",
          partial: false,
          key: "2026-08-26",
          completedSeconds: 54_000,
          currentContributes: false,
          entryCount: 35,
          entries: yesterdayRows,
          entriesOmitted: 5,
          synchronizedAt: "2026-08-27T11:00:00Z",
        },
      }),
      todayRows,
    );

    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(48 * 1_024);
    expect(snapshot.todayEntries.map((row) => row.id)).toEqual(["3000", "3001"]);
    expect(snapshot.yesterday?.entries.length).toBeGreaterThan(0);
    expect(snapshot.yesterday?.entries.length).toBeLessThan(30);
    expect(
      (snapshot.yesterday?.entries.length ?? 0) + (snapshot.yesterday?.entriesOmitted ?? 0),
    ).toBe(35);
    expect(controlSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  });

  it("keeps Yesterday's running row even when Today's rows fill the budget", () => {
    const long = (id: string, start: string): ControlTodayEntry => {
      const {
        workspaceId: _workspace,
        userId: _user,
        ...row
      } = entry(id, start, "x".repeat(2_300));
      return row;
    };
    const running: ControlTodayEntry = {
      ...long("4000", "2026-08-26T20:00:00Z"),
      stop: null,
      durationSeconds: null,
    };
    const todayRows = Array.from({ length: 50 }, (_, index) =>
      long(String(5_000 + index), `2026-08-27T${String(index % 24).padStart(2, "0")}:00:00Z`),
    );
    const snapshot = boundedControlSnapshot(
      base({
        yesterday: {
          availability: "unavailable",
          partial: false,
          key: "2026-08-26",
          completedSeconds: 0,
          currentContributes: true,
          entryCount: 1,
          entries: [running],
          entriesOmitted: 0,
          synchronizedAt: null,
        },
      }),
      todayRows,
    );

    expect(snapshot.yesterday?.entries.map((row) => row.id)).toEqual(["4000"]);
    expect(snapshot.todayEntriesOmitted).toBeGreaterThan(0);
    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(48 * 1_024);
  });

  it("drops a running Yesterday row that alone would exceed the frame budget", () => {
    const {
      workspaceId: _workspace,
      userId: _user,
      ...huge
    } = entry("6000", "2026-08-26T20:00:00Z", "x".repeat(60_000));
    const snapshot = boundedControlSnapshot(
      base({
        yesterday: {
          availability: "unavailable",
          partial: false,
          key: "2026-08-26",
          completedSeconds: 0,
          currentContributes: true,
          entryCount: 1,
          entries: [{ ...huge, stop: null, durationSeconds: null }],
          entriesOmitted: 0,
          synchronizedAt: null,
        },
      }),
      [],
    );
    expect(snapshot.yesterday).toMatchObject({ entries: [], entryCount: 1, entriesOmitted: 1 });
    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(48 * 1_024);
  });
  it("leaves Yesterday out when the rest of the snapshot leaves no room for it", () => {
    const {
      workspaceId: _workspace,
      userId: _user,
      ...row
    } = entry("7000", "2026-08-26T10:00:00Z");
    const yesterday = {
      availability: "ready" as const,
      partial: false,
      key: "2026-08-26",
      completedSeconds: 3_600,
      currentContributes: false,
      entryCount: 1,
      entries: [row],
      entriesOmitted: 0,
      synchronizedAt: "2026-08-27T09:00:00Z",
      daySynchronized: true,
    };
    const withoutYesterday = boundedControlSnapshot(base(), []);
    const budget = controlFrameBytes(withoutYesterday) + 8;
    const snapshot = boundedControlSnapshot(base({ yesterday }), [], budget);

    expect(snapshot.yesterday).toBeUndefined();
    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(budget);
  });
  it("does not let an unavailable, empty Yesterday take room from a Today row", () => {
    const {
      workspaceId: _workspace,
      userId: _user,
      ...row
    } = entry("8000", "2026-08-27T10:00:00Z");
    const yesterday = {
      availability: "unavailable" as const,
      partial: false,
      key: "2026-08-26",
      completedSeconds: 0,
      currentContributes: false,
      entryCount: 0,
      entries: [],
      entriesOmitted: 0,
      synchronizedAt: null,
    };
    const withRow = boundedControlSnapshot(base(), [row]);
    const budget = controlFrameBytes(withRow) + 8;
    const snapshot = boundedControlSnapshot(base({ yesterday }), [row], budget);

    expect(snapshot.todayEntries.map((entry) => entry.id)).toEqual(["8000"]);
    expect(snapshot.yesterday).toBeUndefined();
    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(budget);
  });
  it("keeps an unavailable Yesterday whose running row was left out for size", () => {
    const { workspaceId: _w, userId: _u, ...today } = entry("8100", "2026-08-27T10:00:00Z");
    const {
      workspaceId: _w2,
      userId: _u2,
      ...huge
    } = entry("8101", "2026-08-26T20:00:00Z", "x".repeat(60_000));
    const yesterday = {
      availability: "unavailable" as const,
      partial: false,
      key: "2026-08-26",
      completedSeconds: 0,
      currentContributes: true,
      entryCount: 1,
      entries: [{ ...huge, stop: null, durationSeconds: null }],
      entriesOmitted: 0,
      synchronizedAt: null,
    };
    const withRow = boundedControlSnapshot(base(), [today]);
    const budget = controlFrameBytes(withRow) + 8;
    const snapshot = boundedControlSnapshot(base({ yesterday }), [today], budget);

    expect(snapshot.yesterday).toMatchObject({ entries: [], entryCount: 1, entriesOmitted: 1 });
    expect(controlFrameBytes(snapshot)).toBeLessThanOrEqual(budget);
  });
});
