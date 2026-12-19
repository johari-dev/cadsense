import { memo, type PointerEventHandler } from "react";
import {
  ArrowElbowDownLeftIcon,
  CaretDownIcon as ChevronDownIcon,
  CaretLeftIcon as ChevronLeftIcon,
  StopIcon,
} from "@cadsense/ui/icons";
import { cn } from "@cadsense/ui/cn";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { Button } from "@cadsense/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@cadsense/ui/menu";
import { Spinner } from "@cadsense/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@cadsense/ui/tooltip";

interface PendingActionState {
  questionIndex: number;
  isLastQuestion: boolean;
  canAdvance: boolean;
  isResponding: boolean;
  isComplete: boolean;
}

interface ComposerPrimaryActionsProps {
  compact: boolean;
  pendingAction: PendingActionState | null;
  isRunning: boolean;
  showPlanFollowUpPrompt: boolean;
  promptHasText: boolean;
  isSendBusy: boolean;
  sendDisabledReason: string | null;
  isConnecting: boolean;
  isEnvironmentUnavailable: boolean;
  hasSendableContent: boolean;
  preserveComposerFocusOnPointerDown?: boolean;
  onPreviousPendingQuestion: () => void;
  onInterrupt: () => void;
  onImplementPlanInNewThread: () => void;
}

export const formatPendingPrimaryActionLabel = (input: {
  compact: boolean;
  isLastQuestion: boolean;
  isResponding: boolean;
  questionIndex: number;
}) => {
  if (input.isResponding) {
    return "Submitting...";
  }
  if (input.compact) {
    return input.isLastQuestion ? "Submit" : "Next";
  }
  if (!input.isLastQuestion) {
    return "Next question";
  }
  return input.questionIndex > 0 ? "Submit answers" : "Submit answer";
};

/**
 * Send and stop are quiet icon buttons: no fill until hovered, then the footer's shared 8%
 * foreground tint (the model trigger uses it too; the accent surface barely shows on the
 * raised composer), so the footer reads as one row. The glyph draws 12px tall, so it reads at
 * the picker label's size rather than larger. The provider icon opposite draws 14px on the same
 * center line, so the buttons shift 0.1rem (1.5px at the default size) toward the bottom-right
 * corner: the glyph's bottom gap then matches the provider icon's, and its right gap matches
 * the provider icon's left gap.
 */
export const COMPOSER_ICON_ACTION_CLASS_NAME =
  "relative flex size-7.5 shrink-0 items-center justify-center rounded-[var(--control-radius)] text-muted-foreground transition-colors duration-150 enabled:cursor-pointer hover:bg-foreground/8 hover:text-foreground disabled:pointer-events-none disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:size-11 translate-x-[0.1rem] translate-y-[0.1rem] [&_svg]:size-4";

/**
 * How long a send waits for the server before the send button shows it as busy, and how long
 * that look then stays. The server takes up a send in about 100 to 200 ms, or up to about 600 ms
 * when the chat's provider session has to start first, and the sent message is in the chat at once.
 */
const SEND_BUSY_LOOK_DELAY_MS = 700;
const SEND_BUSY_LOOK_HOLD_MS = 300;

const preventPointerFocus: PointerEventHandler<HTMLElement> = (event) => {
  event.preventDefault();
};

