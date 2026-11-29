import { hasCadSource, isSolidWorksFile } from "@cadsense/contracts";
import { useEffect, useState } from "react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { Button } from "../components/ui/button";
import { onshapeProjectEnvironment } from "../state/onshapeProjects";
import { useAtomCommand } from "../state/use-atom-command";
import type { Project } from "../types";

/** `m:ss`, or `h:mm:ss` past an hour. */
const elapsedLabel = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
};

/** Time since `startedAt` as text, updated once a second. Its own state keeps the tick local. */
export function ElapsedClock({ startedAt }: { readonly startedAt: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <>{elapsedLabel(now - Date.parse(startedAt))}</>;
}

type CadOperation = NonNullable<NonNullable<Project["cad"]>["operation"]>;

/** Names the CAD operation that holds the project, e.g. "Importing <b>robot.step</b>". */
export function CadOperationTitle({
  project,
  operation,
}: {
  readonly project: Project;
  readonly operation: CadOperation;
}) {
  const local = project.localCadSource;
  const name =
    (operation.root &&
      project.cad?.catalog?.roots.find((entry) => entry.elementId === operation.root?.elementId)
        ?.name) ??
    local?.filePath ??
    "CAD";
  if (operation.kind === "discover")
    return <>{local ? "Refreshing the CAD file list" : "Refreshing the Onshape document"}</>;
  if (operation.kind !== "sync") return <>Cleaning up CAD storage</>;
  return (
    <>
      {local ? (isSolidWorksFile(name) ? "Converting " : "Importing ") : "Downloading "}
      <span className="font-semibold">{name}</span>
      {local ? (isSolidWorksFile(name) ? " with SolidWorks" : "") : " from Onshape"}
    </>
  );
}

/**
 * Cancels the project's CAD operation. `cancellable` is false for cleanup, which cannot stop
 * midway; `cancelling` holds while a cancel for this operation is in flight. A failed cancel
 * reports itself, so the user learns why the import goes on.
 */
export function useCancelCadOperation(project: Project, operation: CadOperation) {
  const cancel = useAtomCommand(onshapeProjectEnvironment.cancelCadOperation);
  const [cancelling, setCancelling] = useState<string | null>(null);
  return {
    cancellable: operation.kind !== "cleanup",
    cancelling: cancelling === operation.operationId,
    cancel: () => {
      setCancelling(operation.operationId);
      void cancel({
        environmentId: project.environmentId,
        input: { projectId: project.id, operationId: operation.operationId },
      }).finally(() => setCancelling(null));
    },
  };
}

/** The composer's Cancel for the operation's banner. */
function CancelCadOperationButton({
  project,
  operation,
}: {
  readonly project: Project;
  readonly operation: CadOperation;
}) {
  const { cancelling, cancel } = useCancelCadOperation(project, operation);
  return (
    <Button size="xs" variant="ghost" disabled={cancelling} onClick={cancel}>
      {cancelling ? "Cancelling..." : "Cancel"}
    </Button>
  );
}

/**
 * What the composer shows while a CAD operation holds the project: a banner naming it, with an
 * elapsed clock and Cancel, and the reason Send waits. The server refuses agent runs until the
 * operation ends (`requireProjectCadIdle`), so the composer says so instead of failing the send.
 * Both are null when nothing holds the project. The CAD panel's lock status bar shows the same
 * title, clock, and Cancel.
 */
export function useCadOperationComposerState(project: Project | undefined | null): {
  readonly bannerItem: ComposerBannerStackItem | null;
  readonly sendDisabledReason: string | null;
} {
  const operation = project && hasCadSource(project) ? (project.cad?.operation ?? null) : null;
  if (!project || !operation) return { bannerItem: null, sendDisabledReason: null };
  return {
    sendDisabledReason:
      operation.kind === "sync"
        ? "You can send once the import finishes."
        : "You can send once the CAD operation finishes.",
    bannerItem: {
      id: `cad-operation:${operation.operationId}`,
      variant: "default",
      // In front of calm banners: it is why Send waits.
      urgent: true,
      icon: <span className="size-1.5 rounded-full bg-foreground" aria-hidden="true" />,
      title: (
        <span role="status">
          <CadOperationTitle project={project} operation={operation} />
          <span className="ms-1.5 font-normal text-tertiary-foreground tabular-nums">
            <ElapsedClock startedAt={operation.startedAt} />
          </span>
        </span>
      ),
      ...(operation.kind !== "cleanup"
        ? {
            actions: (
              <CancelCadOperationButton
                key={operation.operationId}
                project={project}
                operation={operation}
              />
            ),
          }
        : {}),
    },
  };
}
