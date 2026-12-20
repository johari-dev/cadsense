// Renders the button against the real `platform`, picked the way the app picks it: a renderer with
// a desktop bridge is the desktop shell, and one without is a browser tab.
import { EnvironmentId, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@cadsense/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

async function renderButton() {
  const { OpenInExplorerButton } = await import("./OpenInExplorerButton");
  return renderToStaticMarkup(
    <OpenInExplorerButton
      environmentId={EnvironmentId.make(PRIMARY_LOCAL_ENVIRONMENT_ID)}
      path="/home/me/robot"
    />,
  );
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenInExplorerButton", () => {
  it("renders nothing in a browser tab, which has no file manager to open", async () => {
    vi.stubGlobal("window", {});

    expect(await renderButton()).toBe("");
  });

  it("renders the Open button in the desktop shell", async () => {
    vi.stubGlobal("window", { desktopBridge: {} });

    expect(await renderButton()).toContain('aria-label="Open in Explorer"');
  });
});
