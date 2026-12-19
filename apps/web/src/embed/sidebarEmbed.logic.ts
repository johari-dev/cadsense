/**
 * The sidebar embed's decisions that need no React: used by `SidebarEmbedShell` and
 * `OnshapeTabBinding`, and tested on their own in `sidebarEmbed.logic.test.ts`.
 */
import { parseOnshapeTabUrl } from "@cadsense/contracts";

/**
 * The project of the Onshape tab at `url`: the one whose source is that document, workspace and
 * tab. The server saves the ids in lower case, and `parseOnshapeTabUrl` reads them so, so an
 * address in another case still finds its project.
 */
export function findOnshapeTabProject<
  Project extends {
    readonly onshapeSource?:
      | { readonly documentId: string; readonly workspaceId: string; readonly elementId?: string }
      | undefined;
  },
>(projects: ReadonlyArray<Project>, url: string): Project | undefined {
  const ids = parseOnshapeTabUrl(url);
  if (!ids) return undefined;
  return projects.find(
    ({ onshapeSource: source }) =>
      source !== undefined &&
      source.documentId === ids.documentId &&
      source.workspaceId === ids.workspaceId &&
      source.elementId === ids.elementId,
  );
}

/**
 * A project's threads the sidebar lists and opens: not archived, newest first. A project with
 * no id yet has none.
 */
export function projectThreadsNewestFirst<
  Thread extends {
    readonly environmentId: string;
    readonly projectId: string;
    readonly archivedAt: string | null;
    readonly updatedAt: string;
  },
>(
  threads: ReadonlyArray<Thread>,
  project: { readonly environmentId: string | undefined; readonly projectId: string | undefined },
): Thread[] {
  return threads
    .filter(
      (thread) =>
        thread.environmentId === project.environmentId &&
        thread.projectId === project.projectId &&
        thread.archivedAt === null,
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * The thread the route already showed when a binding took up its tab, kept until the user opens
 * another one. After the sidebar follows to a new tab, the route still shows the previous tab's
 * thread, which is no thread the user picked for this tab. A route with no thread keeps it.
 */
export function nextFoundThread(found: string | null, routeThread: string | null): string | null {
  return found !== null && routeThread !== null && routeThread !== found ? null : found;
}

/**
 * Whether the routed thread is another model's, one the user opened while the sidebar is on this
 * tab (from Threads): then the chat shows it instead of the tab's import card or Review prompt.
 * The tab's own threads, and the thread left from the previous tab (`foundThread`), stay covered.
 * A thread whose project is not known yet stays covered.
 */
export function showsOtherProjectThread(input: {
  /** The routed thread or draft, or null while the route has none. */
  readonly routeThread: {
    readonly key: string;
    readonly environmentId: string;
    readonly projectId: string | undefined;
  } | null;
  readonly tabProject: { readonly environmentId: string; readonly projectId: string } | undefined;
  readonly foundThread: string | null;
}): boolean {
  const { routeThread, tabProject } = input;
  if (routeThread === null || routeThread.projectId === undefined) return false;
  if (routeThread.key === input.foundThread) return false;
  return (
    tabProject === undefined ||
    routeThread.environmentId !== tabProject.environmentId ||
    routeThread.projectId !== tabProject.projectId
  );
}

/** Whether the agent is working on a thread: its session is starting or running. */
export const isThreadRunning = (
  thread: { readonly session?: { readonly status: string } | null } | null | undefined,
) => thread?.session?.status === "running" || thread?.session?.status === "starting";

/**
 * Where "Open in a full tab" goes: the open thread, or from a draft the project's latest
 * (`projectThreads` is newest first). A draft lives in this frame's storage only, so a full tab
 * asked for one would land on the most recent model's chat. With no thread to open it is the
 * app's index from the index, where a document is still being set up, and null from a draft: the
 * button is then off.
 */
export function fullTabTarget<Thread>(input: {
  readonly routeThread: Thread | null;
  readonly atIndex: boolean;
  readonly projectThreads: ReadonlyArray<Thread>;
}): Thread | "index" | null {
  return input.routeThread ?? input.projectThreads[0] ?? (input.atIndex ? "index" : null);
}

/**
 * What the binding shows as its error, or null. A failure to add the document counts only while
 * the document has no project: the same tab bound twice in quick succession gets a refusal for
 * the second add, and the first one's project then arrives.
 */
export function bindingError(input: {
  readonly isDocument: boolean;
  readonly hasProject: boolean;
  readonly createError: string | null;
  readonly openError: string | null;
}): string | null {
  if (!input.isDocument) return "This page is not an Onshape document.";
  return input.hasProject ? input.openError : input.createError;
}

/**
 * Whether the binding adds the tab's document now, which starts its download. Only for a tab the
 * user asked to review (`OnshapeTab.asked`): one the open sidebar merely followed to waits for
 * Review. Only once the tab has its own name, which the project takes. Once per attempt, and
 * again for each "Try again".
 */
export function shouldCreateProject(input: {
  readonly isDocument: boolean;
  readonly ready: boolean;
  readonly hasProject: boolean;
  readonly asked: boolean;
  /** Onshape has named the tab. */
  readonly named: boolean;
  /** The attempt the last add was for, or -1. */
  readonly createdAttempt: number;
  readonly attempt: number;
}): boolean {
  return (
    input.isDocument &&
    input.ready &&
    !input.hasProject &&
    input.asked &&
    input.named &&
    input.createdAttempt !== input.attempt
  );
}

/** The sentence the server ends an import's failure with (`failureReason` in CadUserOperations). */
const UNCHANGED_SUFFIX = / Existing (?:downloaded|imported) CAD is unchanged\.$/;

/**
 * What the sidebar's import card says for a failed import. Onshape's refusal through a browser
 * session (the server's reason starts "Sign in to Onshape") becomes a short ask, which the card
 * shows with a sign-in link and Try again (`signIn`). The server ends every reason with "Existing
 * ... CAD is unchanged.", which says nothing where there is no CAD yet (`hasCad` false).
 */
export function importFailureNote(
  reason: string,
  hasCad: boolean,
): { readonly signIn: boolean; readonly text: string } {
  if (reason.startsWith("Sign in to Onshape"))
    return { signIn: true, text: "Sign in to Onshape in this browser, then try again." };
  return { signIn: false, text: hasCad ? reason : reason.replace(UNCHANGED_SUFFIX, "") };
}

/**
 * Whether the binding opens the document's thread now: once per attempt, and again whenever the
 * route is back on the index, which shows nothing in a bound sidebar. Never while an open is on
 * its way, and never by itself after one failed.
 */
export function shouldOpenThread(input: {
  readonly hasProject: boolean;
  readonly imported: boolean;
  readonly ready: boolean;
  /** An open is on its way. */
  readonly opening: boolean;
  /** The last open failed, and the user has not asked to try again. */
  readonly failed: boolean;
  /** The attempt the last open was for, or -1. */
  readonly openedAttempt: number;
  readonly attempt: number;
  readonly atIndex: boolean;
}): boolean {
  if (!input.hasProject || !input.imported || !input.ready) return false;
  if (input.opening || input.failed) return false;
  return input.openedAttempt !== input.attempt || input.atIndex;
}
