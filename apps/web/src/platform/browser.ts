import { readBrowserClientSettings, writeBrowserClientSettings } from "../clientPersistenceStorage";
import { requestConfirmDialog } from "../confirmDialog";
import { dismissContextMenu, showContextMenuFallback } from "../contextMenuFallback";
import type { OpenPathOnServer, Platform } from "./index";

/**
 * A plain browser tab, including the one the Chrome extension frames. It has no native pickers and
 * no local shell, so menus render in the DOM and paths open through the environment's server.
 */
export function createBrowserPlatform(dependencies: {
  readonly openPathOnServer: OpenPathOnServer;
}): Platform {
  return {
    kind: "browser",
    dialogs: {
      pickFolder: async () => null,
      pickFile: async () => null,
      confirm: async (request) => requestConfirmDialog(request) ?? false,
    },
    shell: {
      // No "noopener" in the features string: with it `window.open` returns null even on success,
      // which hides a popup blocker. Clearing `opener` on the handle gives the same isolation.
      openExternal: async (url) => {
        const opened = window.open(url, "_blank");
        if (!opened) {
          throw new Error("The browser blocked the new tab.");
        }
        opened.opener = null;
      },
      openExternalNeedsUserGesture: true,
      canOpenPaths: false,
      // Kept for callers that do not check `canOpenPaths` yet. It works only when the server has a
      // desktop, and then the window appears on the server's machine.
      openPath: (input) => dependencies.openPathOnServer(input),
    },
    contextMenu: {
      show: (items, position) => showContextMenuFallback(items, position),
      close: async () => dismissContextMenu(),
    },
    persistence: {
      getClientSettings: async () => readBrowserClientSettings(),
      setClientSettings: async (settings) => writeBrowserClientSettings(settings),
    },
    desktop: null,
  };
}
