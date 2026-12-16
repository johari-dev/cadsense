/**
 * PROTOTYPE. Records a demo video of the extension in headless Chromium, with a drawn cursor so a
 * viewer can follow each click. Edit `SCENES` for each new visual change.
 *
 *   pnpm build && node scripts/demo-video.ts --label 3d-view --scenes sidebar,popout3d \
 *     [--home .cadsense/home]
 *
 * Scenes, recorded in the order given: `intro` and `outro` (cards on the move to one server and
 * one UI), `today` (the Onshape sidebar, captioned), `desktop` (the toolbar tab: the desktop app on
 * the real server, adding a STEP file and running a review, captioned), `sidebar` (the Cadsense button, the sidebar sliding in
 * over its loading shell, its start view, dragging its edge to resize it, and with `--picker` the
 * model picker), `live` (a real run on `--file` in the sidebar: the work log and live status, a
 * steer while the agent works, the folded turn, and New thread), `nav` (the pop-out's model list
 * collapsing to the icon rail and opening again), `popout3d` (a
 * small review and the robot in 3D), `saved` (an earlier review's saved conversation in the
 * pop-out, from a `--home` whose newest review was saved), `parity` (the pop-out's chat rows and
 * comments card next to the desktop app's, from the same kind of `--home`).
 *
 * Writes `.cadsense/demos/<label>/demo.mp4` and `demo.mov`, at 2880 x 1800: Chrome's own
 * screencast at two device pixels per CSS pixel, encoded once. The browser loads the built
 * extension with a host on `--home`, the `cadsense mcp` data directory whose reviews the pop-out
 * lists. Onshape scenes open a public document signed out, so no review runs in them. Timing is
 * real: no part of the recording is sped up, but each scene's video starts where it calls
 * `start`, after its page has loaded.
 *
 * Headless Chromium renders 3D in software, at several seconds a frame for a large model, so large
 * models are shown loading and framing a comment with reduced motion, not orbited.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { type BrowserContext, chromium, type Locator, type Page } from "playwright-core";

import { extensionId, installForUserDataDir } from "./install-host.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const { values } = NodeUtil.parseArgs({
  options: {
    label: { type: "string", default: "demo" },
    home: { type: "string", default: ".cadsense/home" },
    scenes: { type: "string", default: "sidebar,popout3d" },
    picker: { type: "boolean", default: false },
    /** The CAD file the `live` scene reviews. */
    file: {
      type: "string",
      default: "../server/src/localCad/testFixtures/dm1-id-214.stp",
    },
  },
});
const outDir = NodePath.join(packageDir, ".cadsense", "demos", values.label);
const SIZE = { width: 1440, height: 900 };
/** Device pixels per CSS pixel in the video: text gets twice the pixels of a 1x capture. */
const SCALE = 2;
const KRAKEN =
  "https://cad.onshape.com/documents/2cad51ee956f732494213c6e/v/711fcc0deca72ba0961f4d40/e/64a06775f2e4cd5bca8709c3";

/** The newest Chromium that Playwright has downloaded, whatever version this package pins. */
function chromiumPath() {
  const cache = NodePath.join(NodeOS.homedir(), ".cache", "ms-playwright");
  const build = NodeFS.readdirSync(cache)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))[0];
  if (!build) throw new Error("No Chromium found in ~/.cache/ms-playwright.");
  return NodePath.join(cache, build, "chrome-linux64", "chrome");
}

// --- Cursor and pointer --------------------------------------------------------------------------

/**
 * A drawn arrow at the pointer, on <html> above everything including the sidebar's frame, which
 * a headless recording would otherwise not show. It sinks briefly on each click.
 */
const CURSOR = `
  const cursor = document.createElement("div");
  cursor.id = "demo-cursor";
  cursor.style.cssText = "position:fixed;left:0;top:0;width:22px;height:22px;z-index:2147483647;pointer-events:none;transition:transform 90ms;";
  cursor.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 2l7.5 19 2.6-7.9L21 10.5z" fill="#fff" stroke="#000" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  document.documentElement.append(cursor);
`;
const cursors = new WeakSet<Page>();

