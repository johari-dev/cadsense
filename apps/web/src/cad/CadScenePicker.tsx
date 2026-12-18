import type { ReactNode } from "react";
import { ArrowSquareOutIcon, CaretDownIcon as ChevronDown } from "~/lib/icons";
import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { readLocalApi } from "../localApi";
import { toastManager } from "../components/ui/toast";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";

export function CadScenePicker({
  scenes,
  selectedId,
  disabled,
  onSelect,
  documentUrl,
  openFile,
  trailing,
}: {
  scenes: ReadonlyArray<{ id: string; label: string }>;
  selectedId: string | null;
  disabled: boolean;
  onSelect: (id: string) => void;
  documentUrl?: string | undefined;
  /** A local CAD file's counterpart to the Onshape link: opens the shown file in its own app. */
  openFile?: { action: string; onOpen: () => void } | undefined;
  /** Controls that follow the name and scene select in the same row, such as Sync. */
  trailing?: ReactNode;
}) {
  const onlyScene = scenes.length === 1 ? scenes[0] : undefined;
  const selected = scenes.find((scene) => scene.id === selectedId);
  const label = onlyScene?.label ?? selected?.label ?? "CAD";
  // The document reads as a link: the source's logo (Onshape) leads its name, and an external-link
  // icon follows it, inside a chip that lights up on hover.
  const linkContent = (
    <>
      {documentUrl ? (
        <img src="/onshape.svg" alt="Onshape" className="size-3.5 shrink-0 object-contain" />
      ) : null}
      <span className="truncate">{label}</span>
      <ArrowSquareOutIcon aria-hidden className="size-3 shrink-0 opacity-70" />
    </>
  );
  const linkClassName =
    "inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";
  const heading = documentUrl ? (
    <a
      href={documentUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={linkClassName}
      onClick={(event) => {
        const api = readLocalApi();
        if (!api) return;
        event.preventDefault();
        void api.shell.openExternal(documentUrl).catch(() => {
          toastManager.add({
            type: "error",
            title: "Could not open Onshape",
            description: "Try opening the link in your browser.",
          });
        });
      }}
    >
      {linkContent}
    </a>
  ) : openFile ? (
    <button type="button" className={cn(linkClassName, "text-left")} onClick={openFile.onOpen}>
      {linkContent}
    </button>
  ) : (
    <h2 className="min-w-0 truncate py-2 text-xs font-normal text-muted-foreground">{label}</h2>
  );
  const action = documentUrl ? "Open in Onshape" : openFile?.action;
  // Sits 4px after the item before it, closer than the row's gap, so it reads as part of the name.
  const trailingSlot = trailing ? (
    <div className="-ml-2 flex shrink-0 items-center">{trailing}</div>
  ) : null;
  if (scenes.length === 0 || onlyScene) {
    return (
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Tooltip>
          <TooltipTrigger render={heading} />
          <TooltipPopup>{action ? `${label} · ${action}` : label}</TooltipPopup>
        </Tooltip>
        {onlyScene && selectedId !== onlyScene.id && (
          <Button
            size="xs"
            variant="outline"
            disabled={disabled}
            onClick={() => onSelect(onlyScene.id)}
          >
            View CAD
          </Button>
        )}
        {trailingSlot}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      {action && (
        <Tooltip>
          <TooltipTrigger render={heading} />
          <TooltipPopup>
            {label} · {action}
          </TooltipPopup>
        </Tooltip>
      )}
      <Select
        value={selected?.id ?? null}
        disabled={disabled}
        onValueChange={(value) => {
          if (value && value !== selectedId) onSelect(value);
        }}
      >
        <SelectTrigger
          aria-label="CAD scene"
          // Beside the link, a chevron-only button. min-w-0 drops the trigger's default 9rem
          // minimum width, which would hold it open and squeeze the names before it.
          className={
            action
              ? "w-9 min-w-0 shrink-0 justify-center px-2"
              : "w-full min-w-0 gap-3 px-3 py-2 text-sm"
          }
          icon={<ChevronDown className="size-4 shrink-0 opacity-60" />}
        >
          <SelectValue className={action ? "sr-only" : undefined}>
            {selected?.label ?? "Select CAD"}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {scenes.map((scene) => (
            <SelectItem key={scene.id} value={scene.id}>
              {scene.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {trailingSlot}
    </div>
  );
}
