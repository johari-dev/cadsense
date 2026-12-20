import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { _electron } from "playwright-core";
import { extractElectronArchive } from "./ensure-electron-runtime.mjs";
import { cadSmokeThreads, seedCadSmokeFixture } from "./cad-smoke-fixture.mjs";
import { runExtensionHostSmoke } from "./extension-host-smoke.mjs";

// oxlint-disable-next-line cadsense/no-global-process-runtime -- Standalone acceptance harness owns its process.
const hostPlatform = NodeOS.platform();
// oxlint-disable-next-line cadsense/no-global-process-runtime -- Standalone acceptance harness owns its process.
const hostArchitecture = NodeOS.arch();
// Disposable x64 runners have no usable GPU. This opt-in is confined to trusted generated fixtures;
// it does not alter the shipped app's graphics policy or establish hardware performance results.
const softwareGraphics = process.env.GITHUB_ACTIONS === "true" && hostArchitecture === "x64";

const { values } = NodeUtil.parseArgs({
  options: {
    artifact: { type: "string" },
    executable: { type: "string" },
    output: { type: "string" },
    video: { type: "boolean", default: false },
    // The browser extension host's part registers it with the user's browsers (on Windows in the
    // registry, on macOS in ~/Library). It puts back what it found, but runs outside CI only
    // with this flag.
    "allow-browser-registration": { type: "boolean", default: false },
  },
});
if (Boolean(values.artifact) === Boolean(values.executable))
  throw new Error("Provide exactly one --artifact or --executable");
if (hostPlatform === "darwin" && process.env.GITHUB_ACTIONS !== "true")
  throw new Error(
    "macOS smoke runs require a disposable GitHub runner; do not touch a local app profile",
  );
const checkExtensionHost =
  process.env.GITHUB_ACTIONS === "true" || values["allow-browser-registration"];
if (!checkExtensionHost)
  console.log(
    "Skipping the extension host part: it registers the host with this machine's browsers. Run it in CI, or pass --allow-browser-registration.",
  );

