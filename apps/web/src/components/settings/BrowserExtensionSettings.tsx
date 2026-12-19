/**
 * The "Browser extension" row on the Integrations settings page. In the desktop app it says
 * whether this computer is set up for the extension (the app registers the extension's native
 * messaging host at launch) and links to the extension's install page. In a browser tab it is a
 * note: only the desktop app can set the extension up.
 *
 * @module BrowserExtensionSettings
 */
import { ArrowSquareOutIcon } from "@cadsense/ui/icons";
import { Button } from "@cadsense/ui/button";
import { useEffect, useState } from "react";

import { openBrowserExtensionInstallPage } from "../../browserExtension";
import { platform } from "../../platform";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

/**
 * Whether the desktop app has registered the extension's host. Null until it answers, and for
 * good on a desktop shell too old to say.
 */
function useNativeHostRegistered(): boolean | null {
  const [registered, setRegistered] = useState<boolean | null>(null);
  useEffect(() => {
    let current = true;
    void platform.desktop?.browserExtension.getBrowserExtensionState?.().then(
      (state) => {
        if (current) setRegistered(state.nativeHostRegistered);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, []);
  return registered;
}

export function BrowserExtensionSettings() {
  const registered = useNativeHostRegistered();
  const setting = searchableSetting("browser-extension");

  return (
    <SettingsSection title="Onshape in your browser">
      {platform.kind === "browser" ? (
        <SettingsRow
          {...setting}
          description="The Cadsense desktop app sets up the browser extension. Open it on this computer first."
        />
      ) : (
        <SettingsRow
          {...setting}
          description="Open Cadsense beside your Onshape document, with your Onshape sign-in and no API key."
          status={
            registered === null
              ? undefined
              : registered
                ? "Set up on this computer."
                : "Not set up on this computer yet."
          }
          control={
            <Button variant="outline" onClick={openBrowserExtensionInstallPage}>
              <ArrowSquareOutIcon className="size-3.5" aria-hidden />
              Get the extension
            </Button>
          }
        />
      )}
    </SettingsSection>
  );
}
