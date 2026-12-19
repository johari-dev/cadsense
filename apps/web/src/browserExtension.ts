/**
 * The Cadsense browser extension, as the web app offers it: one install link, used by settings
 * and by onboarding's Onshape step.
 */
import { platform } from "./platform";

// TODO(extension): replace with the Chrome Web Store listing. It does not exist yet, so this
// placeholder is a page that is not there.
export const BROWSER_EXTENSION_INSTALL_URL = "https://cadsense.app/extension";

/**
 * Whether the app offers the extension to users. False until the listing above is real, so no
 * one gets a link to a missing page; settings and onboarding hide their extension entries.
 */
// EXPERIMENTAL BUILD ONLY: shown, so settings show the extension's status.
export const BROWSER_EXTENSION_OFFERED = true;

/** Opens the extension's install page outside the app. Call it from a click handler. */
export function openBrowserExtensionInstallPage(): void {
  // The toast module touches `window` when it loads, and settings code imports this file in
  // tests without one, so it loads only when needed.
  void platform.shell.openExternal(BROWSER_EXTENSION_INSTALL_URL).catch(() =>
    import("./components/ui/toast").then(({ toastManager }) =>
      toastManager.add({
        type: "error",
        title: "Could not open the extension's page",
        description: BROWSER_EXTENSION_INSTALL_URL,
      }),
    ),
  );
}
