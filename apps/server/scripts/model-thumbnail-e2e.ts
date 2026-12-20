// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check, with measurements, of the home preview capturing a freshly imported model's
 * thumbnail while the 3D panel stays closed. Starts the dev server and web app on a fresh data
 * directory, imports --step as a local CAD project in headless Chromium, keeps the draft's right
 * panel closed (as a user who closed it would), and then watches the home card:
 *
 *   --expect thumbnail     the card and the sidebar icon get a thumbnail, and the CAD panel never
 *                          opened to make it
 *   --expect placeholder   the model is over the background-capture budget: no geometry is read,
 *                          no render worker starts, and the card keeps its placeholder
 *
 * While the capture can run, a key goes into the composer every 400 ms, so the run measures input
 * latency as well as main-thread long tasks, the page's JS heap, and Chromium's per-process memory
 * and CPU (the render worker lives in the renderer process; SwiftShader's GPU work in the GPU
 * process). The same probes then run for a few idle seconds for comparison. With --open-panel the
 * run finally opens the 3D panel and counts the geometry bytes it downloads, which shows whether
 * the background capture warmed the panel's asset cache. Evidence goes under --out:
 *
 *   NN-*.png       a screenshot after each step
 *   dev.log        dev runner, server, and web output
 *   summary.json   checks, steps, and the measurements in the "measured" step
 *
 *   node apps/server/scripts/model-thumbnail-e2e.ts --out /tmp/thumb-evidence/small \
 *     --step apps/server/src/localCad/testFixtures/dm1-id-214.stp --expect thumbnail [--open-panel]
 *
 * --step is copied into a new folder under --out, so the source folder is never touched. Both CLIs
 * get empty config folders under --out, and no step sends a message. Chromium renders with
 * SwiftShader, so render times are slower than on a machine with a GPU.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { isolatedCliEnv, parseE2eArgs, poll, runE2e } from "./e2e-harness.ts";

const { values, out } = parseE2eArgs(
  "--out <dir> --step <file> --expect thumbnail|placeholder [--open-panel]",
  {
    step: { type: "string" },
    expect: { type: "string" },
    "open-panel": { type: "boolean" },
  },
);
const step = values.step;
const expectation = values.expect;
if (typeof step !== "string" || (expectation !== "thumbnail" && expectation !== "placeholder"))
  throw new Error("Usage: --out <dir> --step <file> --expect thumbnail|placeholder [--open-panel]");
const stepName = NodePath.basename(step);
const folder = NodePath.join(out, "project");
NodeFS.mkdirSync(folder, { recursive: true });
NodeFS.copyFileSync(NodePath.resolve(step), NodePath.join(folder, stepName));

/** How long the capture may take before the run gives up on it. */
const CAPTURE_TIMEOUT_MS = 300_000;
/** How long a model over the budget is watched for any capture work. */
const PLACEHOLDER_WATCH_MS = 20_000;
const IDLE_PROBE_MS = 6_000;

// The server's tsconfig has no DOM types, so the page code below names the little it touches.
interface Probe {
  /** [startTime, duration] of each main-thread long task. */
  readonly longTasks: Array<[number, number]>;
  /** [name, startTime, duration] of each input event that took 16 ms or more to paint. */
  readonly events: Array<[string, number, number]>;
  /** [startTime, gap] of each wait over 100 ms between animation frames. */
  readonly frameGaps: Array<[number, number]>;
  /** When the CAD panel was first on screen, if ever. */
  panelSeenAt: number | null;
}
interface ProbeGlobal {
  readonly __probe: Probe;
  readonly performance: { readonly timeOrigin: number };
  readonly localStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  };
}

// Installed before any page script. Times are epoch milliseconds, to line up with this script's.
const PROBE = `(() => {
  const at = (time) => performance.timeOrigin + time;
  const probe = (globalThis.__probe = { longTasks: [], events: [], frameGaps: [], panelSeenAt: null });
  let last = performance.now();
  const frame = (time) => {
    if (time - last > 100) probe.frameGaps.push([at(last), time - last]);
    last = time;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) probe.longTasks.push([at(entry.startTime), entry.duration]);
  }).observe({ type: "longtask", buffered: true });
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries())
      probe.events.push([entry.name, at(entry.startTime), entry.duration]);
  }).observe({ type: "event", durationThreshold: 16, buffered: true });
  setInterval(() => {
    if (probe.panelSeenAt === null && document.querySelector('[role="region"][aria-label="CAD panel"]'))
      probe.panelSeenAt = Date.now();
  }, 250);
})();`;

