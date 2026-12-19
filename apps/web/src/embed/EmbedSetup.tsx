/**
 * The sidebar's import card: what `OnshapeTabBinding` shows in the chat's place until the
 * document's thread is open and an AI reviewer can run it. One list of steps: the tab's Onshape
 * sign-in, the import's own read and download (`ImportCadStep`), and, while no provider is ready,
 * the desktop onboarding's reviewer step, which the user can finish while the download runs.
 */
import { type EnvironmentId, ONSHAPE_PUBLIC_STACK_ORIGIN } from "@cadsense/contracts";
import { Button } from "@cadsense/ui/button";
import { ArrowSquareOutIcon } from "@cadsense/ui/icons";
import { useAtomValue } from "@effect/atom-react";
import type { ReactNode } from "react";
import { useSyncExternalStore } from "react";

import { StepRow, type StepMarkKind } from "../components/onboarding/Checklist";
import { importCadStage } from "../components/onboarding/importCad.logic";
import { ImportCadStep } from "../components/onboarding/ImportCadStep";
import { isReviewerReady } from "../components/onboarding/reviewerSetup.logic";
import { ReviewerStep } from "../components/onboarding/ReviewerStep";
import { serverEnvironment } from "../state/server";
import type { Project } from "../types";
import { shownOnshapeTab } from "./onshapeTabStore";
import { importFailureNote } from "./sidebarEmbed.logic";

/** Onshape's sign-in page. It opens in a new tab: the sidebar's frame cannot sign the page in. */
const ONSHAPE_SIGN_IN_URL = `${ONSHAPE_PUBLIC_STACK_ORIGIN}/signin`;

/**
 * Whether the server's provider snapshots, the ones the composer's picker reads, have no provider
 * that can run a review. False until the snapshots arrive, so the step does not flash on load.
 */
export function useReviewerNeeded(environmentId: EnvironmentId): boolean {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  return providers !== null && !providers.some(isReviewerReady);
}

export function EmbedSetup({
  environmentId,
  project,
}: {
  readonly environmentId: EnvironmentId;
  /** The tab's project, or undefined while the binding creates it. */
  readonly project: Project | undefined;
}) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const reviewerNeeded = useReviewerNeeded(environmentId);
  const stage = project ? importCadStage(project).kind : null;
  return (
    <div data-embed-import className="min-h-0 flex-1 overflow-y-auto px-3 py-3 text-[13px]">
      {project && (stage !== "done" || reviewerNeeded) ? (
        <>
          <h2 className="font-medium text-sm">
            {stage === "done" ? `Imported ${project.title}` : `Importing ${project.title}`}
          </h2>
          <p className="mt-1 mb-3 text-muted-foreground text-xs">
            Cadsense downloads the CAD once, then reviews run against it.
          </p>
          <ImportCadStep
            project={project}
            before={<OnshapeSessionStep />}
            failure={ImportFailure}
            after={
              reviewerNeeded && providers ? (
                <section data-embed-step="reviewer" aria-label="Sign in to a reviewer">
                  <StepRow mark="action">
                    <p>Sign in to a reviewer</p>
                    <p className="mt-1 mb-2 text-tertiary-foreground text-xs">
                      Claude or Codex reads the model and writes the comments.
                    </p>
                    <ReviewerStep environmentId={environmentId} providers={providers} compact />
                  </StepRow>
                </section>
              ) : null
            }
          />
        </>
      ) : (
        <p className="py-8 text-center text-muted-foreground">Opening this document…</p>
      )}
    </div>
  );
}

/**
 * A failed read or download (`importFailureNote`). Onshape's refusal asks the user to sign in,
 * with Onshape's sign-in page and Try again: the relay uses the browser's Onshape cookies, so a
 * sign-in in any tab of this browser counts.
 */
function ImportFailure({
  project,
  reason,
  retry,
}: {
  readonly project: Project;
  readonly reason: string;
  readonly retry: ReactNode;
}) {
  const hasCad = project.cad?.roots.some((root) => root.current !== null) ?? false;
  const note = importFailureNote(reason, hasCad, project.cad?.lastOutcome);
  return (
    <div data-embed-failure={note.signIn ? "sign-in" : "other"}>
      <p className="mt-1 break-words text-muted-foreground text-xs">{note.text}</p>
      {note.signIn ? (
        <Button
          size="sm"
          variant="outline"
          className="mt-3 mr-2"
          render={<a href={ONSHAPE_SIGN_IN_URL} target="_blank" rel="noopener noreferrer" />}
        >
          <ArrowSquareOutIcon className="size-3.5" aria-hidden />
          Sign in to Onshape
        </Button>
      ) : null}
      {retry}
    </div>
  );
}

/**
 * The page's Onshape sign-in, as the Onshape page around the sidebar reports it from Onshape's
 * `sessioninfo` (see `content.ts`). The page asks again when a relayed call is refused and when
 * the user comes back to it, so a sign-in made in another tab shows here.
 */
function OnshapeSessionStep() {
  const session = useSyncExternalStore(shownOnshapeTab.subscribe, shownOnshapeTab.readSession);
  const state = session === null ? "unknown" : session.signedIn ? "signedIn" : "signedOut";
  const mark: StepMarkKind =
    state === "signedIn" ? "done" : state === "signedOut" ? "action" : "pending";
  const note =
    session === null
      ? "Checking your Onshape sign-in…"
      : session.signedIn
        ? session.name
          ? `Signed in as ${session.name}`
          : "Signed in"
        : "Signed out. Public documents can still be read.";
  return (
    <section data-embed-step="onshape-sign-in" data-state={state} aria-label="Onshape session">
      <StepRow mark={mark}>
        <p>Onshape session</p>
        <p className="mt-1 break-words text-tertiary-foreground text-xs">{note}</p>
      </StepRow>
    </section>
  );
}
