/**
 * The sidebar's hold at Send. In the browser extension's sidebar only (`ChatView` mounts it there,
 * lazily, so the desktop's first chunk does not carry it), every message first asks the server
 * whether the Onshape model changed since the last sync (`onshape.source.check`, through a browser
 * only). The message waits in the composer, which dims it, and the composer's top drawer shows:
 *
 * 1. Checking: nothing for the first half second, then "Checking Onshape for changes".
 * 2. The question, "Do you want to sync the CAD?", with Yes, No and Always. Enter means Yes, and
 *    Escape returns to editing with nothing sent.
 * 3. Syncing, with the sync's step, until the message sends on its own. Past 10 seconds "Send
 *    now" cancels the sync, and the message sends once it stopped: the server starts no turn
 *    while a sync holds the project. A cancel that fails says so and offers "Send now" again;
 *    the message still sends once, when the sync ends.
 * 4. Failed: the message still sends, and the drawer says why, with Retry. Retry waits until the
 *    reply the message started has finished.
 * 5. Always on: later messages sync without asking, and a note, "Synced before sending", offers
 *    to ask again.
 * 6. Up to date, or the check could not tell: nothing shows, and the message sends.
 *
 * Steps 1 to 4 show in one frame (`Frame`) of one height: a title row, a detail line cut short
 * with its whole text on hover, and an action row. So the composer grows once when the drawer
 * opens, holds its height while the flow runs, and shrinks once, in a short glide, when it ends.
 * A message sent while a note shows keeps the drawer open into the check.
 *
 * No covers the revision the user said it to (`rememberDeclined`). A steer, a key-only project and
 * a project with no snapshot are not checked (`turnSyncCheck`), and while another chat in the
 * project runs, the message sends with `cadSyncBlocker`'s words (`turnSyncStep`). The flow itself,
 * with its timing and its races, is `turnSyncFlow`; this component draws it.
 *
 * A gate holds the messages of one thread in one project (`ChatView` keys it so). When it goes
 * away, a message it still held never sends (`abandon`), and stays in its own composer.
 */
import { CAD_SYNC_STEPS } from "@cadsense/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Button } from "@cadsense/ui/button";
import { cn } from "@cadsense/ui/cn";
import { ArrowsClockwiseIcon, CheckIcon, WarningCircleIcon, XIcon } from "@cadsense/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@cadsense/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@cadsense/ui/tooltip";

import { cadSyncBlocker } from "../cad/CadProjectState";
import { cadSyncStepText } from "../cad/CadSyncToast";
import { useCadSync } from "../cad/useCadSync";
import { cadProgressEnvironment } from "../state/cadProgress";
import { useThreadShells } from "../state/entities";
import { onshapeProjectEnvironment } from "../state/onshapeProjects";
import { useAtomCommand } from "../state/use-atom-command";
import type { Project } from "../types";
import {
  turnSyncFlow,
  turnSyncHoldOf,
  type TurnSyncHold,
  type TurnSyncView,
} from "./turnSync.logic";

export type { TurnSyncHold } from "./turnSync.logic";

/** What `ChatView` asks of the gate: hold a message's send until the check settles. */
export interface TurnSyncGateHandle {
  /**
   * Holds `send` while the gate checks Onshape, asks and syncs, and calls it at most once: never
   * after the gate is gone. `steering`: the message joins a reply that runs, so it is never
   * checked. While a question is open, a second Send means Yes; while a check or sync runs, it
   * does nothing.
   */
  readonly hold: (send: () => void, steering: boolean) => void;
}

/** Whether the person asked for less motion: then the drawer closes at once. */
const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Whether a key event came from a button, whose own Enter presses it. */
const fromButton = (event: KeyboardEvent) =>
  typeof Element !== "undefined" &&
  event.target instanceof Element &&
  event.target.closest("button") !== null;

