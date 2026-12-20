/**
 * The sidebar's decisions before it sends a message: whether to ask Onshape if the model changed
 * since the last sync, what the answer leads to, the revision the user said No to, and the flow
 * that holds a message through them (`turnSyncFlow`). Only the browser extension's sidebar asks
 * (`TurnSyncGate.tsx` draws the flow); the desktop app syncs with its Sync button only.
 */
import {
  onshapeAccessModeUsesBrowser,
  onshapeProjectAccess,
  projectSource,
  type CadSyncRoot,
  type OnshapeSourceCheckResult,
} from "@cadsense/contracts";
import { squashAtomCommandFailure } from "@cadsense/client-runtime/state/runtime";

import { cadSyncFailureText } from "../cad/CadSyncToast.logic";
import {
  cadRootVersion,
  cadSyncTarget,
  refusedDescription,
  type CadOperationId,
  type CadOperationStart,
} from "../cad/useCadSync";
import type { Project } from "../types";

/**
 * The root to check before a message, or null to send without a check:
 *
 * - Only an Onshape project with CAD on, whose root has a snapshot to compare with.
 * - Not a key-only project (nor one on another Onshape host, which reads with its key only): the
 *   check reads through a browser only, and a key would spend its allowance on every message.
 * - Not a steer (`steering`, a message while this chat's reply runs): the server refuses a sync
 *   while any chat in the project runs.
 * - Not while a CAD operation runs: Send waits for it anyway.
 *
 * The root is the project's own element in its configuration (`cadSyncTarget` with no shown
 * root): the tab the sidebar sits on.
 */
export function turnSyncCheck(project: Project, steering: boolean): CadSyncRoot | null {
  const source = projectSource(project);
  if (source.kind !== "onshape" || steering) return null;
  if (project.cad?.enabled === false || project.cad?.operation) return null;
  if (!onshapeAccessModeUsesBrowser(onshapeProjectAccess(source.source).mode)) return null;
  const root = cadSyncTarget(project, null);
  if (!root || cadRootVersion(project, root) === null) return null;
  return root;
}

/**
 * What a check's answer leads to:
 *
 * - "send": nothing to ask. The check could not tell, the model is current, or it changed to the
 *   revision the user already said No to (`declined`).
 * - "blocked": it changed, and a sync cannot start now (`blocker`, `cadSyncBlocker`'s words): the
 *   message sends with the last synced model, and the sidebar says why.
 * - "ask": it changed: the sidebar asks whether to sync. It never syncs without a click.
 */
export function turnSyncStep(input: {
  readonly answer: OnshapeSourceCheckResult;
  readonly declined: string | null;
  readonly blocker: string | null;
}):
  | { readonly kind: "send" }
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "ask" } {
  const { answer } = input;
  if (answer.status !== "changed" || answer.revision === input.declined) return { kind: "send" };
  if (input.blocker !== null) return { kind: "blocked", reason: input.blocker };
  return { kind: "ask" };
}

const DECLINED_KEY = "cadsense:turn-sync-declined:";
/** No answers of this page, for when the browser's storage is unavailable. */
const declinedHere = new Map<string, string>();

/**
 * The Onshape revision the user last said No to for `projectId`, or null. A No covers that
 * revision only: the next change in Onshape asks again. Kept in this browser's storage, so it
 * outlives a reload of the sidebar, and never reaches the desktop app, which does not ask.
 */
export function declinedRevision(projectId: string): string | null {
  try {
    const stored = localStorage.getItem(DECLINED_KEY + projectId);
    if (stored !== null) return stored;
  } catch {
    // Storage can be unavailable: a private window, or blocked site data.
  }
  return declinedHere.get(projectId) ?? null;
}

/** Remembers that the user said No to `revision` for `projectId`, in place of any earlier No. */
export function rememberDeclined(projectId: string, revision: string): void {
  declinedHere.set(projectId, revision);
  try {
    localStorage.setItem(DECLINED_KEY + projectId, revision);
  } catch {
    // Remembered for this page only.
  }
}

/** How long a check runs before the drawer says so. */
export const CHECKING_SHOWN_AFTER_MS = 500;
/** How long a sync before a message runs before "Send now" is offered. */
export const SEND_NOW_AFTER_MS = 10_000;
/**
 * When the drawer goes after it starts to glide shut: past the glide's 160 ms
 * (`turn-sync-drawer-close` in index.css), so it is gone only once it is flat.
 */
const CLOSE_MS = 200;

/** What holds the composer's message: nothing, a check shown, a question, or a sync. */
export type TurnSyncHold = "none" | "checking" | "asking" | "syncing";

/** What the drawer shows while it is open. */
export type TurnSyncOpenView =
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
      /** "Send now" asked to cancel, and the cancel failed: the message waits for the end. */
      readonly cancelFailed: boolean;
    }
  | {
      readonly kind: "failed";
      readonly root: CadSyncRoot;
      readonly reason: string;
      /** Whether a message went out with the last synced model. */
      readonly sent: boolean;
      readonly retryWaiting: boolean;
    }
  | { readonly kind: "blocked"; readonly reason: string };
