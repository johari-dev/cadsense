// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check of Settings > Appearance > CAD > Mouse controls. Starts the dev server and web
 * app on a fresh data directory, opens a local CAD project's draft, and makes real mouse gestures
 * on both 3D views:
 *
 *   CAD panel             reads the camera each gesture saves, so an orbit (the direction turns),
 *                         a pan (the target moves) and a zoom (the distance changes) can't be
 *                         mistaken for each other
 *   FeatureScript preview compares what the canvas draws before and after each gesture
 *
 * It covers the default controls, SolidWorks chosen while the panel is open, SolidWorks after a
 * reload, and Restore defaults. Evidence goes under --out:
 *
 *   NN-*.png       a screenshot after each step
 *   dev.log        dev runner, server, and web output
 *   summary.json   each check with pass/fail and the camera change it measured
 *
 *   node apps/server/scripts/cad-mouse-controls-e2e.ts --out .cadsense/e2e/cad-mouse-controls-$(date +%s)
 *
 * Both CLIs get empty config folders under --out, and no step sends a message. Chromium comes from
 * CADSENSE_CHROMIUM_PATH or Playwright's browser cache and renders with SwiftShader.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Locator, Page } from "playwright-core";
import { isolatedCliEnv, parseE2eArgs, poll, repo, runE2e, waitFor } from "./e2e-harness.ts";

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

const DRAFT_VIEW_MODULE = "/src/cad/cadDraftViewStore.ts";
const RIGHT_PANEL_STORAGE_KEY = "cadsense:right-panel-state:v5";

type Vector = readonly [number, number, number];
interface Pose {
  readonly position: Vector;
  readonly target: Vector;
}
/** The part of the app's draft view store this script reads. */
interface DraftViewModule {
  readonly useCadDraftViewStore: {
    getState(): {
      readonly views: Record<string, { readonly camera: { readonly pose?: Pose } }>;
    };
  };
}
// The server's tsconfig has no DOM types, so the page code below names the little it touches.
interface BrowserGlobal {
  readonly localStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  };
}
interface PersistedRightPanel {
  state: { byThreadKey: Record<string, Record<string, unknown>> };
}

interface Gesture {
  readonly button?: "left" | "middle" | "right";
  readonly key?: "Control" | "Shift";
  /** How far to drag, in pixels; right and down are positive. */
  readonly drag?: readonly [number, number];
  /** The wheel's deltaY; positive rolls it toward you. */
  readonly wheel?: number;
}

const subtract = (a: Vector, b: Vector): Vector => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const length = (v: Vector) => Math.hypot(...v);
/** How a gesture changed the camera: degrees turned, target travel and zoom relative to distance. */
const compare = (before: Pose, after: Pose) => {
  const from = subtract(before.position, before.target);
  const to = subtract(after.position, after.target);
  const cosine =
    (from[0] * to[0] + from[1] * to[1] + from[2] * to[2]) / (length(from) * length(to));
  return {
    turned: (Math.acos(Math.min(1, cosine)) * 180) / Math.PI,
    panned: length(subtract(after.target, before.target)) / length(from),
    distance: length(to) / length(from),
  };
};
type Effect = "orbits" | "pans" | "zooms in" | "zooms out" | "does nothing" | "mixes";
const effectOf = ({ turned, panned, distance }: ReturnType<typeof compare>): Effect => {
  const orbits = turned > 0.5;
  const pans = panned > 0.005;
  const zooms = Math.abs(distance - 1) > 0.005;
  if (Number(orbits) + Number(pans) + Number(zooms) > 1) return "mixes";
  if (orbits) return "orbits";
  if (pans) return "pans";
  if (zooms) return distance < 1 ? "zooms in" : "zooms out";
  return "does nothing";
};