async function placeCursor(page: Page, x: number, y: number, pressed = false) {
  if (!cursors.has(page)) {
    await page.evaluate(CURSOR).catch(() => undefined);
    cursors.add(page);
  }
  await page
    .evaluate(
      ({ x, y, pressed }) => {
        const cursor = document.getElementById("demo-cursor");
        if (!cursor) return;
        cursor.style.left = `${x - 3}px`;
        cursor.style.top = `${y - 2}px`;
        cursor.style.transform = pressed ? "scale(0.82)" : "";
      },
      { x, y, pressed },
    )
    .catch(() => undefined);
}

const pointer = new WeakMap<Page, { x: number; y: number }>();

/** Glides the pointer to a point, drawing the cursor along the way. */
async function glide(page: Page, x: number, y: number, steps = 18) {
  const from = pointer.get(page) ?? { x: SIZE.width / 2, y: SIZE.height / 2 };
  for (let step = 1; step <= steps; step++) {
    const t = step / steps;
    const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    const px = from.x + (x - from.x) * eased;
    const py = from.y + (y - from.y) * eased;
    await page.mouse.move(px, py);
    await placeCursor(page, px, py);
  }
  pointer.set(page, { x, y });
}

/**
 * Glides to an element's center and clicks it. Fewer `steps` keep the glide short on a page that
 * redraws constantly, where each step is slow.
 */
async function clickOn(page: Page, target: Locator, pause = 600, steps = 18) {
  await target.waitFor({ state: "visible" });
  const box = await target.boundingBox();
  if (!box) throw new Error("Nothing to click.");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await glide(page, x, y, steps);
  await placeCursor(page, x, y, true);
  await page.mouse.click(x, y);
  await placeCursor(page, x, y);
  await page.waitForTimeout(pause);
}

/** Glides onto an element and rests there, for what shows on hover. */
async function hoverOn(page: Page, target: Locator, pause = 1_200) {
  await target.waitFor({ state: "visible" });
  const box = await target.boundingBox();
  if (!box) throw new Error("Nothing to hover.");
  await glide(page, box.x + box.width * 0.6, box.y + box.height / 2);
  await page.waitForTimeout(pause);
}

/** Drags across the 3D view, which orbits the camera. */
async function orbit(page: Page, from: { x: number; y: number }, by: { x: number; y: number }) {
  await glide(page, from.x, from.y);
  await page.mouse.down();
  await placeCursor(page, from.x, from.y, true);
  for (let step = 1; step <= 30; step++) {
    const x = from.x + (by.x * step) / 30;
    const y = from.y + (by.y * step) / 30;
    await page.mouse.move(x, y);
    await placeCursor(page, x, y, true);
  }
  await page.mouse.up();
  pointer.set(page, { x: from.x + by.x, y: from.y + by.y });
  await placeCursor(page, from.x + by.x, from.y + by.y);
}

/** Scrolls the wheel over the pointer, which zooms the 3D view. */
async function zoom(page: Page, notches: number) {
  for (let step = 0; step < Math.abs(notches); step++) {
    await page.mouse.wheel(0, notches < 0 ? -120 : 120);
    await page.waitForTimeout(90);
  }
}

/**
 * A caption across the bottom of the page, above everything but the cursor. Each call replaces
 * the text; an empty text hides it.
 */
async function caption(page: Page, text: string) {
  await page
    .evaluate((text) => {
      let box = document.getElementById("demo-caption");
      if (!box) {
        box = document.createElement("div");
        box.id = "demo-caption";
        box.style.cssText =
          "position:fixed;left:50%;bottom:88px;transform:translateX(-50%);z-index:2147483646;max-width:860px;padding:14px 22px;border-radius:14px;background:rgb(10 10 12 / 92%);border:1px solid rgb(255 255 255 / 14%);color:#fff;font:500 21px/1.4 Inter,system-ui,sans-serif;text-align:center;box-shadow:0 12px 40px rgb(0 0 0 / 45%);pointer-events:none;transition:opacity 200ms";
        document.documentElement.append(box);
      }
      box.textContent = text;
      box.style.opacity = text ? "1" : "0";
    }, text)
    .catch(() => undefined);
}