/** Closed, open, or gliding shut with what it showed last. */
export type TurnSyncView =
  | { readonly kind: "idle" }
  | TurnSyncOpenView
  | { readonly kind: "closing"; readonly last: TurnSyncOpenView };

/** The drawer's view when it shows on screen, or null: closed, closing, or a check still unshown. */
const openOf = (view: TurnSyncView): TurnSyncOpenView | null =>
  view.kind === "idle" || view.kind === "closing" || (view.kind === "checking" && !view.shown)
    ? null
    : view;

/** What `view` holds the composer's message for. */
export const turnSyncHoldOf = (view: TurnSyncView): TurnSyncHold =>
  view.kind === "asking"
    ? "asking"
    : view.kind === "syncing" && view.holding
      ? "syncing"
      : view.kind === "checking" && view.shown
        ? "checking"
        : "none";

/** A command's settled answer, as the flow reads it. */
type Answer<A> = { readonly _tag: "Success"; readonly value: A } | { readonly _tag: "Failure" };

/** What the flow asks of the app. Each reads the latest state when it is called. */
export interface TurnSyncFlowDeps {
  /** The project, `cadSyncBlocker`'s words for it, and whether this chat's reply runs. */
  readonly now: () => {
    readonly project: Project;
    readonly blocker: string | null;
    readonly replyRunning: boolean;
  };
  /** `onshape.source.check` for the project's `root`. */
  readonly check: (root: CadSyncRoot) => Promise<Answer<OnshapeSourceCheckResult>>;
  /** `useCadSync`'s sync of `root`. */
  readonly sync: (root: CadSyncRoot) => Promise<CadOperationStart>;
  /** Cancels a running CAD operation. */
  readonly cancel: (operationId: CadOperationId) => Promise<Answer<unknown>>;
  /** Whether the drawer closes at once, without its glide. */
  readonly reducedMotion: () => boolean;
}

/**
 * The sidebar's hold at Send, without React: it checks Onshape, asks, syncs, and sends the held
 * message once. `TurnSyncGate` draws `view()` and passes clicks and keys in.
 *
 * - `hold(send, steering)` holds a message's send. A steer, or a project that is not checked
 *   (`turnSyncCheck`), sends at once. While a question is open, a second Send means Yes; while a
 *   check or sync runs, it does nothing.
 * - `abandon()` gives up a held message without sending it, as when the thread, the project or
 *   the view changes before it sent. The draft stays in its own composer. The flow stays usable,
 *   as React's strict mode mounts twice.
 * - "Send now" (`sendNow`) cancels the sync. The message still waits for the sync's end, as the
 *   server starts no turn while a sync holds the project. A cancel that fails changes nothing
 *   but the detail line, and offers "Send now" again: the message sends once, when the sync ends.
 */
