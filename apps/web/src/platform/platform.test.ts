// Tests at the Platform interface. Each adapter is built the way `selectPlatform` builds it, and
// the server's open-path RPC is the one injected dependency.
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type ConfirmDialogRequest,
  type ContextMenuItem,
  type DesktopBridge,
} from "@cadsense/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { OpenPathOnServer } from "./index";

const showContextMenuFallbackMock =
  vi.fn<
    <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
    ) => Promise<T | null>
  >();
const dismissContextMenuMock = vi.fn<() => void>();
const requestConfirmDialogMock =
  vi.fn<(request: ConfirmDialogRequest) => Promise<boolean> | undefined>();

vi.mock("../contextMenuFallback", () => ({
  showContextMenuFallback: showContextMenuFallbackMock,
  dismissContextMenu: dismissContextMenuMock,
}));

vi.mock("../confirmDialog", () => ({
  requestConfirmDialog: requestConfirmDialogMock,
}));

function createLocalStorageStub(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}

const openPathOnServer = vi.fn<OpenPathOnServer>();
const windowOpen = vi.fn<typeof window.open>();
const PRIMARY_ENVIRONMENT_ID = EnvironmentId.make(PRIMARY_LOCAL_ENVIRONMENT_ID);
const WSL_ENVIRONMENT_ID = EnvironmentId.make("wsl");

async function browserPlatform() {
  const { selectPlatform } = await import("./index");
  return selectPlatform(undefined, { openPathOnServer });
}

async function electronPlatform(bridge: Partial<DesktopBridge>) {
  const { selectPlatform } = await import("./index");
  return selectPlatform(bridge as DesktopBridge, { openPathOnServer });
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  if (globalThis.window === undefined) {
    vi.stubGlobal("window", globalThis);
  }
  vi.stubGlobal("open", windowOpen);
  vi.stubGlobal("localStorage", createLocalStorageStub());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browser platform", () => {
  it("is a browser with no desktop features and no native pickers", async () => {
    const platform = await browserPlatform();

    expect(platform.kind).toBe("browser");
    expect(platform.desktop).toBeNull();
    await expect(platform.dialogs.pickFolder({ initialPath: "/tmp" })).resolves.toBeNull();
    await expect(platform.dialogs.pickFile()).resolves.toBeNull();
  });

  it("opens an external link from a click in a new tab that cannot reach the app", async () => {
    const tab = { opener: globalThis } as unknown as Window;
    windowOpen.mockReturnValue(tab);
    const platform = await browserPlatform();

    await expect(
      platform.shell.openExternal("https://claude.ai/oauth/authorize"),
    ).resolves.toBeUndefined();

    expect(windowOpen).toHaveBeenCalledWith("https://claude.ai/oauth/authorize", "_blank");
    expect(tab.opener).toBeNull();
  });

  it("rejects when the popup blocker stops an external link", async () => {
    windowOpen.mockReturnValue(null);
    const platform = await browserPlatform();

    expect(platform.shell.openExternalNeedsUserGesture).toBe(true);
    await expect(platform.shell.openExternal("https://claude.ai/oauth/authorize")).rejects.toThrow(
      "blocked",
    );
  });

  it("confirms through the themed host", async () => {
    requestConfirmDialogMock.mockResolvedValue(true);
    const platform = await browserPlatform();
    const request = {
      title: "Delete this thread?",
      confirmLabel: "Delete thread",
      variant: "destructive",
    } as const;

    await expect(platform.dialogs.confirm(request)).resolves.toBe(true);
    expect(requestConfirmDialogMock).toHaveBeenCalledWith(request);
  });

  it("declines a confirmation when no themed host is mounted", async () => {
    requestConfirmDialogMock.mockReturnValue(undefined);
    const platform = await browserPlatform();

    await expect(
      platform.dialogs.confirm({ title: "Delete this thread?", confirmLabel: "Delete" }),
    ).resolves.toBe(false);
  });

  it.each([
    ["127.0.0.1", true],
    ["localhost", true],
    ["[::1]", true],
    ["100.83.64.92", false],
    ["cadsense.example", false],
  ])("opens paths only from a page served by this machine: %s", async (hostname, expected) => {
    vi.stubGlobal("location", { hostname });
    expect((await browserPlatform()).shell.canOpenPaths).toBe(expected);
  });

  it("opens a path through the environment's server", async () => {
    openPathOnServer.mockResolvedValue(true);
    const platform = await browserPlatform();
    const input = {
      environmentId: PRIMARY_ENVIRONMENT_ID,
      path: "/home/me/robot",
      reveal: true,
    };

    await expect(platform.shell.openPath(input)).resolves.toBe(true);
    expect(openPathOnServer).toHaveBeenCalledWith(input);
  });

  it("reports a path the server could not open", async () => {
    openPathOnServer.mockResolvedValue(false);
    const platform = await browserPlatform();

    await expect(
      platform.shell.openPath({ environmentId: PRIMARY_ENVIRONMENT_ID, path: "/gone" }),
    ).resolves.toBe(false);
  });

  it("shows and dismisses the DOM context menu", async () => {
    showContextMenuFallbackMock.mockResolvedValue("rename");
    const platform = await browserPlatform();
    const items = [{ id: "rename", label: "Rename" }] as const;

    await expect(platform.contextMenu.show(items, { x: 4, y: 5 })).resolves.toBe("rename");
    expect(showContextMenuFallbackMock).toHaveBeenCalledWith(items, { x: 4, y: 5 });

    await platform.contextMenu.close();
    expect(dismissContextMenuMock).toHaveBeenCalledOnce();
  });

  it("persists client settings in browser storage", async () => {
    const platform = await browserPlatform();

    await platform.persistence.setClientSettings(DEFAULT_CLIENT_SETTINGS);
    await expect(platform.persistence.getClientSettings()).resolves.toEqual(
      DEFAULT_CLIENT_SETTINGS,
    );
  });
});