const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cadsense-cad-package-"));
const output = NodePath.resolve(values.output ?? NodePath.join(directory, "evidence"));
await NodeFSP.mkdir(output, { recursive: true });
const baseDir = NodePath.join(directory, "app-state");
await NodeFSP.mkdir(baseDir);
let executablePath = values.executable ? NodePath.resolve(values.executable) : null;
/** The AppImage file, when the artifact is one. The app runs extracted, and registers this. */
let appImage;
if (values.artifact) {
  const artifact = NodePath.resolve(values.artifact);
  if (artifact.endsWith(".AppImage")) appImage = artifact;
  const unpacked = NodePath.join(directory, "package");
  await NodeFSP.mkdir(unpacked);
  if (artifact.endsWith(".AppImage")) {
    await NodeFSP.chmod(artifact, 0o755);
    const result = NodeChildProcess.spawnSync(artifact, ["--appimage-extract"], {
      cwd: unpacked,
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(`Could not extract AppImage: ${result.stderr}`);
    executablePath = NodePath.join(unpacked, "squashfs-root", "AppRun");
  } else {
    extractElectronArchive(artifact, unpacked);
    const entries = await NodeFSP.readdir(unpacked);
    if (hostPlatform === "darwin") {
      const bundles = entries.filter((name) => name.endsWith(".app"));
      NodeAssert.equal(bundles.length, 1, "Expected one packaged Mac app");
      const binaries = NodePath.join(unpacked, bundles[0], "Contents", "MacOS");
      const names = await NodeFSP.readdir(binaries);
      NodeAssert.equal(names.length, 1, "Expected one Mac app executable");
      executablePath = NodePath.join(binaries, names[0]);
    } else {
      const names = entries.filter((name) => /^Cadsense.*\.exe$/i.test(name));
      NodeAssert.equal(names.length, 1, "Expected one packaged Windows app");
      executablePath = NodePath.join(unpacked, names[0]);
    }
  }
}
NodeAssert.ok(executablePath);
const env = {
  ...process.env,
  CADSENSE_HOME: baseDir,
  APPDATA: NodePath.join(directory, "electron-profile"),
  LOCALAPPDATA: NodePath.join(directory, "electron-local"),
  XDG_CONFIG_HOME: NodePath.join(directory, "electron-config"),
  CADSENSE_DISABLE_AUTO_UPDATE: "true",
  // The CAD launches register no extension host. On Windows that writes the user's registry,
  // which nothing here puts back, and the extension host part then found that registration in
  // place of its own (`extension-host-smoke.mjs` turns registration on for its launch).
  CADSENSE_REGISTER_EXTENSION_HOST: "0",
};
delete env.VITE_DEV_SERVER_URL;
delete env.CADSENSE_PORT;
delete env.ELECTRON_RUN_AS_NODE;
let application;
const errors = [];
const report = {
  platform: hostPlatform,
  architecture: hostArchitecture,
  graphics: softwareGraphics ? "CI SwiftShader" : "default platform graphics",
  executablePath,
  baseDir,
  steps: [],
};
const launch = async (record = false) => {
  application = await _electron.launch({
    executablePath,
    env,
    cwd: directory,
    timeout: 45_000,
    ...(record && values.video
      ? { recordVideo: { dir: output, size: { width: 1024, height: 768 } } }
      : {}),
    args: softwareGraphics
      ? ["--use-gl=angle", "--use-angle=swiftshader-webgl", "--enable-unsafe-swiftshader"]
      : [],
  });
  console.log(`CAD smoke Electron PID: ${application.process().pid}`);
  const page = await application.firstWindow({ timeout: 45_000 });
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.getByTestId("sidebar-add-project-trigger").waitFor();
  NodeAssert.equal(
    await application.evaluate(({ app }) => app.isPackaged),
    true,
    "Must exercise a packaged app",
  );
  return page;
};
const close = async () => {
  const current = application;
  application = undefined;
  if (current) await current.close();
};
const rightPanelToggle = (page) =>
  page.getByRole("button", { name: "Toggle right panel", exact: true });
// The chip over the model reads "Parts" until the view hides, isolates, ghosts or highlights one.
const partsChip = (page) => page.getByRole("button", { name: /^(Parts$|View changes: )/ });
/** Waits for the open CAD panel to show a loaded model with its toolbar and parts chip. */
const waitCad = async (page) => {
  await page.getByRole("toolbar", { name: "CAD camera views", exact: true }).waitFor();
  await page.locator("canvas").waitFor();
  await page
    .getByRole("button", { name: "Exploded view", exact: true })
    .waitFor({ state: "visible" });
  await partsChip(page).waitFor();
};
/**
 * Opens a thread and waits for its CAD. The first visit to a thread opens the panel by itself, and
 * a restart reopens a panel that was open, so there is nothing to click.
 */
const openThreadCad = async (page, threadId) => {
  await page.getByTestId(`thread-row-${threadId}`).click();
  await waitCad(page);
};
const closeCad = async (page) => {
  await rightPanelToggle(page).click();
  await page.getByRole("region", { name: "CAD panel", exact: true }).waitFor({ state: "detached" });
};
const waitHidden = async (page, name) => {
  await page
    .getByRole("checkbox", { name, exact: true })
    .and(page.locator('[aria-checked="false"]'))
    .waitFor();
};
const waitExplosion = (page, pressed) =>
  page
    .getByRole("button", { name: "Exploded view", exact: true })
    .and(page.locator(`[aria-pressed="${pressed}"]`))
    .waitFor();
/**
 * Where the live camera looks, read once it has stopped moving. The view cube redraws its six
 * face labels from the renderer's camera on every frame, so their transforms are its orientation.
 */
const cameraOrientation = async (page) => {
  const read = () =>
    page
      .getByRole("group", { name: "View cube", exact: true })
      .locator("svg text")
      .evaluateAll((labels) => labels.map((label) => label.getAttribute("transform")).join(" "));
  let previous = await read();
  // A camera move redraws the cube every frame, so three equal reads 200 ms apart mean it is done.
  for (let attempt = 0, unchanged = 0; attempt < 100; attempt++) {
    await page.waitForTimeout(200);
    const current = await read();
    unchanged = current === previous ? unchanged + 1 : 0;
    if (unchanged === 2) return current;
    previous = current;
  }
  throw new Error("The CAD camera never came to rest");
};
try {
  await launch();
  await close();
  await seedCadSmokeFixture(baseDir);
  report.steps.push("initialized isolated backend and seeded offline assembly/multipart fixtures");
  let page = await launch(true);
  let sceneReads = 0;
  page.on("request", (request) => {
    if (request.url().includes("/api/cad-panel/")) sceneReads++;
  });
  await openThreadCad(page, cadSmokeThreads[0]);
  // The viewer's backdrop is the theme's panel surface (--cad-viewport-background in index.css).
  const surface = "--app-theme-surface";
  const isometric = await cameraOrientation(page);
  const originalSurface = await page.evaluate(
    (name) => ({
      value: document.documentElement.style.getPropertyValue(name),
      priority: document.documentElement.style.getPropertyPriority(name),
    }),
    surface,
  );
  try {
    await page.evaluate(
      (name) => document.documentElement.style.setProperty(name, "#223344"),
      surface,
    );
    await page.waitForFunction(() => {
      const gl = document.querySelector('canvas[aria-label="CAD viewer"]')?.getContext("webgl2");
      if (!gl) return false;
      const clear = gl.getParameter(gl.COLOR_CLEAR_VALUE);
      return [34, 51, 68].every((channel, index) => Math.abs(clear[index] * 255 - channel) < 1);
    });
    NodeAssert.equal(
      await cameraOrientation(page),
      isometric,
      "A palette change must not move the CAD camera",
    );
  } finally {
    await page.evaluate(
      ({ name, value, priority }) => {
        if (value) document.documentElement.style.setProperty(name, value, priority);
        else document.documentElement.style.removeProperty(name);
      },
      { name: surface, ...originalSurface },
    );
  }
  report.steps.push("CAD follows the app palette without changing its camera");
  // The cube's faces are pointer targets drawn in SVG; its keyboard buttons apply the same views.
  await page
    .getByRole("group", { name: "View cube", exact: true })
    .getByRole("button", { name: "Front view", exact: true })
    .press("Enter");
  const explosion = page.getByRole("button", { name: "Exploded view", exact: true });
  await explosion.click();
  await waitExplosion(page, true);
  const front = await cameraOrientation(page);
  NodeAssert.notEqual(front, isometric, "The front view must turn the camera");
  await partsChip(page).click();
  const componentA = page.getByRole("checkbox", { name: "Show Component A", exact: true });
  await componentA.waitFor();
  await page.getByRole("button", { name: "Collapse Nested assembly", exact: true }).click();
  await componentA.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Expand Nested assembly", exact: true }).click();
  await componentA.click();
  await waitHidden(page, "Show Component A");
  await page.screenshot({ path: NodePath.join(output, "assembly.png") });
  report.steps.push("assembly camera, explosion, nested component visibility");
  const readsBeforeThread = sceneReads;
  await page.evaluate(() => {
    window.__cadWarmCanvas = new WeakRef(document.querySelector("canvas"));
  });
  await openThreadCad(page, cadSmokeThreads[1]);
  await waitExplosion(page, false);
  NodeAssert.equal(
    sceneReads,
    readsBeforeThread,
    "Threads sharing a warm snapshot must not read CAD assets again",
  );
  NodeAssert.equal(
    await page.evaluate(() => document.querySelector("canvas") === window.__cadWarmCanvas.deref()),
    true,
    "Thread switches must reuse the visible renderer",
  );
  await page.evaluate(() => {
    delete window.__cadWarmCanvas;
  });
  report.steps.push("thread switching reuses the same warm renderer without asset reads");
  await page.getByRole("combobox", { name: "CAD scene", exact: true }).click();
  await page.getByRole("option", { name: "Offline multipart", exact: true }).click();
  await waitCad(page);
  await partsChip(page).click();
  await page.getByRole("checkbox", { name: "Show Studio body A", exact: true }).waitFor();
  await page.getByRole("checkbox", { name: "Show Studio body B", exact: true }).click();
  await waitHidden(page, "Show Studio body B");
  NodeAssert.ok(
    sceneReads > readsBeforeThread,
    "A scene shown for the first time must read its assets",
  );
  await page.screenshot({ path: NodePath.join(output, "multipart.png") });
  report.steps.push("multipart root, per-body visibility, independent thread state");
  const readsBeforeReturn = sceneReads;
  await page.getByTestId(`thread-row-${cadSmokeThreads[0]}`).click();
  await waitExplosion(page, true);
  // The other thread's scene and hidden body left this thread's own hidden component alone.
  await page.getByRole("button", { name: "View changes: 1 hidden", exact: true }).waitFor();
  NodeAssert.equal(
    sceneReads,
    readsBeforeReturn,
    "Returning to a cached scene must not read assets again",
  );
  await page.getByRole("combobox", { name: "CAD scene", exact: true }).click();
  await page
    .getByRole("option", { name: "Offline assembly", exact: true, selected: true })
    .waitFor();
  await page.keyboard.press("Escape");
  report.steps.push("returning to a cached scene keeps the thread's view and reads no assets");
  await close();
  page = await launch(true);
  await openThreadCad(page, cadSmokeThreads[0]);
  await waitExplosion(page, true);
  await page.getByRole("button", { name: "View changes: 1 hidden", exact: true }).waitFor();
  NodeAssert.equal(
    await cameraOrientation(page),
    front,
    "A restart must keep the thread's front view",
  );
  await page.screenshot({ path: NodePath.join(output, "reopened.png") });
  report.steps.push("offline application restart retained thread CAD view");
  const cdp = await page.context().newCDPSession(page);
  const documentKeyListeners = async () => {
    const { result } = await cdp.send("Runtime.evaluate", {
      expression: "document",
      objectGroup: "cad-cleanup-check",
    });
    try {
      const { listeners } = await cdp.send("DOMDebugger.getEventListeners", {
        objectId: result.objectId,
      });
      return listeners.filter((listener) => listener.type === "keydown" && listener.useCapture)
        .length;
    } finally {
      await cdp.send("Runtime.releaseObjectGroup", { objectGroup: "cad-cleanup-check" });
    }
  };
  try {
    await closeCad(page);
    const before = await documentKeyListeners();
    await page.evaluate(() => {
      window.__cadClosedCanvases = [];
    });
    let open = 0;
    for (let cycle = 0; cycle < 3; cycle++) {
      await rightPanelToggle(page).click();
      await waitCad(page);
      await page.evaluate(() => {
        window.__cadClosedCanvases.push(new WeakRef(document.querySelector("canvas")));
      });
      open = await documentKeyListeners();
      await closeCad(page);
    }
    const after = await documentKeyListeners();
    report.documentKeyListeners = { before, open, after };
    NodeAssert.ok(open > before, "An open CAD viewer must hold its document key listener");
    NodeAssert.equal(after, before, "Closed CAD viewers must release document key listeners");
    await cdp.send("HeapProfiler.collectGarbage");
    report.warmClosedCanvases = await page.evaluate(
      () =>
        new Set(window.__cadClosedCanvases.map((reference) => reference.deref()).filter(Boolean))
          .size,
    );
    NodeAssert.ok(report.warmClosedCanvases <= 1, "Only one reserved visible canvas may stay warm");
  } finally {
    await page.evaluate(() => {
      delete window.__cadClosedCanvases;
    });
    await cdp.detach();
  }
  report.steps.push("repeated CAD close/reopen releases document listeners");
  const threadUrl = page.url();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("link", { name: "Appearance", exact: true }).click();
  for (const name of ["Show permission settings", "Show context window indicator"]) {
    const toggle = settings.getByRole("switch", { name, exact: true });
    await toggle.waitFor();
    NodeAssert.equal(await toggle.getAttribute("aria-checked"), "false", `${name} defaults off`);
  }
  await page.screenshot({ path: NodePath.join(output, "appearance.png") });
  report.steps.push("appearance defaults hide permission/context controls");
  // Settings is an overlay on the thread. Its tabs replace history, so closing it goes back to
  // the thread as it was.
  await settings.getByRole("button", { name: "Close settings", exact: true }).click();
  await settings.waitFor({ state: "detached" });
  NodeAssert.equal(page.url(), threadUrl, "Closing settings must return to the thread");
  await page.getByTestId("composer-editor").waitFor();
  await page.getByTestId("sidebar-add-project-trigger").click();
  const addProject = page.getByRole("dialog", { name: "Add project", exact: true });
  await addProject.waitFor();
  for (const kind of ["CAD file", "Onshape document", "Folder"])
    await addProject.getByRole("button", { name: new RegExp(`^${kind}\\b`) }).waitFor();
  await page.screenshot({ path: NodePath.join(output, "add-project.png") });
  await addProject.getByRole("button", { name: "Close", exact: true }).click();
  await addProject.waitFor({ state: "hidden" });
  await page.getByTestId("composer-editor").waitFor();
  await page.screenshot({ path: NodePath.join(output, "composer.png") });
  report.steps.push(
    "Add project offers CAD file, Onshape document and folder projects, and closes back to chat",
  );
  NodeAssert.deepEqual(errors, [], "Renderer must not raise page errors");
  await close();
  if (checkExtensionHost) {
    // A launch of its own, with the extension companion on, on a new data folder.
    report.extensionHost = await runExtensionHostSmoke({
      platform: hostPlatform,
      executablePath,
      appImage,
      env,
      output,
    });
    report.steps.push(
      "the extension companion wrote server.json and a host manifest, and its launcher, started as a browser starts it, answered with the running server",
    );
  } else report.extensionHost = "skipped: outside CI without --allow-browser-registration";
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = String(error);
  if (error?.extensionHost) report.extensionHost = error.extensionHost;
  const page = application?.windows()[0];
  if (page) {
    report.visibleText = (
      await page
        .locator("body")
        .innerText()
        .catch(() => "")
    ).slice(0, 12_000);
    await page.screenshot({ path: NodePath.join(output, "failure.png") }).catch(() => undefined);
  }
  throw error;
} finally {
  await close();
  await NodeFSP.writeFile(NodePath.join(output, "result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