export const ComposerPrimaryActions = memo(function ComposerPrimaryActions({
  compact,
  pendingAction,
  isRunning,
  showPlanFollowUpPrompt,
  promptHasText,
  isSendBusy,
  sendDisabledReason,
  isConnecting,
  isEnvironmentUnavailable,
  hasSendableContent,
  preserveComposerFocusOnPointerDown = false,
  onPreviousPendingQuestion,
  onInterrupt,
  onImplementPlanInNewThread,
}: ComposerPrimaryActionsProps) {
  const pointerFocusProps = preserveComposerFocusOnPointerDown
    ? { onPointerDown: preventPointerFocus }
    : undefined;
  const isSendDisabled = sendDisabledReason !== null;
  // A send in flight keeps its arrow lit until Stop replaces it. The dimmed spinner shows only
  // when the server is slow to take the send up, and then long enough to read, so the button
  // never blinks. The button is disabled for the whole send either way.
  const sendBusyShown = useDelayedFlag(isSendBusy, SEND_BUSY_LOOK_DELAY_MS, SEND_BUSY_LOOK_HOLD_MS);
  const sendInFlightQuietly =
    isSendBusy && !sendBusyShown && !isSendDisabled && !isConnecting && !isEnvironmentUnavailable;

  const renderStopGenerationButton = () => (
    <button
      type="button"
      className={COMPOSER_ICON_ACTION_CLASS_NAME}
      {...pointerFocusProps}
      onClick={onInterrupt}
      aria-label="Stop generation"
    >
      <StopIcon aria-hidden="true" />
    </button>
  );

  if (pendingAction) {
    return (
      <div className={cn("flex items-center justify-end", compact ? "gap-1.5" : "gap-2")}>
        {isRunning ? renderStopGenerationButton() : null}
        {pendingAction.questionIndex > 0 ? (
          compact ? (
            <Button
              size="icon-sm"
              variant="outline"
              className="rounded-full"
              {...pointerFocusProps}
              onClick={onPreviousPendingQuestion}
              disabled={pendingAction.isResponding}
              aria-label="Previous question"
            >
              <ChevronLeftIcon className="size-3.5" />
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="rounded-full"
              {...pointerFocusProps}
              onClick={onPreviousPendingQuestion}
              disabled={pendingAction.isResponding}
            >
              Previous
            </Button>
          )
        ) : null}
        <Button
          type="submit"
          size="sm"
          className={cn(
            "rounded-full bg-message-action text-message-action-foreground hover:bg-message-action-hover",
            compact ? "px-3" : "px-4",
          )}
          {...pointerFocusProps}
          disabled={
            isEnvironmentUnavailable ||
            pendingAction.isResponding ||
            (pendingAction.isLastQuestion ? !pendingAction.isComplete : !pendingAction.canAdvance)
          }
        >
          {formatPendingPrimaryActionLabel({
            compact,
            isLastQuestion: pendingAction.isLastQuestion,
            isResponding: pendingAction.isResponding,
            questionIndex: pendingAction.questionIndex,
          })}
        </Button>
      </div>
    );
  }

  if (showPlanFollowUpPrompt) {
    if (promptHasText) {
      return (
        <Button
          type="submit"
          size="sm"
          className={cn(
            "rounded-full bg-message-action text-message-action-foreground hover:bg-message-action-hover",
            compact ? "h-9 px-3 dense:h-8" : "h-9 px-4 dense:h-8",
          )}
          {...pointerFocusProps}
          disabled={isSendBusy || isSendDisabled || isConnecting || isEnvironmentUnavailable}
        >
          {isConnecting || isSendBusy ? "Sending..." : "Refine"}
        </Button>
      );
    }

    return (
      <div data-chat-composer-implement-actions="true" className="flex items-center justify-end">
        <Button
          type="submit"
          size="sm"
          className="h-9 rounded-l-full rounded-r-none bg-message-action px-4 text-message-action-foreground hover:bg-message-action-hover dense:h-8"
          {...pointerFocusProps}
          disabled={isSendBusy || isSendDisabled || isConnecting || isEnvironmentUnavailable}
        >
          {isConnecting || isSendBusy ? "Sending..." : "Implement"}
        </Button>
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="sm"
                variant="default"
                className="h-9 rounded-l-none rounded-r-full border-l-message-action-foreground/20 bg-message-action px-2 text-message-action-foreground hover:bg-message-action-hover dense:h-8"
                aria-label="Implementation actions"
                {...pointerFocusProps}
                disabled={isSendBusy || isSendDisabled || isConnecting || isEnvironmentUnavailable}
              />
            }
          >
            <ChevronDownIcon className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="end" side="top">
            <MenuItem
              disabled={isSendBusy || isSendDisabled || isConnecting || isEnvironmentUnavailable}
              onClick={() => void onImplementPlanInNewThread()}
            >
              Implement in a new thread
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    );
  }

  // While a turn runs, the same button steers it: the message joins the running turn.
  const sendButton = (
    <button
      type="submit"
      className={cn(COMPOSER_ICON_ACTION_CLASS_NAME, sendInFlightQuietly && "disabled:opacity-100")}
      {...pointerFocusProps}
      disabled={
        isSendBusy ||
        isSendDisabled ||
        isConnecting ||
        isEnvironmentUnavailable ||
        !hasSendableContent
      }
      aria-label={
        isEnvironmentUnavailable
          ? "Environment disconnected"
          : sendDisabledReason
            ? sendDisabledReason
            : isConnecting
              ? "Connecting"
              : isSendBusy || sendBusyShown
                ? "Sending"
                : isRunning
                  ? "Steer"
                  : "Send message"
      }
    >
      {isConnecting || sendBusyShown ? (
        <Spinner aria-hidden="true" />
      ) : (
        <ArrowElbowDownLeftIcon aria-hidden="true" />
      )}
    </button>
  );

  if (!isRunning) {
    if (!sendDisabledReason) return sendButton;
    // A disabled button gets no pointer events, so the span carries the tooltip.
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
          {sendButton}
        </TooltipTrigger>
        <TooltipPopup side="top">{sendDisabledReason}</TooltipPopup>
      </Tooltip>
    );
  }

  // A running turn offers one action in the same place: Steer once there is something that can be
  // sent, Stop otherwise. Clearing the composer brings Stop back, and a blocked send never hides it.
  // A busy look that just showed finishes its hold before Stop takes its place.
  return sendBusyShown || (hasSendableContent && !isSendDisabled)
    ? sendButton
    : renderStopGenerationButton();
});