/** A full-screen card of lines, held for `seconds`. The first line is the heading. */
async function card(page: Page, start: Start, lines: ReadonlyArray<string>, seconds: number) {
  const [heading, ...rest] = lines;
  await page.setContent(`<!doctype html><html><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#000;color:#fff;font-family:Inter,system-ui,sans-serif">
    <div style="max-width:980px;padding:0 48px">
      <div style="font-size:40px;font-weight:650;margin-bottom:28px">${heading}</div>
      ${rest.map((line) => `<div style="font-size:25px;line-height:1.5;color:#d4d4d8;margin:0 0 18px">${line}</div>`).join("")}
    </div></body></html>`);
  start();
  await page.waitForTimeout(seconds * 1_000);
}

// --- Scenes --------------------------------------------------------------------------------------

/** Marks where a scene's video starts. Everything before it is cut. */
type Start = () => void;

/**
 * The Onshape page: the Cadsense button, the page squeezing beside the sidebar, its start view,
 * and with `--picker` the model picker.
 */
async function onshapeScene(page: Page, start: Start) {
  const pickerShown = values.picker;
  await page.goto(KRAKEN, { waitUntil: "domcontentloaded" });
  const button = page.locator("#cadsense-poc-button");
  await button.waitFor({ state: "visible", timeout: 60_000 });
  // Onshape draws the model for a while after the page loads.
  await page.waitForTimeout(9_000);
  // Onshape redraws constantly, which makes every cursor step slow: start beside the button.
  const near = await button.boundingBox();
  if (near) await glide(page, near.x - 140, near.y + 90, 4);
  start();
  await page.waitForTimeout(1_500);
  await clickOn(page, button, 2_500, 5);
  const panel = page.frameLocator("#cadsense-poc-panel iframe");
  await panel.locator('body[data-host="ready"]').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1_500);
  // The start view: one list of starting tasks above the composer. Each row shows its arrow on
  // hover. Clicking one would start a review, which needs a signed-in tab.
  for (const row of await panel.locator(".suggestion").all()) {
    const box = await row.boundingBox();
    if (box) await glide(page, box.x + box.width * 0.6, box.y + box.height / 2);
    await page.waitForTimeout(900);
  }
  await dragEdge(page, -220);
  await dragEdge(page, 120);
  if (!pickerShown) return clickOn(page, panel.locator("#close"), 2_500);
  await clickOn(page, panel.locator(".picker-trigger"), 1_200);
  await clickOn(page, panel.locator(".picker-row.more"), 1_000);
  await clickOn(page, panel.locator(".trait-row", { hasText: "Reasoning level" }), 1_600);
  await clickOn(page, panel.locator(".picker-option").getByText("High", { exact: true }), 1_000);
  await panel.locator(".picker-search input").press("Escape");
  await page.waitForTimeout(1_200);
  await clickOn(page, panel.locator("#close"), 2_500);
}

/** Drags the sidebar's left edge by `by` pixels: negative widens it. */
async function dragEdge(page: Page, by: number) {
  const handle = await page.locator("#cadsense-poc-panel .cadsense-handle").boundingBox();
  if (!handle) throw new Error("No sidebar edge.");
  const x = handle.x + handle.width / 2;
  const y = handle.y + 420;
  await glide(page, x, y, 6);
  await page.waitForTimeout(500);
  await page.mouse.down();
  await placeCursor(page, x, y, true);
  for (let step = 1; step <= 14; step++) {
    await page.mouse.move(x + (by * step) / 14, y);
    await placeCursor(page, x + (by * step) / 14, y, true);
  }
  await page.mouse.up();
  pointer.set(page, { x: x + by, y });
  await placeCursor(page, x + by, y);
  await page.waitForTimeout(1_800);
}

