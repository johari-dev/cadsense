import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@cadsense/client-runtime/environment";
import type { EnvironmentId } from "@cadsense/contracts";
import { useState } from "react";

import { cn } from "@cadsense/ui/cn";
import { singleCadModelName } from "../../cad/cadModelName";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { usePrimaryEnvironmentId } from "../../state/environments";
import type { Project } from "../../types";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { describeProjectSource } from "../Sidebar.logic";
import { Button } from "@cadsense/ui/button";
import { SidebarInset } from "../ui/sidebar";
import { AddCadStep } from "./AddCadStep";
import { ChecklistProgress, ChecklistRow, type ChecklistRowStatus } from "./Checklist";
import { importCadStage } from "./importCad.logic";
import { ImportCadStep } from "./ImportCadStep";
import { isReviewerReady, REVIEWERS, type Reviewer } from "./reviewerSetup.logic";
import { ReviewerStep } from "./ReviewerStep";
import { TestResults } from "./TestResults";

/**
 * First-run screen on the home route: one checklist card that connects an AI reviewer, adds a
 * CAD, and imports it. The open step expands; finished steps fold to a one-line summary.
 * `project` is the CAD project onboarding added, or null before there is one. The home route keeps this
 * screen up through the first import, so the project opens with its model ready. Every step reads
 * from live server state (provider snapshots, the project's CAD state), so a reload or a second
 * window shows the same step.
 */
export function Onboarding({ project }: { readonly project: Project | null }) {
  const environmentId = usePrimaryEnvironmentId();
  const [view, setView] = useState<"setup" | "results">("setup");

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground">
      <div className="flex min-h-0 flex-1 overflow-y-auto">
        <div className="m-auto w-full max-w-[32rem] px-6 py-12">
          {view === "results" ? <TestResults onBack={() => setView("setup")} /> : null}
          {/* Stays mounted under the results page so Back returns to the same step. */}
          {environmentId === null ? null : (
            <div hidden={view === "results"}>
              <SetupChecklist
                environmentId={environmentId}
                project={project}
                onShowResults={() => setView("results")}
              />
            </div>
          )}
        </div>
      </div>
    </SidebarInset>
  );
}

function SetupChecklist({
  environmentId,
  project,
  onShowResults,
}: {
  readonly environmentId: EnvironmentId;
  readonly project: Project | null;
  readonly onShowResults: () => void;
}) {
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const handleNewThread = useNewThreadHandler();
  const [opening, setOpening] = useState(false);
  const providerFor = (reviewer: Reviewer) =>
    providers.find((provider) => provider.instanceId === reviewer.instanceId);
  const reviewer = REVIEWERS.find((candidate) => isReviewerReady(providerFor(candidate)));
  const reviewerProvider = reviewer && providerFor(reviewer);
  const importStage = project === null ? null : importCadStage(project);
  const done = [reviewer !== undefined, project !== null, importStage?.kind === "done"];
  // The first unfinished step is open; -1 once all three are done.
  const openIndex = done.indexOf(false);
  const status = (index: number): ChecklistRowStatus =>
    done[index] ? "done" : index === openIndex ? "open" : "todo";

  const openProject = () => {
    if (project === null) return;
    setOpening(true);
    void handleNewThread(scopeProjectRef(project.environmentId, project.id)).finally(() =>
      setOpening(false),
    );
  };

  return (
    // On first load the header, progress bar, and card rise in one after another.
    <div className="onboarding-enter">
      <p className="text-center text-tertiary-foreground text-xs">
        <span className="font-medium text-foreground">Set up Cadsense</span>
      </p>
      <ChecklistProgress done={done} />
      <div
        className={cn(
          "mt-3 overflow-hidden rounded-xl border border-border bg-card",
          openIndex === -1 && "onboarding-complete",
        )}
      >
        <ChecklistRow
          title="Connect an AI reviewer"
          status={status(0)}
          summary={
            reviewer ? (
              <>
                {/* The account's name once signed in; the tool's for a reviewer with no account. */}
                <span className="shrink-0">
                  {reviewerProvider?.auth.status === "authenticated"
                    ? reviewer.account
                    : reviewer.tool}
                </span>
                {reviewerProvider?.auth.email ? (
                  <>
                    <span>·</span>
                    <RedactedSensitiveText
                      value={reviewerProvider.auth.email}
                      ariaLabel="Toggle account email visibility"
                      revealTooltip="Click to reveal email"
                      hideTooltip="Click to hide email"
                      className="max-w-40 truncate"
                    />
                  </>
                ) : null}
              </>
            ) : null
          }
        >
          <ReviewerStep
            environmentId={environmentId}
            providers={providers}
            onShowResults={onShowResults}
          />
        </ChecklistRow>
        <ChecklistRow
          title="Add your CAD"
          status={status(1)}
          summary={
            project ? (
              <>
                <span className="min-w-0 truncate">{project.title}</span>
                <span>·</span>
                <span className="min-w-0 truncate">
                  {project.onshapeSource ? "Onshape" : describeProjectSource(project).label}
                </span>
              </>
            ) : null
          }
        >
          <AddCadStep environmentId={environmentId} providers={providers} />
        </ChecklistRow>
        <ChecklistRow
          title="Import CAD"
          status={status(2)}
          summary={
            project ? (
              <span className="min-w-0 truncate">{singleCadModelName(project.cad) ?? ""}</span>
            ) : null
          }
        >
          {project ? <ImportCadStep project={project} /> : null}
        </ChecklistRow>
      </div>
      {openIndex === 2 ? (
        <p
          key="chat-now"
          className="onboarding-fade mt-4 text-center text-tertiary-foreground text-xs"
        >
          <button
            type="button"
            disabled={opening}
            className="underline decoration-foreground/30 underline-offset-2 hover:text-foreground"
            onClick={openProject}
          >
            Start chatting now
          </button>
          .{" "}
          {importStage?.kind === "failed" || importStage?.kind === "choose"
            ? "You can import from the CAD panel later."
            : "The import keeps going."}
        </p>
      ) : openIndex === -1 && project ? (
        <div key="open" className="onboarding-enter mt-5 flex flex-col items-center gap-2">
          <Button size="lg" disabled={opening} onClick={openProject}>
            Open {project.title}
          </Button>
          <p className="text-tertiary-foreground text-xs">
            Your CAD is imported and ready to review.
          </p>
        </div>
      ) : null}
    </div>
  );
}