export default function TurnSyncGate({
  project,
  replyRunning,
  onReady,
  onHoldChange,
}: {
  readonly project: Project;
  /** Whether this chat's reply runs: a retry waits for it to finish. */
  readonly replyRunning: boolean;
  /** Gives `ChatView` the gate once it is mounted, and null once it is gone. */
  readonly onReady: (handle: TurnSyncGateHandle | null) => void;
  readonly onHoldChange: (hold: TurnSyncHold) => void;
}) {
  const checkSource = useAtomCommand(onshapeProjectEnvironment.checkSource, {
    reportFailure: false,
  });
  const setSyncBeforeSend = useAtomCommand(onshapeProjectEnvironment.setSyncBeforeSend, {
    reportFailure: false,
  });
  const cancelOperation = useAtomCommand(onshapeProjectEnvironment.cancelCadOperation, {
    reportFailure: false,
  });
  const cadSync = useCadSync(project);
  const threads = useThreadShells();
  const progressState = useAtomValue(
    cadProgressEnvironment.watch({ environmentId: project.environmentId, input: {} }),
  );
  // What the flow reads when it runs a step: this render's values, kept current.
  const latest = useRef({ project, threads, replyRunning, cadSync });
  latest.current = { project, threads, replyRunning, cadSync };
  const [flow] = useState(() =>
    turnSyncFlow({
      now: () => ({
        project: latest.current.project,
        blocker: cadSyncBlocker(latest.current.project, latest.current.threads),
        replyRunning: latest.current.replyRunning,
      }),
      check: (root) =>
        checkSource({
          environmentId: latest.current.project.environmentId,
          input: { projectId: latest.current.project.id, root },
        }),
      sync: (root) => latest.current.cadSync.sync(root),
      cancel: (operationId) =>
        cancelOperation({
          environmentId: latest.current.project.environmentId,
          input: { projectId: latest.current.project.id, operationId },
        }),
      savePreference: (syncBeforeSend) =>
        void setSyncBeforeSend({
          environmentId: latest.current.project.environmentId,
          input: { projectId: latest.current.project.id, syncBeforeSend },
        }),
      reducedMotion,
    }),
  );
  const view: TurnSyncView = useSyncExternalStore(flow.subscribe, flow.view);

  useEffect(() => {
    onReady({ hold: flow.hold });
    return () => {
      onReady(null);
      flow.abandon();
    };
  }, [flow, onReady]);
  useEffect(() => {
    if (!replyRunning) flow.replyFinished();
  }, [flow, replyRunning]);
  const held = turnSyncHoldOf(view);
  useEffect(() => {
    onHoldChange(held);
  }, [held]);
  // Another thread's gate starts with nothing held.
  useEffect(() => () => onHoldChange("none"), []);
  // The question takes Enter as Yes and Escape as back to editing.
  const asking = view.kind === "asking";
  useEffect(() => {
    if (!asking) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") flow.answer("escape");
      else if (event.key === "Enter" && !event.shiftKey && !fromButton(event)) flow.answer("yes");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [asking, flow]);

  const { answer, sendNow, retry, dismiss } = flow;
  // A closing drawer keeps showing what it showed while it glides shut.
  const shownView = view.kind === "closing" ? view.last : view;
  const operationId = shownView.kind === "syncing" ? shownView.operationId : null;
  const progress =
    operationId !== null && AsyncResult.isSuccess(progressState)
      ? progressState.value.find((entry) => entry.operationId === operationId)
      : undefined;

  if (shownView.kind === "idle" || (shownView.kind === "checking" && !shownView.shown)) return null;
  const closing = view.kind === "closing";
  switch (shownView.kind) {
    case "checking":
      return (
        <Drawer state={closing ? "closing" : "checking"}>
          <Frame
            icon={<ArrowsClockwiseIcon className="size-3.5 text-muted-foreground" aria-hidden />}
          >
            <Title className="font-normal text-muted-foreground">
              Checking Onshape for changes
            </Title>
            <Detail />
            <Actions />
          </Frame>
        </Drawer>
      );
    case "asking":
      return (
        <Drawer state={closing ? "closing" : "asking"}>
          <Frame
            icon={<ArrowsClockwiseIcon className="size-3.5 text-(--accent-text)" aria-hidden />}
          >
            <Title>Do you want to sync the CAD?</Title>
            <Detail>Onshape has changes since the last sync.</Detail>
            <Actions>
              <Button size="xs" onClick={() => answer("yes")}>
                Yes
              </Button>
              <Button size="xs" variant="outline" onClick={() => answer("no")}>
                No
              </Button>
              <Button size="xs" variant="ghost" onClick={() => answer("always")}>
                Always
              </Button>
            </Actions>
          </Frame>
        </Drawer>
      );
    case "syncing": {
      const step = progress ? CAD_SYNC_STEPS.indexOf(progress.step) : -1;
      return (
        <Drawer state={closing ? "closing" : "syncing"}>
          <Frame
            icon={<ArrowsClockwiseIcon className="size-3.5 text-muted-foreground" aria-hidden />}
          >
            <Title>
              <span className="shrink-0">Syncing the CAD</span>
              {progress ? (
                <ClampedLine className="font-normal text-muted-foreground">
                  {cadSyncStepText(progress, 0)}
                </ClampedLine>
              ) : null}
            </Title>
            <Detail>
              {shownView.cancelFailed
                ? "Could not stop the sync. Your message sends when it is done."
                : shownView.holding
                  ? "Your message sends when it is done."
                  : ""}
            </Detail>
            <Actions>
              <span className="flex flex-1 gap-[3px]" aria-hidden>
                {CAD_SYNC_STEPS.map((name, position) => (
                  <span
                    key={name}
                    className={cn(
                      "h-[3px] flex-1 rounded-full",
                      position < step
                        ? "bg-muted-foreground/70"
                        : position === step
                          ? "bg-foreground"
                          : "bg-muted",
                    )}
                  />
                ))}
              </span>
              {shownView.slow && shownView.holding ? (
                <Button
                  size="xs"
                  variant="outline"
                  className="ms-1"
                  disabled={shownView.cancelling}
                  onClick={sendNow}
                >
                  Send now
                </Button>
              ) : null}
            </Actions>
          </Frame>
        </Drawer>
      );
    }
    case "failed":
      return (
        <Drawer state={closing ? "closing" : "failed"} data-variant="error">
          <Frame
            icon={<WarningCircleIcon className="size-3.5 text-error-foreground" aria-hidden />}
            onDismiss={dismiss}
          >
            <Title className="text-error-foreground">Could not sync.</Title>
            <Detail>
              {shownView.sent
                ? `Sent with the last synced model. ${shownView.reason}`
                : shownView.reason}
            </Detail>
            <Actions>
              {shownView.retryWaiting ? (
                <span className="text-muted-foreground">Syncs when this reply finishes.</span>
              ) : (
                <Button size="xs" variant="outline" onClick={retry}>
                  Retry
                </Button>
              )}
            </Actions>
          </Frame>
        </Drawer>
      );
    case "blocked":
      return (
        <Drawer state={closing ? "closing" : "blocked"}>
          <Frame onDismiss={dismiss}>
            <Title className="font-normal text-muted-foreground">
              <ClampedLine>{shownView.reason}</ClampedLine>
            </Title>
            <Detail>Sent with the last synced model.</Detail>
            <Actions />
          </Frame>
        </Drawer>
      );
    case "synced":
      // The note that stays after a flow: one line, outside the frame.
      return (
        <Drawer state={closing ? "closing" : "synced"}>
          <div className="pb-2">
            <Menu>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    className="flex items-center gap-1 text-tertiary-foreground hover:text-foreground"
                  />
                }
              >
                <CheckIcon className="size-3" aria-hidden />
                Synced before sending
              </MenuTrigger>
              <MenuPopup align="start" side="top" className="max-w-64">
                <div className="px-2 py-1.5 text-xs">
                  <p className="font-medium text-foreground">Synced before sending</p>
                  <p className="text-muted-foreground">
                    This sidebar syncs Onshape changes before each message, without asking.
                  </p>
                </div>
                <MenuItem onClick={flow.askAgain}>Ask before syncing</MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        </Drawer>
      );
  }
}

