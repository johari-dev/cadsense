/**
 * The sidebar's import card: what `OnshapeTabBinding` shows in the chat's place until the
 * document's thread is open and an AI reviewer can run it. One list of steps: the tab's Onshape
 * sign-in, the import's own read and download (`ImportCadStep`), and, while no provider is ready,
 * the desktop onboarding's reviewer step, which the user can finish while the download runs.
 */
import type { EnvironmentId } from "@cadsense/contracts";
import { useAtomValue } from "@effect/atom-react";

import { StepRow } from "../components/onboarding/Checklist";
import { importCadStage } from "../components/onboarding/importCad.logic";
import { ImportCadStep } from "../components/onboarding/ImportCadStep";
import { isReviewerReady } from "../components/onboarding/reviewerSetup.logic";
import { ReviewerStep } from "../components/onboarding/ReviewerStep";
import { serverEnvironment } from "../state/server";
import type { Project } from "../types";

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
            before={<OnshapeSessionStep project={project} />}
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

type OnshapeSignIn = "signedIn" | "signedOut" | "unknown";

/**
 * What the import has learned about the tab's Onshape sign-in. Reading a shared document works
 * signed out, so only the download tells: it finishes signed in, and signed out it fails with the
 * server's reason for Onshape's 401 through a browser session (`failureReason` in
 * `apps/server/src/cad/CadUserOperations.ts`). The outcome records no error code, only that text.
 */
function onshapeSignIn(project: Project): OnshapeSignIn {
  const stage = importCadStage(project);
  if (stage.kind === "done") return "signedIn";
  if (stage.kind === "failed" && stage.reason.startsWith("Sign in to Onshape")) return "signedOut";
  return "unknown";
}

const SESSION_NOTE: Record<OnshapeSignIn, string> = {
  signedIn: "Signed in",
  // The download's own failure says how to sign in, with Try again.
  signedOut: "Signed out",
  unknown: "Checked when the download runs.",
};

function OnshapeSessionStep({ project }: { readonly project: Project }) {
  const state = onshapeSignIn(project);
  const downloading = importCadStage(project).kind === "importing";
  return (
    <section data-embed-step="onshape-sign-in" data-state={state} aria-label="Onshape session">
      <StepRow
        mark={
          state === "signedIn"
            ? "done"
            : state === "signedOut"
              ? "failed"
              : downloading
                ? "waiting"
                : "pending"
        }
      >
        <p>Onshape session</p>
        <p className="mt-1 text-tertiary-foreground text-xs">{SESSION_NOTE[state]}</p>
      </StepRow>
    </section>
  );
}
