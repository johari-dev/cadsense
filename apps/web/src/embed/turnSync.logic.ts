/**
 * The sidebar's decisions before it sends a message: whether to ask Onshape if the model changed
 * since the last sync, what the answer leads to, and the revision the user said No to. Only the
 * browser extension's sidebar asks (`TurnSyncGate.tsx`); the desktop app syncs with its Sync
 * button only.
 */
import {
  onshapeAccessModeUsesBrowser,
  onshapeProjectAccess,
  projectSource,
  type CadSyncRoot,
  type OnshapeSourceCheckResult,
  type OnshapeSyncBeforeSend,
} from "@cadsense/contracts";

import { cadRootVersion, cadSyncTarget } from "../cad/useCadSync";
import type { Project } from "../types";

/**
 * The root to check before a message, or null to send without a check:
 *
 * - Only an Onshape project with CAD on, whose root has a snapshot to compare with.
 * - Not a key-only project (nor one on another Onshape host, which reads with its key only): the
 *   check reads through a browser only, and a key would spend its allowance on every message.
 * - Not a steer (`steering`, a message while this chat's reply runs): the server refuses a sync
 *   while any chat in the project runs.
 * - Not while a CAD operation runs: Send waits for it anyway.
 *
 * The root is the project's own element in its configuration (`cadSyncTarget` with no shown
 * root): the tab the sidebar sits on.
 */
export function turnSyncCheck(project: Project, steering: boolean): CadSyncRoot | null {
  const source = projectSource(project);
  if (source.kind !== "onshape" || steering) return null;
  if (project.cad?.enabled === false || project.cad?.operation) return null;
  if (!onshapeAccessModeUsesBrowser(onshapeProjectAccess(source.source).mode)) return null;
  const root = cadSyncTarget(project, null);
  if (!root || cadRootVersion(project, root) === null) return null;
  return root;
}

/**
 * What a check's answer leads to:
 *
 * - "send": nothing to ask. The check could not tell, the model is current, or it changed to the
 *   revision the user already said No to (`declined`).
 * - "blocked": it changed, and a sync cannot start now (`blocker`, `cadSyncBlocker`'s words): the
 *   message sends with the last synced model, and the sidebar says why.
 * - "ask": it changed, and the project asks ("ask").
 * - "sync": it changed, and the project syncs without asking ("always").
 */
export function turnSyncStep(input: {
  readonly answer: OnshapeSourceCheckResult;
  readonly preference: OnshapeSyncBeforeSend;
  readonly declined: string | null;
  readonly blocker: string | null;
}):
  | { readonly kind: "send" }
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "ask" }
  | { readonly kind: "sync" } {
  const { answer } = input;
  if (answer.status !== "changed" || answer.revision === input.declined) return { kind: "send" };
  if (input.blocker !== null) return { kind: "blocked", reason: input.blocker };
  return input.preference === "always" ? { kind: "sync" } : { kind: "ask" };
}

const DECLINED_KEY = "cadsense:turn-sync-declined:";
/** No answers of this page, for when the browser's storage is unavailable. */
const declinedHere = new Map<string, string>();

/**
 * The Onshape revision the user last said No to for `projectId`, or null. A No covers that
 * revision only: the next change in Onshape asks again. Kept in this browser's storage, so it
 * outlives a reload of the sidebar, and never reaches the desktop app, which does not ask.
 */
export function declinedRevision(projectId: string): string | null {
  try {
    const stored = localStorage.getItem(DECLINED_KEY + projectId);
    if (stored !== null) return stored;
  } catch {
    // Storage can be unavailable: a private window, or blocked site data.
  }
  return declinedHere.get(projectId) ?? null;
}

/** Remembers that the user said No to `revision` for `projectId`, in place of any earlier No. */
export function rememberDeclined(projectId: string, revision: string): void {
  declinedHere.set(projectId, revision);
  try {
    localStorage.setItem(DECLINED_KEY + projectId, revision);
  } catch {
    // Remembered for this page only.
  }
}
