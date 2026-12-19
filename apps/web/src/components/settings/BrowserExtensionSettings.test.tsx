/**
 * How the "Browser extension" settings row can fail, written before the code:
 *
 * 1. It says the extension is set up on this computer when the host is not registered, or the
 *    reverse.
 * 2. It says "not set up" before the desktop app has answered.
 * 3. An older desktop shell without the bridge method, or a bridge call that rejects, breaks the
 *    settings page.
 * 4. The browser build shows the desktop's status or an install button, or asks a bridge that is
 *    not there.
 * 5. The install button opens the wrong page, or nothing.
 */
import type { DesktopBrowserExtensionState } from "@cadsense/contracts";
import { isValidElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { BROWSER_EXTENSION_INSTALL_URL } from "../../browserExtension";
import type { Platform } from "../../platform";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";

const state = vi.hoisted(() => ({
  platform: null as unknown,
  openExternal: vi.fn(),
}));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return {
    ...actual,
    useEffect: reactHookHarness.useEffect,
    useState: reactHookHarness.useState,
  };
});
vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});
vi.mock("../../platform", () => ({
  get platform() {
    return state.platform;
  },
}));
import { BrowserExtensionSettings } from "./BrowserExtensionSettings";

interface Props {
  children?: ReactNode;
  onClick?: () => void;
  title?: ReactNode;
  description?: ReactNode;
  status?: ReactNode;
  control?: ReactNode;
}
/** Every element in the tree, including the ones passed as a row's control. */
const elements = (tree: ReactNode): Props[] => {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!isValidElement<Props>(tree)) return [];
  return [tree.props, ...elements(tree.props.children), ...elements(tree.props.control)];
};
const render = () => {
  hooks.beginRender();
  return elements(BrowserExtensionSettings());
};
const row = () => {
  const found = render().find((props) => props.title === "Browser extension");
  if (!found) throw new Error("Expected the Browser extension row.");
  return found;
};

/** The parts of the platform the row uses. */
const usePlatform = (
  kind: Platform["kind"],
  getBrowserExtensionState?: () => Promise<DesktopBrowserExtensionState>,
) => {
  state.platform = {
    kind,
    shell: { openExternal: state.openExternal },
    desktop:
      kind === "desktop"
        ? { browserExtension: getBrowserExtensionState ? { getBrowserExtensionState } : {} }
        : null,
  };
};

beforeEach(() => {
  hooks.reset();
  state.openExternal.mockReset();
  state.openExternal.mockResolvedValue(undefined);
});

it("says the extension is set up once the desktop app reports the host registered", async () => {
  usePlatform("desktop", async () => ({ nativeHostRegistered: true }));

  // Nothing is claimed until the answer arrives.
  expect(row().status).toBeUndefined();
  await vi.waitFor(() => expect(row().status).toBe("Set up on this computer."));
});

it("says the extension is not set up when the host is not registered", async () => {
  usePlatform("desktop", async () => ({ nativeHostRegistered: false }));

  await vi.waitFor(() => expect(row().status).toBe("Not set up on this computer yet."));
});

it("shows no status on an older desktop shell, or when the desktop app does not answer", async () => {
  usePlatform("desktop");
  expect(row().status).toBeUndefined();

  hooks.reset();
  const getState = vi.fn(async () => Promise.reject(new Error("no handler")));
  usePlatform("desktop", getState);
  row();
  await vi.waitFor(() => expect(getState).toHaveBeenCalledOnce());
  expect(row().status).toBeUndefined();
});

it("opens the install page from the desktop row", () => {
  usePlatform("desktop", async () => ({ nativeHostRegistered: true }));

  const install = render().find(
    (props) => Array.isArray(props.children) && props.children.includes("Get the extension"),
  );
  install?.onClick?.();

  expect(state.openExternal).toHaveBeenCalledExactlyOnceWith(BROWSER_EXTENSION_INSTALL_URL);
});

it("shows only a note in the browser build", () => {
  usePlatform("browser");

  const found = row();

  expect(found.description).toBe(
    "The Cadsense desktop app sets up the browser extension. Open it on this computer first.",
  );
  expect(found.status).toBeUndefined();
  expect(found.control).toBeUndefined();
});
