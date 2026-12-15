// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check that settings loads apart from the app, and that the app survives when it does
 * not load. Starts the dev server and web app on a fresh data directory, adds a local CAD project
 * so there is a composer, then loads the draft twice in headless Chromium:
 *
 *   1. untouched: the settings module is requested after the first paint and after the app has
 *      rendered, with settings never opened (the idle load). Settings then opens, takes focus,
 *      closes, hands focus back, and the module was requested once.
 *   2. with the settings module blocked from page load: the app starts, the composer takes text,
 *      and opening settings shows "Settings didn't load." with "Reload" instead of the app's
 *      error view. The failed load is not requested again in the page. Once unblocked, Reload
 *      brings the app back with settings open.
 *
 * The dev server serves modules one by one, so the block is on the module's URL. Evidence goes
 * under --out:
 *
 *   NN-*.png       a screenshot after each step
 *   dev.log        dev runner, server, and web output
 *   summary.json   each check with pass/fail and the values it compared
 *
 *   node apps/server/scripts/settings-lazy-load-e2e.ts --out .cadsense/e2e/settings-lazy-load-$(date +%s)
 *
 * Both CLIs get empty config folders under --out, so no account on this machine is read. No step
 * sends a message. Chromium comes from CADSENSE_CHROMIUM_PATH or Playwright's browser cache.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { ConsoleMessage, Page } from "playwright-core";
import { isolatedCliEnv, parseE2eArgs, poll, repo, runE2e } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const stepName = "exports/dm1-id-214.stp";
const folder = NodePath.join(out, "bracket-rig");
NodeFS.mkdirSync(NodePath.join(folder, "exports"), { recursive: true });
NodeFS.copyFileSync(
  NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
  NodePath.join(folder, stepName),
);

const SETTINGS_MODULE = "/src/components/settings/SettingsModal.tsx";
const isSettingsModule = (url: URL) => url.pathname.endsWith(SETTINGS_MODULE);
/** Console errors a blocked settings module is expected to cause: the failed request and React's report of the caught error. */
const EXPECTED_WHEN_BLOCKED =
  /SettingsModal\.tsx|ChunkLoadError|ChunkLoadBoundary|dynamically imported module|Part of the app failed to load/;

// The server's tsconfig has no DOM types, so the page code below names the little it touches.
interface TimedEntry {
  readonly name: string;
  readonly startTime: number;
}
interface BrowserGlobal {
  __appRenderedAt?: number;
  __settingsModuleRequestedAt?: number;
  readonly PerformanceObserver: new (
    callback: (list: { getEntries(): readonly TimedEntry[] }) => void,
  ) => { observe(options: Record<string, unknown>): void };
  readonly performance: {
    now(): number;
    getEntriesByType(type: string): readonly TimedEntry[];
  };
  readonly document: {
    readonly activeElement: {
      readonly tagName: string;
      getAttribute(name: string): string | null;
    } | null;
    querySelector(selector: string): unknown;
  };
  readonly MutationObserver: new (callback: () => void) => {
    observe(target: unknown, options: Record<string, boolean>): void;
    disconnect(): void;
  };
}

