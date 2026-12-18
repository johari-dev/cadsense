/**
 * Finds the Chromium the extension's scripts run: the end-to-end run, the demo recording and the
 * package check. It must be a full Chromium. Playwright's headless shell cannot load extensions.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
