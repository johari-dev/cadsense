import type { ScopedProjectRef } from "@cadsense/contracts";
import { createContext } from "react";

import { resolveProjectExpanded } from "../../uiStateStore";

/**
 * `ThreadSidebar` inside the sidebar embed's Threads tab (`embed/EmbedThreads.tsx`), where it lists
 * one project first, expanded, and starts every other project collapsed under it.
 */
export interface ThreadSidebarEmbed {
  /** The project to list first. Null while the shell has none: every project starts collapsed. */
  readonly projectRef: ScopedProjectRef | null;
  /** A short note beside that project's name, such as "This tab". */
  readonly note: string | null;
}

/** The embed's project as a sidebar row's `projectKey`, for the rows. Null outside the embed. */
export const ThreadSidebarEmbedContext = createContext<{
  readonly projectKey: string | null;
  readonly note: string | null;
} | null>(null);

/**
 * Whether a project row shows its threads. A choice the user made wins. Without one, the desktop
 * expands every project, and the embed expands only its own project.
 */
export function resolveSidebarProjectExpanded(
  projectExpandedById: Readonly<Record<string, boolean>>,
  preferenceKeys: readonly string[],
  projectKey: string,
  embed: { readonly projectKey: string | null } | null,
): boolean {
  if (embed && preferenceKeys.every((key) => projectExpandedById[key] === undefined))
    return projectKey === embed.projectKey;
  return resolveProjectExpanded(projectExpandedById, preferenceKeys);
}
