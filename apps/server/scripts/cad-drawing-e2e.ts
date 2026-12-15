// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check that part drawings open without freezing the app. Starts the dev server and web
 * app on a fresh data directory, makes a local CAD project from the dm1 STEP fixture (a bracket
 * with three bolts and three nuts), and drives headless Chromium on the project's draft, so no
 * chat turn runs. The project's copy of the fixture names the bolts "axle" and the nuts "spacer":
 * a group draws only made parts, and a bolt or a nut is a bought one.
 *
 *   1. Opens a part drawing from the parts list, three different parts in turn. Each sheet must
 *      show its views, and the main thread must have no long task over 200 ms from the click
 *      until the sheet shows. Preparing one of these parts takes 0.3 to 0.6 s of CPU, so the
 *      check fails where that runs on the main thread.
 *   2. Reloads the page, which empties the drawing cache, and opens the drawings for the whole
 *      assembly: four sheets, the bracket and the three axles (the spacers are plates, which go
 *      to the router). Shows the second sheet and presses Print, which prepares the other two at
 *      once. The print frame must hold one drawn page per sheet, again with no long task over
 *      200 ms.
 *   3. The page must log no errors.
 *
 *   node apps/server/scripts/cad-drawing-e2e.ts --out .cadsense/e2e/cad-drawing-$(date +%s)
 *
 * Evidence under --out:
 *
 *   NN-*.png       a screenshot after each step, the sheets included
 *   dev.log        dev runner, server, and web output
 *   summary.json   the checks. The long task check's detail holds `longestLongTaskMs`, and
 *                  for each drawing its longest long task and the jobs sent to the drawing worker
 *
 * Chromium comes from CADSENSE_CHROMIUM_PATH or Playwright's browser cache and renders with
 * SwiftShader.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Page } from "playwright-core";