/**
 * The sidebar on a local file, with a real run: the empty composer that cannot send, a prompt,
 * the work log and live status with the claw, a steer typed while the agent works (the button
 * turns from Stop into Steer), the finished turn, and New thread. The sidebar is shown at 1.5x in
 * the middle of the frame, since on its own it is a narrow column.
 */
async function liveScene(page: Page, start: Start) {
  const file = NodePath.resolve(packageDir, values.file);
  await page.goto(
    `chrome-extension://${extensionId}/panel.html?source=${encodeURIComponent(file)}`,
  );
  await page.addStyleTag({
    content:
      "html{background:#0e0e10}body{zoom:1.5;margin:0 auto!important;border-inline:1px solid #2a2a2e}",
  });
  await page.waitForSelector('body[data-host="ready"][data-subject="ready"]', { timeout: 60_000 });
  await page.waitForTimeout(800);
  // Opus 5.5, picked before the scene starts, as the default model can be rate limited.
  await page.click(".picker-trigger");
  await page.locator(".picker-tab", { hasText: "Claude" }).click();
  await page.locator(".picker-row-name", { hasText: "Opus 5.5" }).first().click();
  const box = page.locator("#prompt");
  const at = await box.boundingBox();
  if (at) await placeCursor(page, at.x + at.width / 2, at.y - 120);
  start();
  await page.waitForTimeout(1_200);
  // Empty, the button is disabled: no hidden default prompt.
  await hoverOn(page, page.locator("#send"), 1_400);
  await clickOn(page, box, 400);
  await box.pressSequentially(
    "Give this a quick review. Look at it from two angles, then publish exactly one comment.",
    { delay: 18 },
  );
  await page.waitForTimeout(500);
  await clickOn(page, page.locator("#send"), 600);
  // The agent's first tool call, then a steer while it works.
  await page.waitForSelector(".tool-stack", { timeout: 120_000 });
  await page.waitForTimeout(3_500);
  await hoverOn(page, page.locator("#send"), 1_200);
  await clickOn(page, box, 300);
  await box.pressSequentially("Also tell me how many bolts you counted.", { delay: 22 });
  await hoverOn(page, page.locator("#send"), 1_000);
  await clickOn(page, page.locator("#send"), 800);
  await page.waitForSelector('body[data-run="idle"]', { timeout: 600_000 });
  await page.waitForTimeout(1_200);
  // The finished turn folds behind "Worked for", with the answer's hover row under it.
  await hoverOn(page, page.locator("#stream .agent-row").last(), 1_800);
  await clickOn(page, page.locator(".turn-fold").first(), 2_000);
  // A tool stack's chevron, shown on hover, lists every call under its latest one.
  const stack = page.locator(".tool-stack:has(.tool-toggle)").first();
  if ((await stack.count()) > 0) {
    await hoverOn(page, stack, 900);
    await clickOn(page, stack.locator(".tool-toggle"), 2_200);
    await clickOn(page, stack.locator(".tool-toggle"), 1_000);
  }
  await clickOn(page, page.locator(".turn-fold").first(), 1_200);
  await clickOn(page, page.locator("#new-thread"), 2_500);
}

/**
 * The pop-out with the comments card open: the model list's toggle collapses it to the desktop's
 * icon rail and opens it again.
 */
async function navScene(page: Page, start: Start) {
  await page.goto(`chrome-extension://${extensionId}/app.html`);
  // An earlier review with a comment: after `live` ends on New thread, the live one has none.
  await page.locator(".thread-row").nth(1).click();
  await page.waitForSelector(".stage-comments", { timeout: 120_000 });
  await page.waitForSelector('.scene[data-scene="ready"]', { timeout: 120_000 });
  await page.waitForTimeout(800);
  await placeCursor(page, 700, 450);
  start();
  await page.waitForTimeout(1_000);
  await clickOn(page, page.locator(".stage-comments"), 1_800);
  await clickOn(page, page.locator("#nav-hide"), 1_600);
  await clickOn(page, page.locator("#nav-hide"), 1_600);
  await clickOn(page, page.locator(".dock-close"), 1_600);
}

