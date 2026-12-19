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
 *    while a sync holds the project.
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
 * project runs, the message sends with `cadSyncBlocker`'s words (`turnSyncStep`).
 */
import {
  CAD_SYNC_STEPS,
  onshapeSyncBeforeSend,
  type CadSyncRoot,
  type OnshapeSourceCheckResult,
} from "@cadsense/contracts";
import { squashAtomCommandFailure } from "@cadsense/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@cadsense/ui/button";
import { cn } from "@cadsense/ui/cn";
import { ArrowsClockwiseIcon, CheckIcon, WarningCircleIcon, XIcon } from "@cadsense/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@cadsense/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@cadsense/ui/tooltip";

import { cadSyncBlocker } from "../cad/CadProjectState";
import { cadSyncStepText } from "../cad/CadSyncToast";
import { cadSyncFailureText } from "../cad/CadSyncToast.logic";
import { refusedDescription, useCadSync, type CadOperationOutcome } from "../cad/useCadSync";
import { cadProgressEnvironment } from "../state/cadProgress";
import { useThreadShells } from "../state/entities";
import { onshapeProjectEnvironment } from "../state/onshapeProjects";
import { useAtomCommand } from "../state/use-atom-command";
import type { Project } from "../types";
import { declinedRevision, rememberDeclined, turnSyncCheck, turnSyncStep } from "./turnSync.logic";

/** How long a check runs before the drawer says so. */
const CHECKING_SHOWN_AFTER_MS = 500;
/** How long a sync before a message runs before "Send now" is offered. */
const SEND_NOW_AFTER_MS = 10_000;
/**
 * When the drawer goes after it starts to glide shut: past the glide's 160 ms
 * (`turn-sync-drawer-close` in index.css), so it is gone only once it is flat.
 */
const CLOSE_MS = 200;

/** What `ChatView` asks of the gate: hold a message's send until the check settles. */
export interface TurnSyncGateHandle {
  /**
   * Holds `send` while the gate checks Onshape, asks and syncs, and calls it once. `steering`:
   * the message joins a reply that runs, so it is never checked. While a question is open, a
   * second Send means Yes; while a check or sync runs, it does nothing.
   */
  readonly hold: (send: () => void, steering: boolean) => void;
}

/** What holds the composer's message: nothing, a check shown, a question, or a sync. */
export type TurnSyncHold = "none" | "checking" | "asking" | "syncing";

type CadOperationId = CadOperationOutcome["operationId"];
/** What the drawer shows while it is open. */
type OpenView =
  | { readonly kind: "checking"; readonly shown: boolean }
  | { readonly kind: "asking"; readonly root: CadSyncRoot; readonly revision: string }
  | {
      readonly kind: "syncing";
      readonly root: CadSyncRoot;
      readonly operationId: CadOperationId | null;
      /** Whether a message waits on this sync. A retry's sync holds none. */
      readonly holding: boolean;
      readonly slow: boolean;
      readonly cancelling: boolean;
    }
  | {
      readonly kind: "failed";
      readonly root: CadSyncRoot;
      readonly reason: string;
      /** Whether a message went out with the last synced model. */
      readonly sent: boolean;
      readonly retryWaiting: boolean;
    }
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "synced" };
/** Closed, open, or gliding shut with what it showed last. */
type View =
  | { readonly kind: "idle" }
  | OpenView
  | { readonly kind: "closing"; readonly last: OpenView };

/** The drawer's view when it shows on screen, or null: closed, closing, or a check still unshown. */
const openOf = (view: View): OpenView | null =>
  view.kind === "idle" || view.kind === "closing" || (view.kind === "checking" && !view.shown)
    ? null
    : view;