/**
 * The composer's top drawer (`.chat-composer-top-drawer` in index.css), where approvals and
 * questions also ask: neutral, or tinted for an error. `closing` glides it shut
 * (`[data-turn-sync="closing"]` in index.css), so the composer shrinks once, smoothly, and the
 * chat over it follows instead of jumping.
 */
function Drawer({
  state,
  "data-variant": variant,
  children,
}: {
  readonly state: Exclude<TurnSyncView["kind"], "idle">;
  readonly "data-variant"?: "error";
  readonly children: ReactNode;
}) {
  return (
    <div
      className="chat-composer-top-drawer turn-sync-drawer px-3 pt-2 text-xs sm:px-4"
      data-chat-composer-top-drawer="true"
      data-turn-sync={state}
      data-variant={variant}
    >
      <div className="turn-sync-drawer-body">
        <div className="min-h-0 overflow-hidden">{children}</div>
      </div>
    </div>
  );
}

/**
 * The drawer's one frame, the same height in every state of a flow: a title row (`Title`), a
 * detail line (`Detail`) and an action row (`Actions`), each of a fixed height. A state leaves a
 * row empty rather than dropping it, and a line that does not fit is cut short, so nothing a
 * state shows changes the drawer's height. The icon and the dismiss button sit in the title row.
 */
function Frame({
  icon,
  onDismiss,
  children,
}: {
  readonly icon?: ReactNode;
  readonly onDismiss?: () => void;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex gap-2 pb-2">
      {icon ? <span className="flex h-5 shrink-0 items-center">{icon}</span> : null}
      <div className="min-w-0 flex-1">{children}</div>
      {onDismiss ? (
        <Button size="icon-micro" variant="ghost-muted" aria-label="Dismiss" onClick={onDismiss}>
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

/** The frame's title row: one line, as tall as the dismiss button. */
function Title({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex h-5 min-w-0 items-center gap-2 font-medium text-foreground [&>*]:min-w-0",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** The frame's detail line, cut short to one line. Empty, it keeps its height. */
function Detail({ children = "" }: { readonly children?: string }) {
  return (
    <div className="flex h-4 min-w-0 items-center text-muted-foreground">
      <ClampedLine>{children}</ClampedLine>
    </div>
  );
}

/** The frame's action row: as tall as its buttons, whatever it holds. */
function Actions({ children }: { readonly children?: ReactNode }) {
  return <div className="mt-1.5 flex h-7 min-w-0 items-center gap-1 dense:h-6">{children}</div>;
}

/**
 * Text cut short with an ellipsis where it does not fit its line. Hovering a line that was cut
 * shows the whole of it in a tooltip.
 */
function ClampedLine({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: string;
}) {
  const line = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const cut = () => line.current !== null && line.current.scrollWidth > line.current.clientWidth;
  return (
    <Tooltip open={open} onOpenChange={(next) => setOpen(next && cut())}>
      <TooltipTrigger
        render={<span ref={line} className={cn("block min-w-0 flex-1 truncate", className)} />}
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup className="max-w-72">{children}</TooltipPopup>
    </Tooltip>
  );
}
