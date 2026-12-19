// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check of the Plate export panel. Starts the dev server and web app on a fresh data
 * directory, makes a local CAD project from the dm1 STEP fixture, and drives headless Chromium on
 * the project's draft, so no chat turn runs. The project's copy of the fixture names the nuts
 * "spacer", which makes them plates: hex outlines with a hole.
 *
 *   1. Exports one spacer from the parts list. The panel's only text must be the plate's name, its
 *      controls, and the warning to check the file. Export DXF must download a file that ezdxf
 *      reads as R12 with no audit errors, with the outline and hole on their layers and the
 *      plate's extents.
 *   2. Presses Open in Fusion with the add-in's address refused, as on a computer without Fusion.
 *      The panel must offer the add-in, not an error, and Download add-in must give a zip of the
 *      CadsenseBridge folder whose API matches the web app's.
 *   3. Answers the add-in's address with an older API: the panel must ask for the new add-in and
 *      send nothing. Then with the current API: Try again must post the plate's geometry with no
 *      toolpath settings, and the button must mark the plate opened.
 *   4. Exports every plate in the assembly as one zip: one DXF per plate, each read cleanly.
 *   5. The preview and the warning must not move between the plate's states, or between a
 *      group's plates.
 *   6. The page must log no errors besides the refused requests to the absent add-in.
 *
 * The add-in's address (127.0.0.1:27190) is answered inside the browser, so a Fusion running on
 * this computer is never reached.
 *
 *   node apps/server/scripts/cad-plate-export-e2e.ts --out .cadsense/e2e/cad-plate-export-$(date +%s)
 *
 * Evidence under --out:
 *
 *   NN-*.png       a screenshot after each step
 *   downloads/     every file the panel downloaded: the DXFs, the plates zip, the add-in zip
 *   bridge.json    what the add-in's address received
 *   dev.log        dev runner, server, and web output
 *   summary.json   the checks, with each DXF's ezdxf report in their details
 *
 * ezdxf runs through `uv run --with ezdxf==1.4.2`, so uv must be on PATH. Chromium comes from
 * CADSENSE_CHROMIUM_PATH or Playwright's browser cache.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Page } from "playwright-core";