/** Whether the person asked for less motion: then the drawer closes at once. */
const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const holdOf = (view: View): TurnSyncHold =>
  view.kind === "asking"
    ? "asking"
    : view.kind === "syncing" && view.holding
      ? "syncing"
      : view.kind === "checking" && view.shown
        ? "checking"
        : "none";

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
  const [view, setView] = useState<View>({ kind: "idle" });
  // The view as the latest step left it, for steps that run after an await.
  const viewRef = useRef<View>(view);
  // The held message's send, until it goes out.
  const pending = useRef<(() => void) | null>(null);
  // Counts holds and answers, so a step of one that was given up on does nothing.
  const turn = useRef(0);
  const latest = useRef({ project, threads });
  latest.current = { project, threads };

  const set = (next: View) => {
    viewRef.current = next;
    setView(next);
  };
  /**
   * Shows `next`. A drawer on screen that `next` closes glides shut first, keeping what it
   * showed, so the composer shrinks once and the chat follows it down.
   */
  const show = (next: View) => {
    const now = viewRef.current;
    if (next.kind === "idle" && now.kind === "closing") return;
    const open = openOf(now);
    if (next.kind !== "idle" || open === null || reducedMotion()) return set(next);
    const closing: View = { kind: "closing", last: open };
    set(closing);
    setTimeout(() => {
      if (viewRef.current === closing) set({ kind: "idle" });
    }, CLOSE_MS);
  };
  /** Sends the held message, once. */
  const release = () => {
    const send = pending.current;
    pending.current = null;
    send?.();
  };
  /** Saves the project's choice before a message: "always" for Always, "ask" to ask again. */
  const savePreference = (syncBeforeSend: "ask" | "always") =>
    void setSyncBeforeSend({
      environmentId: latest.current.project.environmentId,
      input: { projectId: latest.current.project.id, syncBeforeSend },
    });

  /** Syncs `root`, then sends a held message whatever the outcome, and shows how it went. */
  const runSync = async (root: CadSyncRoot, after: "idle" | "synced") => {
    const mine = ++turn.current;
    const holding = pending.current !== null;
    show({ kind: "syncing", root, operationId: null, holding, slow: false, cancelling: false });
    const started = await cadSync.sync(root);
    if (mine !== turn.current) return;
    if (started.kind === "refused") {
      release();
      show({
        kind: "failed",
        root,
        reason: refusedDescription(
          started.result._tag === "Failure" ? squashAtomCommandFailure(started.result) : null,
        ),
        sent: holding,
        retryWaiting: false,
      });
      return;
    }
    show({
      kind: "syncing",
      root,
      operationId: started.operationId,
      holding,
      slow: false,
      cancelling: false,
    });
    setTimeout(() => {
      const now = viewRef.current;
      if (mine === turn.current && now.kind === "syncing" && now.holding)
        show({ ...now, slow: true });
    }, SEND_NOW_AFTER_MS);
    const { outcome } = await started.settled;
    if (mine !== turn.current) return;
    release();
    if (outcome.status === "failed")
      show({
        kind: "failed",
        root,
        reason: cadSyncFailureText(outcome, "The sync failed."),
        sent: holding,
        retryWaiting: false,
      });
    else show(outcome.status === "succeeded" && holding ? { kind: after } : { kind: "idle" });
  };

  const hold = (send: () => void, steering: boolean) => {
    const now = viewRef.current;
    if (now.kind === "asking") return answer("yes");
    if (now.kind === "checking" || (now.kind === "syncing" && now.holding)) return;
    const root = turnSyncCheck(latest.current.project, steering);
    if (root === null) {
      show({ kind: "idle" });
      return send();
    }
    const mine = ++turn.current;
    pending.current = send;
    // A drawer already on screen (a note, or one gliding shut) stays open as the check: closing
    // it for the half second before "Checking" shows would bounce the composer.
    show({ kind: "checking", shown: openOf(now) !== null || now.kind === "closing" });
    setTimeout(() => {
      if (mine === turn.current && viewRef.current.kind === "checking")
        show({ kind: "checking", shown: true });
    }, CHECKING_SHOWN_AFTER_MS);
    void checkSource({
      environmentId: latest.current.project.environmentId,
      input: { projectId: latest.current.project.id, root },
    }).then((result) => {
      if (mine !== turn.current) return;
      // A check that failed could not tell, like one that said so.
      const checked: OnshapeSourceCheckResult =
        result._tag === "Success" ? result.value : { status: "unknown", reason: "failed" };
      const { project: current, threads: shells } = latest.current;
      const step = turnSyncStep({
        answer: checked,
        preference: current.onshapeSource ? onshapeSyncBeforeSend(current.onshapeSource) : "ask",
        declined: declinedRevision(current.id),
        blocker: cadSyncBlocker(current, shells),
      });
      switch (step.kind) {
        case "send":
          show({ kind: "idle" });
          return release();
        case "blocked":
          release();
          return show({ kind: "blocked", reason: step.reason });
        case "ask":
          return show({
            kind: "asking",
            root,
            revision: checked.status === "changed" ? checked.revision : "",
          });
        case "sync":
          return void runSync(root, "synced");
      }
    });
  };

  /** The answer to the question, or "escape": back to editing, with nothing sent. */
  const answer = (choice: "yes" | "no" | "always" | "escape") => {
    const now = viewRef.current;
    if (now.kind !== "asking") return;
    turn.current++;
    switch (choice) {
      case "escape":
        pending.current = null;
        return show({ kind: "idle" });
      case "no":
        rememberDeclined(latest.current.project.id, now.revision);
        show({ kind: "idle" });
        return release();
      case "yes":
        return void runSync(now.root, "idle");
      case "always":
        savePreference("always");
        return void runSync(now.root, "synced");
    }
  };

  const sendNow = () => {
    const now = viewRef.current;
    if (now.kind !== "syncing" || now.operationId === null || now.cancelling) return;
    show({ ...now, cancelling: true });
    void cancelOperation({
      environmentId: latest.current.project.environmentId,
      input: { projectId: latest.current.project.id, operationId: now.operationId },
    });
  };

  const retry = () => {
    const now = viewRef.current;
    if (now.kind !== "failed") return;
    if (replyRunning) return show({ ...now, retryWaiting: true });
    void runSync(now.root, "idle");
  };
  // A retry asked for while the reply ran starts once it finished.
  useEffect(() => {
    const now = viewRef.current;
    if (!replyRunning && now.kind === "failed" && now.retryWaiting) void runSync(now.root, "idle");
  }, [replyRunning, view]);

  useEffect(() => {
    onReady({ hold });
    return () => onReady(null);
  });
  const held = holdOf(view);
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
      if (event.key === "Escape") answer("escape");
      else if (event.key === "Enter" && !event.shiftKey && !fromButton(event)) answer("yes");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [asking]);

  const dismiss = () => {
    turn.current++;
    show({ kind: "idle" });
  };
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
            <Detail>{shownView.holding ? "Your message sends when it is done." : ""}</Detail>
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
                <MenuItem
                  onClick={() => {
                    savePreference("ask");
                    dismiss();
                  }}
                >
                  Ask before syncing
                </MenuItem>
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
  readonly state: Exclude<View["kind"], "idle">;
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
