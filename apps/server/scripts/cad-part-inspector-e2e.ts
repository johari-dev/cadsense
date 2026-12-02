// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check of the CAD viewer's part hover readout and part inspector. Starts the dev server
 * and web app on a fresh data directory, adds a local CAD project from the STEP fixture through the
 * UI, and drives headless Chromium through the real renderer:
 *
 *   1. Hovering a part names it in the readout above the camera toolbar.
 *   2. Clicking it opens the inspector in the docked side column, on the same part, and tints the
 *      part in the selection blue (measured from the canvas pixels under the click).
 *   3. Clicking empty space clears the selection but keeps the column open and the model in place.
 *   4. Esc clears the selection, and a second Esc closes the column.
 *   5. Comments and the inspector take turns in the column without it changing width.
 *   6. The parts list's row menu opens a part in the inspector ("Show details").
 *   7. In a window too narrow to dock, the inspector floats over the viewport without shrinking it.
 *
 *   node apps/server/scripts/cad-part-inspector-e2e.ts --out .cadsense/part-inspector/run
 *
 * No provider account is used. Evidence under --out:
 *
 *   NN-*.png        a screenshot after each step
 *   dev.log         dev runner, server, and web output
 *   summary.json    what each step observed, and the checks
 *
 * Chromium comes from CADSENSE_CHROMIUM_PATH or Playwright's browser cache and renders with
 * SwiftShader.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Page } from "playwright-core";
import { parseE2eArgs, repo, runE2e } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const folder = NodePath.join(out, "bracket-rig");
const stepName = "bracket.step";
NodeFS.mkdirSync(folder, { recursive: true });
NodeFS.copyFileSync(
  NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
  NodePath.join(folder, stepName),
);

interface Point {
  readonly x: number;
  readonly y: number;
}
interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** Waits for `count` painted frames, so a render requested by the last event has landed. */
const frames = (page: Page, count = 2) =>
  page.evaluate(
    `new Promise((resolve) => { let left = ${count}; const next = () => (--left <= 0 ? resolve(null) : requestAnimationFrame(next)); requestAnimationFrame(next); })`,
  );

/**
 * The mean color of a 9px square of the page around `point`, from a real screenshot decoded by the
 * page itself (this package has no image decoder). The canvas is WebGL, so reading it directly
 * would need a preserved drawing buffer the app does not keep.
 */
