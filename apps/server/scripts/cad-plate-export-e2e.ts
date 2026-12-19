// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check of the Plate export panel. Starts the dev server and web app on a fresh data
 * directory, makes a local CAD project from the dm1 STEP fixture, and drives headless Chromium on
 * the project's draft, so no chat turn runs. The project's copy of the fixture names the nuts
 * "spacer", which makes them plates: hex outlines with a hole.
 *
 *   1. Exports one spacer from the parts list. The panel must show the plate and its DXF layers,
 *      and Export DXF must download a file that ezdxf reads as R12 with no audit errors, with the
 *      outline and hole on their layers and extents inside the plate's size.
 *   2. Presses Open in Fusion with nothing on the add-in's port, as on a computer without Fusion.
 *      The panel must show setup steps, not an error, and Download add-in must give a zip of the
 *      CadsenseBridge folder whose API matches the web app's.
 *   3. Starts a stand-in add-in on 127.0.0.1:27190 that answers an older API: the panel must ask
 *      for the new add-in and send nothing. Then the stand-in answers the current API: Try again
 *      must post the plate's geometry with no toolpath settings, and the panel must say Fusion
 *      opened it with an empty setup.
 *   4. Exports every plate in the assembly as one zip: one DXF per plate, each read cleanly.
 *   5. The page must log no errors besides the refused requests to the absent add-in.
 *
 *   node apps/server/scripts/cad-plate-export-e2e.ts --out .cadsense/e2e/cad-plate-export-$(date +%s)
 *
 * Evidence under --out:
 *
 *   NN-*.png       a screenshot after each step
 *   downloads/     every file the panel downloaded: the DXFs, the plates zip, the add-in zip
 *   bridge.json    what the stand-in add-in received
 *   dev.log        dev runner, server, and web output
 *   summary.json   the checks, with each DXF's ezdxf report in their details
 *
 * Nothing may listen on 127.0.0.1:27190 when it starts: quit Fusion, or stop its Cadsense Bridge
 * add-in, first. Otherwise step 2 reaches the real add-in and Fusion opens the spacer.
 *
 * ezdxf runs through `uv run --with ezdxf==1.4.2`, so uv must be on PATH. Chromium comes from
 * CADSENSE_CHROMIUM_PATH or Playwright's browser cache.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import { isolatedCliEnv, parseE2eArgs, repo, runE2e, waitFor } from "./e2e-harness.ts";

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

/** A stand-in for the Fusion add-in: answers /health with `api` and records each plate posted. */
const bridge = { api: 0, posts: [] as unknown[] };
const startBridge = () =>
  new Promise<NodeHttp.Server>((resolve, reject) => {
    const server = NodeHttp.createServer((request, response) => {
      response.setHeader("Access-Control-Allow-Origin", "*");
      response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type");
      response.setHeader("Access-Control-Allow-Private-Network", "true");
      response.setHeader("Content-Type", "application/json");
      if (request.method === "OPTIONS") return void response.writeHead(204).end();
      if (request.url === "/health")
        return void response.end(JSON.stringify({ ok: true, api: bridge.api }));
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      request.on("end", () => {
        bridge.posts.push(JSON.parse(body));
        response.end(JSON.stringify({ replaced: false }));
      });
    });
    server.once("error", reject);
    server.listen(BRIDGE_PORT, "127.0.0.1", () => resolve(server));
  });

// Step 2 needs the add-in's port empty, and the stand-in in step 3 needs to bind it.
const portTaken = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, {
  signal: AbortSignal.timeout(2000),
}).then(
  () => true,
  () => false,
);
if (portTaken) {
  console.error(
    `Something answers on 127.0.0.1:${BRIDGE_PORT}, likely Fusion with the Cadsense Bridge add-in. Quit Fusion or stop the add-in, then run this again.`,
  );
  process.exit(1);
}

await runE2e(out, async (run) => {
  const { url } = await run.startDevApp({
    home: NodePath.join(out, "home"),
    env: isolatedCliEnv(out),
  });
  const page = await (
    await run.launchChromium()
  ).newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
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
  const layers = page.getByTestId("cad-cam-layers");
  const setup = page.getByTestId("cad-cam-fusion-setup");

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

  let plateSize: readonly [number, number] = [0, 0];
  await step("plate-opened", async () => {
    await rows.nth(spacerRow).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Export plate for CAM" }).click();
    await preview.waitFor({ timeout: 120_000 });
    const header = (await exportPanel.innerText()).split("\n").slice(0, 2);
    const size = /([\d.]+) × ([\d.]+) × ([\d.]+) in/.exec(header[1] ?? "");
    plateSize = [Number(size?.[2]), Number(size?.[3])];
    const layerText = await layers.innerText();
    run.check(
      "the spacer shows as a plate with OUTLINE and HOLES layers",
      !!size && layerText.includes("OUTLINE") && layerText.includes("HOLES"),
      { header, layerText },
    );
    return { header, layerText };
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
    const text = await setup.innerText();
    run.check(
      "without Fusion, Open in Fusion shows setup steps and points to the DXF, with no error",
      text.includes("can't reach Fusion") &&
        text.includes("Export DXF works with any") &&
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

  const server = await startBridge();
  // Chromium keeps its connections to the bridge open, and close() waits for them.
  run.defer(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  await step("fusion-outdated", async () => {
    bridge.api = webApi - 1;
    await setup.getByRole("button", { name: "Try again" }).click();
    await setup.getByText("out of date").waitFor({ timeout: 15_000 });
    run.check(
      "an add-in from another version is asked to update, and gets no plate",
      bridge.posts.length === 0,
      {
        posts: bridge.posts.length,
      },
    );
  });

  await step("fusion-opened", async () => {
    bridge.api = webApi;
    await setup.getByRole("button", { name: "Try again" }).click();
    const status = await waitFor("the Fusion status", async () => {
      const shown = page.getByTestId("cad-cam-fusion");
      return (await shown.isVisible()) && (await shown.innerText()).includes("Opened")
        ? await shown.innerText()
        : undefined;
    });
    const posted = bridge.posts[0] as
      | { api?: number; key?: string; plate?: { outline?: unknown[]; features?: unknown[] } }
      | undefined;
    NodeFS.writeFileSync(NodePath.join(out, "bridge.json"), JSON.stringify(bridge.posts, null, 2));
    run.check(
      "with the add-in, the plate's geometry goes to Fusion with no toolpath settings",
      bridge.posts.length === 1 &&
        posted?.api === webApi &&
        !!posted.key &&
        (posted.plate?.outline?.length ?? 0) > 2 &&
        (posted.plate?.features?.length ?? 0) >= 1 &&
        !("settings" in (posted as object)) &&
        status.includes("empty setup"),
      { status, keys: Object.keys(posted ?? {}) },
    );
    return { status };
  });

  await step("group-exported", async (page) => {
    await page.getByRole("button", { name: /^Back to / }).click();
    await showModel();
    await showPartsList();
    await rows.nth(groupRow).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Export plates for CAM" }).click();
    await preview.waitFor({ timeout: 120_000 });
    const chips = await exportPanel.getByRole("button", { name: /^\d+× / }).count();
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

  run.check("the page logged no errors", pageErrors.length === 0, { pageErrors });
});
