import {
  ArrowsOutSimpleIcon as Maximize2Icon,
  ArrowsInSimpleIcon as Minimize2Icon,
  SidebarIcon as PanelRightCloseIcon,
  SidebarIcon as PanelRightIcon,
} from "@cadsense/ui/icons";
import { memo } from "react";

import { Button } from "@cadsense/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@cadsense/ui/tooltip";

interface PanelLayoutControlsProps {
  rightPanelAvailable: boolean;
  rightPanelOpen: boolean;
  rightPanelShortcutLabel: string | null;
  rightPanelUnavailableLabel?: string;
  /** Running + waiting subagents in this thread; badges the right panel toggle. */
  liveAgentCount: number;
  onToggleRightPanel: () => void;
}

export const PanelLayoutControls = memo(function PanelLayoutControls({
  rightPanelAvailable,
  rightPanelOpen,
  rightPanelShortcutLabel,
  rightPanelUnavailableLabel = "Right panel is unavailable",
  liveAgentCount,
  onToggleRightPanel,
}: PanelLayoutControlsProps) {
  return (
    <div
      className="flex h-full shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
      data-panel-layout-controls
    >
      <Tooltip>
        <TooltipTrigger render={<span className="flex shrink-0" />}>
          <Button
            className="size-[var(--workspace-titlebar-control-size)]! shrink-0 [-webkit-app-region:no-drag]"
            aria-pressed={rightPanelOpen}
            onClick={onToggleRightPanel}
            aria-label={
              liveAgentCount > 0
                ? `Toggle right panel, ${liveAgentCount} ${liveAgentCount === 1 ? "agent" : "agents"} working`
                : "Toggle right panel"
            }
            variant="ghost"
            size="icon"
            disabled={!rightPanelAvailable}
          >
            {rightPanelOpen ? <PanelRightCloseIcon /> : <PanelRightIcon />}
            {liveAgentCount > 0 ? (
              <span
                aria-hidden
                className="absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-info px-1 text-[9px] font-semibold tabular-nums text-white"
              >
                {liveAgentCount}
              </span>
            ) : null}
          </Button>
        </TooltipTrigger>
        <TooltipPopup side="bottom">
          {rightPanelAvailable
            ? `Toggle right panel${rightPanelShortcutLabel ? ` (${rightPanelShortcutLabel})` : ""}${
                liveAgentCount > 0
                  ? ` · ${liveAgentCount} ${liveAgentCount === 1 ? "agent" : "agents"} working`
                  : ""
              }`
            : rightPanelUnavailableLabel}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
});

export const RightPanelMaximizeControl = memo(function RightPanelMaximizeControl({
  maximized,
  onToggle,
}: {
  maximized: boolean;
  onToggle: () => void;
}) {
  const label = maximized ? "Restore panel size" : "Maximize panel";
  // The same ghost button as the right panel toggle beside it, so both icons share its muted
  // color; aria-pressed carries the maximized state.
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            className="size-[var(--workspace-titlebar-control-size)]! shrink-0 [-webkit-app-region:no-drag]"
            aria-pressed={maximized}
            onClick={onToggle}
            aria-label={label}
            variant="ghost"
            size="icon"
          >
            {maximized ? <Minimize2Icon /> : <Maximize2Icon />}
          </Button>
        }
      />
      <TooltipPopup side="bottom">{label}</TooltipPopup>
    </Tooltip>
  );
});
