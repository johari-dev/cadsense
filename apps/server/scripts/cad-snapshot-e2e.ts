// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check of CAD snapshots through the real app. Starts the dev server and web app on a
 * fresh data directory, imports a STEP file as a local CAD project, turns on the cadSnapshots
 * setting, path traces the view from the CAD toolbar's Snapshot button, and saves the PNG.
 * Keeps under --out:
 *
 *   snapshot.png    the saved snapshot, as Save PNG wrote it
 *   NN-*.png        a screenshot after each step
 *   dev.log         dev runner, server, and web output
 *   summary.json    checks, step timings, sample counts, and the PNG's size and pixel statistics
 *
 *   node apps/server/scripts/cad-snapshot-e2e.ts --out .cadsense/e2e/cad-snapshot-$(date +%s) \
 *     [--step path/to/model.step] [--cdp http://127.0.0.1:9333]
 *
 * --step defaults to the dm1 fixture in src/localCad/testFixtures. The snapshot needs a real GPU:
 * on SwiftShader the path tracer takes Chromium's GPU process down, so the run stops early when the
 * only WebGPU adapter is a CPU one. On a Mac, headless Chromium uses the GPU. Elsewhere, start a
 * Chromium with a GPU and --remote-debugging-port, and pass its address as --cdp. From WSL, a
 * Windows Chrome works with mirrored networking:
 *
 *   chrome.exe --headless=new --remote-debugging-port=9333 --user-data-dir=C:\Temp\cdp-profile
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { chromium, type Page } from "playwright-core";
import { parseE2eArgs, poll, repo, runE2e } from "./e2e-harness.ts";

const { values, out } = parseE2eArgs("--out <dir> [--step <file>] [--cdp <url>]", {
  step: { type: "string" },
  cdp: { type: "string" },
});
const source = NodePath.resolve(
  values.step ?? NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
);
const stepName = `exports/${NodePath.basename(source)}`;
const folder = NodePath.join(out, "model");
NodeFS.mkdirSync(NodePath.join(folder, "exports"), { recursive: true });
NodeFS.copyFileSync(source, NodePath.join(folder, stepName));

await runE2e(out, async (run) => {
  const { url } = await run.startDevApp({ home: NodePath.join(out, "home") });
  const viewport = { width: 1440, height: 900 };
  let page: Page;
  if (values.cdp) {
    const browser = await chromium.connectOverCDP(values.cdp);
    const context = await browser.newContext({ viewport, acceptDownloads: true });
    run.defer(() => context.close());
    page = await context.newPage();
  } else page = await (await run.launchChromium(["--enable-unsafe-webgpu"])).newPage({ viewport });
  // Save PNG clicks a download link to a blob. A browser driven over CDP saves downloads on its
  // own machine, so the run keeps each link's blob URL and reads the bytes from the page instead.
  await page.addInitScript(`
    globalThis.__cadsenseDownloads = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) globalThis.__cadsenseDownloads.push({ href: this.href, name: this.download });
      return click.call(this);
    };
  `);
  // navigator.gpu exists only in a secure context, so ask from the app's own origin.
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const adapter = String(
    await page
      .evaluate(
        `navigator.gpu?.requestAdapter().then((found) =>
          found ? found.info.vendor + " " + found.info.architecture + " " + found.info.description : "none")`,
      )
      .catch(() => "none"),
  );
  if (adapter === "none" || /swiftshader|llvmpipe/i.test(adapter))
    throw new Error(`No GPU WebGPU adapter (found: ${adapter}). Pass --cdp to a GPU Chromium.`);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  // Console errors and warnings explain a lost context or a failed render; kept as evidence.
  const consoleLines: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning")
      consoleLines.push(`${message.type()}: ${message.text().slice(0, 400)}`);
  });
  run.defer(() =>
    NodeFS.writeFileSync(NodePath.join(out, "console.txt"), `${consoleLines.join("\n")}\n`),
  );
  const step = run.screenshotSteps(page);
  const panel = page.getByRole("region", { name: "CAD panel" });
  const snapshotButton = panel.getByRole("button", { name: "Snapshot", exact: true });
  const dialog = page.getByRole("dialog", { name: "Snapshot" });
  const status = dialog.getByRole("status");
  const samples = async () => Number((await status.innerText()).match(/(\d+) \/ 512/)?.[1] ?? 0);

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
  });
  await step("model-shown", async (page) => {
    // The draft's right panel shows the project's CAD. It can start closed while the draft loads.
    for (let attempt = 0; !(await panel.isVisible()); attempt++) {
      if (attempt === 30) throw new Error("The draft's right panel never showed its CAD");
      const toggle = page.getByRole("button", { name: /^Toggle right panel/ });
      if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
      await panel.waitFor({ timeout: 1_000 }).catch(() => {});
    }
    await panel.getByRole("button", { name: "Fit to view" }).waitFor({ timeout: 180_000 });
    await page.waitForTimeout(2000);
  });
  run.check("Snapshot stays hidden while the setting is off", !(await snapshotButton.isVisible()));

  await step("setting-on", async (page) => {
    const draft = new URL(page.url());
    await page.goto(`${draft.origin}${draft.pathname}?settings=appearance`, {
      waitUntil: "networkidle",
    });
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("switch", { name: "Show CAD snapshots" }).click();
    await settings.getByRole("button", { name: "Close settings" }).click();
    await settings.waitFor({ state: "detached" });
    await snapshotButton.waitFor({ timeout: 60_000 });
  });

  const started = Date.now();
  const trace: Array<{ ms: number; samples: number }> = [];
  await step("snapshot-rendering", async () => {
    await snapshotButton.click();
    await dialog.waitFor();
    const first = await poll(async () => ((await samples()) >= 1 ? true : undefined), 120_000, 250);
    if (!first) throw new Error(`No samples arrived: ${await status.innerText()}`);
    trace.push({ ms: Date.now() - started, samples: await samples() });
    return { status: await status.innerText() };
  });
  await step("snapshot-finished", async () => {
    await poll(
      async () => {
        trace.push({ ms: Date.now() - started, samples: await samples() });
        return (await status.getAttribute("data-state")) === "done" ? true : undefined;
      },
      600_000,
      1000,
    );
    return { status: await status.innerText(), ms: Date.now() - started, trace };
  });
  run.check(
    "the snapshot reaches 512 samples",
    (await status.innerText()).includes("512 samples"),
    {
      status: await status.innerText(),
    },
  );
  const label = await dialog.innerText();
  const [width, height] = (label.match(/(\d+)×(\d+)/)?.slice(1) ?? []).map(Number);
  const png = NodePath.join(out, "snapshot.png");
  // The last downloaded PNG, read back in the page: its bytes, its size, and the brightness of
  // its middle and a corner. A blank or uniform image means the WebGPU canvas was read after it
  // was presented; a snapshot without the model would look like its own backdrop corner.
  const readDownload = `(async () => {
    const link = globalThis.__cadsenseDownloads.at(-1);
    if (!link) return undefined;
    const blob = await (await fetch(link.href)).blob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const bitmap = await createImageBitmap(blob);
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d", { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0);
    const luminance = (x, y, w, h) => {
      const data = context.getImageData(x, y, w, h).data;
      let sum = 0, squares = 0;
      for (let i = 0; i < data.length; i += 4) {
        const l = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        sum += l;
        squares += l * l;
      }
      const mean = sum / (data.length / 4);
      return { mean, deviation: Math.sqrt(squares / (data.length / 4) - mean * mean) };
    };
    const w = bitmap.width, h = bitmap.height;
    return {
      name: link.name,
      base64: btoa(binary),
      width: w,
      height: h,
      whole: luminance(0, 0, w, h),
      center: luminance(Math.floor(w * 0.3), Math.floor(h * 0.3), Math.floor(w * 0.4), Math.floor(h * 0.4)),
      corner: luminance(0, 0, Math.floor(w * 0.1), Math.floor(h * 0.1)),
    };
  })()`;
  type Tone = { mean: number; deviation: number };
  type Download = {
    name: string;
    base64: string;
    width: number;
    height: number;
    whole: Tone;
    center: Tone;
    corner: Tone;
  };
  let image: Download | undefined;
  await step("snapshot-saved", async (page) => {
    await dialog.getByRole("button", { name: "Save PNG" }).click();
    image = await poll(
      async () => (await page.evaluate(readDownload)) as Download | undefined,
      30_000,
    );
    if (!image) throw new Error("Save PNG started no download");
    NodeFS.writeFileSync(png, Buffer.from(image.base64, "base64"));
    return { name: image.name, bytes: NodeFS.statSync(png).size };
  });
  if (!image) throw new Error("Save PNG started no download");
  // The default size is 16:9 whatever the viewer's shape; a tall CAD panel once made it portrait.
  run.check(
    "the PNG is 1920x1080, as the panel shows",
    image.width === 1920 && image.height === 1080 && width === 1920 && height === 1080,
    { panel: { width, height }, png: { width: image.width, height: image.height } },
  );
  run.check("the PNG is a rendered image, not blank", image.whole.deviation > 8, image.whole);
  run.check(
    "the model sits in the middle, unlike the backdrop corner",
    Math.abs(image.center.mean - image.corner.mean) > 4 ||
      image.center.deviation > 2 * image.corner.deviation + 2,
    { center: image.center, corner: image.corner },
  );

  await step("snapshot-closed", async () => {
    await snapshotButton.click();
    await dialog.waitFor({ state: "detached" });
    await panel.locator("canvas").first().waitFor();
  });
  run.check("no page errors", pageErrors.length === 0, { pageErrors });
});
