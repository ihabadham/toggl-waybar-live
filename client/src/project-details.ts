import type { NormalizedEntry } from "@toggl-waybar-live/shared";

import { type ProjectColor, projectColor } from "./project-color.js";

export interface FetchedDetails {
  projectColor: ProjectColor | null;
  taskName: string | null;
}

// Entries fetched from Toggl carry the project color and task name, while relay
// updates and running-timer notices carry only the project ID. Read the details
// when an entry has them.
export function fetchedDetails(entry: NormalizedEntry): FetchedDetails {
  const details = entry as NormalizedEntry & { projectColor?: unknown; taskName?: unknown };
  return {
    projectColor: projectColor(details.projectColor),
    taskName: typeof details.taskName === "string" ? details.taskName : null,
  };
}

export interface ProjectDetails {
  color(projectId: string | null, known: ProjectColor | null): ProjectColor | null;
  name(projectId: string | null, known: string | null): string | null;
}

// A borrowed name is copied into the drawer snapshot and Waybar's runtime
// file, so an implausibly long one is not borrowed and cannot crowd out
// either output's size limit.
export const maximumBorrowedProjectNameLength = 255;

// A project's name and color are the same on every entry, so an entry missing
// them can borrow them from another entry of the same project. Task names
// cannot be borrowed because a project has many tasks.
export function projectDetailsFrom(
  sources: Iterable<Iterable<NormalizedEntry & { projectColor?: unknown }>>,
): ProjectDetails {
  const colors = new Map<string, ProjectColor>();
  const names = new Map<string, string>();
  for (const entries of sources) {
    for (const entry of entries) {
      if (entry.projectId === null) continue;
      const color = projectColor(entry.projectColor);
      if (color !== null && !colors.has(entry.projectId)) colors.set(entry.projectId, color);
      if (
        entry.projectName !== null &&
        entry.projectName.length <= maximumBorrowedProjectNameLength &&
        !names.has(entry.projectId)
      ) {
        names.set(entry.projectId, entry.projectName);
      }
    }
  }
  return {
    color: (projectId, known) =>
      known ?? (projectId === null ? null : (colors.get(projectId) ?? null)),
    name: (projectId, known) =>
      known ?? (projectId === null ? null : (names.get(projectId) ?? null)),
  };
}
