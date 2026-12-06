#!/usr/bin/env node

import { realpathSync } from "node:fs";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { loadRendererOptions } from "./config.js";
import { renderWaybar } from "./render.js";
import { defaultRuntimeStatePath, readRuntimeState } from "./runtime-file.js";
import type { RendererState } from "./state.js";

const tickMilliseconds = 1_000;

const offlineState: RendererState = {
  status: "offline",
  connection: "offline",
  label: null,
  description: null,
  projectName: null,
  entryStart: null,
  todayTrackedSeconds: 0,
  runningContributesToToday: false,
  generatedAt: new Date(0).toISOString(),
  lastSynchronizedAt: null,
  pending: null,
};

export async function renderOnce(
  runtimePath: string,
  labelMaxChars: number,
  now = new Date().toISOString(),
): Promise<string> {
  const state = (await readRuntimeState(runtimePath)) ?? offlineState;
  return JSON.stringify(renderWaybar(state, now, { labelMaxChars }));
}

export function startRenderer(
  render: () => Promise<string>,
  output: Writable = process.stdout,
): () => void {
  let writing = false;
  let blocked = false;
  let pendingTick = false;
  let stopped = false;
  const onDrain = (): void => {
    blocked = false;
    if (pendingTick) {
      void tick();
    }
  };
  const tick = async (): Promise<void> => {
    if (stopped || writing) {
      return;
    }
    if (blocked) {
      pendingTick = true;
      return;
    }
    pendingTick = false;
    writing = true;
    try {
      const value = await render();
      if (!stopped && !output.write(`${value}\n`)) {
        blocked = true;
        output.once("drain", onDrain);
      }
    } finally {
      writing = false;
    }
  };

  const timer = setInterval(() => void tick(), tickMilliseconds);
  const stop = (): void => {
    stopped = true;
    clearInterval(timer);
    output.off("drain", onDrain);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    process.exitCode = 0;
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  void tick();
  return stop;
}

async function main(): Promise<void> {
  let runtimePath: string;
  let labelMaxChars: number;
  try {
    const config = loadRendererOptions();
    runtimePath = defaultRuntimeStatePath();
    labelMaxChars = config.labelMaxChars;
  } catch {
    process.stdout.write(
      `${JSON.stringify(renderWaybar(offlineState, new Date().toISOString(), { labelMaxChars: 12 }))}\n`,
    );
    return;
  }

  startRenderer(() => renderOnce(runtimePath, labelMaxChars));
}

function isMainModule(): boolean {
  try {
    return Boolean(
      process.argv[1] &&
        realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)),
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  await main();
}
