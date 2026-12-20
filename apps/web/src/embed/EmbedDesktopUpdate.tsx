/**
 * The sidebar's one-line row under its tabs when the desktop is older than the extension and some
 * features are off: "Update Cadsense desktop for every feature.", with "Get update" (the desktop's
 * download page) and a dismiss. The dismissal lasts for that desktop version
 * (`desktopUpdate.logic.ts`). The row is styled as the "Switch to" notice beside it.
 *
 * Only the sidebar's lazily loaded shell imports this, so none of it is in the app's startup code.
 */
import { CADSENSE_DESKTOP_DOWNLOAD_URL } from "@cadsense/contracts/desktopUpdate";
import { Button } from "@cadsense/ui/button";
import { XIcon } from "@cadsense/ui/icons";
import { useState } from "react";

import { desktopUpdateShown, dismissDesktopUpdate, windowStorage } from "./desktopUpdate.logic";

/**
 * Read once, when the sidebar's code loads, as `onshapeTabStore.ts` reads the tab: the frame's
 * first address still has the extension's query then, and its session keeps it for a reload.
 */
const desktopUpdateAtLoad =
  typeof window === "undefined"
    ? null
    : desktopUpdateShown({
        search: window.location.search,
        session: windowStorage("sessionStorage"),
        local: windowStorage("localStorage"),
      });

export function EmbedDesktopUpdate() {
  const [version, setVersion] = useState(desktopUpdateAtLoad);
  if (version === null) return null;
  return (
    <div
      role="status"
      data-embed-desktop-update
      className="flex shrink-0 items-center gap-2 border-b border-border py-1.5 pr-2 pl-3 text-[12.5px] text-muted-foreground"
    >
      <p className="min-w-0 flex-1">Update Cadsense desktop for every feature.</p>
      <Button
        size="xs"
        variant="outline"
        render={
          <a href={CADSENSE_DESKTOP_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer" />
        }
      >
        Get update
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label="Dismiss"
        onClick={() => {
          dismissDesktopUpdate(windowStorage("localStorage"), version);
          setVersion(null);
        }}
      >
        <XIcon className="size-3.5" />
      </Button>
    </div>
  );
}
