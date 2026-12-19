import type { EnvironmentId } from "@cadsense/contracts";
import { FolderOpenIcon } from "@cadsense/ui/icons";
import { memo, useCallback } from "react";

import { platform } from "../../platform";
import { Button } from "@cadsense/ui/button";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@cadsense/ui/tooltip";

/**
 * Opens a path from an environment in the file manager, or reveals it with `reveal`. Renders
 * nothing on a host that cannot open paths, such as a browser tab.
 */
export const OpenInExplorerButton = memo(function OpenInExplorerButton({
  environmentId,
  path,
  reveal = false,
}: {
  environmentId: EnvironmentId;
  path: string | null;
  reveal?: boolean;
}) {
  const onOpen = useCallback(async () => {
    if (!path) return;
    if (!(await platform.shell.openPath({ environmentId, path, reveal }))) {
      toastManager.add({
        type: "error",
        title: "Unable to open Explorer",
        description: "Check that this workspace is available on this computer.",
      });
    }
  }, [environmentId, path, reveal]);

  if (!platform.shell.canOpenPaths) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-label="Open in Explorer"
            disabled={!path}
            onClick={() => void onOpen()}
            size="xs"
            variant="outline"
            className="w-7 px-0 sm:w-6 @3xl/header-actions:w-auto! @3xl/header-actions:px-[calc(--spacing(2)-1px)]"
            data-toolbar-control=""
          />
        }
      >
        <FolderOpenIcon className="size-3.5" />
        <span className="sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5">
          Open
        </span>
      </TooltipTrigger>
      <TooltipPopup>Open in Explorer</TooltipPopup>
    </Tooltip>
  );
});