const RIGHT_PANEL_STORAGE_KEY = "cadsense:right-panel-state:v5";
const COMPOSER_DRAFT_STORAGE_KEY = "cadsense:composer-drafts:v1";

interface ProcessSample {
  readonly at: number;
  /** Resident memory and CPU seconds per Chromium process type, summed over its processes. */
  readonly rss: Record<string, number>;
  readonly cpu: Record<string, number>;
  /** The page's main-thread JS heap. */
  readonly heap: number;
}

const rssBytes = (pid: number) => {
  try {
    const match = /VmRSS:\s+(\d+) kB/.exec(NodeFS.readFileSync(`/proc/${pid}/status`, "utf8"));
    return match ? Number(match[1]) * 1024 : 0;
  } catch {
    return 0;
  }
};

const percentile = (sorted: readonly number[], share: number) =>
  sorted.length === 0
    ? null
    : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!;
const round = (value: number) => Math.round(value);
const mb = (bytes: number) => Math.round((bytes / 1024 ** 2) * 10) / 10;

await runE2e(out, async (run) => {
  const { url } = await run.startDevApp({
    home: NodePath.join(out, "home"),
    env: isolatedCliEnv(out),
  });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  run.defer(() => context.close());
  await context.addInitScript({ content: PROBE });
  const page = await context.newPage();
  const shot = run.screenshotSteps(page);

  // Everything the capture does on the wire, stamped in epoch milliseconds.
  const marks: Record<string, number> = {};
  const mark = (name: string) => {
    marks[name] ??= Date.now();
  };
  const geometry: Array<{ at: number; url: string; bytes: number; panel: boolean }> = [];
  let panelOpened = false;
  let inFlight = 0;
  let lastSettled = 0;
  const settled = () => {
    inFlight--;
    lastSettled = Date.now();
  };
  const failed: string[] = [];
  page.on("requestfailed", (request) => {
    if (!request.url().includes("/api/cad-panel/")) return;
    settled();
    if (!holdScene) failed.push(`${new URL(request.url()).search} ${request.failure()?.errorText}`);
  });
  page.on("requestfinished", (request) => {
    if (request.url().includes("/api/cad-panel/")) settled();
  });
  // Bytes come from each response's headers: the app cancels a body it has read to the end, which
  // Playwright then reports as a failed request with no sizes.
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname + new URL(response.url()).search;
    if (!path.includes("/api/cad-panel/") || holdScene) return;
    geometry.push({
      at: Date.now(),
      url: path.replace(/[a-f0-9-]{36}/, "<scene>"),
      bytes: Number(response.headers()["content-length"] ?? 0),
      panel: panelOpened,
    });
  });
  // Until the reload below, the first page must not start a capture of its own.
  let holdScene = true;
  await page.route("**/api/cad-panel/**", (route) =>
    holdScene ? route.abort() : route.continue(),
  );
  // The model's size as the manifest states it: what a size budget can see before loading it.
  let model: { assets: number; assetBytes: number; triangles: number } | null = null;
  page.on("response", (response) => {
    if (!response.url().includes("/api/cad-panel/") || !response.url().includes("?delivery="))
      return;
    void response
      .json()
      .then(
        (manifest: {
          assets: Array<{ byteLength: number; complexity?: { triangles: number } }>;
        }) => {
          model ??= {
            assets: manifest.assets.length,
            assetBytes: manifest.assets.reduce((sum, asset) => sum + asset.byteLength, 0),
            triangles: manifest.assets.reduce(
              (sum, asset) => sum + (asset.complexity?.triangles ?? 0),
              0,
            ),
          };
        },
      )
      .catch(() => {});
  });
  page.on("request", (request) => {
    if (!request.url().includes("/api/cad-panel/")) return;
    inFlight++;
    if (!panelOpened && !holdScene) mark("firstSceneRequest");
  });
  const workers: Array<{ url: string; startedAt: number; closedAt: number | null }> = [];
  page.on("worker", (worker) => {
    if (!worker.url().includes("CadRenderer.worker")) return;
    const entry = { url: worker.url(), startedAt: Date.now(), closedAt: null as number | null };
    workers.push(entry);
    worker.on("close", () => (entry.closedAt = Date.now()));
  });
  await page.routeWebSocket(/\/ws(\?.*)?$/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (typeof message === "string") {
        if (message.includes('"cad-thumbnail"')) mark("thumbnailQueried");
        if (message.includes('"cad.panel.scene"')) mark("sceneLeased");
        if (message.includes('"cad.thumbnail.save"')) mark("thumbnailSaved");
      }
      server.send(message);
    });
  });

  // Per-process memory and CPU, sampled through the browser's own process list.
  const cdp = await browser.newBrowserCDPSession();
  const pageCdp = await context.newCDPSession(page);
  const processTypes = new Set<string>();
  const processes: ProcessSample[] = [];
  const loops = { sampling: true, probing: false };
  const sampler = (async () => {
    while (loops.sampling) {
      const { processInfo } = (await cdp.send("SystemInfo.getProcessInfo")) as {
        processInfo: Array<{ type: string; id: number; cpuTime: number }>;
      };
      const rss: Record<string, number> = {};
      const cpu: Record<string, number> = {};
      for (const entry of processInfo) {
        processTypes.add(entry.type);
        rss[entry.type] = (rss[entry.type] ?? 0) + rssBytes(entry.id);
        cpu[entry.type] = (cpu[entry.type] ?? 0) + entry.cpuTime;
      }
      const { usedSize } = (await pageCdp
        .send("Runtime.getHeapUsage")
        .catch(() => ({ usedSize: 0 }))) as { usedSize: number };
      processes.push({ at: Date.now(), rss, cpu, heap: usedSize });
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  })();
  run.defer(async () => {
    loops.sampling = false;
    await sampler;
  });

  const composer = page
    .locator('[data-chat-composer-form="true"] [contenteditable="true"]')
    .first();
  const card = page.locator(".h-33.w-44").first();
  const cardImage = card.locator("img");
  const sidebarImage = page.locator("img.size-7.object-cover").first();
  const panel = page.getByRole("region", { name: "CAD panel" });

  // Presses a key in the composer every 400 ms while `loops.probing` holds, timing each round trip.
  const keyRoundTrips: Array<[number, number]> = [];
  const probeKeys = async () => {
    while (loops.probing) {
      const started = Date.now();
      await page.keyboard.press("a");
      keyRoundTrips.push([started, Date.now() - started]);
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  };

  await shot("project-created", async (page) => {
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

  // A new project's draft opens its right panel on the 3D view once the import lands, unless the
  // user already had the panel open and closed it on that draft. Record that closed panel for the
  // draft and reload, so only the home preview can capture the thumbnail.
  await shot("panel-kept-closed", async (page) => {
    const threadKey = await poll(
      () =>
        page.evaluate((key) => {
          const stored = (globalThis as unknown as ProbeGlobal).localStorage.getItem(key);
          const drafts = stored
            ? (JSON.parse(stored) as {
                state?: { draftThreadsByThreadKey?: Record<string, { createdAt: string }> };
              })
            : null;
          const entries = Object.entries(drafts?.state?.draftThreadsByThreadKey ?? {});
          return entries.toSorted(([, a], [, b]) => b.createdAt.localeCompare(a.createdAt))[0]?.[0];
        }, COMPOSER_DRAFT_STORAGE_KEY),
      10_000,
      100,
    );
    if (!threadKey) throw new Error("The draft was never saved");
    const panelBeforeReload = await panel.isVisible();
    await page.evaluate(
      ({ key, threadKey }) => {
        const page = globalThis as unknown as ProbeGlobal;
        const stored = page.localStorage.getItem(key);
        const value: { state: { byThreadKey: Record<string, unknown> }; version?: number } = stored
          ? JSON.parse(stored)
          : { state: { byThreadKey: {} }, version: 1 };
        value.state.byThreadKey[threadKey] = {
          isOpen: false,
          section: "cad",
          file: null,
          browserTabId: null,
        };
        page.localStorage.setItem(key, JSON.stringify(value));
      },
      { key: RIGHT_PANEL_STORAGE_KEY, threadKey },
    );
    delete marks.thumbnailQueried;
    delete marks.sceneLeased;
    await page.reload({ waitUntil: "commit" });
    holdScene = false;
    mark("reloaded");
    await composer.waitFor({ timeout: 60_000 });
    await card.waitFor({ timeout: 120_000 });
    return { threadKey, panelBeforeReload };
  });

  await shot("placeholder-before", async (page) => {
    await composer.click();
    loops.probing = true;
    const keys = probeKeys();
    // The import has landed once the card asks the server for the snapshot's thumbnail.
    await poll(() => marks.thumbnailQueried, 600_000, 200);
    const placeholder = !(await cardImage.isVisible());
    await page.waitForTimeout(500);
    loops.probing = false;
    await keys;
    return { placeholder, importMs: marks.thumbnailQueried! - marks.reloaded! };
  });

  loops.probing = true;
  const keys = probeKeys();
  const watchStarted = Date.now();
  const outcome = await shot(
    expectation === "thumbnail" ? "thumbnail-after" : "placeholder-after",
    async (page) => {
      if (expectation === "thumbnail") {
        await cardImage.waitFor({ timeout: CAPTURE_TIMEOUT_MS });
        mark("cardImage");
        await sidebarImage.waitFor({ timeout: 10_000 });
        mark("sidebarImage");
      } else {
        await page.waitForTimeout(PLACEHOLDER_WATCH_MS);
      }
      return {
        cardImage: await cardImage.getAttribute("src").catch(() => null),
        sidebarImage: await sidebarImage.isVisible(),
      };
    },
  ).then(
    () => "done",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  // Let a capture that was still running finish, so its whole cost lands in the window.
  await poll(
    () => (workers.every((worker) => worker.closedAt !== null) ? true : undefined),
    CAPTURE_TIMEOUT_MS,
    200,
  );
  const windowEnd = Date.now();
  await page.waitForTimeout(IDLE_PROBE_MS);
  const idleEnd = Date.now();
  loops.probing = false;
  await keys;

  const probe = await page.evaluate(() => (globalThis as unknown as ProbeGlobal).__probe);
  const windowStart = marks.firstSceneRequest ?? marks.thumbnailQueried ?? watchStarted;
  const inWindow = (time: number, start = windowStart, end = windowEnd) =>
    time >= start && time <= end;
  const summarize = (start: number, end: number) => {
    const longTasks = probe.longTasks.filter(([time]) => inWindow(time, start, end));
    const events = probe.events.filter(([, time]) => inWindow(time, start, end));
    const frameGaps = probe.frameGaps.filter(([time]) => inWindow(time, start, end));
    const trips = keyRoundTrips
      .filter(([time]) => inWindow(time, start, end))
      .map(([, ms]) => ms)
      .toSorted((a, b) => a - b);
    const samples = processes.filter((sample) => inWindow(sample.at, start, end));
    const peak = (type: string) => Math.max(0, ...samples.map((sample) => sample.rss[type] ?? 0));
    const cpu = (type: string) =>
      samples.length < 2 ? 0 : (samples.at(-1)!.cpu[type] ?? 0) - (samples[0]!.cpu[type] ?? 0);
    return {
      ms: round(end - start),
      longTasks: {
        count: longTasks.length,
        totalMs: round(longTasks.reduce((sum, [, duration]) => sum + duration, 0)),
        maxMs: round(Math.max(0, ...longTasks.map(([, duration]) => duration))),
      },
      // Input to next paint. The page's frames and the worker's WebGL share one GPU process.
      slowInputEvents: {
        count: events.length,
        over200ms: events.filter(([, , duration]) => duration > 200).length,
        maxMs: round(Math.max(0, ...events.map(([, , duration]) => duration))),
      },
      frameGapsOver100ms: {
        count: frameGaps.length,
        maxMs: round(Math.max(0, ...frameGaps.map(([, gap]) => gap))),
      },
      keyRoundTripMs: {
        count: trips.length,
        p50: percentile(trips, 0.5),
        p95: percentile(trips, 0.95),
        max: trips.at(-1) ?? null,
      },
      peakJsHeapMb: mb(Math.max(0, ...samples.map((sample) => sample.heap))),
      peakRssMb: {
        renderer: mb(peak("renderer")),
        gpu: mb(peak("GPU")),
      },
      cpuSeconds: {
        renderer: Math.round(cpu("renderer") * 10) / 10,
        gpu: Math.round(cpu("GPU") * 10) / 10,
      },
    };
  };
  const before = processes.findLast((sample) => sample.at < windowStart);
  const measured = {
    stepBytes: NodeFS.statSync(NodePath.join(folder, stepName)).size,
    model,
    marks: Object.fromEntries(
      Object.entries(marks).map(([name, time]) => [name, time - (marks.reloaded ?? time)]),
    ),
    captureMs:
      marks.thumbnailSaved && marks.firstSceneRequest
        ? marks.thumbnailSaved - marks.firstSceneRequest
        : null,
    workers: workers.map((worker) => ({
      ms: worker.closedAt === null ? null : worker.closedAt - worker.startedAt,
      startedAfterImportMs: worker.startedAt - (marks.thumbnailQueried ?? worker.startedAt),
    })),
    backgroundRequests: geometry
      .filter((entry) => !entry.panel)
      .map((entry) => `${entry.url.replace(/identity=[a-f0-9]+/, "identity=…")} ${entry.bytes}`),
    failedRequests: failed,
    backgroundBytesMb: mb(
      geometry.filter((entry) => !entry.panel).reduce((sum, entry) => sum + entry.bytes, 0),
    ),
    processTypes: [...processTypes],
    before: before
      ? {
          jsHeapMb: mb(before.heap),
          rssMb: { renderer: mb(before.rss.renderer ?? 0), gpu: mb(before.rss.GPU ?? 0) },
        }
      : null,
    duringCapture: summarize(windowStart, windowEnd),
    idle: summarize(windowEnd, idleEnd),
  };
  await shot("measured", async () => measured);

  if (expectation === "thumbnail") {
    run.check("the home card shows a thumbnail", outcome === "done", { outcome });
    run.check("the sidebar icon shows the thumbnail", marks.sidebarImage !== undefined);
    run.check(
      "a render worker made it and then closed",
      workers.length === 1 && workers[0]!.closedAt !== null,
      {
        workers: measured.workers,
      },
    );
  } else {
    run.check("the home card keeps its placeholder", !(await cardImage.isVisible()), { outcome });
    run.check(
      "no geometry was read for a thumbnail",
      geometry.every((entry) => entry.panel),
      {
        requests: geometry.map((entry) => entry.url),
      },
    );
    run.check("no render worker started", workers.length === 0, { workers: measured.workers });
  }
  run.check("the CAD panel never opened to make it", probe.panelSeenAt === null, {
    panelSeenAt: probe.panelSeenAt,
  });

  if (values["open-panel"]) {
    await shot("panel-opened", async (page) => {
      panelOpened = true;
      const opened = Date.now();
      await page.getByRole("button", { name: /^Toggle right panel/ }).click();
      await panel.locator("canvas").first().waitFor({ timeout: 120_000 });
      // The panel has its geometry once it asked for the scene and nothing has been in flight
      // for 3 s.
      await poll(
        () =>
          geometry.some((entry) => entry.panel) &&
          inFlight === 0 &&
          Date.now() - lastSettled > 3_000
            ? true
            : undefined,
        300_000,
        250,
      );
      const panelRequests = geometry.filter((entry) => entry.panel);
      return {
        panelLoadMs: lastSettled - opened,
        panelRequests: panelRequests.map(
          (entry) => `${entry.url.replace(/identity=[a-f0-9]+/, "identity=…")} ${entry.bytes}`,
        ),
        panelBytesMb: mb(panelRequests.reduce((sum, entry) => sum + entry.bytes, 0)),
      };
    });
  }
});
