/**
 * The sidebar's check before a message: did the project's Onshape document change since a root's
 * current snapshot? It makes the sync's own first reads through a browser, and never with a key:
 * the check runs on every message, and a key would spend its yearly allowance on them.
 *
 * It runs in the browser of the sidebar that asked, as the account signed in there, when that
 * page's browser is known (`OnshapeInitiatingBrowser`, which `begin` reads): another browser's
 * account never answers for it. That browser signed out reads what a visitor may; with no tab,
 * gone, or refused, the check is "unknown".
 *
 * Its cost, through a browser: Onshape's sign-in check (`OnshapeBrowserAccess.open`) and the
 * revision read (`onshapeRevisionRead`), two unmetered calls. A pinned microversion, a root with
 * no snapshot, and a project that reads with a key only make none.
 */
import {
  onshapeAccessModeUsesBrowser,
  onshapeProjectAccess,
  OnshapeWorkspaceId,
  type CadSyncRoot,
  type OnshapeConnectionError,
  type OnshapeProjectSource,
  type OnshapeSourceCheckResult,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { BROWSER_SESSION_ACCESS_KIND } from "./OnshapeBrowserAccess.ts";
import { OnshapeConnections } from "./OnshapeConnections.ts";
import { onshapeRevisionRead } from "./OnshapeSnapshotMetadata.ts";

export { onshapeRevisionRead } from "./OnshapeSnapshotMetadata.ts";

/**
 * How long the check may take before it answers "unknown". A message waits on it, so it gives up
 * sooner than the browser's own sign-in deadline (five seconds): a read through a tab takes about
 * half a second, and the sidebar then sends with the last synced model.
 */
const CHECK_DEADLINE = "3 seconds";
const decodeRevision = Schema.decodeUnknownOption(
  Schema.Struct({ microversion: OnshapeWorkspaceId }),
);

/** Why the browser could not serve the check: none there, or one that failed. */
const unknownOf = (error: OnshapeConnectionError): OnshapeSourceCheckResult => {
  const noBrowser =
    (error._tag === "OnshapeBrowserUnavailableError" && error.reason === "no-browser") ||
    (error._tag === "OnshapeResponseError" && error.reason === "no-browser-tab");
  return { status: "unknown", reason: noBrowser ? "no-browser" : "failed" };
};

/**
 * Compares the document's revision now with `current`, the microversion of the root's current
 * snapshot (null when it has none). A root is compared by its document's revision, as the sync
 * records it: an edit anywhere in the document is a new revision, and a sync after it a new
 * snapshot. It never fails.
 */
export const checkOnshapeSource = Effect.fn("OnshapeSourceCheck.check")(function* (input: {
  readonly source: OnshapeProjectSource;
  readonly root: CadSyncRoot;
  readonly current: string | null;
}) {
  const { source, current } = input;
  if (current === null)
    return { status: "unknown", reason: "no-snapshot" } satisfies OnshapeSourceCheckResult;
  // A microversion never changes.
  if (source.workspaceType === "m")
    return {
      status: source.workspaceId === current ? "unchanged" : "changed",
      revision: source.workspaceId,
    } satisfies OnshapeSourceCheckResult;
  // A key would spend its allowance on every message. A browser only reads cad.onshape.com, which
  // `onshapeProjectAccess` folds in: a project on another host reads with its key only.
  if (!onshapeAccessModeUsesBrowser(onshapeProjectAccess(source).mode))
    return { status: "unknown", reason: "no-browser" } satisfies OnshapeSourceCheckResult;
  const connections = yield* OnshapeConnections;
  return yield* connections
    .begin({
      host: source.host,
      order: [{ kind: BROWSER_SESSION_ACCESS_KIND }],
      ...onshapeRevisionRead(source),
    })
    .pipe(
      Effect.map((operation): OnshapeSourceCheckResult => {
        const read = decodeRevision(operation.body);
        if (read._tag === "None") return { status: "unknown", reason: "failed" };
        const revision = read.value.microversion;
        return { status: revision === current ? "unchanged" : "changed", revision };
      }),
      Effect.catch((error) => Effect.succeed(unknownOf(error))),
      Effect.timeoutOrElse({
        duration: CHECK_DEADLINE,
        orElse: () =>
          Effect.succeed({
            status: "unknown",
            reason: "failed",
          } satisfies OnshapeSourceCheckResult),
      }),
    );
});
