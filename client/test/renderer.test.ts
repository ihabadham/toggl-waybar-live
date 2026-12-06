import { Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startRenderer } from "../src/renderer.js";

const stops: Array<() => void> = [];
const outputs: Writable[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const output of outputs.splice(0)) output.destroy();
  vi.useRealTimers();
});

describe("renderer output", () => {
  it("emits immediately and continues refreshing once each second", async () => {
    const lines: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    outputs.push(output);
    let state = "initial";
    stops.push(startRenderer(async () => state, output));
    await setImmediate();

    expect(lines).toEqual(["initial\n"]);
    state = "updated";
    await vi.advanceTimersByTimeAsync(999);
    expect(lines).toEqual(["initial\n"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(lines).toEqual(["initial\n", "updated\n"]);
  });

  it("bounds buffered output while blocked and renders the latest state after drain", async () => {
    const lines: string[] = [];
    let release: (() => void) | undefined;
    const output = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        if (lines.length === 1) release = callback;
        else callback();
      },
    });
    outputs.push(output);
    let state = "initial";
    let rendered = 0;
    stops.push(
      startRenderer(async () => {
        rendered += 1;
        return state;
      }, output),
    );
    await setImmediate();
    expect(output.writableNeedDrain).toBe(true);
    state = "missed";
    await vi.advanceTimersByTimeAsync(10_000);

    expect(output.writableLength).toBe(Buffer.byteLength("initial\n"));
    expect(rendered).toBe(1);
    state = "latest";
    release?.();
    await setImmediate();
    expect(lines).toEqual(["initial\n", "latest\n"]);
    expect(rendered).toBe(2);
  });

  it("removes its timer and listeners when stopped while output is blocked", async () => {
    const lines: string[] = [];
    let release: (() => void) | undefined;
    const output = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        release = callback;
      },
    });
    outputs.push(output);
    const sigtermListeners = process.listenerCount("SIGTERM");
    const sigintListeners = process.listenerCount("SIGINT");
    const stop = startRenderer(async () => "initial", output);
    stops.push(stop);
    await setImmediate();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(output.listenerCount("drain")).toBe(1);

    stop();
    stop();
    expect(output.listenerCount("drain")).toBe(0);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermListeners);
    expect(process.listenerCount("SIGINT")).toBe(sigintListeners);
    expect(vi.getTimerCount()).toBe(0);
    release?.();
    await setImmediate();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lines).toEqual(["initial\n"]);
  });

  it("does not write an in-flight render after stopping", async () => {
    const lines: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    outputs.push(output);
    let finishRender: ((value: string) => void) | undefined;
    const stop = startRenderer(
      () =>
        new Promise<string>((resolve) => {
          finishRender = resolve;
        }),
      output,
    );
    stops.push(stop);

    stop();
    finishRender?.("too late");
    await setImmediate();
    expect(lines).toEqual([]);
  });
});
