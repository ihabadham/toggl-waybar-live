#!/usr/bin/env node

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const defaultConfigDirectory = "__TOGGL_WAYBAR_EWW_CONFIG_DIR__";
const drawerName = "toggl-drawer";
const drawerMode = "toggl-waybar-drawer";
const defaultRevealDurationMilliseconds = 180;

type DrawerAction = "open" | "close" | "toggle";

interface ParsedArguments {
  action: DrawerAction;
  output: string | null;
}

export interface DrawerCommandResult {
  exitCode: number;
  stderr: string;
  stdout: string;
}

export interface DrawerControllerDependencies {
  configDirectory?: string;
  ewwExecutable?: string;
  revealDurationMilliseconds?: number;
  run?: (command: string, arguments_: readonly string[]) => Promise<DrawerCommandResult>;
  sleep?: (milliseconds: number) => Promise<void>;
  swaySocket?: string | null;
  writeError?: (value: string) => void;
}

function usage(): string {
  return "Usage: toggl-waybar-drawer <open|close|toggle> [--output OUTPUT]";
}

function parseArguments(arguments_: readonly string[]): ParsedArguments | null {
  const action = arguments_[0];
  if (action !== "open" && action !== "close" && action !== "toggle") {
    return null;
  }
  if (arguments_.length === 1) {
    return { action, output: null };
  }
  const output = arguments_[2];
  if (
    arguments_.length !== 3 ||
    arguments_[1] !== "--output" ||
    output === undefined ||
    output.trim().length === 0
  ) {
    return null;
  }
  return { action, output };
}

function runCommand(command: string, arguments_: readonly string[]): Promise<DrawerCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...arguments_], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (exitCode) => {
      resolve({ exitCode: exitCode ?? 1, stdout, stderr });
    });
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function nonEmpty(value: string | undefined): string | null {
  return value === undefined || value.trim().length === 0 ? null : value;
}

function ewwArguments(configDirectory: string, ...arguments_: string[]): string[] {
  return ["--force-wayland", "--config", configDirectory, "--no-daemonize", ...arguments_];
}

function failureMessage(command: string, result: DrawerCommandResult): string {
  const detail = result.stderr.trim();
  return detail.length > 0 ? detail : `${command} exited with status ${result.exitCode}`;
}

function ewwScreen(
  stdout: string,
  requestedOutput: string | null,
): { index: string; name: string } | null {
  try {
    const outputs: unknown = JSON.parse(stdout);
    if (!Array.isArray(outputs)) {
      return null;
    }
    const activeOutputs = outputs.filter(
      (output): output is { active: true; focused: boolean; name: string } =>
        typeof output === "object" &&
        output !== null &&
        "active" in output &&
        output.active === true &&
        "focused" in output &&
        typeof output.focused === "boolean" &&
        "name" in output &&
        typeof output.name === "string" &&
        output.name.trim().length > 0,
    );
    const index =
      requestedOutput === null
        ? activeOutputs.findIndex((output) => output.focused)
        : activeOutputs.findIndex((output) => output.name === requestedOutput);
    const output = activeOutputs[index];
    return output === undefined ? null : { index: String(index), name: output.name };
  } catch {
    return null;
  }
}

// Layer surfaces that do not ignore exclusive zones start below Waybar, so a
// 100%-height drawer would run past the bottom edge. The visible workspace's
// rectangle is the output's usable area, which bounds the drawer exactly.
function usableAreaSize(stdout: string, outputName: string): string | null {
  try {
    const workspaces: unknown = JSON.parse(stdout);
    if (!Array.isArray(workspaces)) {
      return null;
    }
    for (const workspace of workspaces) {
      if (
        typeof workspace !== "object" ||
        workspace === null ||
        workspace.output !== outputName ||
        workspace.visible !== true
      ) {
        continue;
      }
      const rect: unknown = workspace.rect;
      if (typeof rect !== "object" || rect === null) {
        return null;
      }
      const { width, height } = rect as { width?: unknown; height?: unknown };
      return typeof width === "number" &&
        typeof height === "number" &&
        Number.isInteger(width) &&
        Number.isInteger(height) &&
        width > 0 &&
        height > 0
        ? `${width}x${height}`
        : null;
    }
    return null;
  } catch {
    return null;
  }
}