/**
 * The pop-out tab: a small review to turn in 3D, with its comment, pin, Fit and pictures, then the
 * robot's review loading and framing its comments.
 */
async function popoutScene(page: Page, start: Start) {
  await page.goto(`chrome-extension://${extensionId}/app.html`);
  await page.waitForSelector('body[data-host="ready"]', { timeout: 60_000 });
  // The tab opens on the newest review, a scratch copy of the Kraken motor assembly.
  await page.waitForSelector('.scene[data-scene="ready"]', { timeout: 120_000 });
  await page.waitForTimeout(1_000);
  const stage = await page.locator(".scene").boundingBox();
  if (!stage) throw new Error("No 3D view.");
  const center = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
  await placeCursor(page, center.x, center.y);
  start();
  await page.waitForTimeout(1_200);
  await orbit(page, center, { x: 260, y: 30 });
  await page.waitForTimeout(600);
  await orbit(page, { x: center.x + 260, y: center.y + 30 }, { x: -200, y: -70 });
  await page.waitForTimeout(600);
  await glide(page, center.x, center.y);
  await zoom(page, -5);
  await page.waitForTimeout(1_000);
  await clickOn(page, page.locator(".scene-toolbar button", { hasText: "Fit" }), 1_500);
  await clickOn(page, page.locator("#comments [data-comment]").first(), 2_500);
  await clickOn(page, page.locator('.scene-pin[style*="visible"]').first(), 2_800);
  await clickOn(page, page.locator(".scene-toolbar button", { hasText: "Fit" }), 1_800);
  await clickOn(page, page.locator("#film button").first(), 2_000);
  await clickOn(page, page.locator(".stage-picture .scene-toolbar button"), 1_800);

  // The robot: 1,273 parts. The second review under Epsilon has comments.
  await clickOn(
    page,
    page.locator(".model", { hasText: "Epsilon" }).locator(".thread-row").nth(1),
    500,
  );
  await page.waitForSelector('.scene[data-scene="ready"]', { timeout: 300_000 });
  await page.waitForTimeout(2_500);
  // One jump per framing: easing would draw dozens of slow software frames.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await clickOn(page, page.locator("#comments [data-comment]").first(), 4_000);
  await clickOn(page, page.locator('.scene-pin[style*="visible"]').first(), 4_000);
  // A whole-robot frame takes several seconds to draw in software.
  await clickOn(page, page.locator(".scene-toolbar button", { hasText: "Fit" }), 9_000);
}

/**
 * The pop-out on an earlier review: the saved conversation from its prompt to its result, then
 * its model in 3D with the comment's pins.
 */