export function turnSyncFlow(deps: TurnSyncFlowDeps) {
  let view: TurnSyncView = { kind: "idle" };
  const listeners = new Set<() => void>();
  // The held message's send, until it goes out.
  let pending: (() => void) | null = null;
  // Counts holds, answers and abandons, so a step of one that was given up on does nothing.
  let turn = 0;

  const set = (next: TurnSyncView) => {
    view = next;
    for (const listener of listeners) listener();
  };
  /**
   * Shows `next`. A drawer on screen that `next` closes glides shut first, keeping what it
   * showed, so the composer shrinks once and the chat follows it down.
   */
  const show = (next: TurnSyncView) => {
    if (next.kind === "idle" && view.kind === "closing") return;
    const open = openOf(view);
    if (next.kind !== "idle" || open === null || deps.reducedMotion()) return set(next);
    const closing: TurnSyncView = { kind: "closing", last: open };
    set(closing);
    setTimeout(() => {
      if (view === closing) set({ kind: "idle" });
    }, CLOSE_MS);
  };
  /** Sends the held message, once. */
  const release = () => {
    const send = pending;
    pending = null;
    send?.();
  };

  /** Syncs `root`, then sends a held message whatever the outcome, and shows how it went. */
  const runSync = async (root: CadSyncRoot) => {
    const mine = ++turn;
    const holding = pending !== null;
    const syncing = {
      kind: "syncing",
      root,
      operationId: null,
      holding,
      slow: false,
      cancelling: false,
      cancelFailed: false,
    } as const;
    show(syncing);
    const started = await deps.sync(root);
    if (mine !== turn) return;
    if (started.kind === "refused") {
      release();
      return show({
        kind: "failed",
        root,
        reason: refusedDescription(
          started.result._tag === "Failure" ? squashAtomCommandFailure(started.result) : null,
        ),
        sent: holding,
        retryWaiting: false,
      });
    }
    show({ ...syncing, operationId: started.operationId });
    setTimeout(() => {
      if (mine === turn && view.kind === "syncing" && view.holding) show({ ...view, slow: true });
    }, SEND_NOW_AFTER_MS);
    const { outcome } = await started.settled;
    if (mine !== turn) return;
    release();
    if (outcome?.status === "failed")
      show({
        kind: "failed",
        root,
        reason: cadSyncFailureText(outcome, "The sync failed."),
        sent: holding,
        retryWaiting: false,
      });
    // Synced, cancelled, or over with no outcome the server kept: the drawer closes.
    else show({ kind: "idle" });
  };

  /** The answer to the question, or "escape": back to editing, with nothing sent. */
  const answer = (choice: "yes" | "no" | "escape") => {
    const now = view;
    if (now.kind !== "asking") return;
    turn++;
    switch (choice) {
      case "escape":
        pending = null;
        return show({ kind: "idle" });
      case "no":
        rememberDeclined(deps.now().project.id, now.revision);
        show({ kind: "idle" });
        return release();
      case "yes":
        return void runSync(now.root);
    }
  };

  const hold = (send: () => void, steering: boolean) => {
    const now = view;
    if (now.kind === "asking") return answer("yes");
    if (now.kind === "checking" || (now.kind === "syncing" && now.holding)) return;
    const root = turnSyncCheck(deps.now().project, steering);
    if (root === null) {
      show({ kind: "idle" });
      return send();
    }
    const mine = ++turn;
    pending = send;
    // A drawer already on screen (a note, or one gliding shut) stays open as the check: closing
    // it for the half second before "Checking" shows would bounce the composer.
    show({ kind: "checking", shown: openOf(now) !== null || now.kind === "closing" });
    setTimeout(() => {
      if (mine === turn && view.kind === "checking") show({ kind: "checking", shown: true });
    }, CHECKING_SHOWN_AFTER_MS);
    void deps.check(root).then((result) => {
      if (mine !== turn) return;
      // A check that failed could not tell, like one that said so.
      const checked: OnshapeSourceCheckResult =
        result._tag === "Success" ? result.value : { status: "unknown", reason: "failed" };
      const { project, blocker } = deps.now();
      const step = turnSyncStep({
        answer: checked,
        declined: declinedRevision(project.id),
        blocker,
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
      }
    });
  };

  const sendNow = () => {
    const now = view;
    if (now.kind !== "syncing" || now.operationId === null || now.cancelling) return;
    const mine = turn;
    show({ ...now, cancelling: true });
    void deps.cancel(now.operationId).then((result) => {
      const after = view;
      if (result._tag === "Success" || mine !== turn || after.kind !== "syncing") return;
      show({ ...after, cancelling: false, cancelFailed: true });
    });
  };

  const dismiss = () => {
    turn++;
    show({ kind: "idle" });
  };

  const retry = () => {
    const now = view;
    if (now.kind !== "failed") return;
    if (deps.now().replyRunning) return show({ ...now, retryWaiting: true });
    void runSync(now.root);
  };

  return {
    view: () => view,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    hold,
    answer,
    sendNow,
    retry,
    /** A retry asked for while the reply ran starts once it finished. */
    replyFinished: () => {
      if (view.kind === "failed" && view.retryWaiting) void runSync(view.root);
    },
    /** Closes a note or a failure, and gives up any step that still runs. */
    dismiss,
    abandon: () => {
      turn++;
      pending = null;
      set({ kind: "idle" });
    },
  };
}
export type TurnSyncFlow = ReturnType<typeof turnSyncFlow>;

/** The composer's form, which holds the composer and its top drawer, where the question shows. */
export const COMPOSER_FORM = '[data-chat-composer-form="true"]';
/** What takes text: a key typed there is the field's, unless it is the composer's own. */
export const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
/** What its own Enter presses. */
export const BUTTONS = "button, a[href]";

/**
 * What a key means to the open question: Enter is Yes, Escape is back to editing, else null.
 *
 * A key typed into another field of the page is that field's (`EDITABLE` outside
 * `COMPOSER_FORM`), and starts no sync. Anywhere else it answers: in the composer or its drawer,
 * with nothing focused (`target` null, the page's body), or on a part of the page that takes no
 * text. The composer's editor is disabled while it holds the message, so focus leaves it after
 * Send, and a click on the drawer's words can leave focus on a part of the sidebar around it.
 * A key that ends an IME composition (`isComposing`, or key code 229, which Safari sends for it)
 * is the composition's: the Enter that confirms a word. Enter on a button or link presses it,
 * and Shift+Enter is the editor's new line.
 */
export function turnSyncKeyAnswer(event: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
  readonly keyCode: number;
  readonly target: { readonly closest: (selector: string) => unknown } | null;
}): "yes" | "escape" | null {
  const { target } = event;
  if (event.isComposing || event.keyCode === 229) return null;
  if (target?.closest(EDITABLE) && target.closest(COMPOSER_FORM) === null) return null;
  if (event.key === "Escape") return "escape";
  if (event.key !== "Enter" || event.shiftKey || target?.closest(BUTTONS)) return null;
  return "yes";
}
