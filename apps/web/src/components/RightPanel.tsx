import { ArrowLeftIcon, XIcon as X } from "@cadsense/ui/icons";
import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { platform } from "~/platform";
import type { RightPanelSection } from "~/rightPanelStore";
import { cn } from "@cadsense/ui/cn";
import { Button } from "@cadsense/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@cadsense/ui/tooltip";
import { RIGHT_PANEL_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";

import { PreviewPanelShell, type PreviewPanelMode } from "./preview/PreviewPanelShell";
import { holdInspection } from "./sidebarInspection";
import { THREAD_SIDEBAR_DEFAULT_WIDTH } from "./threadSidebarWidth";

/**
 * Initial CAD panel width before the user resizes it, for `defaultWidth`: half the space
 * beside the default sidebar, so chat and model open as equal columns (600px each at 1440
 * wide). It applies however the panel opens, including when an agent's CAD work opens it; a
 * width the user dragged to is remembered instead.
 */
export function resolveDefaultCadPanelWidth(viewportWidth: number): number {
  return Math.round((viewportWidth - THREAD_SIDEBAR_DEFAULT_WIDTH) / 2);
}

interface RightPanelProps {
  mode: PreviewPanelMode;
  open?: boolean;
  /** Forwarded to PreviewPanelShell: whether an open change slides or snaps. */
  animate?: boolean;
  onExited?: () => void;
  maximized?: boolean;
  layoutControls?: ReactNode;
  /** Forwarded to PreviewPanelShell so this panel persists its own width. */
  widthStorageKey?: string;
  /** Forwarded to PreviewPanelShell as the initial width before a user resize. */
  defaultWidth?: number;
  /** Section on screen, or null when the thread has nothing to show. */
  section: RightPanelSection | null;
  /** Section Back returns to: CAD on CAD projects, otherwise Files. Null when there is neither. */
  home: RightPanelSection | null;
  /** Names `home` on the Back button, such as the synced model's name. */
  homeLabel: string;
  /**
   * The project name, shown as the title while CAD is home and on screen. The CAD panel's
   * scene picker follows it in the title slot as the document's secondary label.
   */
  projectTitle?: string | undefined;
  onBack: () => void;
  /**
   * Receives the title row's slot while CAD is home and on screen, so the CAD panel can
   * render its scene picker there instead of in a row of its own.
   */
  titleSlotRef?: (node: HTMLElement | null) => void;
  /**
   * In "embedded" mode (the sidebar embed's Model tab), the place in the sidebar's header where
   * the title row's content renders, so the panel has no row of its own above its section.
   */
  titleHost?: HTMLElement | null;
  /** Closes the browser page on screen. Offered while Browser is the section on screen. */
  onCloseBrowser: () => void;
  children: ReactNode;
}

const SECTION_LABEL = {
  cad: "CAD",
  files: "Files",
  drawing: "Part drawing",
  dxf: "DXF",
  agents: "Agents",
  browser: "Browser",
} as const satisfies Record<RightPanelSection, string>;

/**
 * The right panel: one section at a time under a title row. The panel's home section
 * (CAD, or Files on projects without CAD) shows its own title there; CAD renders its scene
 * picker into the row through `titleSlotRef`. Any other section takes over the
 * panel when something opens it (a file link, the agents row, a browser page) and the
 * row offers a way back home. In "embedded" mode (the Onshape sidebar's Model tab) the row's
 * content renders into `titleHost`, in the sidebar's header, instead of a row of its own.
 */
export function RightPanel(props: RightPanelProps) {
  const ownsDesktopTitleBar = platform.kind === "desktop" && props.mode === "inline";
  const title = <RightPanelTitle {...props} ownsDesktopTitleBar={ownsDesktopTitleBar} />;
  // A maximized inline panel is an inspection: the app sidebar hides.
  const holdsInspection = props.mode === "inline" && props.maximized === true;
  useEffect(
    () => (holdsInspection ? holdInspection("panel-maximized") : undefined),
    [holdsInspection],
  );

  return (
    <PreviewPanelShell
      mode={props.mode}
      {...(props.open !== undefined ? { open: props.open } : {})}
      {...(props.animate !== undefined ? { animate: props.animate } : {})}
      {...(props.onExited !== undefined ? { onExited: props.onExited } : {})}
      {...(props.maximized !== undefined ? { maximized: props.maximized } : {})}
      {...(props.widthStorageKey !== undefined ? { widthStorageKey: props.widthStorageKey } : {})}
      {...(props.defaultWidth !== undefined ? { defaultWidth: props.defaultWidth } : {})}
    >
      {props.mode === "embedded" ? (
        props.titleHost ? (
          createPortal(title, props.titleHost)
        ) : null
      ) : (
        <div
          className={cn(
            "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1 pl-2",
            // The sheet overlays from the viewport top, so its title row keeps
            // the titlebar's height: a compact row re-centers the layout
            // controls a few pixels higher and the cluster jumps on open.
            props.mode === "inline" && !props.layoutControls ? "pr-28" : "pr-3",
            // Over the CAD scene, the row takes the scene's backdrop so bar and model read as one.
            props.section === "cad" && "bg-(--cad-viewport-background)",
            ownsDesktopTitleBar && "wco:pr-[calc(var(--workspace-native-controls-inset)+6rem)]",
            props.mode === "inline" && props.maximized && RIGHT_PANEL_TITLEBAR_INSET_CLASS,
          )}
          data-right-panel-header
        >
          {title}
          {props.layoutControls}
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col" data-right-panel-section-content>
        {props.section === null ? (
          <div className="flex flex-1 items-center justify-center p-6 text-center text-muted-foreground text-xs">
            Nothing to show for this thread yet.
          </div>
        ) : (
          props.children
        )}
      </div>
    </PreviewPanelShell>
  );
}

/** The title row's content: the home section's title and slot, or Back and the section's name. */
function RightPanelTitle(props: RightPanelProps & { ownsDesktopTitleBar: boolean }) {
  const atHome = props.section !== null && props.section === props.home;
  const { ownsDesktopTitleBar } = props;
  return (
    <div
      className={cn(
        "flex h-full min-w-0 flex-1 items-center gap-1",
        ownsDesktopTitleBar && "drag-region",
      )}
    >
      {props.section === "cad" && atHome ? (
        <>
          {/* In a narrow panel the title gives up width before the CAD chip beside it, but
                  no further than w-16: a flex item's automatic minimum is min(width, text), so the
                  span (not the h2) clips, and short titles keep their natural width. */}
          {props.projectTitle ? (
            <h2 className="flex w-16 max-w-[50%] shrink-[3] basis-[content] pl-2 text-sm font-medium">
              <span className="truncate">{props.projectTitle}</span>
            </h2>
          ) : null}
          <div
            ref={props.titleSlotRef}
            className={cn(
              "flex min-w-0 flex-auto items-center",
              props.projectTitle ? "pl-1.5" : "pl-1",
            )}
          />
        </>
      ) : props.section !== null ? (
        <>
          {props.home !== null && !atHome ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                // Shrinks (the kit's buttons do not) so its label truncates in a tight row,
                // such as the Onshape sidebar's header.
                className="min-w-0 shrink text-muted-foreground hover:text-foreground"
                aria-label={`Back to ${props.homeLabel}`}
                onClick={props.onBack}
              >
                <ArrowLeftIcon className="size-3.5" />
                <span className="truncate">{props.homeLabel}</span>
              </Button>
              <span aria-hidden className="text-muted-foreground/60 text-sm">
                /
              </span>
            </>
          ) : null}
          <h2 className={cn("shrink-0 px-1 text-sm font-medium", atHome && "pl-2")}>
            {SECTION_LABEL[props.section]}
          </h2>
        </>
      ) : null}
      {props.section === "browser" ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                aria-label="Close browser page"
                className="text-muted-foreground hover:text-foreground"
                size="icon-xs"
                variant="ghost"
                onClick={props.onCloseBrowser}
              />
            }
          >
            <X className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup>Close browser page</TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}
