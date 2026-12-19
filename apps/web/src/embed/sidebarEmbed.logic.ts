/**
 * The sidebar embed's decisions that need no React: used by `SidebarEmbedShell` and
 * `OnshapeTabBinding`, and tested on their own in `sidebarEmbed.logic.test.ts`.
 *
 * None of them reads an Onshape id. Which project an Onshape tab belongs to is the server's
 * answer (`onshape.projects.findForTab`), and `tabProject` only joins that answer to the app's
 * list of projects.
 */
import {
  type OnshapeConfigurationName,
  OnshapeTabNotDocumentError,
  onshapeConfigurationParameters,
  onshapeSourceKey,
  onshapeUrlConfiguration,
} from "@cadsense/contracts";
import * as Schema from "effect/Schema";

/**
 * The configuration an Onshape tab was opened in, for the header's "Opened in" line, or null
 * when its address names none (the header then has no line). Each parameter the address names,
 * in its order, as "<name> = <value>", joined by ", ". Onshape's names and display values
 * (`configurationNames`, which the Onshape page reads) stand for a parameter when they have it,
 * and the address's own text otherwise ("EffectiveLength = 0.762 meter").
 *
 * It is the configuration the tab was opened in, not the one it shows now: Onshape keeps a
 * change in its Configurations panel out of the address.
 */
export function openedInConfiguration(tab: {
  readonly url: string;
  readonly configurationNames?: ReadonlyArray<OnshapeConfigurationName> | undefined;
}): string | null {
  if (onshapeSourceKey(tab.url) === null) return null;
  const configuration = onshapeUrlConfiguration(new URL(tab.url));
  if (!configuration) return null;
  const parameters = onshapeConfigurationParameters(configuration);
  if (parameters.length === 0) return null;
  const names = new Map(tab.configurationNames?.map((named) => [named.id, named]));
  return parameters
    .map(({ id, value }) => {
      const named = names.get(id);
      return named ? `${named.name} = ${named.value}` : `${id} = ${value}`;
    })
    .join(", ");
}

/**
 * The project the sidebar shows for its Onshape tab, from the server's answer for the tab's
 * address. `project` is the one the server names, once the app's own list holds it. `none` says
 * the server answered that the tab has no project: only then does the sidebar offer Review or add
 * the document. Both are empty while nothing is known yet: before the first answer, and while the
 * server names a project the list does not hold (the list is behind, or the project was removed
 * and the server is being asked again).
 */
export function tabProject<
  Project extends { readonly environmentId: string; readonly id: string },
>(input: {
  /** The environment that was asked, or null while the app has none. */
  readonly environmentId: string | null;
  /** The server's last answer for the tab's address, or null before its first. */
  readonly answer: { readonly projectId: string | null } | null;
  readonly projects: ReadonlyArray<Project>;
}): { readonly project: Project | undefined; readonly none: boolean } {
  const { environmentId, answer } = input;
  if (environmentId === null || answer === null) return { project: undefined, none: false };
  if (answer.projectId === null) return { project: undefined, none: true };
  return {
    project: input.projects.find(
      (project) => project.environmentId === environmentId && project.id === answer.projectId,
    ),
    none: false,
  };
}

const isNotDocument = Schema.is(OnshapeTabNotDocumentError);

/**
 * What the sidebar says when the server could not name its tab's project, and whether asking
 * again can help. The server's refusal of the address (the page is no Onshape document) is shown
 * in the server's words, with no Try again.
 */
export function tabLookupFailure(error: unknown): {
  readonly message: string;
  readonly retry: boolean;
} {
  return {
    message:
      error instanceof Error && error.message.trim().length > 0
        ? error.message
        : "Cadsense could not find this Onshape tab's project.",
    retry: !isNotDocument(error),
  };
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
 * What the binding shows as its error, or null, and whether it offers Try again. While the tab
 * has a project on screen, only a failure to open its thread counts: a failure to add the
 * document is stale (the same tab bound twice in quick succession: the second add is refused,
 * and the first one's project then arrives), and so is a later lookup that failed. With no
 * project, the server's reason for naming none comes first (`tabLookupFailure`).
 */
export function bindingError(input: {
  /** Why the server could not name the tab's project, or null. */
  readonly lookup: { readonly message: string; readonly retry: boolean } | null;
  readonly hasProject: boolean;
  readonly createError: string | null;
  readonly openError: string | null;
}): { readonly message: string; readonly retry: boolean } | null {
  const failed = (message: string | null) => (message === null ? null : { message, retry: true });
  if (input.hasProject) return failed(input.openError);
  return input.lookup ?? failed(input.createError);
}

/**
 * Whether the binding asks the server to open the tab's project now (`onshape.projects.openForTab`),
 * which adds the document and starts its download. Only once the server has said the tab has no
 * project (`tabProject`'s `none`). Only for a tab the user asked to review (`OnshapeTab.asked`):
 * one the open sidebar merely followed to waits for Review. Only once the tab has its own name,
 * which a new project takes. Once per attempt, and again for each "Try again".
 */
export function shouldCreateProject(input: {
  readonly ready: boolean;
  /** The server answered that the tab has no project. */
  readonly noProject: boolean;
  readonly asked: boolean;
  /** Onshape has named the tab. */
  readonly named: boolean;
  /** The attempt the last add was for, or -1. */
  readonly createdAttempt: number;
  readonly attempt: number;
}): boolean {
  return (
    input.ready &&
    input.noProject &&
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
