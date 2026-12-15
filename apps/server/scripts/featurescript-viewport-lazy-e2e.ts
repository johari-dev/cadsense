// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check that the FeatureScript 3D viewport loads only when a `.fs` preview opens, and
 * that the app survives when it does not load. Starts the dev server and web app on a fresh data
 * directory and adds a local CAD project whose folder holds `part.fs`. Then, in headless Chromium:
 *
 *   1. with no `.fs` file open, the viewport module is never requested
 *   2. `part.fs` opens in the right panel (through the panel state the app keeps in localStorage,
 *      as a reload with the file left open does): the module is requested and the preview draws
 *      its canvas
 *   3. with the viewport module blocked from page load: the app starts, the panel shows
 *      "The 3D preview didn't load." with "Reload", and the composer takes text
 *   4. once unblocked, "Reload" brings the app back with the canvas drawn and the draft kept
 *
 * The dev server serves modules one by one, so the block is on the module's URL. No step clicks a
 * file chip in chat. Evidence goes under --out:
 *
 *   NN-*.png       a screenshot after each step
 *   dev.log        dev runner, server, and web output
 *   summary.json   each check with pass/fail and the values it compared
 *
 *   node apps/server/scripts/featurescript-viewport-lazy-e2e.ts --out .cadsense/e2e/featurescript-viewport-lazy-$(date +%s)
 *
 * Both CLIs get empty config folders under --out, so no account on this machine is read. No step
 * sends a message. Chromium comes from CADSENSE_CHROMIUM_PATH or Playwright's browser cache and
 * renders with SwiftShader.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { ConsoleMessage, Page } from "playwright-core";
import { isolatedCliEnv, parseE2eArgs, poll, repo, runE2e } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const stepName = "exports/dm1-id-214.stp";
const fsName = "part.fs";
const folder = NodePath.join(out, "bracket-rig");
NodeFS.mkdirSync(NodePath.join(folder, "exports"), { recursive: true });
NodeFS.copyFileSync(
  NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
  NodePath.join(folder, stepName),
);
NodeFS.copyFileSync(
  NodePath.join(repo, "packages/featurescript/corpus/filleted-block/feature.fs"),
  NodePath.join(folder, fsName),
);

const VIEWPORT_MODULE = "/src/featurescript/FeatureScriptViewport.tsx";
const isViewportModule = (url: URL) => url.pathname.endsWith(VIEWPORT_MODULE);
/** Console errors a blocked viewport module is expected to cause: the failed request and React's report of the caught error. */
const EXPECTED_WHEN_BLOCKED =
  /FeatureScriptViewport\.tsx|ChunkLoadError|ChunkLoadBoundary|dynamically imported module|Part of the app failed to load/;
const RIGHT_PANEL_STORAGE_KEY = "cadsense:right-panel-state:v5";

// The server's tsconfig has no DOM types, so the page code below names the little it touches.
interface BrowserGlobal {
  readonly localStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  };
}
/** The part of the app's persisted right-panel store this script edits. */
interface PersistedRightPanel {
  state: { byThreadKey: Record<string, Record<string, unknown>> };
}

