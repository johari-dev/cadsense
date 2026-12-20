import type {
  ClientSettings,
  ConfirmDialogRequest,
  ContextMenuItem,
  DesktopBridge,
  DesktopPreviewBridge,
  EnvironmentId,
  PickFileOptions,
  PickFolderOptions,
} from "@cadsense/contracts";

import { createBrowserPlatform } from "./browser";
import { createElectronPlatform } from "./electron";

export interface OpenPathInput {
  readonly environmentId: EnvironmentId;
  readonly path: string;
  /** Select the path in its parent folder instead of opening it. */
  readonly reveal?: boolean;
}

/**
 * Asks an environment's server to open a path on the machine it runs on. Resolves false when the
 * server could not. Both adapters take it as a dependency, so tests pass a fake.
 */
export type OpenPathOnServer = (input: OpenPathInput) => Promise<boolean>;

/**
 * What the host around the web app can do: the Electron shell, or a plain browser tab (which the
 * Chrome extension also frames). `platform` below is the one instance. Callers use it without
 * asking which host they run in.
 *
 * Backend operations are not here. Those go through an environment's RPC client.
 */
export interface Platform {
  readonly kind: "desktop" | "browser";
  readonly dialogs: {
    /** Resolves null when cancelled, or when this host has no native picker. */
    readonly pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
    /** Resolves null when cancelled, or when this host has no native picker. */
    readonly pickFile: (options?: PickFileOptions) => Promise<string | null>;
    /** Resolves false when declined, or when no confirmation UI is mounted. */
    readonly confirm: (request: ConfirmDialogRequest) => Promise<boolean>;
  };
  readonly shell: {
    /** Opens a URL outside the app. Rejects when the host could not open it. */
    readonly openExternal: (url: string) => Promise<void>;
    /**
     * True when `openExternal` only works inside a click or key handler. A browser's popup blocker
     * rejects other calls, so show a button and a copyable link instead of opening from an effect.
     */
    readonly openExternalNeedsUserGesture: boolean;
    /**
     * True when this host has a file manager that `openPath` can show to the user. Hide actions
     * that open a path when it is false. A browser tab has none: its server may be headless or on
     * another machine, and the tab cannot tell.
     */
    readonly canOpenPaths: boolean;
    /**
     * Opens a folder in the file manager or a file in its default app, on the machine that owns the
     * environment. Resolves false when nothing could open it.
     */
    readonly openPath: (input: OpenPathInput) => Promise<boolean>;
  };
  readonly contextMenu: {
    /** Resolves the picked item's id, or null when dismissed. */
    readonly show: <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
    ) => Promise<T | null>;
    /** Dismisses an open menu when the state behind it goes away. */
    readonly close: () => Promise<void>;
  };
  readonly persistence: {
    readonly getClientSettings: () => Promise<ClientSettings | null>;
    readonly setClientSettings: (settings: ClientSettings) => Promise<void>;
  };
  /** Features only the desktop shell has. Null in a browser. */
  readonly desktop: DesktopPlatform | null;
}

/**
 * Desktop-only features, grouped by concern. Each group is a view of the preload bridge with its
 * method names unchanged. Methods marked optional on `DesktopBridge` are missing on older shells.
 */
export interface DesktopPlatform {
  readonly app: Pick<DesktopBridge, "getAppBranding" | "getSystemLocale">;
  readonly updates: Pick<
    DesktopBridge,
    | "getUpdateState"
    | "setUpdateChannel"
    | "checkForUpdate"
    | "downloadUpdate"
    | "installUpdate"
    | "onUpdateState"
  >;
  readonly wsl: Pick<
    DesktopBridge,
    "getWslState" | "setWslBackendEnabled" | "setWslDistro" | "setWslOnly"
  >;
  /** The browser extension's link to this app. The method is missing on older shells. */
  readonly browserExtension: Pick<DesktopBridge, "getBrowserExtensionState">;
  readonly window: Pick<
    DesktopBridge,
    "getWindowFullscreenState" | "onWindowFullscreenStateChange" | "onMenuAction" | "onQuitShortcut"
  >;
  /** Null on a desktop shell built without the preview browser. */
  readonly preview: DesktopPreviewBridge | null;
}

// Loaded on first use: the RPC state modules import code that reads `platform` while it loads.
const openPathOnServer: OpenPathOnServer = async (input) => {
  const [{ runAtomCommand }, { appAtomRegistry }, { shellEnvironment }] = await Promise.all([
    import("@cadsense/client-runtime/state/runtime"),
    import("../rpc/atomRegistry"),
    import("../state/shell"),
  ]);
  const result = await runAtomCommand(
    appAtomRegistry,
    shellEnvironment.openInFileManager,
    {
      environmentId: input.environmentId,
      input: { cwd: input.path, reveal: input.reveal ?? false },
    },
    { reportFailure: false },
  );
  return result._tag !== "Failure";
};

/**
 * Picks the adapter for a host. The preload script sets `window.desktopBridge` before any renderer
 * code runs, so its presence is the whole decision.
 */
export function selectPlatform(
  bridge: DesktopBridge | undefined,
  dependencies: { readonly openPathOnServer: OpenPathOnServer },
): Platform {
  return bridge
    ? createElectronPlatform(bridge, dependencies)
    : createBrowserPlatform(dependencies);
}

/** The host this renderer runs in, picked once at load. */
export const platform: Platform = selectPlatform(
  typeof window === "undefined" ? undefined : window.desktopBridge,
  { openPathOnServer },
);