await runE2e(out, async (run) => {
  const { url } = await run.startDevApp({
    home: NodePath.join(out, "home"),
    env: isolatedCliEnv(out),
  });
  const page = await (
    await run.launchChromium()
  ).newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const step = run.screenshotSteps(page);

  const panel = page.getByRole("region", { name: "CAD panel" });
  const cadCanvas = panel.locator('canvas[aria-label="CAD viewer"]');
  const fsCanvas = page.locator('canvas[aria-label="FeatureScript preview model"]');
  const settingsDialog = page.getByRole("dialog", { name: "Settings" });
  const mouseControls = settingsDialog.getByRole("combobox", { name: "Mouse controls" });

  const gesture = async (canvas: Locator, { button = "left", key, drag, wheel }: Gesture) => {
    const box = await canvas.boundingBox();
    if (!box) throw new Error("The canvas is not on screen");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    if (key) await page.keyboard.down(key);
    if (drag) {
      await page.mouse.down({ button });
      await page.mouse.move(x + drag[0], y + drag[1], { steps: 5 });
      await page.mouse.up({ button });
    }
    if (wheel !== undefined) await page.mouse.wheel(0, wheel);
    if (key) await page.keyboard.up(key);
  };

  /** A trackpad pinch: the browser reports it as a Ctrl+wheel with no Ctrl key press before it. */
  const trackpadSpread = () =>
    cadCanvas.dispatchEvent("wheel", { deltaY: -10, ctrlKey: true, cancelable: true });
  /** Two fingers spreading on a touchscreen, with the mouse wheel rolled partway through. */
  const touchSpreadWithWheel = async () => {
    const box = await cadCanvas.boundingBox();
    if (!box) throw new Error("The canvas is not on screen");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", apart?: number) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints:
          apart === undefined
            ? []
            : [
                { x: x - apart, y, id: 0 },
                { x: x + apart, y, id: 1 },
              ],
      });
    await touch("touchStart", 60);
    await touch("touchMove", 65);
    await cadCanvas.dispatchEvent("wheel", { deltaY: 100, cancelable: true });
    for (const apart of [75, 85, 95]) await touch("touchMove", apart);
    await touch("touchEnd");
    await cdp.detach();
  };

  /** The camera the draft last saved, or undefined before its first saved gesture. */
  const savedPose = () =>
    page.evaluate(async (module) => {
      const { useCadDraftViewStore } = (await import(module)) as DraftViewModule;
      return Object.values(useCadDraftViewStore.getState().views)[0]?.camera.pose;
    }, DRAFT_VIEW_MODULE);
  /** Makes one gesture on the CAD panel and records whether it did what it should. */
  const expectCad = async (
    mode: string,
    name: string,
    input: Gesture | (() => Promise<void>),
    expected: Effect,
  ) => {
    const before = await savedPose();
    if (!before) throw new Error("The draft has no saved camera yet");
    await (typeof input === "function" ? input() : gesture(cadCanvas, input));
    const after = await poll(
      async () => {
        const pose = await savedPose();
        return pose && JSON.stringify(pose) !== JSON.stringify(before) ? pose : undefined;
      },
      expected === "does nothing" ? 500 : 5_000,
      50,
    );
    const change = compare(before, after ?? before);
    const effect = effectOf(change);
    run.check(`${mode}: ${name} ${expected}`, effect === expected, { effect, ...change });
  };
  /** Saves a first camera, so later gestures have one to compare with. */
  const firstPose = async () => {
    await waitFor(
      "the model to follow the mouse",
      async () => {
        await gesture(cadCanvas, { drag: [40, 20] });
        return savedPose();
      },
      60_000,
    );
  };
  const expectDefaultControls = async () => {
    const mode = "Default";
    await expectCad(mode, "left-drag", { drag: [60, 0] }, "orbits");
    await expectCad(mode, "right-drag", { button: "right", drag: [40, 0] }, "pans");
    await expectCad(mode, "middle-drag up", { button: "middle", drag: [0, -40] }, "zooms in");
    await expectCad(mode, "middle-drag right", { button: "middle", drag: [60, 0] }, "does nothing");
    await expectCad(mode, "wheel toward you", { wheel: 100 }, "zooms out");
    await expectCad(mode, "wheel away from you", { wheel: -100 }, "zooms in");
  };
  const expectSolidWorksControls = async () => {
    const mode = "SolidWorks";
    const middle = { button: "middle" } as const;
    await expectCad(mode, "middle-drag", { ...middle, drag: [60, 0] }, "orbits");
    await expectCad(mode, "Ctrl+middle-drag", { ...middle, key: "Control", drag: [40, 0] }, "pans");
    await expectCad(mode, "wheel toward you", { wheel: 100 }, "zooms in");
    // Right after a reversed wheel: the drag's own zoom must not come out reversed too.
    await expectCad(
      mode,
      "Shift+middle-drag up",
      { ...middle, key: "Shift", drag: [0, -40] },
      "zooms in",
    );
    await expectCad(
      mode,
      "Shift+middle-drag down",
      { ...middle, key: "Shift", drag: [0, 40] },
      "zooms out",
    );
    await expectCad(mode, "wheel away from you", { wheel: -100 }, "zooms out");
    await expectCad(mode, "trackpad spread", trackpadSpread, "zooms in");
    // The app doesn't save a touch pinch by itself, so a pan after it saves both.
    const before = await savedPose();
    await touchSpreadWithWheel();
    await gesture(cadCanvas, { button: "right", drag: [40, 0] });
    const after = await waitFor("the pan after the touch spread to save", async () => {
      const pose = await savedPose();
      return JSON.stringify(pose) === JSON.stringify(before) ? undefined : pose;
    });
    const { distance } = compare(before!, after);
    run.check(`${mode}: a wheel roll during a touch spread leaves it zooming in`, distance < 0.8, {
      distance,
    });
    await expectCad(mode, "left-drag", { drag: [60, 0] }, "orbits");
    await expectCad(mode, "right-drag", { button: "right", drag: [-40, 0] }, "pans");
  };

  const openSettings = async (tab: string) => {
    await page.getByRole("button", { name: "Settings", exact: true }).first().click();
    await settingsDialog.waitFor({ timeout: 10_000 });
    await settingsDialog.getByRole("link", { name: tab }).click();
  };
  const closeSettings = async () => {
    await settingsDialog.getByRole("button", { name: "Close settings" }).click();
    await settingsDialog.waitFor({ state: "detached", timeout: 10_000 });
  };
  const showCadPanel = async () => {
    // The draft's right panel shows the project's CAD. It can start closed while the draft loads.
    for (let attempt = 0; !(await panel.isVisible()); attempt++) {
      if (attempt === 30) throw new Error("The draft's right panel never showed its CAD");
      const toggle = page.getByRole("button", { name: /^Toggle right panel/ });
      if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
      await panel.waitFor({ timeout: 1_000 }).catch(() => {});
    }
    await cadCanvas.waitFor({ timeout: 120_000 });
    await page.getByRole("toolbar", { name: "CAD camera views" }).waitFor({ timeout: 60_000 });
    await firstPose();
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
  });
  await step("cad-default", async () => {
    await showCadPanel();
    await expectDefaultControls();
  });
  await step("settings-default", async () => {
    await openSettings("Appearance");
    await mouseControls.scrollIntoViewIfNeeded();
    run.check("the setting starts at Default", (await mouseControls.innerText()) === "Default");
  });
  await step("settings-solidworks", async (page) => {
    await mouseControls.click();
    await page.getByRole("option", { name: "SolidWorks" }).click();
    await settingsDialog.getByText("Middle-drag orbits").waitFor({ timeout: 5_000 });
  });
  await step("cad-solidworks", async () => {
    await closeSettings();
    await expectSolidWorksControls();
  });
  await step("cad-solidworks-reloaded", async (page) => {
    await page.reload({ waitUntil: "load" });
    await showCadPanel();
    // Only whether the choice was kept is in question here, and these two show it.
    const mode = "SolidWorks after a reload";
    await expectCad(mode, "middle-drag", { button: "middle", drag: [60, 0] }, "orbits");
    await expectCad(mode, "wheel toward you", { wheel: 100 }, "zooms in");
  });

  /**
   * What the preview draws between its floating panels, which a screenshot would include, and the
   * share of it the model covers.
   */
  const drawn = async () => {
    const box = await fsCanvas.boundingBox();
    if (!box) throw new Error("The preview's canvas is not on screen");
    const clip = { ...box, y: box.y + box.height * 0.15, height: box.height * 0.7 };
    const png = (await page.screenshot({ clip })).toString("base64");
    return { png, size: await modelShare(page, png) };
  };
  /** Makes one gesture on the FeatureScript preview; returns how the model's size changed. */
  const fsGesture = async (input: Gesture) => {
    const before = await drawn();
    await gesture(fsCanvas, input);
    await page.waitForTimeout(400);
    const after = await drawn();
    return { redrawn: before.png !== after.png, grew: after.size / before.size };
  };
  await step("featurescript-solidworks", async (page) => {
    await page.evaluate(
      ([storageKey, relativePath]) => {
        const { localStorage } = globalThis as unknown as BrowserGlobal;
        const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null") as PersistedRightPanel;
        for (const [key, value] of Object.entries(saved.state.byThreadKey))
          saved.state.byThreadKey[key] = {
            ...value,
            isOpen: true,
            section: "files",
            file: { relativePath, revealLine: null, revealRequestId: 1, hideExplorer: false },
          };
        localStorage.setItem(storageKey, JSON.stringify(saved));
      },
      [RIGHT_PANEL_STORAGE_KEY, fsName] as const,
    );
    await page.reload({ waitUntil: "load" });
    await fsCanvas.waitFor({ timeout: 60_000 });
    // The model is on screen and has stopped changing: the run is done and its result drawn.
    let last = "";
    await waitFor(
      "the preview's finished model",
      async () => {
        const { png, size } = await drawn();
        const settled = png === last;
        last = png;
        return settled && size > 0.02 ? true : undefined;
      },
      90_000,
    );
    // A sideways middle-drag tells the modes apart: it orbits here, and zooming ignores it.
    const orbit = await fsGesture({ button: "middle", drag: [60, 0] });
    // Turning the block changes how much of the view it covers; a pan would not.
    run.check(
      "FeatureScript, SolidWorks: middle-drag orbits",
      Math.abs(orbit.grew - 1) > 0.05,
      orbit,
    );
    const zoomOut = await fsGesture({ wheel: -300 });
    run.check(
      "FeatureScript, SolidWorks: wheel away from you zooms out",
      zoomOut.grew < 0.95,
      zoomOut,
    );
    const zoomIn = await fsGesture({ wheel: 300 });
    run.check("FeatureScript, SolidWorks: wheel toward you zooms in", zoomIn.grew > 1.05, zoomIn);
  });
  await step("restored-defaults", async (page) => {
    await openSettings("General");
    await settingsDialog.getByRole("button", { name: "Restore defaults" }).click();
    const confirm = page.getByRole("alertdialog");
    await confirm.getByText("Mouse controls").waitFor({ timeout: 5_000 });
    await confirm.getByRole("button", { name: "Restore defaults" }).click();
    await confirm.waitFor({ state: "detached", timeout: 5_000 });
    await closeSettings();
    const sideways = await fsGesture({ button: "middle", drag: [60, 0] });
    run.check(
      "FeatureScript, defaults restored: middle-drag no longer orbits",
      !sideways.redrawn,
      sideways,
    );
    const zoomOut = await fsGesture({ wheel: 300 });
    run.check(
      "FeatureScript, defaults restored: wheel toward you zooms out",
      zoomOut.grew < 0.95,
      zoomOut,
    );
  });
  run.check("the page had no errors", pageErrors.length === 0, { pageErrors });
});

/** The share of a screenshot's pixels that differ from its top left one, the background. */
function modelShare(page: Page, png: string) {
  return page.evaluate(async (data) => {
    interface Pixels {
      readonly data: Uint8ClampedArray;
    }
    interface Context2d {
      drawImage(image: unknown, x: number, y: number): void;
      getImageData(x: number, y: number, width: number, height: number): Pixels;
    }
    const browser = globalThis as unknown as {
      createImageBitmap(blob: Blob): Promise<{ readonly width: number; readonly height: number }>;
      OffscreenCanvas: new (width: number, height: number) => { getContext(kind: "2d"): Context2d };
    };
    const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
    const image = await browser.createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const context = new browser.OffscreenCanvas(image.width, image.height).getContext("2d");
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    let model = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const difference =
        Math.abs(pixels[i]! - pixels[0]!) +
        Math.abs(pixels[i + 1]! - pixels[1]!) +
        Math.abs(pixels[i + 2]! - pixels[2]!);
      if (difference > 24) model++;
    }
    return model / (pixels.length / 4);
  }, png);
}