async function savedScene(page: Page, start: Start) {
  await page.goto(`chrome-extension://${extensionId}/app.html`);
  await page.waitForSelector("#stream .user", { timeout: 60_000 });
  await page.waitForSelector('.scene[data-scene="ready"]', { timeout: 120_000 });
  await page.waitForTimeout(800);
  const stream = await page.locator("#stream").boundingBox();
  if (!stream) throw new Error("No conversation.");
  await placeCursor(page, stream.x + stream.width / 2, stream.y + stream.height / 2);
  start();
  await page.waitForTimeout(1_500);
  // From the top: the prompt, the agent's work and pictures, its comment, its answer.
  await glide(page, stream.x + stream.width / 2, stream.y + stream.height / 2);
  for (let notch = 0; notch < 14; notch++) {
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(2_000);
  for (let notch = 0; notch < 22; notch++) {
    await page.mouse.wheel(0, 90);
    await page.waitForTimeout(160);
  }
  await page.waitForTimeout(1_500);
  await clickOn(page, page.locator("#comments [data-comment]").first(), 2_500);
  await clickOn(page, page.locator('.scene-pin[style*="visible"]').first(), 3_000);
  await clickOn(page, page.locator(".scene-toolbar button", { hasText: "Fit" }), 2_500);
}

/**
 * The pop-out on a finished review, laid out as the desktop app: each message's hover row, a
 * rating, the turn's folded steps and a picture from them, the review comments card opening the
 * docked comments card, its locations and tabs, a pin, and the comments button.
 */
async function parityScene(page: Page, start: Start) {
  await page.goto(`chrome-extension://${extensionId}/app.html`);
  await page.waitForSelector("#stream .user", { timeout: 60_000 });
  await page.waitForSelector('.scene[data-scene="ready"]', { timeout: 120_000 });
  await page.waitForTimeout(800);
  const stream = page.locator("#stream");
  await stream.evaluate((element) => (element.scrollTop = 0));
  const box = await stream.boundingBox();
  if (!box) throw new Error("No conversation.");
  await placeCursor(page, box.x + box.width / 2, box.y + box.height - 80);
  start();
  await page.waitForTimeout(1_200);
  // The prompt's time and Copy.
  await hoverOn(page, page.locator("#stream .user").first(), 1_600);
  // The turn's steps and pictures, folded behind "Worked for".
  await clickOn(page, page.locator(".turn-fold").first(), 1_400);
  await clickOn(page, page.locator(".film-tile").first(), 1_400);
  await clickOn(page, page.locator(".lightbox-next"), 1_200);
  await clickOn(page, page.locator(".lightbox-close"), 800);
  await clickOn(page, page.locator(".turn-fold").first(), 1_000);
  // The answer's row: Copy, thumbs, time. Then a thumbs up.
  await stream.evaluate((element) =>
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" }),
  );
  await page.waitForTimeout(900);
  await hoverOn(page, page.locator("#stream .agent-row").last(), 1_400);
  await clickOn(
    page,
    page.locator('#stream .agent-row [aria-label="Good response"]').last(),
    1_200,
  );
  // The review comments card opens the comments card at that comment.
  await stream.evaluate((element) => (element.scrollTop = 0));
  await page.waitForTimeout(400);
  await clickOn(page, page.locator(".review-card-row").first(), 2_200);
  await clickOn(page, page.locator(".location-chip").nth(1), 2_000);
  await clickOn(page, page.locator(".location-chip").first(), 2_000);
  await clickOn(page, page.locator('.scene-pin[style*="visible"]').last(), 2_200);
  await clickOn(page, page.locator(".dock-tab", { hasText: "Reviewed" }), 1_000);
  await clickOn(page, page.locator(".dock-tab", { hasText: "Open" }), 1_000);
  await clickOn(page, page.locator(".dock-close"), 1_400);
  await clickOn(page, page.locator(".stage-comments"), 1_800);
}

/** What changed, before the screens show it. */
const introScene = (page: Page, start: Start) =>
  card(
    page,
    start,
    [
      "The extension now uses the desktop app's code",
      "Before: the extension had its own copy of the chat, and its own way to run Claude.",
      "Now: the extension starts the same Cadsense server as the desktop app, and shows the desktop's web app.",
      "This video shows the Onshape sidebar as it is today, then the new tab.",
    ],
    9,
  );

/** The Onshape sidebar today, with captions: it still runs on the old copy. */
const todayScene = (page: Page, start: Start) =>
  onshapeScene(page, () => {
    start();
    void caption(
      page,
      "Today: the Onshape sidebar. It still uses the extension's old copy of the chat.",
    );
  });

/**
 * The toolbar tab: `desktop.html` asks the native host for the real Cadsense server, and shows the
 * desktop's own web app from it. The scene adds a STEP file as a model through the desktop's
 * setup, picks a model, and runs a real review.
 */
async function desktopScene(page: Page, start: Start) {
  const modelDir = NodePath.join(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "demo-")),
    "bracket-review",
  );
  NodeFS.mkdirSync(modelDir);
  NodeFS.copyFileSync(
    NodePath.resolve(packageDir, "../server/src/localCad/testFixtures/dm1-id-214.stp"),
    NodePath.join(modelDir, "bracket.stp"),
  );
  await page.goto(`chrome-extension://${extensionId}/desktop.html`);
  start();
  await caption(
    page,
    "New: the toolbar button opens this tab. The extension starts the real Cadsense server.",
  );
  await page.waitForSelector('body[data-backend="ready"]', { timeout: 120_000 });
  const frame = page.frameLocator("#app");
  await frame.getByText("Set up Cadsense").waitFor({ timeout: 60_000 });
  await caption(
    page,
    "This is the desktop app itself, served by that server. You add CAD the same way.",
  );
  await page.waitForTimeout(3_000);
  await clickOn(page, frame.getByText("File on this computer"), 900);
  const folder = frame.getByPlaceholder("~/cad/my-robot");
  await clickOn(page, folder, 300);
  await folder.pressSequentially(modelDir, { delay: 12 });
  await clickOn(page, frame.getByRole("button", { name: "Scan" }), 1_200);
  await clickOn(page, frame.getByText("bracket.stp").first(), 900);
  await clickOn(page, frame.getByRole("button", { name: "Continue" }), 600);
  await caption(page, "The server imports the STEP file.");
  const open = frame.getByRole("button", { name: "Open bracket-review" });
  await open.waitFor({ timeout: 300_000 });
  await page.waitForTimeout(1_200);
  await clickOn(page, open, 1_500);
  const composer = frame.locator('[data-chat-composer-surface="true"]');
  await composer.waitFor({ timeout: 60_000 });
  await caption(page, "Pick a model in the same picker as the desktop app.");
  await clickOn(page, frame.getByRole("button", { name: "Change model and reasoning" }), 900);
  await frame
    .getByRole("tab", { name: /claude/i })
    .click()
    .catch(() => undefined);
  await clickOn(
    page,
    frame.locator("[data-model-picker-row]", { hasText: "Opus 5.5" }).first(),
    1_000,
  );
  await caption(
    page,
    "Ask for a review. The server runs the agent, with the desktop's tools and 3D view.",
  );
  const editor = composer.locator('[contenteditable="true"]');
  await clickOn(page, editor, 300);
  await editor.pressSequentially(
    "Give this a quick review and publish one comment on the most important problem.",
    { delay: 22 },
  );
  await page.waitForTimeout(500);
  await editor.press("Enter");
  await frame.getByText("Worked for").first().waitFor({ timeout: 600_000 });
  await caption(
    page,
    "The answer and the CAD comment are the desktop app's own. Both apps now share this code.",
  );
  await page.waitForTimeout(6_000);
  await caption(page, "");
  await page.waitForTimeout(1_000);
}

