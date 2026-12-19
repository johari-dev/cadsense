/**
 * PROTOTYPE. Records a demo video of the extension in headless Chromium, with a drawn cursor so a
 * viewer can follow each click. Edit `SCENES` for each new visual change.
 *
 *   pnpm build && node scripts/demo-video.ts --label desktop --scenes intro,desktop,outro \
 *     [--home .cadsense/home]
 *
 * Scenes, recorded in the order given: `intro` and `outro` (cards on the move to one server and
 * one UI) and `desktop` (the toolbar tab: the desktop app on the real server, adding a STEP file
 * and running a review, captioned).
 *
 * Writes `.cadsense/demos/<label>/demo.mp4` and `demo.mov`, at 2880 x 1800: Chrome's own
 * screencast at two device pixels per CSS pixel, encoded once. The browser loads the built
 * extension with a host on `--home`, the host's data directory. Timing is real: no part of the
 * recording is sped up, but each scene's video starts where it calls `start`, after its page has
 * loaded.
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
    scenes: { type: "string", default: "desktop" },
  },
});
const outDir = NodePath.join(packageDir, ".cadsense", "demos", values.label);
const SIZE = { width: 1440, height: 900 };
/** Device pixels per CSS pixel in the video: text gets twice the pixels of a 1x capture. */
const SCALE = 2;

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

/** What changed, before the screens show it. */
const introScene = (page: Page, start: Start) =>
  card(
    page,
    start,
    [
      "The extension now uses the desktop app's code",
      "Before: the extension had its own copy of the chat, and its own way to run Claude.",
      "Now: the extension starts the same Cadsense server as the desktop app, and shows the desktop's web app.",
      "This video shows the new tab.",
    ],
    9,
  );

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
  desktop: desktopScene,
  outro: outroScene,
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
