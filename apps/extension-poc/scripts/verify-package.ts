/**
 * Loads a packaged extension (a zip from `scripts/package.ts`) in a real Chromium and checks that
 * it is the extension the release means to ship. A zip can be well-formed and still be refused by
 * the browser, so this is the check that counts before a release.
 *
 *   node scripts/verify-package.ts --zip release/cadsense-extension-1.2.3-sideload.zip --out evidence
 *
 * It unzips into a new folder, starts a headless Chromium with only that extension on a new
 * profile, and checks:
 *
 * - Chromium starts the service worker, so it accepted the manifest.
 * - The running manifest has the zip's version and name.
 * - A package with a `key` gets the ID the native host allows (`BROWSER_EXTENSION_ID`). One
 *   without (the store package) gets some valid ID. The store assigns the real one.
 * - The toolbar page loads its script and settles. No native host is registered here, so it must
 *   show the "isn't installed" card, not its loading mark.
 *
 * It writes `<out>/<zip name>.json` with the checks and what it saw, and `<zip name>.png` of the
 * toolbar page, and exits 1 if a check fails. It needs a full Chromium (see `chromium.ts`).
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { BROWSER_EXTENSION_ID } from "@cadsense/contracts";
import * as Schema from "effect/Schema";
import { strFromU8, unzipSync } from "fflate";
import { chromium } from "playwright-core";

import { findChromium } from "./chromium.ts";

const { values } = NodeUtil.parseArgs({
  options: { zip: { type: "string" }, out: { type: "string" } },
});
if (!values.zip || !values.out) throw new Error("Pass --zip <package.zip> and --out <folder>.");
const zipPath = NodePath.resolve(values.zip);
const out = NodePath.resolve(values.out);
NodeFS.mkdirSync(out, { recursive: true });
const name = NodePath.basename(zipPath, ".zip");

const PackedManifest = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String,
    version_name: Schema.String,
    key: Schema.optional(Schema.String),
  }),
);

// Unzipped the way "Load unpacked" and the store read it: every entry from the zip's root.
const unpacked = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-extension-verify-"));
const entries = unzipSync(NodeFS.readFileSync(zipPath));
for (const [path, bytes] of Object.entries(entries)) {
  const file = NodePath.join(unpacked, ...path.split("/"));
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, bytes);
}
const manifestEntry = entries["manifest.json"];
if (!manifestEntry) throw new Error(`${zipPath} has no manifest.json at its root.`);
const packed = Schema.decodeUnknownSync(PackedManifest)(strFromU8(manifestEntry));

const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-extension-profile-"));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: findChromium(),
  headless: true,
  viewport: { width: 1280, height: 800 },
  args: [`--disable-extensions-except=${unpacked}`, `--load-extension=${unpacked}`],
});
const checks: Record<string, boolean> = {};
const seen: Record<string, unknown> = { zip: zipPath, packed };
try {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 30_000 }).catch(() => undefined));
  checks["Chromium starts the extension's service worker"] = worker !== undefined;
  if (worker) {
    const id = new URL(worker.url()).host;
    const running = await worker.evaluate(() => {
      const { version, version_name: versionName } = chrome.runtime.getManifest();
      return { version, versionName };
    });
    seen.id = id;
    seen.running = running;
    checks["the running manifest has the package's version and name"] =
      running.version === packed.version && running.versionName === packed.version_name;
    checks[
      packed.key === undefined
        ? "a package without a key gets a valid extension ID"
        : "a package with the key gets the ID the native host allows"
    ] = packed.key === undefined ? /^[a-p]{32}$/.test(id) : id === BROWSER_EXTENSION_ID;

    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`chrome-extension://${id}/desktop.html`);
    const settled = await page.waitForSelector("body[data-backend]", { timeout: 30_000 }).then(
      () => true,
      () => false,
    );
    const toolbarPage = {
      settled,
      state: await page.getAttribute("body", "data-backend"),
      reason: await page.getAttribute("body", "data-backend-reason"),
      title: (await page.locator("#status .card h1").allInnerTexts()).join(""),
      pageErrors,
    };
    seen.toolbarPage = toolbarPage;
    checks["the toolbar page settles on the not-installed card, with no script errors"] =
      settled &&
      toolbarPage.state === "error" &&
      toolbarPage.reason === "not_installed" &&
      pageErrors.length === 0;
    await page.screenshot({ path: NodePath.join(out, `${name}.png`) });
  }
} finally {
  await context.close();
}

const passed = Object.values(checks).every(Boolean);
NodeFS.writeFileSync(
  NodePath.join(out, `${name}.json`),
  `${JSON.stringify({ passed, checks, ...seen }, null, 2)}\n`,
);
for (const [check, ok] of Object.entries(checks)) console.log(`${ok ? "pass" : "FAIL"} ${check}`);
console.log(`Evidence in ${out}`);
if (!passed) process.exitCode = 1;
