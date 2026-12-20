/**
 * The Chromium the extension's scripts run: the end-to-end runs, the demo recording and the
 * package check. It must be a full Chromium. Playwright's headless shell cannot load extensions.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { chromium } from "playwright-core";

import { type HostLaunch, installForUserDataDir } from "./install-host.ts";

/**
 * `CADSENSE_CHROMIUM_PATH` if set, else the newest full Chromium that Playwright has downloaded
 * (`node node_modules/playwright-core/cli.js install chromium`), whatever version this package
 * pins.
 */
export function findChromium(): string {
  if (process.env.CADSENSE_CHROMIUM_PATH) return process.env.CADSENSE_CHROMIUM_PATH;
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    NodePath.join(NodeOS.homedir(), ".cache", "ms-playwright");
  const newest = (NodeFS.existsSync(cache) ? NodeFS.readdirSync(cache) : [])
    .filter((name) => /^chromium-\d+$/.test(name))
    .toSorted((left, right) => Number(right.split("-")[1]) - Number(left.split("-")[1]))[0];
  if (!newest)
    throw new Error(`No Chromium in the Playwright cache (${cache}). Set CADSENSE_CHROMIUM_PATH.`);
  return NodePath.join(cache, newest, "chrome-linux64", "chrome");
}

/**
 * A headless Chromium with the built extension (`dist`), on a new profile in a temporary folder.
 * With `host`, the native host is registered for that profile and starts as `host` says: in
 * standalone mode on a data folder, or attached to a desktop's runtime file (see `HostLaunch`).
 * With null no host is registered, as in a browser on a machine without Cadsense desktop.
 *
 * The viewport is the largest any script gives a page, the Onshape tab's 1440x900. Playwright
 * sizes the one browser window to a new page's viewport, and to each `setViewportSize`. A page
 * larger than that window loses clicks once another tab has been in front: Chromium then sends a
 * click outside the window to the page's top frame, never to a frame inside it, such as the
 * sidebar's app. So no page in a run that switches tabs may be given a smaller viewport than one
 * it comes back to. A person's tab is never larger than its window, so this is the run's alone.
 */
export function launchWithExtension(host: HostLaunch | null) {
  const dist = NodePath.resolve(import.meta.dirname, "..", "dist");
  const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-desktop-profile-"));
  if (host !== null) installForUserDataDir(profile, host);
  return chromium.launchPersistentContext(profile, {
    executablePath: findChromium(),
    headless: true,
    viewport: { width: 1440, height: 900 },
    args: [
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
      "--enable-unsafe-swiftshader",
    ],
  });
}