/** The two decisions step 3 needs. */
const outroScene = (page: Page, start: Start) =>
  card(
    page,
    start,
    [
      "Next: step 3 moves the Onshape sidebar to the same server and web app",
      "Decision 1: the sidebar will show the desktop's chat. To keep the sidebar design (live header, tool stack, steering, slow text display), I must add it to the desktop's chat. The desktop app then changes too.",
      'Decision 2: Onshape projects need a connection with an API key. The sidebar uses your browser tab, not a key. I recommend a new connection type, "browser session", that has no key.',
    ],
    14,
  );

const SCENES = {
  intro: introScene,
  today: todayScene,
  desktop: desktopScene,
  outro: outroScene,
  sidebar: onshapeScene,
  popout3d: popoutScene,
  saved: savedScene,
  parity: parityScene,
  live: liveScene,
  nav: navScene,
};
const isScene = (name: string): name is keyof typeof SCENES => name in SCENES;

// --- Recording -----------------------------------------------------------------------------------

/** One captured frame: a JPEG file and when Chrome drew it, in seconds. */
interface Frame {
  readonly file: string;
  readonly at: number;
}

/**
 * Records one scene in a page of its own, from Chrome's screencast at `SCALE` device pixels per
 * CSS pixel. Chrome sends a frame when the page changes, so a still page sends none: each frame
 * holds until the next. Returns the frames from where the scene called `start`.
 */
