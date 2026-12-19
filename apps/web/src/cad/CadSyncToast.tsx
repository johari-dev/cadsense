/**
 * A running Onshape sync's toast. When it finishes, the toast says how it ran in one sentence
 * (`CadSyncToast.logic.ts`).
 */
import { CAD_SYNC_STEPS, type CadOperationProgress } from "@cadsense/contracts";
import { useEffect, useState, type ReactNode } from "react";

import { ONSHAPE_PUBLIC_STACK_ORIGIN } from "@cadsense/contracts/onshapeUrls";
import { badgeVariants } from "@cadsense/ui/badge";
import { cn } from "@cadsense/ui/cn";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@cadsense/ui/tooltip";

import { BROWSER_EXTENSION_OFFERED } from "../browserExtension";
import { isSidebarEmbed } from "../embed/embedMode";

const count = new Intl.NumberFormat();
const calls = (value: number) => `${count.format(value)} API ${value === 1 ? "call" : "calls"}`;

/**
 * What the sync is doing, for the toast. Only the export shows elapsed time: Onshape runs it with
 * no progress to report, and it is the step that can take minutes.
 */
export function cadSyncStepText(progress: CadOperationProgress, elapsedSeconds: number): string {
  const { done, total } = progress;
  switch (progress.step) {
    case "checking":
      return "Checking Onshape for changes.";
    case "reading":
      return "Reading the model's parts and structure.";
    case "exporting":
      return elapsedSeconds < 5
        ? "Onshape is exporting the model."
        : `Onshape is exporting the model. ${elapsedSeconds}s so far.`;
    case "downloading":
      if (total !== undefined)
        return `Downloading part ${Math.min((done ?? 0) + 1, total)} of ${total}.`;
      return done
        ? `Downloading the export. ${(done / 1024 ** 2).toFixed(1)} MB so far.`
        : "Downloading the export.";
    case "building":
      return total === undefined
        ? "Building part geometry."
        : `Building part geometry, ${count.format(done ?? 0)} of ${count.format(total)}.`;
    case "saving":
      return "Saving the model.";
  }
}

/**
 * What the API badge says on hover: how to sync this document without spending the key. Only the
 * browser route avoids it, and that route reads `cad.onshape.com` only, through the extension.
 * Where the app does not offer the extension yet, or the document is on another host, it says
 * only that the calls count.
 */
export function cadSyncApiBadgeHint(input: {
  readonly host: string | undefined;
  readonly extensionOffered: boolean;
  readonly inSidebar: boolean;
}): string {
  if (input.host !== ONSHAPE_PUBLIC_STACK_ORIGIN || !input.extensionOffered)
    return "This sync's calls count against your API key's yearly allowance.";
  return input.inSidebar
    ? "Open this document in Onshape in this browser to sync through your Onshape session instead of the API."
    : "Install the Cadsense browser extension and open this document in your browser to sync through your Onshape session instead of the API.";
}

/**
 * Marks a sync whose calls count against an Onshape API key, with how to avoid that on hover. A
 * browser sync gets none: Onshape does not count its calls. `host` is the project's Onshape host.
 */
export function CadSyncApiBadge({ host }: { readonly host: string | undefined }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-api-badge="true"
            className={badgeVariants({
              variant: "metered",
              size: "sm",
              className: "shrink-0 cursor-default",
            })}
          />
        }
      >
        API
      </TooltipTrigger>
      <TooltipPopup className="max-w-64">
        {cadSyncApiBadgeHint({
          host,
          extensionOffered: BROWSER_EXTENSION_OFFERED,
          inSidebar: isSidebarEmbed,
        })}
      </TooltipPopup>
    </Tooltip>
  );
}

function ToastFooter({ start, end }: { start: ReactNode; end: ReactNode }) {
  return (
    <span className="mt-1.5 flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground tabular-nums">
      <span>{start}</span>
      <span>{end}</span>
    </span>
  );
}

/** Seconds since `since`, updated each second while `ticking`. */
function useElapsedSeconds(since: string, ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!ticking) return;
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [since, ticking]);
  return Math.max(0, Math.floor((now - Date.parse(since)) / 1_000));
}

/**
 * The running sync's toast description: the step and one bar per step. A sync that chose an API
 * key also gets the "API" badge and, with `showApiCalls`, the calls it used so far. A browser sync,
 * or one that has not chosen yet, shows neither.
 */
export function CadSyncProgressDescription({
  progress,
  showApiCalls,
  onshapeHost,
}: {
  progress: CadOperationProgress;
  showApiCalls: boolean;
  /** The project's Onshape host, for the API badge's hover text. */
  onshapeHost?: string | undefined;
}) {
  const elapsed = useElapsedSeconds(progress.stepStartedAt, progress.step === "exporting");
  const index = CAD_SYNC_STEPS.indexOf(progress.step);
  return (
    <span className="block">
      <span className="block">{cadSyncStepText(progress, elapsed)}</span>
      <span className="mt-2 flex gap-[3px]" aria-hidden>
        {CAD_SYNC_STEPS.map((step, position) => (
          <span
            key={step}
            className={cn(
              "h-[3px] flex-1 rounded-full",
              position < index
                ? "bg-muted-foreground/70"
                : position === index
                  ? "bg-foreground"
                  : "bg-muted",
            )}
          />
        ))}
      </span>
      <ToastFooter
        start={`Step ${index + 1} of ${CAD_SYNC_STEPS.length}`}
        end={
          progress.route === "api-key" ? (
            <span className="flex items-center gap-1.5">
              <CadSyncApiBadge host={onshapeHost} />
              {showApiCalls ? calls(progress.apiCalls) : null}
            </span>
          ) : null
        }
      />
    </span>
  );
}
