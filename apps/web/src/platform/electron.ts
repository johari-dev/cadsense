import { PRIMARY_LOCAL_ENVIRONMENT_ID, type DesktopBridge } from "@cadsense/contracts";

import { requestConfirmDialog } from "../confirmDialog";
import type { OpenPathOnServer, Platform } from "./index";

/** The Electron shell: native pickers, menus and links through the preload bridge. */
export function createElectronPlatform(
  bridge: DesktopBridge,
  dependencies: { readonly openPathOnServer: OpenPathOnServer },
): Platform {
  return {
    kind: "desktop",
    dialogs: {
      pickFolder: (options) => bridge.pickFolder(options),
      pickFile: (options) => bridge.pickFile(options),
      confirm: async (request) => requestConfirmDialog(request) ?? false,
    },
    shell: {
      openExternal: async (url) => {
        if (!(await bridge.openExternal(url))) {
          throw new Error("Unable to open link.");
        }
      },
      openExternalNeedsUserGesture: false,
      canOpenPaths: true,
      // The desktop's own shell goes first. The environment's server is the fallback for paths
      // only it can reach, such as a WSL backend's.
      openPath: async (input) => {
        const nativeOpen = bridge.openInFileManager;
        if (input.environmentId === PRIMARY_LOCAL_ENVIRONMENT_ID && nativeOpen) {
          const opened = await nativeOpen({ cwd: input.path, reveal: input.reveal ?? false });
          if (opened) return true;
        }
        return dependencies.openPathOnServer(input);
      },
    },
    contextMenu: {
      show: (items, position) => bridge.showContextMenu(items, position),
      // A native menu blocks keyboard input and closes on outside interaction, so there is
      // nothing to dismiss.
      close: async () => {},
    },
    persistence: {
      getClientSettings: () => bridge.getClientSettings(),
      setClientSettings: (settings) => bridge.setClientSettings(settings),
    },
    desktop: {
      app: bridge,
      updates: bridge,
      wsl: bridge,
      browserExtension: bridge,
      window: bridge,
      preview: bridge.preview ?? null,
    },
  };
}