await runE2e(out, async (run) => {
  const { url } = await run.startDevApp({
    home: NodePath.join(out, "home"),
    env: isolatedCliEnv(out),
  });
  const page = await (
    await run.launchChromium()
  ).newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  let blocked = false;
  let everBlocked = false;
  let requests = 0;
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message: ConsoleMessage) => {
    if (message.type() !== "error") return;
    const text = `${message.text()} (${message.location().url})`;
    // Once a load has been blocked, React may report that failure again on a later render.
    if (everBlocked && EXPECTED_WHEN_BLOCKED.test(text)) return;
    consoleErrors.push(text.slice(0, 400));
  });
  await page.route(isViewportModule, (route) => {
    requests++;
    return blocked ? route.abort() : route.continue();
  });
  const step = run.screenshotSteps(page);

  const composer = page
    .locator('[data-chat-composer-form="true"] [contenteditable="true"]')
    .first();
  const canvas = page.locator('canvas[aria-label="FeatureScript preview model"]');
  const notice = page.getByRole("alert").filter({ hasText: "The 3D preview didn't load." });
  const reload = notice.getByRole("button", { name: "Reload" });
  const appErrorView = page.getByText("Something went wrong.");
  const previewToggle = page.getByRole("button", { name: "Show code" });
  const shown = (locator: ReturnType<Page["locator"]>, timeout = 30_000) =>
    locator.waitFor({ timeout }).then(
      () => true,
      () => false,
    );
  /** The canvas's size on screen once it is there, or null. */
  const drawnCanvas = async () => {
    if (!(await shown(canvas))) return null;
    const box = await canvas.boundingBox();
    return box && box.width > 0 && box.height > 0 ? box : null;
  };
  const loadDraft = async (page: Page) => {
    await page.reload({ waitUntil: "load" });
    return shown(composer, 90_000);
  };

  await step("project-created", async (page) => {
    await page.goto(url, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2000 })
      .catch(() => {});
    await page.getByRole("button", { name: "Add project" }).first().click();
    await page.getByRole("button", { name: "CAD file" }).click();
    await page.getByLabel("Folder").fill(folder);
    await page.getByRole("button", { name: "Scan" }).click();
    await page.getByText(stepName, { exact: true }).click({ timeout: 30_000 });
    await page.getByRole("button", { name: "Create project" }).click();
    await page
      .getByRole("dialog", { name: /^(Add project|New (CAD|Onshape) project)$/ })
      .waitFor({ state: "detached" });
    await composer.waitFor({ timeout: 60_000 });
    return { url: page.url() };
  });

  // 1. A CAD project's draft with its CAD panel showing, and no .fs file open.
  await step("draft-without-fs-preview", async (page) => {
    const panel = page.getByRole("region", { name: "CAD panel" });
    for (let attempt = 0; !(await panel.isVisible()); attempt++) {
      if (attempt === 30) throw new Error("The draft's right panel never showed its CAD");
      const toggle = page.getByRole("button", { name: /^Toggle right panel/ });
      if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
      await panel.waitFor({ timeout: 1_000 }).catch(() => {});
    }
    await panel.locator("canvas").first().waitFor({ timeout: 120_000 });
    await page.waitForLoadState("networkidle");
    // Past the idle window in which the app loads what it puts off at startup.
    await page.waitForTimeout(6_000);
    run.check("the viewport module is not requested until a .fs preview opens", requests === 0, {
      requests,
    });
    return { requests };
  });

  // 2. Leave part.fs open in the Files section, the way the app saves it, and reload.
  await step("fs-preview-opened", async (page) => {
    const threadKeys = await page.evaluate(
      ([storageKey, relativePath]) => {
        const { localStorage } = globalThis as unknown as BrowserGlobal;
        const saved = JSON.parse(
          localStorage.getItem(storageKey) ?? "null",
        ) as PersistedRightPanel | null;
        if (!saved) return [];
        const keys = Object.keys(saved.state.byThreadKey);
        for (const key of keys) {
          saved.state.byThreadKey[key] = {
            ...saved.state.byThreadKey[key],
            isOpen: true,
            section: "files",
            file: { relativePath, revealLine: null, revealRequestId: 1, hideExplorer: false },
          };
        }
        localStorage.setItem(storageKey, JSON.stringify(saved));
        return keys;
      },
      [RIGHT_PANEL_STORAGE_KEY, fsName] as const,
    );
    if (threadKeys.length !== 1)
      throw new Error(`Expected one saved right panel, found ${threadKeys.length}`);
    const started = await loadDraft(page);
    const box = await drawnCanvas();
    const requested = await poll(() => (requests >= 1 ? true : undefined), 10_000, 100);
    run.check("opening a .fs preview requests the viewport module", started && requested === true, {
      requests,
    });
    run.check("the preview draws its canvas", box !== null && (await notice.count()) === 0, {
      canvas: box,
      modeToggle: await previewToggle.count(),
    });
    return { requests, canvas: box };
  });
  run.check(
    "the page logged no errors while the viewport loaded normally",
    pageErrors.length === 0 && consoleErrors.length === 0,
    { pageErrors: [...pageErrors], consoleErrors: [...consoleErrors] },
  );

  // 3. The same page load with the viewport module blocked.
  await step("blocked-preview", async (page) => {
    blocked = true;
    everBlocked = true;
    requests = 0;
    const started = await loadDraft(page);
    run.check("with the viewport module blocked, the app still starts", started, {
      appErrorView: await appErrorView.count(),
    });
    const noticeShown = started && (await shown(notice));
    const state = {
      noticeShown,
      reload: await reload.count(),
      canvas: await canvas.count(),
      appErrorView: await appErrorView.count(),
      requests,
    };
    run.check(
      'with the viewport module blocked, the panel shows "The 3D preview didn\'t load." and "Reload"',
      noticeShown && state.reload === 1 && state.canvas === 0 && state.appErrorView === 0,
      state,
    );
    let text = "";
    if (started) {
      await composer.click();
      await page.keyboard.type("still works");
      text = (await composer.innerText()).trim();
    }
    run.check("with the viewport module blocked, the composer takes text", text === "still works", {
      text,
    });
    const afterNotice = requests;
    await page.waitForTimeout(1_500);
    run.check(
      "the failed load was requested once and is not requested again in the page",
      noticeShown && afterNotice === 1 && requests === 1,
      { afterNotice, afterWaiting: requests },
    );
    return state;
  });

  // 4. Unblock, then Reload.
  await step("reloaded-after-unblocking", async () => {
    if ((await reload.count()) === 0) {
      run.check("after unblocking, Reload brings the app back with the canvas drawn", false, {
        reason: "the notice never showed",
      });
      return { skipped: true };
    }
    blocked = false;
    await reload.click();
    const box = await drawnCanvas();
    run.check(
      "after unblocking, Reload brings the app back with the canvas drawn",
      box !== null && (await notice.count()) === 0 && (await appErrorView.count()) === 0,
      { canvas: box, requests },
    );
    const text = (await composer.innerText()).trim();
    run.check("the composer kept its text through the reload", text === "still works", { text });
    return { requests, canvas: box };
  });
  run.check(
    "the page logged no unexpected errors",
    pageErrors.length === 0 && consoleErrors.length === 0,
    { pageErrors, consoleErrors },
  );
});