describe("electron platform", () => {
  it("delegates pickers, menus and persistence to the desktop bridge", async () => {
    const showContextMenu = vi.fn().mockResolvedValue("delete");
    const pickFolder = vi.fn().mockResolvedValue("/tmp/project");
    const getClientSettings = vi.fn().mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
    const setClientSettings = vi.fn().mockResolvedValue(undefined);
    const platform = await electronPlatform({
      showContextMenu,
      pickFolder,
      getClientSettings,
      setClientSettings,
    });
    const items = [{ id: "delete", label: "Delete" }] as const;

    expect(platform.kind).toBe("desktop");
    await expect(platform.contextMenu.show(items)).resolves.toBe("delete");
    await platform.contextMenu.close();
    await expect(platform.dialogs.pickFolder({ initialPath: "/tmp" })).resolves.toBe(
      "/tmp/project",
    );
    await expect(platform.persistence.getClientSettings()).resolves.toEqual(
      DEFAULT_CLIENT_SETTINGS,
    );
    await platform.persistence.setClientSettings(DEFAULT_CLIENT_SETTINGS);

    expect(showContextMenu).toHaveBeenCalledWith(items, undefined);
    expect(dismissContextMenuMock).not.toHaveBeenCalled();
    expect(pickFolder).toHaveBeenCalledWith({ initialPath: "/tmp" });
    expect(getClientSettings).toHaveBeenCalledTimes(1);
    expect(setClientSettings).toHaveBeenCalledWith(DEFAULT_CLIENT_SETTINGS);
  });

  it("declines a confirmation when no themed host is mounted", async () => {
    requestConfirmDialogMock.mockReturnValue(undefined);
    const platform = await electronPlatform({});

    await expect(
      platform.dialogs.confirm({ title: "Restart to update", confirmLabel: "Restart now" }),
    ).resolves.toBe(false);
  });

  it("opens external links through the shell without a user gesture", async () => {
    const openExternal = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const platform = await electronPlatform({ openExternal });

    expect(platform.shell.openExternalNeedsUserGesture).toBe(false);
    await expect(platform.shell.openExternal("https://claude.ai")).resolves.toBeUndefined();
    await expect(platform.shell.openExternal("https://claude.ai")).rejects.toThrow(
      "Unable to open link.",
    );
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("offers path opening", async () => {
    expect((await electronPlatform({})).shell.canOpenPaths).toBe(true);
  });

  it("opens a primary path natively and skips the server", async () => {
    const openInFileManager = vi.fn().mockResolvedValue(true);
    const platform = await electronPlatform({ openInFileManager });

    await expect(
      platform.shell.openPath({ environmentId: PRIMARY_ENVIRONMENT_ID, path: "C:\\robot" }),
    ).resolves.toBe(true);

    expect(openInFileManager).toHaveBeenCalledWith({ cwd: "C:\\robot", reveal: false });
    expect(openPathOnServer).not.toHaveBeenCalled();
  });

  it("falls back to the server when the native open fails or the shell is older", async () => {
    openPathOnServer.mockResolvedValue(true);
    const input = { environmentId: PRIMARY_ENVIRONMENT_ID, path: "/mnt/robot", reveal: true };

    const failing = await electronPlatform({
      openInFileManager: vi.fn().mockResolvedValue(false),
    });
    await expect(failing.shell.openPath(input)).resolves.toBe(true);

    const older = await electronPlatform({});
    await expect(older.shell.openPath(input)).resolves.toBe(true);

    expect(openPathOnServer).toHaveBeenCalledTimes(2);
    expect(openPathOnServer).toHaveBeenCalledWith(input);
  });

  it("sends another environment's path straight to its server", async () => {
    openPathOnServer.mockResolvedValue(true);
    const openInFileManager = vi.fn().mockResolvedValue(true);
    const platform = await electronPlatform({ openInFileManager });

    await platform.shell.openPath({ environmentId: WSL_ENVIRONMENT_ID, path: "/home/me/robot" });

    expect(openInFileManager).not.toHaveBeenCalled();
    expect(openPathOnServer).toHaveBeenCalledOnce();
  });

  it("groups desktop-only features and reports a missing preview browser as null", async () => {
    const getUpdateState = vi.fn();
    const platform = await electronPlatform({ getUpdateState });

    expect(platform.desktop?.updates.getUpdateState).toBe(getUpdateState);
    expect(platform.desktop?.preview).toBeNull();
  });
});
