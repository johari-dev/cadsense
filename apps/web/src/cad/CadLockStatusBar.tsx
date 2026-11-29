import { isCadThreadRunActive } from "@cadsense/contracts";
import { useState } from "react";
import { CameraIcon } from "~/lib/icons";
import { buildThreadTurnInterruptInput } from "../components/ChatView.logic";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import type { Project, ThreadShell } from "../types";
import { toolbarShell } from "./CadCameraToolbar";
import {
  CadOperationTitle,
  ElapsedClock,
  useCancelCadOperation,
} from "./CadOperationComposerBanner";
import type { CadPanelLockStatus } from "./CadProjectState";

/** A text button styled like the camera toolbar's controls, but it keeps its label at any width. */
const action =
  "flex h-8 shrink-0 cursor-pointer items-center rounded-md px-2 text-[13px] text-foreground/75 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40";
const divider = <div aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />;

/** Stops this chat's run, the same interrupt as the composer's Stop button. */
function StopRunButton({ thread }: { thread: ThreadShell }) {
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn);
  const [stopping, setStopping] = useState(false);
  return (
    <button
      type="button"
      className={action}
      disabled={stopping}
      onClick={() => {
        setStopping(true);
        void interrupt({
          environmentId: thread.environmentId,
          input: buildThreadTurnInterruptInput(thread),
        }).finally(() => setStopping(false));
      }}
    >
      {stopping ? "Stopping..." : "Stop run"}
    </button>
  );
}

function OperationStatus({
  project,
  operation,
}: {
  project: Project;
  operation: NonNullable<NonNullable<Project["cad"]>["operation"]>;
}) {
  const { cancellable, cancelling, cancel } = useCancelCadOperation(project, operation);
  return (
    <>
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-foreground" />
      <span role="status" className="min-w-0 truncate">
        <CadOperationTitle project={project} operation={operation} />
        <span className="ms-1.5 text-tertiary-foreground tabular-nums">
          <ElapsedClock startedAt={operation.startedAt} />
        </span>
      </span>
      {cancellable && (
        <>
          {divider}
          <button type="button" className={action} disabled={cancelling} onClick={cancel}>
            {cancelling ? "Cancelling..." : "Cancel"}
          </button>
        </>
      )}
    </>
  );
}

/**
 * Says why the CAD viewer ignores input, in the camera toolbar's slot (the toolbar cannot be used
 * while locked), with the one action that ends the lock: Stop run for this chat's run, or Cancel
 * for a CAD operation. `thread` is this chat's shell, when loaded.
 */
export function CadLockStatusBar({
  status,
  project,
  thread,
}: {
  status: CadPanelLockStatus;
  project: Project;
  thread: ThreadShell | undefined;
}) {
  const operation = project.cad?.operation;
  // The project row and the lock can update a frame apart; show nothing rather than wrong words.
  if (status.kind === "operation" && !operation) return null;
  const stoppable =
    (status.kind === "agent" || status.kind === "run") &&
    thread !== undefined &&
    isCadThreadRunActive(thread);
  return (
    <div
      data-cad-lock-status={status.kind}
      className={`${toolbarShell} h-9 min-w-0 gap-2 ps-3 text-[13px] text-foreground ${stoppable || (status.kind === "operation" && operation?.kind !== "cleanup") ? "" : "pe-3"}`}
    >
      {status.kind === "operation" && operation ? (
        <OperationStatus key={operation.operationId} project={project} operation={operation} />
      ) : status.kind === "agent-view" ? (
        <>
          <CameraIcon aria-hidden="true" className="size-4 shrink-0 text-ring" />
          <span role="status" className="min-w-0 truncate">
            Agent's last view
            {status.running && (
              <span className="text-muted-foreground"> · unlocks after the run</span>
            )}
          </span>
        </>
      ) : (
        <>
          <span
            aria-hidden="true"
            className={`size-1.5 shrink-0 rounded-full ${status.kind === "agent" ? "bg-ring" : "bg-muted-foreground"}`}
          />
          <span role="status" className="min-w-0 truncate">
            {status.kind === "agent" ? "Agent is using CAD" : "Read-only while this chat runs"}
          </span>
          {stoppable && (
            <>
              {divider}
              <StopRunButton thread={thread} />
            </>
          )}
        </>
      )}
    </div>
  );
}