function hasDrawerWindow(stdout: string): boolean {
  return stdout.split("\n").some((line) => line.split(":", 1)[0]?.trim() === drawerName);
}

function hasDrawerMode(stdout: string): boolean {
  try {
    const modes: unknown = JSON.parse(stdout);
    return (
      Array.isArray(modes) &&
      modes.every((mode): mode is string => typeof mode === "string") &&
      modes.includes(drawerMode)
    );
  } catch {
    return false;
  }
}

export async function runDrawerController(
  arguments_: readonly string[],
  dependencies: DrawerControllerDependencies = {},
): Promise<number> {
  const parsed = parseArguments(arguments_);
  const writeError = dependencies.writeError ?? ((value) => process.stderr.write(value));
  if (parsed === null) {
    writeError(`${usage()}\n`);
    return 2;
  }

  const configDirectory = dependencies.configDirectory ?? defaultConfigDirectory;
  const ewwExecutable =
    dependencies.ewwExecutable ?? nonEmpty(process.env.TOGGL_WAYBAR_EWW_EXECUTABLE) ?? "eww";
  const revealDurationMilliseconds =
    dependencies.revealDurationMilliseconds ?? defaultRevealDurationMilliseconds;
  const run = dependencies.run ?? runCommand;
  const sleep = dependencies.sleep ?? delay;
  const swaySocket =
    dependencies.swaySocket === undefined
      ? (nonEmpty(process.env.SWAYSOCK) ??
        nonEmpty(process.env.I3SOCK) ??
        nonEmpty(process.env.SCROLLSOCK))
      : dependencies.swaySocket;
  const eww = (...ewwArguments_: string[]) =>
    run(ewwExecutable, ewwArguments(configDirectory, ...ewwArguments_));
  const sway = (...arguments_: string[]) =>
    run("swaymsg", swaySocket === null ? arguments_ : ["--socket", swaySocket, ...arguments_]);

  const cleanupFailedOpen = async (originalFailure: string): Promise<number> => {
    const failures = [originalFailure];
    try {
      const closed = await eww("close", drawerName);
      if (closed.exitCode !== 0) {
        failures.push(
          `Unable to clean up the Toggl drawer window: ${failureMessage("eww", closed)}`,
        );
      }
    } catch (error) {
      failures.push(
        `Unable to clean up the Toggl drawer window: ${error instanceof Error ? error.message : "eww failed"}`,
      );
    }
    try {
      const restored = await sway("mode", "default");
      if (restored.exitCode !== 0) {
        failures.push(
          `Unable to restore the default Sway mode: ${failureMessage("swaymsg", restored)}`,
        );
      }
    } catch (error) {
      failures.push(
        `Unable to restore the default Sway mode: ${error instanceof Error ? error.message : "swaymsg failed"}`,
      );
    }
    writeError(`${failures.join("\n")}\n`);
    return 1;
  };

  const open = async (): Promise<number> => {
    const outputs = await sway("-t", "get_outputs", "--raw");
    if (outputs.exitCode !== 0) {
      writeError(`Unable to inspect active Sway outputs: ${failureMessage("swaymsg", outputs)}\n`);
      return 1;
    }
    const screen = ewwScreen(outputs.stdout, parsed.output);
    if (screen === null) {
      writeError(
        parsed.output === null
          ? "Unable to map the focused Sway output to Eww's monitor order.\n"
          : `Unable to map active Sway output ${JSON.stringify(parsed.output)} to Eww's monitor order.\n`,
      );
      return 1;
    }

    try {
      const reset = await eww(
        "update",
        "today_expanded=false",
        "yesterday_expanded=false",
        "month_history_expanded=false",
      );
      if (reset.exitCode !== 0) {
        writeError(`Unable to reset the Today disclosure: ${failureMessage("eww", reset)}\n`);
        return 1;
      }
    } catch (error) {
      writeError(
        `Unable to reset the Today disclosure: ${error instanceof Error ? error.message : "eww failed"}\n`,
      );
      return 1;
    }

    // A full-output drawer would run past the screen's bottom edge, so an
    // unknown usable area stops the open like an unknown output does.
    let size: string | null = null;
    try {
      const workspaces = await sway("-t", "get_workspaces", "--raw");
      size = workspaces.exitCode === 0 ? usableAreaSize(workspaces.stdout, screen.name) : null;
    } catch {
      size = null;
    }
    if (size === null) {
      writeError(`Unable to read the usable area of Sway output ${JSON.stringify(screen.name)}.\n`);
      return 1;
    }
    const opened = await eww(
      "open",
      drawerName,
      "--id",
      drawerName,
      "--screen",
      screen.index,
      "--size",
      size,
    );
    if (opened.exitCode !== 0) {
      writeError(`Unable to open the Toggl drawer: ${failureMessage("eww", opened)}\n`);
      return 1;
    }
    try {
      const revealed = await eww("update", "drawer_revealed=true");
      if (revealed.exitCode !== 0) {
        return cleanupFailedOpen(
          `Unable to reveal the Toggl drawer: ${failureMessage("eww", revealed)}`,
        );
      }
    } catch (error) {
      return cleanupFailedOpen(
        `Unable to reveal the Toggl drawer: ${error instanceof Error ? error.message : "eww failed"}`,
      );
    }

    try {
      const modes = await sway("-t", "get_binding_modes", "--raw");
      if (modes.exitCode === 0 && hasDrawerMode(modes.stdout)) {
        await sway("mode", drawerMode);
      }
    } catch {
      // Opening the drawer does not depend on the optional Escape binding mode.
    }
    return 0;
  };

  const close = async (): Promise<number> => {
    const failures: string[] = [];
    try {
      const hidden = await eww("update", "drawer_revealed=false");
      if (hidden.exitCode !== 0) {
        failures.push(`Unable to hide the Toggl drawer: ${failureMessage("eww", hidden)}`);
      }
    } catch (error) {
      failures.push(
        `Unable to hide the Toggl drawer: ${error instanceof Error ? error.message : "eww failed"}`,
      );
    }

    await sleep(revealDurationMilliseconds);
    try {
      const closed = await eww("close", drawerName);
      if (closed.exitCode !== 0) {
        failures.push(`Unable to close the Toggl drawer: ${failureMessage("eww", closed)}`);
      }
    } catch (error) {
      failures.push(
        `Unable to close the Toggl drawer: ${error instanceof Error ? error.message : "eww failed"}`,
      );
    }

    try {
      const restored = await sway("mode", "default");
      if (restored.exitCode !== 0) {
        failures.push(
          `Unable to restore the default Sway mode: ${failureMessage("swaymsg", restored)}`,
        );
      }
    } catch (error) {
      failures.push(
        `Unable to restore the default Sway mode: ${error instanceof Error ? error.message : "swaymsg failed"}`,
      );
    }

    if (failures.length > 0) {
      writeError(`${failures.join("\n")}\n`);
      return 1;
    }
    return 0;
  };

  try {
    if (parsed.action === "open") {
      return await open();
    }
    if (parsed.action === "close") {
      return await close();
    }

    const active = await eww("active-windows");
    if (active.exitCode !== 0) {
      writeError(`Unable to inspect active Eww windows: ${failureMessage("eww", active)}\n`);
      return 1;
    }
    return hasDrawerWindow(active.stdout) ? await close() : await open();
  } catch (error) {
    writeError(`${error instanceof Error ? error.message : "Toggl drawer command failed"}\n`);
    return 1;
  }
}

async function main(): Promise<void> {
  process.exitCode = await runDrawerController(process.argv.slice(2));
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