async function record(context: BrowserContext, scene: (page: Page, start: Start) => Promise<void>) {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const frames: Frame[] = [];
  let startAt = Number.POSITIVE_INFINITY;
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    const at = metadata.timestamp ?? Date.now() / 1000;
    const file = NodePath.join(raw, `${String(frameCount++).padStart(6, "0")}.jpg`);
    NodeFS.writeFileSync(file, Buffer.from(data, "base64"));
    frames.push({ file, at });
    void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
  });
  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 95,
    maxWidth: SIZE.width * SCALE,
    maxHeight: SIZE.height * SCALE,
  });
  try {
    await scene(page, () => {
      startAt = Date.now() / 1000;
    });
    // The last frame holds for a moment, so the scene does not end on a cut.
    await page.waitForTimeout(600);
  } catch (cause) {
    // Where a scene stopped, to fix the scene from.
    NodeFS.mkdirSync(outDir, { recursive: true });
    await page.screenshot({ path: NodePath.join(outDir, "failed.png") }).catch(() => undefined);
    throw cause;
  } finally {
    await cdp.send("Page.stopScreencast").catch(() => undefined);
    await page.close();
  }
  const ended = Date.now() / 1000;
  // The frame on screen when the scene started opens it.
  const first = frames.findLastIndex((frame) => frame.at <= startAt);
  return { frames: frames.slice(Math.max(0, first)), startAt, ended };
}
let frameCount = 0;

const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-demo-"));
installForUserDataDir(profile, NodePath.resolve(packageDir, values.home));
const raw = NodePath.join(profile, "frames");
NodeFS.mkdirSync(raw, { recursive: true });
const dist = NodePath.join(packageDir, "dist");
const context = await chromium.launchPersistentContext(profile, {
  executablePath: chromiumPath(),
  headless: true,
  viewport: SIZE,
  deviceScaleFactor: SCALE,
  args: [
    `--disable-extensions-except=${dist}`,
    `--load-extension=${dist}`,
    // WSL has no usable GPU, and Chrome no longer falls back to SwiftShader on its own.
    "--enable-unsafe-swiftshader",
  ],
});
// The first, blank page records nothing worth keeping.
await context.pages()[0]?.close();
const parts = [];
for (const name of values.scenes.split(",")) {
  if (!isScene(name)) throw new Error(`No scene named ${name}. Scenes: ${Object.keys(SCENES)}`);
  parts.push(await record(context, SCENES[name]));
}
await context.close();

// One list of every frame and how long it shows, for ffmpeg's concat reader, then one encode.
NodeFS.mkdirSync(outDir, { recursive: true });
const list = parts.flatMap(({ frames, startAt, ended }) =>
  frames.flatMap((frame, index) => {
    const from = Math.max(frame.at, startAt);
    const until = frames[index + 1]?.at ?? ended;
    const seconds = Math.max(0.001, until - from);
    return [`file '${frame.file}'`, `duration ${seconds.toFixed(4)}`];
  }),
);
// The concat reader drops the last entry's duration unless the file repeats.
const last = parts.at(-1)?.frames.at(-1);
if (last) list.push(`file '${last.file}'`);
const listFile = NodePath.join(profile, "frames.txt");
NodeFS.writeFileSync(listFile, `${list.join("\n")}\n`);
const mp4 = NodePath.join(outDir, "demo.mp4");
NodeChildProcess.execFileSync(
  "ffmpeg",
  [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listFile,
    // Every frame the same size, an even one, at a steady 30 fps.
    "-vf",
    `scale=${SIZE.width * SCALE}:${SIZE.height * SCALE}:flags=lanczos,fps=30,format=yuv420p`,
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "16",
    "-tune",
    "stillimage",
    "-movflags",
    "+faststart",
    mp4,
  ],
  { stdio: "inherit" },
);
NodeChildProcess.execFileSync(
  "ffmpeg",
  ["-y", "-loglevel", "error", "-i", mp4, "-c", "copy", NodePath.join(outDir, "demo.mov")],
  { stdio: "inherit" },
);
NodeFS.rmSync(profile, { recursive: true, force: true });
console.log(mp4);