await runE2e(out, async (run) => {
  const { url } = await run.startDevApp({
    home: NodePath.join(out, "home"),
    env: isolatedCliEnv(out),
  });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  run.defer(() => context.close());
  // Stamps the moment the app's own UI (the sidebar's Settings button) first exists, and when the
  // settings module was requested. The dev server serves more modules than the browser's resource
  // timing list keeps, so an observer reads each request as it is reported.
  await context.addInitScript((module) => {
    const page = globalThis as unknown as BrowserGlobal;
    new page.PerformanceObserver((list) => {
      const request = list.getEntries().find((entry) => entry.name.includes(module));
      if (request) page.__settingsModuleRequestedAt ??= request.startTime;
    }).observe({ type: "resource", buffered: true });
    const observer = new page.MutationObserver(() => {
      if (!page.document.querySelector('button[aria-label="Settings"]')) return;
      page.__appRenderedAt = page.performance.now();
      observer.disconnect();
    });
    observer.observe(page.document, { childList: true, subtree: true });
  }, SETTINGS_MODULE);

  const page = await context.newPage();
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
  await page.route(isSettingsModule, (route) => {
    requests++;
    return blocked ? route.abort() : route.continue();
  });
  const step = run.screenshotSteps(page);

  const composer = page
    .locator('[data-chat-composer-form="true"] [contenteditable="true"]')
    .first();
  const settingsButton = page.getByRole("button", { name: "Settings", exact: true }).first();
  const settingsDialog = page.getByRole("dialog", { name: "Settings" });
  const notice = page.getByRole("alert").filter({ hasText: "Settings didn't load." });
  const reload = notice.getByRole("button", { name: "Reload" });
  const appErrorView = page.getByText("Something went wrong.");
  const shown = (locator: ReturnType<Page["locator"]>, timeout = 15_000) =>
    locator.waitFor({ timeout }).then(
      () => true,
      () => false,
    );
  const focus = (page: Page) =>
    page.evaluate(() => {
      const active = (globalThis as unknown as BrowserGlobal).document.activeElement;
      return active ? `${active.tagName}:${active.getAttribute("aria-label") ?? ""}` : null;
    });
  const settingsParam = (page: Page) => new URL(page.url()).searchParams.get("settings");
  /** Waits until the settings module has been requested `count` times in all. */
  const requested = (count: number, timeoutMs = 30_000) =>
    poll(() => (requests >= count ? true : undefined), timeoutMs, 100).then(
      (seen) => seen === true,
    );
  let draftUrl = "";
  const loadDraft = async (page: Page) => {
    await page.goto(draftUrl, { waitUntil: "load" });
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
    draftUrl = `${url.replace(/\/$/, "")}${new URL(page.url()).pathname}`;
    return { url: page.url() };
  });

  // 1. Untouched: when the module is requested, then open, close, reopen.
  await step("loaded-while-idle", async (page) => {
    requests = 0;
    const started = await loadDraft(page);
    const idleRequest = await requested(1);
    const readTiming = () =>
      page.evaluate(() => {
        const page = globalThis as unknown as BrowserGlobal;
        return {
          firstContentfulPaintMs:
            page.performance
              .getEntriesByType("paint")
              .find((entry) => entry.name === "first-contentful-paint")?.startTime ?? null,
          appRenderedMs: page.__appRenderedAt ?? null,
          settingsModuleMs: page.__settingsModuleRequestedAt ?? null,
        };
      });
    // The browser reports a request's timing once its response has arrived.
    const timing =
      (await poll(
        async () => {
          const read = await readTiming();
          return read.settingsModuleMs === null ? undefined : read;
        },
        15_000,
        200,
      )) ?? (await readTiming());
    const { firstContentfulPaintMs: paint, appRenderedMs: rendered, settingsModuleMs } = timing;
    run.check(
      "the settings module is not requested before first contentful paint",
      started && paint !== null && settingsModuleMs !== null && settingsModuleMs > paint,
      timing,
    );
    run.check(
      "the settings module is not requested before the app has rendered",
      started && rendered !== null && settingsModuleMs !== null && settingsModuleMs > rendered,
      timing,
    );
    run.check(
      "the settings module is requested once the browser is idle, with settings never opened",
      idleRequest && settingsParam(page) === null && (await settingsDialog.count()) === 0,
      { requests, url: page.url() },
    );
    return timing;
  });
  await step("settings-opened", async (page) => {
    await settingsButton.click();
    const opened = await shown(settingsDialog);
    const focused = await focus(page);
    run.check("opening settings shows the dialog", opened && settingsParam(page) === "general", {
      url: page.url(),
    });
    run.check("the dialog takes focus when it opens", focused === "DIV:Settings", { focused });
    return { focused };
  });
  await step("settings-closed-and-reopened", async (page) => {
    await page.keyboard.press("Escape");
    await settingsDialog.waitFor({ state: "detached", timeout: 10_000 });
    const afterClose = await focus(page);
    run.check(
      "closing settings hands focus back to the Settings button",
      afterClose === "BUTTON:Settings",
      { afterClose },
    );
    await settingsButton.click();
    const reopened = await shown(settingsDialog);
    await page.keyboard.press("Escape");
    await settingsDialog.waitFor({ state: "detached", timeout: 10_000 });
    run.check("the settings module was requested once across two opens", requests === 1, {
      requests,
      reopened,
    });
    return { requests };
  });
  const errorsBeforeBlocking = { pageErrors: [...pageErrors], consoleErrors: [...consoleErrors] };
  run.check(
    "the page logged no errors while settings loaded normally",
    pageErrors.length === 0 && consoleErrors.length === 0,
    errorsBeforeBlocking,
  );

  // 2. Blocked from page load, then unblocked and opened again.
  await step("blocked-app-still-works", async (page) => {
    blocked = true;
    everBlocked = true;
    requests = 0;
    const started = await loadDraft(page);
    run.check("with the settings module blocked, the app still starts", started, {
      appErrorView: await appErrorView.count(),
    });
    if (!started) return { started };
    const idleAttempt = await requested(1);
    await composer.click();
    await page.keyboard.type("still works");
    const text = (await composer.innerText()).trim();
    run.check(
      "with the settings module blocked, the composer takes text and nothing is shown for the failed idle load",
      idleAttempt &&
        text === "still works" &&
        (await notice.count()) === 0 &&
        (await appErrorView.count()) === 0,
      { idleAttempt, text, notice: await notice.count(), appErrorView: await appErrorView.count() },
    );
    return { requests, text };
  });
  await step("blocked-settings-opened", async (page) => {
    if (!(await settingsButton.isVisible())) {
      run.check(
        'opening settings while blocked shows "Settings didn\'t load." and "Reload"',
        false,
        {
          reason: "the app did not start",
        },
      );
      return { skipped: true };
    }
    const before = requests;
    await settingsButton.click();
    const noticeShown = await shown(notice);
    const state = {
      noticeShown,
      reload: await reload.count(),
      dialog: await settingsDialog.count(),
      appErrorView: await appErrorView.count(),
      composer: await composer.count(),
    };
    run.check(
      'opening settings while blocked shows "Settings didn\'t load." and "Reload"',
      noticeShown && state.reload === 1 && state.dialog === 0,
      state,
    );
    run.check(
      "the app and composer are still there behind the notice",
      state.appErrorView === 0 && state.composer === 1,
      state,
    );
    const afterOpen = requests;
    await page.waitForTimeout(1_500);
    run.check(
      "the failed load is not requested again in the page",
      afterOpen === before && requests === before,
      { before, afterOpen, afterWaiting: requests },
    );
    return state;
  });
  await step("unblocked-settings-reloaded", async (page) => {
    blocked = false;
    if ((await notice.count()) === 0) {
      run.check("after unblocking, Reload brings the app back with settings open", false, {
        reason: "the notice never showed",
      });
      return { skipped: true };
    }
    await page.goBack();
    const hidden = await notice.waitFor({ state: "detached", timeout: 10_000 }).then(
      () => true,
      () => false,
    );
    run.check("the notice goes away when settings closes", hidden && settingsParam(page) === null, {
      url: page.url(),
    });
    await settingsButton.click();
    const noticeBack = await shown(notice);
    run.check("opening settings again shows the notice again", noticeBack, {
      dialog: await settingsDialog.count(),
    });
    await reload.click();
    const opened = await shown(settingsDialog, 90_000);
    run.check(
      "after unblocking, Reload brings the app back with settings open",
      opened &&
        settingsParam(page) === "general" &&
        (await notice.count()) === 0 &&
        (await composer.count()) === 1,
      { opened, url: page.url(), notice: await notice.count() },
    );
    return { requests };
  });
  run.check(
    "the page logged no unexpected errors",
    pageErrors.length === 0 && consoleErrors.length === 0,
    { pageErrors, consoleErrors },
  );
});