import { isolatedCliEnv, parseE2eArgs, repo, runE2e, waitFor } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const stepName = "exports/dm1-id-214.stp";
const folder = NodePath.join(out, "bracket-rig");
NodeFS.mkdirSync(NodePath.join(folder, "exports"), { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(folder, stepName),
  NodeFS.readFileSync(
    NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
    "utf8",
  )
    // Every name in the file that starts with or holds "bolt" or "nut", as a quoted STEP string.
    .replace(/'((?:Main:)?)bolt/g, "'$1axle")
    .replace(/'((?:Main:)?)nut/g, "'$1spacer"),
);

/** A main-thread task this long while a drawing prepares counts as a freeze. */
const LONG_TASK_LIMIT_MS = 200;
/** How many different parts get a drawing of their own. */
const PARTS_TO_DRAW = 3;

interface LongTask {
  readonly start: number;
  readonly ms: number;
}
/** What the page records for this script. See RECORDER. */
interface Recorded {
  readonly longTasks: readonly LongTask[];
  /** Messages posted to the drawing worker, one per part it prepared. */
  readonly workerJobs: number;
  /** Each print frame the panel made: its page count, and how many pages drew view edges. */
  readonly printFrames: readonly { readonly pages: number; readonly drawn: number }[];
}
/**
 * Runs in the page before the app loads. It records every main-thread long task (the browser
 * reports tasks of 50 ms and up), counts the jobs posted to the drawing worker, and looks inside
 * each print frame the panel adds. Frames get a `print` that does nothing, so no print dialog can
 * open. A string, because this package type-checks without the DOM library.
 */
const RECORDER = `(() => {
  if (window !== window.top) {
    window.print = () => {};
    return;
  }
  const recorded = (window.__cadDrawingE2e = { longTasks: [], workerJobs: 0, printFrames: [] });
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries())
      recorded.longTasks.push({ start: entry.startTime, ms: entry.duration });
  }).observe({ type: "longtask", buffered: true });
  const post = Worker.prototype.postMessage;
  const drawingWorkers = new WeakSet();
  window.Worker = class extends Worker {
    constructor(url, options) {
      super(url, options);
      if (String(url).includes("preparePart.worker")) drawingWorkers.add(this);
    }
    postMessage(...args) {
      if (drawingWorkers.has(this)) recorded.workerJobs++;
      return post.apply(this, args);
    }
  };
  new MutationObserver((records) => {
    for (const record of records)
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLIFrameElement)) continue;
        const pages = [...(node.contentDocument?.querySelectorAll("svg") ?? [])];
        recorded.printFrames.push({
          pages: pages.length,
          drawn: pages.filter((page) => page.querySelector('g[stroke-linecap="round"] path[d*="L"]')).length,
        });
      }
  }).observe(document, { childList: true, subtree: true });
})()`;
const recorded = (page: Page) => page.evaluate<Recorded>("window.__cadDrawingE2e");
const pageNow = (page: Page) => page.evaluate<number>("performance.now()");

/**
 * The shown sheet's views: one entry per view graphic, with how many edge segments it draws. A
 * sheet has a front, right, and isometric view, and a top view unless the part is a plain shaft.
 */
const sheetViews = (page: Page) =>
  page.evaluate<number[]>(`[...document.querySelectorAll(
    '[data-testid="cad-drawing-sheet"] g[stroke-linecap="round"][fill="none"]'
  )].map((view) =>
    [...view.querySelectorAll("path")].reduce(
      (segments, path) => segments + ((path.getAttribute("d") ?? "").match(/L/g)?.length ?? 0),
      0,
    ),
  )`);

await runE2e(out, async (run) => {
  // The draft never sends a message, and the server gets empty Claude and Codex config folders,
  // so nothing here reaches a provider.
  const { url } = await run.startDevApp({
    home: NodePath.join(out, "home"),
    env: isolatedCliEnv(out),
  });
  const page = await (
    await run.launchChromium()
  ).newPage({ viewport: { width: 1440, height: 900 } });
  await page.addInitScript(RECORDER);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(`console.error: ${message.text()}`);
  });
  const step = run.screenshotSteps(page);

  const panel = page.getByRole("region", { name: "CAD panel" });
  const parts = page.getByRole("dialog", { name: "View changes and parts" });
  const rows = parts.getByRole("treeitem");
  const drawingMenuItem = page.getByRole("menuitem", {
    name: /^(Make part drawing|Make drawings for this group|No made parts to draw)$/,
  });
  const sheet = page.getByTestId("cad-drawing-sheet");
  const drawingPanel = page.getByTestId("cad-drawing-panel");

  /** Opens the draft's CAD panel and waits for the model. */
  const showModel = async () => {
    for (let attempt = 0; !(await panel.isVisible()); attempt++) {
      if (attempt === 30) throw new Error("The draft's right panel never showed its CAD");
      const toggle = page.getByRole("button", { name: /^Toggle right panel/ });
      if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
      await panel.waitFor({ timeout: 1_000 }).catch(() => {});
    }
    await panel.locator("canvas").first().waitFor({ timeout: 120_000 });
    await panel.getByRole("progressbar").waitFor({ state: "detached", timeout: 120_000 });
  };
  const showPartsList = async () => {
    if (!(await parts.isVisible()))
      await panel.getByRole("button", { name: "Parts", exact: true }).click();
    await rows.first().waitFor({ timeout: 30_000 });
  };
  /** Right-clicks a parts list row and returns what its menu offers, leaving the menu open. */
  const openRowMenu = async (index: number) => {
    await rows.nth(index).click({ button: "right" });
    await drawingMenuItem.waitFor({ timeout: 10_000 });
    return (await drawingMenuItem.innerText()).trim();
  };
  const closeRowMenu = () => parts.getByRole("heading", { name: /Parts/ }).click();

  /** Long tasks that ran since `from`, a `performance.now()` reading taken in the page. */
  const longTasksSince = async (from: number) => {
    // The browser delivers long task entries a moment after the task, so give the last one time.
    await page.waitForTimeout(500);
    return (await recorded(page)).longTasks.filter((task) => task.start + task.ms > from);
  };
  const longest = (tasks: readonly LongTask[]) =>
    Math.round(tasks.reduce((max, task) => Math.max(max, task.ms), 0));
  const drawings: {
    name: string;
    longestLongTaskMs: number;
    longTasks: number;
    workerJobs: number;
  }[] = [];
  /** Runs `open`, waits for `shown`, and records the long tasks and worker jobs in between. */
  const measured = async (name: string, open: () => Promise<void>, shown: () => Promise<void>) => {
    const from = await pageNow(page);
    const jobsBefore = (await recorded(page)).workerJobs;
    await open();
    await shown();
    const tasks = await longTasksSince(from);
    const entry = {
      name,
      longestLongTaskMs: longest(tasks),
      longTasks: tasks.length,
      workerJobs: (await recorded(page)).workerJobs - jobsBefore,
    };
    drawings.push(entry);
    return entry;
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
    return { url: page.url() };
  });

  // What each row of the parts list offers: a drawing of one part, or of every made part in a
  // group. Parts that repeat (three bolts) count once, since a repeat draws from the cache.
  const partRows: { index: number; name: string }[] = [];
  let groupRow: { index: number; name: string } | undefined;
  await step("model-and-parts-list", async () => {
    await showModel();
    await showPartsList();
    const offered: { row: string; menu: string }[] = [];
    for (let index = 0; index < (await rows.count()); index++) {
      const name = (await rows.nth(index).innerText()).trim().split("\n")[0]!;
      const menu = await openRowMenu(index);
      await closeRowMenu();
      offered.push({ row: name, menu });
      const partName = name.replace(/ <\d+>$/, "");
      if (menu === "Make part drawing" && !partRows.some((row) => row.name === partName))
        partRows.push({ index, name: partName });
      if (menu === "Make drawings for this group") groupRow ??= { index, name };
    }
    return { offered };
  });
  run.check(
    `the parts list offers a drawing for at least ${PARTS_TO_DRAW} different parts`,
    partRows.length >= PARTS_TO_DRAW,
    { parts: partRows.map((row) => row.name) },
  );

  /** True when the shown sheet has at least its front, right, and isometric views, all drawn. */
  const drawn = (views: readonly number[]) =>
    views.length >= 3 && views.every((segments) => segments > 0);
  /** The name the drawing panel shows above the sheet. */
  const shownPart = async () => (await drawingPanel.innerText()).split("\n")[0]!.trim();

  for (const [position, row] of partRows.slice(0, PARTS_TO_DRAW).entries()) {
    await step(`part-drawing-${position + 1}`, async (page) => {
      await showPartsList();
      const entry = await measured(
        row.name,
        async () => {
          await openRowMenu(row.index);
          await drawingMenuItem.click();
        },
        () => sheet.waitFor({ timeout: 120_000 }),
      );
      const views = await sheetViews(page);
      const title = await shownPart();
      run.check(
        `part ${position + 1} (${row.name}) shows its sheet with its views`,
        title === row.name && drawn(views),
        { title, viewEdgeSegments: views },
      );
      return { ...entry, views, title };
    });
    await step(`back-to-model-${position + 1}`, async (page) => {
      await page.getByRole("button", { name: /^Back to / }).click();
      await panel.locator("canvas").first().waitFor({ timeout: 120_000 });
    });
  }

  // A reload starts a new session: the drawing cache is empty, so the group below prepares
  // every sheet again, the ones not yet shown all at once when Print asks for them.
  if (!groupRow) throw new Error("No row in the parts list offered drawings for a group");
  const group = groupRow;
  await step("reloaded", async (page) => {
    await page.reload({ waitUntil: "networkidle" });
    await showModel();
    return { url: page.url() };
  });
  let sheetCount = 0;
  await step("group-drawing", async (page) => {
    await showPartsList();
    const entry = await measured(
      `${group.name} (group, sheet 1)`,
      async () => {
        await openRowMenu(group.index);
        await drawingMenuItem.click();
      },
      () => sheet.waitFor({ timeout: 120_000 }),
    );
    const header = (await drawingPanel.innerText()).split("\n").slice(0, 2);
    sheetCount = Number(/sheet 1 of (\d+)/.exec(header.join(" "))?.[1] ?? 1);
    const views = await sheetViews(page);
    run.check("a group opens as several sheets", sheetCount > 1 && drawn(views), {
      header,
      sheetCount,
      viewEdgeSegments: views,
    });
    return { ...entry, header, views };
  });
  await step("group-next-sheet", async (page) => {
    const entry = await measured(
      `${group.name} (group, sheet 2)`,
      () => page.getByRole("button", { name: "Next sheet" }).click(),
      async () => {
        await drawingPanel.getByText(`sheet 2 of ${sheetCount}`).waitFor({ timeout: 10_000 });
        await sheet.waitFor({ timeout: 120_000 });
      },
    );
    const views = await sheetViews(page);
    run.check("the group's second sheet shows its views", drawn(views), {
      title: await shownPart(),
      viewEdgeSegments: views,
    });
    return { ...entry, views };
  });
  await step("group-printed", async (page) => {
    const framesBefore = (await recorded(page)).printFrames.length;
    const entry = await measured(
      `${group.name} (group, print ${sheetCount})`,
      () => page.getByRole("button", { name: `Print ${sheetCount}`, exact: true }).click(),
      async () => {
        await waitFor(
          "the print frame",
          async () => ((await recorded(page)).printFrames.length > framesBefore ? true : undefined),
          120_000,
        );
      },
    );
    const frame = (await recorded(page)).printFrames.at(-1)!;
    run.check(
      "printing the group makes one drawn page per sheet",
      frame.pages === sheetCount && frame.drawn === sheetCount,
      { sheetCount, printFrame: frame },
    );
    return { ...entry, printFrame: frame };
  });

  const longestLongTaskMs = Math.max(0, ...drawings.map((entry) => entry.longestLongTaskMs));
  run.check(
    `no main-thread long task over ${LONG_TASK_LIMIT_MS} ms while a drawing prepares`,
    longestLongTaskMs <= LONG_TASK_LIMIT_MS,
    {
      longestLongTaskMs,
      limitMs: LONG_TASK_LIMIT_MS,
      drawings,
      workerJobs: drawings.reduce((sum, entry) => sum + entry.workerJobs, 0),
    },
  );
  run.check("the page logged no errors", pageErrors.length === 0, { pageErrors });
});