import { isolatedCliEnv, parseE2eArgs, repo, runE2e } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const stepName = "exports/dm1-id-214.stp";
const folder = NodePath.join(out, "bracket-rig");
const downloads = NodePath.join(out, "downloads");
const tools = NodePath.join(out, "tools");
for (const dir of [NodePath.join(folder, "exports"), downloads, tools])
  NodeFS.mkdirSync(dir, { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(folder, stepName),
  NodeFS.readFileSync(
    NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
    "utf8",
  )
    .replace(/'((?:Main:)?)bolt/g, "'$1axle")
    .replace(/'((?:Main:)?)nut/g, "'$1spacer"),
);

const BRIDGE_PORT = 27190;
const webApi = Number(
  /const BRIDGE_API = (\d+);/.exec(
    NodeFS.readFileSync(NodePath.join(repo, "apps/web/src/cad/cam/fusion.ts"), "utf8"),
  )?.[1],
);

// Reads DXFs (and zips of them) with ezdxf and prints one JSON report per file. It lives apart
// from the downloads and runs isolated (-I), so nothing downloaded can shadow a module.
const READER = NodePath.join(tools, "read_dxf.py");
NodeFS.writeFileSync(
  READER,
  `import io, json, sys, zipfile
import ezdxf
from ezdxf import bbox

def report(name, data):
    doc = ezdxf.read(io.StringIO(data.decode()))
    auditor = doc.audit()
    layers = {}
    for e in doc.modelspace():
        layers.setdefault(e.dxf.layer, {}).setdefault(e.dxftype(), 0)
        layers[e.dxf.layer][e.dxftype()] += 1
    box = bbox.extents(doc.modelspace())
    return {"name": name, "version": doc.dxfversion, "errors": len(auditor.errors),
            "layers": layers, "size": [box.size.x, box.size.y] if box.has_data else None}

path = sys.argv[1]
if path.endswith(".zip"):
    with zipfile.ZipFile(path) as z:
        print(json.dumps([report(n, z.read(n)) for n in z.namelist()]))
else:
    print(json.dumps([report(path, open(path, "rb").read())]))
`,
);
interface DxfReport {
  readonly name: string;
  readonly version: string;
  readonly errors: number;
  readonly layers: Record<string, Record<string, number>>;
  readonly size: readonly [number, number] | null;
}
const readDxf = (path: string): DxfReport[] =>
  JSON.parse(
    NodeChildProcess.execFileSync(
      "uv",
      ["run", "--no-project", "--with", "ezdxf==1.4.2", "python", "-I", READER, path],
      { encoding: "utf8" },
    ),
  ) as DxfReport[];

const zipEntries = (path: string): Record<string, string> =>
  JSON.parse(
    NodeChildProcess.execFileSync(
      "python3",
      [
        "-I",
        "-c",
        "import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({n: z.read(n).decode() for n in z.namelist()}))",
        path,
      ],
      { encoding: "utf8" },
    ),
  ) as Record<string, string>;

/**
 * The add-in, answered inside the browser: every request to 127.0.0.1:27190 is routed here, so a
 * real Fusion on this computer is never reached. `api` null refuses the connection, as on a
 * computer without Fusion; otherwise /health answers `api` and each plate posted is recorded.
 */
const bridge: { api: number | null; posts: unknown[] } = { api: null, posts: [] };
const BRIDGE_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Private-Network": "true",
};
const routeBridge = (page: Page) =>
  page.route(`http://127.0.0.1:${BRIDGE_PORT}/**`, async (route) => {
    const request = route.request();
    if (bridge.api === null) return route.abort("connectionrefused");
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: BRIDGE_CORS });
    if (request.url().endsWith("/health"))
      return route.fulfill({ headers: BRIDGE_CORS, json: { ok: true, api: bridge.api } });
    bridge.posts.push(request.postDataJSON());
    return route.fulfill({ headers: BRIDGE_CORS, json: { replaced: false } });
  });

/** Text the panel may show: plate names, its controls, chips, and the one warning. */
const ALLOWED_TEXT = [
  /^Export DXF$/,
  /^Open in Fusion$/,
  /^\d+\/\d+$/,
  /^\d+× /,
  /^Check the generated file before running it on any machine\.$/,
];