const colorAt = async (page: Page, point: Point): Promise<Rgb> => {
  const png = await page.screenshot({
    clip: { x: Math.round(point.x) - 4, y: Math.round(point.y) - 4, width: 9, height: 9 },
  });
  return (await page.evaluate(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(png.toString("base64"))}), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    context.drawImage(bitmap, 0, 0);
    const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < data.length; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; }
    const n = data.length / 4;
    return { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) };
  })()`)) as Rgb;
};
/** How far blue leads red: the selection tint (#7dbbff mixed in at 70%) raises it sharply. */
const blueLead = (color: Rgb) => color.b - color.r;

/** The newest snapshot manifest the dev server stored, read from its CAD store. */
const newestManifest = () => {
  const dir = NodePath.join(out, "home/userdata/cad/manifests");
  const newest = NodeFS.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => NodePath.join(dir, name))
    .toSorted((a, b) => NodeFS.statSync(b).mtimeMs - NodeFS.statSync(a).mtimeMs)[0];
  if (!newest) throw new Error("The CAD store has no manifest");
  return JSON.parse(NodeFS.readFileSync(newest, "utf8")) as {
    nodes: { name: string; kind: string; sourcePartKey: string | null }[];
  };
};

await runE2e(out, async (run) => {
  const app = await run.startDevApp({ home: NodePath.join(out, "home") });
  const browser = await run.launchChromium();
  // Wide enough that the CAD view docks its side column (740px or more of scene).
  const WIDE = 1920;
  const context = await browser.newContext({ viewport: { width: WIDE, height: 1000 } });
  run.defer(() => context.close());
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const step = run.screenshotSteps(page);

  const panel = page.getByRole("region", { name: "CAD panel" });
  const canvas = panel.locator("canvas").first();
  const readout = page.getByRole("status", { name: "Part under the pointer" });
  const inspector = page.getByLabel("Part details", { exact: true });
  const comments = page.getByLabel("CAD comments", { exact: true });
  // The docked side column, under either of its names.
  const column = panel.locator("aside.cad-comments-dock-column");
  const columnWidth = async () =>
    (await column.count()) ? Math.round((await column.boundingBox())?.width ?? 0) : null;
  const canvasBox = async () => {
    const box = await canvas.boundingBox();
    if (!box) throw new Error("The CAD canvas has no box");
    return box;
  };
  // Long enough for the column's 200 ms width animation and the camera to settle.
  const settle = async () => {
    await page.waitForTimeout(450);
    await frames(page, 4);
  };

  await step("project-added", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2_000 })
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

  await step("model-loaded", async (page) => {
    // The draft's right panel can start closed while the draft loads.
    for (let attempt = 0; !(await panel.isVisible()); attempt++) {
      if (attempt === 30) throw new Error("The draft's right panel never showed its CAD");
      const toggle = page.getByRole("button", { name: /^Toggle right panel/ });
      if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
      await panel.waitFor({ timeout: 1_000 }).catch(() => {});
    }
    await canvas.waitFor({ timeout: 180_000 });
    // The parts chip renders once the scene's manifest has loaded.
    await panel.getByRole("button", { name: "Parts", exact: true }).waitFor({ timeout: 180_000 });
    await settle();
    return { canvas: await canvasBox(), column: await columnWidth() };
  });

  /**
   * Hovers a grid over the canvas, nearest the center first, until the readout names a part (or
   * the part called `wanted`). Opening or closing the docked column moves the canvas and reframes
   * the model, so every step finds its points again rather than reusing old ones.
   */
  const findPart = async (wanted?: string): Promise<{ point: Point; name: string }> => {
    const box = await canvasBox();
    const points: Point[] = [];
    for (let i = 1; i < 14; i++)
      for (let j = 1; j < 12; j++)
        points.push({ x: box.x + (box.width * i) / 14, y: box.y + (box.height * j) / 12 });
    const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    points.sort(
      (a, b) =>
        Math.hypot(a.x - center.x, a.y - center.y) - Math.hypot(b.x - center.x, b.y - center.y),
    );
    for (const point of points) {
      await page.mouse.move(point.x, point.y);
      await frames(page, 3);
      if (await readout.isVisible()) {
        const name = (await readout.locator("span").first().innerText()).trim();
        if (name && (wanted === undefined || name === wanted)) return { point, name };
      }
    }
    throw new Error(`No point on the canvas is over ${wanted ?? "a part"}`);
  };
  /** A canvas point over nothing: the readout stays hidden there. */
  const findEmpty = async (): Promise<Point> => {
    const box = await canvasBox();
    for (const point of [
      { x: box.x + 12, y: box.y + box.height / 2 },
      { x: box.x + box.width - 12, y: box.y + box.height / 2 },
      { x: box.x + box.width / 2, y: box.y + 70 },
    ]) {
      await page.mouse.move(point.x, point.y);
      await frames(page, 3);
      if (!(await readout.isVisible())) return point;
    }
    throw new Error("No empty point on the canvas");
  };

  let name = "";
  await step("hover-readout", async () => {
    const part = await findPart();
    name = part.name;
    const text = (await readout.innerText()).replace(/\s+/g, " ").trim();
    run.check("hovering a part names it in the readout", part.name.length > 0, { ...part, text });
    return { ...part, text };
  });

  // The selected part's pixels while it is selected, measured in the docked layout.
  let selected: { point: Point; color: Rgb } | undefined;
  await step("click-selects", async (page) => {
    const columnBefore = await columnWidth();
    const { point } = await findPart(name);
    await page.mouse.click(point.x, point.y);
    await inspector.waitFor({ timeout: 10_000 });
    await settle();
    // The column moved the canvas, so find the part again. Then sample it with the pointer away,
    // so the pixels are the model's.
    const again = await findPart(name);
    await findEmpty();
    selected = { point: again.point, color: await colorAt(page, again.point) };
    const heading = (await inspector.getByRole("heading").first().innerText()).trim();
    const physical = (await inspector.getByRole("region", { name: "Physical" }).innerText())
      .replace(/\s+/g, " ")
      .trim();
    const observed = { heading, physical, columnBefore, columnAfter: await columnWidth() };
    run.check("a click opens the inspector on the hovered part", heading === name, observed);
    run.check(
      "the inspector docks in a 320px column that opened for it",
      columnBefore === 0 && observed.columnAfter === 320,
      observed,
    );
    run.check(
      "the inspector lists the part's size in inches",
      /\d+\.\d\d × /.test(physical),
      observed,
    );
    return { ...observed, selected };
  });

  await step("empty-click-keeps-column", async (page) => {
    if (!selected) throw new Error("No selected part to compare");
    const boxBefore = await canvasBox();
    const empty = await findEmpty();
    await page.mouse.click(empty.x, empty.y);
    await settle();
    const deselected = await colorAt(page, selected.point);
    const observed = {
      emptyState: await inspector.getByText("Click a part in the model").isVisible(),
      column: await columnWidth(),
      canvasBefore: boxBefore,
      canvasAfter: await canvasBox(),
      selected: selected.color,
      deselected,
    };
    run.check(
      "a click on empty space clears the selection and keeps the inspector open",
      observed.emptyState && observed.column === 320,
      observed,
    );
    run.check(
      "the model stays put: the canvas keeps its place and size",
      Math.abs(observed.canvasAfter.width - boxBefore.width) < 1 &&
        Math.abs(observed.canvasAfter.x - boxBefore.x) < 1,
      observed,
    );
    // Same pixels, same layout, same camera: only the selection differs.
    run.check(
      "the selected part was tinted selection blue, and the tint clears with the selection",
      blueLead(selected.color) - blueLead(deselected) >= 20,
      observed,
    );
    return observed;
  });

  await step("escape-twice", async (page) => {
    const { point } = await findPart(name);
    await page.mouse.click(point.x, point.y);
    await inspector.getByRole("heading", { name, exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await frames(page, 3);
    const afterFirst = {
      emptyState: await inspector.getByText("Click a part in the model").isVisible(),
      column: await columnWidth(),
    };
    await page.keyboard.press("Escape");
    await settle();
    const afterSecond = { inspector: await inspector.count(), column: await columnWidth() };
    const observed = { afterFirst, afterSecond };
    run.check(
      "the first Esc clears the selection, the second closes the column",
      afterFirst.emptyState &&
        afterFirst.column === 320 &&
        afterSecond.inspector === 0 &&
        afterSecond.column === 0,
      observed,
    );
    return observed;
  });

  await step("comments-take-turns", async (page) => {
    const opened = await findPart(name);
    await page.mouse.click(opened.point.x, opened.point.y);
    await inspector.waitFor();
    await settle();
    const widths: Array<number | null> = [await columnWidth()];
    // The corner chip opens comments in place of the inspector.
    await panel.locator("[data-comments-surface] button").first().click();
    await comments.waitFor();
    widths.push(await columnWidth());
    await settle();
    widths.push(await columnWidth());
    const commentsShown = {
      comments: await comments.isVisible(),
      inspector: await inspector.count(),
    };
    // A part click takes the column back.
    const { point } = await findPart(name);
    await page.mouse.click(point.x, point.y);
    await inspector.getByRole("heading", { name, exact: true }).waitFor();
    widths.push(await columnWidth());
    await settle();
    const partShown = {
      label: await column.getAttribute("aria-label"),
      comments: await comments.count(),
    };
    // The inspector's own Comments button goes back the other way.
    await inspector.getByRole("button", { name: /^Comments/ }).click();
    await comments.waitFor();
    await settle();
    widths.push(await columnWidth());
    const observed = { widths, commentsShown, partShown, back: await inspector.count() };
    run.check(
      "comments replace the inspector, and a part click replaces comments",
      commentsShown.comments &&
        commentsShown.inspector === 0 &&
        partShown.label === "Part panel" &&
        partShown.comments === 0 &&
        observed.back === 0,
      observed,
    );
    run.check(
      "the column stays 320px wide through every swap",
      widths.every((width) => width === 320),
      observed,
    );
    return observed;
  });

  await step("tree-show-details", async (page) => {
    await page.keyboard.press("Escape");
    await settle();
    await panel.getByRole("button", { name: "Parts", exact: true }).click();
    const parts = page.getByRole("dialog", { name: "View changes and parts" });
    const rows = parts.getByRole("treeitem");
    await rows.first().waitFor();
    // A part placed more than once, so the inspector has instances to list.
    const names = (await rows.allInnerTexts()).map((text) => text.split("\n")[0]!.trim());
    const repeated = names.findIndex((text, i) => names.indexOf(text) !== i);
    if (repeated < 0) throw new Error(`No part is placed twice: ${names.join(", ")}`);
    const chosen = names[repeated]!;
    await rows.nth(names.indexOf(chosen)).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Show details" }).click();
    await inspector.getByRole("heading", { name: chosen, exact: true }).waitFor();
    // Instances are occurrences of one source part (one geometry key), the count part drawings
    // use too, never parts that only share a name. The imported manifest says how many to expect.
    const manifest = newestManifest();
    const node = manifest.nodes.find((entry) => entry.kind === "part" && entry.name === chosen);
    const expected = manifest.nodes.filter(
      (entry) => entry.kind === "part" && entry.sourcePartKey === node?.sourcePartKey,
    ).length;
    const instances = inspector.getByRole("region", { name: /^\d+ instances$/ });
    const items = instances.getByRole("button");
    const listed = await items.count();
    let switched: boolean | null = null;
    if (listed > 1) {
      const current = () =>
        items.evaluateAll((buttons) =>
          buttons.findIndex((button) => button.getAttribute("aria-current") === "true"),
        );
      const before = await current();
      await items.nth(before === 0 ? 1 : 0).click();
      await frames(page, 3);
      const after = await current();
      switched = after >= 0 && after !== before;
    }
    const heading = (await inspector.getByRole("heading").first().innerText()).trim();
    const observed = {
      chosen,
      sameName: names.filter((text) => text === chosen).length,
      expected,
      listed,
      switched,
      heading,
    };
    run.check(
      "the parts list's Show details opens that part in the inspector",
      heading === chosen,
      observed,
    );
    run.check(
      "the inspector lists exactly the manifest's instances, and picking one selects it",
      expected > 1 ? listed === expected && switched === true : listed === 0,
      observed,
    );
    await page.getByRole("button", { name: "Close view changes" }).click();
    return observed;
  });

  await step("narrow-floats", async (page) => {
    // Close everything, then narrow the window until the scene can no longer dock a column.
    for (let i = 0; i < 3 && (await inspector.count()); i++) {
      await page.keyboard.press("Escape");
      await settle();
    }
    let width = WIDE;
    while ((await column.count()) && width > 700) {
      width -= 100;
      await page.setViewportSize({ width, height: 1000 });
      await settle();
    }
    const hovered = await findPart();
    const boxBefore = await canvasBox();
    await page.mouse.click(hovered.point.x, hovered.point.y);
    await inspector.waitFor();
    await settle();
    const card = await inspector.boundingBox();
    const boxAfter = await canvasBox();
    const observed = { width, docked: await column.count(), card, boxBefore, boxAfter };
    run.check(
      "in a narrow window the inspector floats over the viewport without shrinking it",
      observed.docked === 0 &&
        card !== null &&
        card.x >= boxAfter.x &&
        card.x + card.width <= boxAfter.x + boxAfter.width + 1 &&
        Math.abs(boxAfter.width - boxBefore.width) < 1,
      observed,
    );
    return observed;
  });

  run.check("the page threw no errors", pageErrors.length === 0, { pageErrors });
});
