import { z } from "zod";

import { readPrivateJson, writePrivateJson } from "./private-json-file.js";
import { runtimePaths } from "./runtime-path.js";
import type { RendererState } from "./state.js";

const maximumStateBytes = 64 * 1_024;

const rendererStateSchema = z.strictObject({
  status: z.enum(["running", "idle", "offline"]),
  connection: z.enum(["connected", "stale", "offline"]),
  label: z.string().nullable(),
  description: z.string().nullable(),
  projectName: z.string().nullable(),
  entryStart: z.iso.datetime({ offset: true }).nullable(),
  todayTrackedSeconds: z.number().finite().nonnegative(),
  runningContributesToToday: z.boolean(),
  yesterdayTrackedSeconds: z.number().finite().nonnegative().default(0),
  runningContributesToYesterday: z.boolean().default(false),
  generatedAt: z.iso.datetime({ offset: true }),
  lastSynchronizedAt: z.iso.datetime({ offset: true }).nullable(),
  pending: z.enum(["stopping", "resuming"]).nullable().default(null),
});

export function defaultRuntimeStatePath(environment: NodeJS.ProcessEnv = process.env): string {
  return runtimePaths(environment).stateFile;
}

export async function publishRuntimeState(path: string, state: RendererState): Promise<void> {
  await writePrivateJson(path, state, {
    directoryDescription: "Runtime state directory",
    targetDescription: "Runtime state target",
    temporaryPrefix: "state",
  });
}

export async function readRuntimeState(path: string): Promise<RendererState | null> {
  return readPrivateJson(path, { maximumBytes: maximumStateBytes }, (value) =>
    rendererStateSchema.parse(value),
  );
}