await runE2e(out, async (run) => {
  const { url } = await run.startDevApp({
    home: NodePath.join(out, "home"),
    env: isolatedCliEnv(out),
  });
  const page = await (
    await run.launchChromium()
  ).newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await routeBridge(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    // A request to the absent add-in is refused on purpose in step 2.
    if (message.type() === "error" && !message.location().url.includes(`:${BRIDGE_PORT}`))
      pageErrors.push(`console.error: ${message.text()}`);
  });
  const step = run.screenshotSteps(page);

  const panel = page.getByRole("region", { name: "CAD panel" });
  const parts = page.getByRole("dialog", { name: "View changes and parts" });
  const rows = parts.getByRole("treeitem");
  const exportPanel = page.getByTestId("cad-cam-panel");
  const preview = page.getByTestId("cad-cam-preview");
  const warning = page.getByTestId("cad-cam-warning");
  const setup = page.getByTestId("cad-cam-fusion-setup");

  /** Where the preview and the warning sit; any change between steps is a layout shift. */
  const layout = async () => ({
    preview: await preview.boundingBox(),
    warning: await warning.boundingBox(),
  });
  const layouts: { step: string; box: Awaited<ReturnType<typeof layout>> }[] = [];
  const record = async (name: string) => layouts.push({ step: name, box: await layout() });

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
  /** Saves a download the action starts under downloads/ and returns its path. */
  const saved = async (action: () => Promise<void>) => {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 120_000 }),
      action(),
    ]);
    const path = NodePath.join(downloads, download.suggestedFilename());
    await download.saveAs(path);
    return path;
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

  // The first spacer row, and the first row that offers to export a group's plates.
  let spacerRow = -1;
  let groupRow = -1;
  await step("parts-list", async () => {
    await showModel();
    await showPartsList();
    const names: string[] = [];
    for (let index = 0; index < (await rows.count()); index++) {
      const name = (await rows.nth(index).innerText()).trim().split("\n")[0]!;
      names.push(name);
      if (spacerRow < 0 && /^spacer/i.test(name)) spacerRow = index;
      if (groupRow < 0) {
        await rows.nth(index).click({ button: "right" });
        const offered = page.getByRole("menuitem", { name: "Export plates for CAM" });
        if (await offered.isVisible({ timeout: 2_000 }).catch(() => false)) groupRow = index;
        await parts.getByRole("heading", { name: /Parts/ }).click();
      }
    }
    return { names, spacerRow, groupRow };
  });
  run.check("the parts list has a spacer and a group to export", spacerRow >= 0 && groupRow >= 0, {
    spacerRow,
    groupRow,
  });

  // The plate's size in inches, from the preview's viewBox (the plate plus 0.35" on each side).
  let plateSize: readonly [number, number] = [0, 0];
  let spacerName = "";
  await step("plate-opened", async () => {
    await rows.nth(spacerRow).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Export plate for CAM" }).click();
    await preview.waitFor({ timeout: 120_000 });
    await record("plate-opened");
    const [, , w, h] = ((await preview.getAttribute("viewBox")) ?? "").split(" ").map(Number);
    plateSize = [w! - 0.7, h! - 0.7];
    const lines = (await exportPanel.innerText())
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    spacerName = lines[0] ?? "";
    const extra = lines.slice(1).filter((line) => !ALLOWED_TEXT.some((ok) => ok.test(line)));
    run.check(
      "the panel's only text is the plate's name, its controls, and the warning",
      /^spacer/i.test(spacerName) && extra.length === 0 && (await warning.isVisible()),
      { lines, extra },
    );
    return { lines, plateSize };
  });

  await step("dxf-exported", async () => {
    const path = await saved(() =>
      exportPanel.getByRole("button", { name: "Export DXF", exact: true }).click(),
    );
    const [report] = readDxf(path);
    const fits =
      !!report?.size &&
      report.size.every((extent, axis) => Math.abs(extent - plateSize[axis]!) < 0.01);
    run.check(
      "the DXF reads as R12 with no audit errors, an outline, a hole, and the plate's extents",
      report?.version === "AC1009" &&
        report.errors === 0 &&
        (report.layers.OUTLINE?.POLYLINE ?? 0) === 1 &&
        (report.layers.HOLES?.CIRCLE ?? 0) >= 1 &&
        fits,
      { path, report, plateSize },
    );
    return { path, report };
  });

  await step("fusion-missing", async () => {
    await exportPanel.getByRole("button", { name: "Open in Fusion" }).click();
    await setup.waitFor({ timeout: 15_000 });
    await record("fusion-missing");
    const text = await setup.innerText();
    run.check(
      "without Fusion, Open in Fusion offers the add-in, with no error",
      text.includes("Fusion isn't reachable.") &&
        (await setup.getByRole("button", { name: "Download add-in" }).isVisible()) &&
        (await exportPanel.getByRole("alert").count()) === 0,
      { text },
    );
    return { text };
  });

  await step("addin-downloaded", async () => {
    const path = await saved(() => setup.getByRole("button", { name: "Download add-in" }).click());
    const entries = zipEntries(path);
    const script = entries["CadsenseBridge/CadsenseBridge.py"] ?? "";
    const addinApi = Number(/^API = (\d+)$/m.exec(script)?.[1]);
    run.check(
      "the add-in zip holds the CadsenseBridge folder, at the web app's API",
      Object.keys(entries)
        .filter((name) => !name.endsWith("/"))
        .sort()
        .join() ===
        [
          "CadsenseBridge/CadsenseBridge.manifest",
          "CadsenseBridge/CadsenseBridge.py",
          "CadsenseBridge/README.md",
        ].join() && addinApi === webApi,
      { path, entries: Object.keys(entries), addinApi, webApi },
    );
    return { path };
  });

  await step("fusion-outdated", async () => {
    bridge.api = webApi - 1;
    await setup.getByRole("button", { name: "Try again" }).click();
    await setup.getByText("out of date").waitFor({ timeout: 15_000 });
    run.check(
      "an add-in from another version is asked to update, and gets no plate",
      bridge.posts.length === 0,
      { posts: bridge.posts.length },
    );
  });

  await step("fusion-opened", async () => {
    bridge.api = webApi;
    await setup.getByRole("button", { name: "Try again" }).click();
    await page.getByTestId("cad-cam-fusion-opened").waitFor({ timeout: 30_000 });
    await record("fusion-opened");
    const posted = bridge.posts[0] as
      | { api?: number; key?: string; plate?: { outline?: unknown[]; features?: unknown[] } }
      | undefined;
    NodeFS.writeFileSync(NodePath.join(out, "bridge.json"), JSON.stringify(bridge.posts, null, 2));
    run.check(
      "with the add-in, the plate's geometry goes to Fusion and the button marks it opened",
      bridge.posts.length === 1 &&
        posted?.api === webApi &&
        !!posted.key &&
        (posted.plate?.outline?.length ?? 0) > 2 &&
        (posted.plate?.features?.length ?? 0) >= 1 &&
        !("settings" in (posted as object)) &&
        (await setup.count()) === 0,
      { keys: Object.keys(posted ?? {}) },
    );
  });

  await step("group-exported", async (page) => {
    await page.getByRole("button", { name: /^Back to / }).click();
    await showModel();
    await showPartsList();
    await rows.nth(groupRow).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Export plates for CAM" }).click();
    await preview.waitFor({ timeout: 120_000 });
    const chipButtons = exportPanel.getByRole("button", { name: /^\d+× / });
    const chips = await chipButtons.count();
    // Every plate, so the layout check below sees each one's preview box.
    for (let i = 0; i < chips; i++) {
      await chipButtons.nth(i).click();
      await preview.waitFor();
      await record(`group-plate-${i + 1}`);
    }
    const path = await saved(async () => {
      await exportPanel.getByRole("button", { name: "Export DXF" }).click();
      await page.getByRole("menuitem", { name: /^All \d+ plates \(zip\)$/ }).click();
    });
    const reports = readDxf(path);
    run.check(
      "the group exports one clean R12 DXF per plate in a zip",
      chips > 1 &&
        reports.length === chips &&
        reports.every((r) => r.version === "AC1009" && r.errors === 0 && r.layers.OUTLINE),
      { chips, path, reports },
    );
    return { chips, files: reports.map((r) => r.name) };
  });

  // The single plate's states share one layout, and so do the group's plates.
  const same = (a: (typeof layouts)[number]["box"], b: (typeof layouts)[number]["box"]) =>
    JSON.stringify(a) === JSON.stringify(b);
  const single = layouts.filter((entry) => !entry.step.startsWith("group"));
  const group = layouts.filter((entry) => entry.step.startsWith("group"));
  run.check(
    "the preview and the warning do not move when Fusion answers or the plate changes",
    single.every((entry) => same(entry.box, single[0]!.box)) &&
      group.every((entry) => same(entry.box, group[0]!.box)),
    { layouts },
  );

  run.check("the page logged no errors", pageErrors.length === 0, { pageErrors });
});
