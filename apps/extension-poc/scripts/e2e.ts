/**
 * PROTOTYPE. End-to-end run of the whole chain with no fakes: Chromium loads the built extension,
 * an extension page connects to the native host, the host runs the real `claude` CLI, and the
 * agent does the work. Run `pnpm build` first. The review modes also need the web build
 * (`pnpm --filter @cadsense/web build`), which `cadsense mcp` renders with.
 *
 *   node scripts/e2e.ts [--onshape-url <url> | --file <cad file>] [--out <dir>]
 *                       [--prompt <text>]... [--then-replace-file <cad file>] [--video]
 *
 * It runs one of three flows:
 *
 *   (no source)          The viewer page: the agent drives the three.js viewer with the viewer tools.
 *   --onshape-url <url>  The real flow. Opens that Onshape tab, opens the Cadsense panel the content
 *                        script adds to the page, and reviews the tab with the Cadsense tools.
 *                        Cadsense reads Onshape through the browser's Onshape session, so the
 *                        review only completes in a profile that is signed in to Onshape. This
 *                        script's fresh profile is signed out: the run then checks that the calls
 *                        went through the tab and that Onshape answered 401. With
 *                        ONSHAPE_CREDENTIAL_FILE set (JSON with `accessKeyId` and `secretKey`),
 *                        Cadsense uses that API key instead and the review completes.
 *   --file <cad file>    The same panel and review path on a local STEP file, with no Onshape page
 *                        and no key.
 *
 * Each --prompt is one turn of the same conversation, sent after the previous one finishes.
 * --then-replace-file tests a return visit to a changed model: after the first prompt it copies
 * that file over the --file one, and by default sends a second prompt asking what changed.
 * `scripts/moved-nuts-step.ts` writes such a changed file for the sample assembly.
 * --video also records the page to `demo.webm`, typing the prompts at a readable speed.
 * --pick <model name> [--effort <label>] chooses the model, such as "Claude Opus 5.5", and its
 * reasoning level, such as "Low", in the composer's model picker before the first prompt, and
 * checks that Claude Code ran that model.
 * --steer <text> types that text into the composer once the agent's first tool call shows, while
 * the first prompt runs, and sends it with the composer's button, which must have turned from Stop
 * into Steer. The run must take it in and still finish.
 *
 * Keeps what a person needs to judge the run under --out (default `.cadsense/e2e/<timestamp>`):
 *
 *   page.png         the page after the agent finished
 *   new-thread.png   the page after the sidebar's New thread button
 *   popout.png       the pop-out tab, opened after the review to show the same session, with
 *                    the review's model in 3D
 *   popout-focus.png the same tab after selecting the first comment, which frames its locations
 *   popout-pin.png   after clicking one of its pins, which shows that location the agent's way
 *   restart.png      the pop-out in a second, fresh browser on the same data directory, which
 *                    shows the review's saved conversation (file flow)
 *   capture-N.png    each picture the agent took, in order
 *   log.json         the page's log: prompts, agent text, tool calls and results
 *   summary.json     pass or fail for each check, the comments, and the final viewer state
 *   home/            the `cadsense mcp` data directory, with its own report under reports/
 *
 * Exits non-zero when a check fails. Set CADSENSE_CHROMIUM_PATH to a full Chromium build (not the
 * headless shell, which cannot load extensions); the default is the newest one Playwright has
 * downloaded.
 *
 * On Windows it runs the host that `install-host.ts --windows` registered, natively, so `home/`
 * stays empty and the review lands in that host's data directory.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { chromium, type Frame, type Page } from "playwright-core";

import { isHostWindows } from "@cadsense/shared/hostProcess";
import * as Effect from "effect/Effect";

import { extensionId, installForUserDataDir } from "./install-host.ts";

/** Whether this runs on Windows, where Chromium finds native hosts in the registry. */
const onWindows = Effect.runSync(isHostWindows);

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const { values } = NodeUtil.parseArgs({
  options: {
    "onshape-url": { type: "string" },
    file: { type: "string" },
    out: { type: "string" },
    prompt: { type: "string", multiple: true },
    "then-replace-file": { type: "string" },
    video: { type: "boolean" },
    pick: { type: "string" },
    effort: { type: "string" },
    steer: { type: "string" },
  },
});
if (values["onshape-url"] && values.file)
  throw new Error("Pass --onshape-url or --file, not both.");
const replacement = values["then-replace-file"];
if (replacement && !values.file) throw new Error("--then-replace-file needs --file.");
const flow = values["onshape-url"] ? "onshape" : values.file ? "file" : "viewer";
const hasOnshapeKey = Boolean(process.env.ONSHAPE_CREDENTIAL_FILE);
const out = NodePath.resolve(
  values.out ??
    NodePath.join(packageDir, ".cadsense", "e2e", new Date().toISOString().replaceAll(":", "-")),
);
const prompts =
  values.prompt ??
  (flow === "viewer"
    ? [
        "Look at this model from two different angles. Work out which parts are the bolts, highlight them, and pin one comment on the largest part saying what it is.",
      ]
    : [
        "Give this a quick review. Look at it from two angles, then publish exactly one comment on the most important thing you notice.",
        ...(replacement
          ? ["I changed the model. What changed, and does your comment still apply?"]
          : []),
      ]);
const viewport = { width: 1280, height: 800 };

/** Opens every finished turn's folded steps, where the agent's pictures are. */
async function openFolds(view: Pick<import("playwright-core").Page, "locator">) {
  const closed = view.locator('.turn-fold[aria-expanded="false"]');
  for (let left = await closed.count(); left > 0; left -= 1) await closed.first().click();
}

function findChromium() {
  if (process.env.CADSENSE_CHROMIUM_PATH) return process.env.CADSENSE_CHROMIUM_PATH;
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    (onWindows
      ? NodePath.join(process.env.LOCALAPPDATA ?? NodeOS.homedir(), "ms-playwright")
      : NodePath.join(NodeOS.homedir(), ".cache", "ms-playwright"));
  const newest = NodeFS.readdirSync(cache)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((left, right) => Number(right.split("-")[1]) - Number(left.split("-")[1]))[0];
  if (!newest) throw new Error("No Chromium in the Playwright cache. Set CADSENSE_CHROMIUM_PATH.");
  return onWindows
    ? NodePath.join(cache, newest, "chrome-win64", "chrome.exe")
    : NodePath.join(cache, newest, "chrome-linux64", "chrome");
}

const extensionDir = NodePath.join(packageDir, "dist");
if (!NodeFS.existsSync(NodePath.join(extensionDir, "manifest.json")))
  throw new Error("dist/ is missing. Run `pnpm build` first.");
NodeFS.mkdirSync(out, { recursive: true });
const userDataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-poc-profile-"));
// Chromium on Windows finds native hosts in the registry only, so there the run uses the host
// `install-host.ts --windows` registered, with that host's data directory.
if (!onWindows) installForUserDataDir(userDataDir, NodePath.join(out, "home"));

const browserArgs = [
  `--disable-extensions-except=${extensionDir}`,
  `--load-extension=${extensionDir}`,
  // WSL and CI have no usable GPU, and Chrome no longer falls back to SwiftShader on its own.
  "--enable-unsafe-swiftshader",
];
const context = await chromium.launchPersistentContext(userDataDir, {
  executablePath: findChromium(),
  headless: true,
  viewport,
  ...(values.video ? { recordVideo: { dir: out, size: viewport } } : {}),
  args: browserArgs,
});
// A persistent context opens with one blank page. Using it keeps the recording to one file.
const page = context.pages()[0] ?? (await context.newPage());

/** Opens the flow's extension page and returns the frame that holds its controls. */
async function openSurface(): Promise<Page | Frame> {
  const origin = `chrome-extension://${extensionId}`;
  if (flow === "viewer") {
    await page.goto(`${origin}/viewer.html`);
    return page;
  }
  if (flow === "file") {
    const file = NodePath.resolve(values.file ?? "");
    await page.goto(`${origin}/panel.html?source=${encodeURIComponent(file)}`);
    return page;
  }
  // Onshape keeps loading model data for a long time, so do not wait for the network to go idle.
  await page.goto(values["onshape-url"] ?? "", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#cadsense-poc-button", { timeout: 120_000 });
  // Let Onshape draw the model before the panel opens over part of it.
  await page.waitForTimeout(20_000);
  await page.click("#cadsense-poc-button");
  // The sidebar is a box with a loading shell, a drag handle, and the frame.
  const panel = await page.waitForSelector("#cadsense-poc-panel iframe");
  const frame = await panel.contentFrame();
  if (!frame) throw new Error("The Cadsense panel has no frame.");
  return frame;
}

try {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const surface = await openSurface();
  await surface.waitForSelector('body[data-host="ready"][data-subject="ready"]', {
    timeout: 120_000,
  });
  if (values.pick) {
    // The same clicks a person makes in the picker.
    await surface.click(".picker-trigger");
    await surface.locator(".picker-tab", { hasText: "Claude" }).click();
    await surface.locator(".picker-row-name", { hasText: values.pick }).first().click();
    if (values.effort) {
      await surface.click(".picker-trigger");
      await surface.locator(".trait-row", { hasText: "Reasoning level" }).click();
      await surface.locator(".picker-option", { hasText: values.effort }).first().click();
      await surface.locator(".picker-search input").press("Escape");
    }
    await surface.locator(".picker-trigger").screenshot({ path: NodePath.join(out, "picker.png") });
  }
  /** What the composer's one button did: idle with an empty box, and around a steer. */
  const composer = {
    emptyDisabled: await surface.locator("#send").isDisabled(),
    runningAction: "",
    steerAction: "",
    steered: false,
  };
  for (const [index, prompt] of prompts.entries()) {
    // The model changes on disk between the first look and the return visit.
    if (index === 1 && replacement && values.file) NodeFS.copyFileSync(replacement, values.file);
    if (values.video) await surface.locator("#prompt").pressSequentially(prompt, { delay: 12 });
    else await surface.fill("#prompt", prompt);
    await surface.click("#send");
    // A review of a real assembly takes many minutes. A refused prompt goes idle at once.
    // The sidebar keeps its log in a closed drawer, so the entry exists without being visible.
    await surface.waitForSelector('#log [data-entry="user"]', { state: "attached" });
    if (index === 0 && values.steer) {
      await surface.waitForSelector('#log [data-entry="tool"]', {
        state: "attached",
        timeout: 600_000,
      });
      composer.runningAction = (await surface.locator("#send").getAttribute("data-action")) ?? "";
      await surface.fill("#prompt", values.steer);
      composer.steerAction = (await surface.locator("#send").getAttribute("data-action")) ?? "";
      await surface.click("#send");
      composer.steered = true;
    }
    await surface.waitForSelector('body[data-run="idle"]', { timeout: 3_600_000 });
    // Leave the result on screen long enough to read in the recording.
    if (values.video) await page.waitForTimeout(3_000);
  }

  const log = await surface.$$eval("#log > div", (entries) =>
    entries.map((entry) => ({
      kind: (entry as HTMLElement).dataset.entry ?? "",
      text: entry.textContent ?? "",
    })),
  );
  // A finished turn folds its steps and pictures behind "Worked for ...", as on the desktop.
  await openFolds(surface);
  const captures = await surface.$$eval("img[data-capture]", (images) =>
    images.map((image) => (image as HTMLImageElement).src.replace(/^data:image\/png;base64,/, "")),
  );
  // The viewer page lists comments in #comments. The sidebar shows them as cards in the chat.
  const comments = await surface.$$eval("#comments li, [data-comment]", (items) =>
    items.map((item) => item.textContent ?? ""),
  );
  const sourceShown = flow === "viewer" ? null : await surface.textContent("#source");
  /** A signed-out session cannot download the model, so that run has no review to check. */
  // The panel header asks the user to sign in when the tab has no Onshape session.
  const signedOut = !hasOnshapeKey && /sign in to onshape/i.test(sourceShown ?? "");

  // The pop-out tab is a second view of the same session, so it must show the same review.
  const popout = flow === "viewer" ? null : await context.newPage();
  if (popout) {
    popout.on("pageerror", (error) => pageErrors.push(`pop-out: ${error.message}`));
    await popout.goto(`chrome-extension://${extensionId}/app.html`);
    await popout.waitForSelector('body[data-host="ready"]', { timeout: 60_000 });
    // The model arrives from the host part by part; a large one takes a while.
    await popout
      .waitForSelector('.scene[data-scene="ready"], .scene[data-scene="error"]', {
        timeout: 300_000,
      })
      .catch(() => undefined);
    await popout.waitForTimeout(1_000);
    await popout.screenshot({ path: NodePath.join(out, "popout.png") });
    // The comments card opens from the button on the 3D view, as on the desktop.
    await popout
      .locator(".stage-comments")
      .click({ timeout: 5_000 })
      .catch(() => undefined);
    await openFolds(popout);
  }
  const popoutComments = (await popout?.locator("#comments-dock [data-comment]").count()) ?? 0;
  const popoutPictures = (await popout?.locator("#stream img[data-capture]").count()) ?? 0;
  // A signed-out run has no model, so the pop-out may have no 3D view at all.
  const sceneState =
    (await popout
      ?.locator(".scene")
      .getAttribute("data-scene", { timeout: 5_000 })
      .catch(() => null)) ?? null;
  const sceneStatus =
    (await popout
      ?.locator(".scene-status")
      .textContent({ timeout: 5_000 })
      .catch(() => null)) ?? "";
  // Pins are placed on screen; the hidden ones are behind the camera or out of view.
  const pinsShown = (await popout?.locator('.scene-pin[style*="visible"]').count()) ?? 0;
  // Where the first pin sits on screen, so a move of the camera shows as a move of the pin.
  const firstPin = () => popout?.locator(".scene-pin").first().getAttribute("style") ?? null;
  let focusNotice = "";
  let focused: string | null = null;
  let pinMoved = false;
  let pinNotice = "";
  let leftComment = false;
  if (popout && sceneState === "ready" && popoutComments > 0) {
    const before = await firstPin();
    await popout.locator("#comments-dock .dock-row-head").first().click();
    // The camera eases to the comment's locations.
    await popout.waitForTimeout(1_500);
    focusNotice = (await popout.locator(".scene-status").textContent()) ?? "";
    focused = await popout.locator(".scene").getAttribute("data-focused");
    pinMoved = before !== (await firstPin());
    await popout.screenshot({ path: NodePath.join(out, "popout-focus.png") });
    // One pin frames its own location. A point location replays the agent's captured view.
    await popout.locator('.scene-pin[style*="visible"]').first().click();
    await popout.waitForTimeout(1_500);
    pinNotice = (await popout.locator(".scene-status").textContent()) ?? "";
    await popout.screenshot({ path: NodePath.join(out, "popout-pin.png") });
    // A click on empty space, the canvas's top-left corner, leaves the comment.
    await popout.locator(".scene canvas").click({ position: { x: 12, y: 60 } });
    await popout.waitForTimeout(800);
    leftComment = (await popout.locator(".scene").getAttribute("data-focused")) === null;
  }
  const state: unknown =
    flow === "viewer" ? JSON.parse((await surface.textContent("#state")) ?? "null") : null;
  captures.forEach((capture, index) =>
    NodeFS.writeFileSync(
      NodePath.join(out, `capture-${index + 1}.png`),
      Buffer.from(capture, "base64"),
    ),
  );
  // Onshape redraws its WebGL canvas constantly under software rendering, which can stall a
  // screenshot. The run's result does not depend on it.
  await page
    .screenshot({ path: NodePath.join(out, "page.png"), timeout: 60_000 })
    .catch((cause: Error) => console.error(`No page.png: ${cause.message.split("\n")[0]}`));
  NodeFS.writeFileSync(NodePath.join(out, "log.json"), JSON.stringify(log, null, 2));

  // A second browser with a fresh profile on the same data directory, as after a restart: the
  // pop-out opens on the newest review, which must show the conversation the host saved.
  const saved = { prompt: false, agent: false, pictures: 0, comments: 0 };
  if (flow === "file") {
    const freshProfile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-poc-again-"));
    if (!onWindows) installForUserDataDir(freshProfile, NodePath.join(out, "home"));
    const again = await chromium.launchPersistentContext(freshProfile, {
      executablePath: findChromium(),
      headless: true,
      viewport,
      args: browserArgs,
    });
    try {
      const tab = again.pages()[0] ?? (await again.newPage());
      tab.on("pageerror", (error) => pageErrors.push(`after restart: ${error.message}`));
      await tab.goto(`chrome-extension://${extensionId}/app.html`);
      await tab.waitForSelector("#stream .user", { timeout: 60_000 }).catch(() => undefined);
      await tab.waitForTimeout(1_000);
      saved.prompt = (await tab.locator("#stream .user").first().textContent()) === prompts[0];
      saved.agent = (await tab.locator("#stream .agent").count()) > 0;
      await openFolds(tab);
      saved.pictures = await tab.locator("#stream img[data-capture]").count();
      saved.comments = await tab.locator("#stream .review-card-row").count();
      await tab.screenshot({ path: NodePath.join(out, "restart.png") });
    } finally {
      await again.close();
      NodeFS.rmSync(freshProfile, { recursive: true, force: true });
    }
  }

  // Last, since it ends the review the checks above look at: the sidebar's New thread button
  // clears the conversation and shows the starting tasks again.
  let newThread = false;
  if (flow !== "viewer") {
    await surface.click("#new-thread");
    newThread = await surface
      .waitForFunction(
        () =>
          document.querySelectorAll("#stream .user").length === 0 &&
          document.querySelector("#stream .suggestions, #stream .hero") !== null,
        null,
        { timeout: 10_000 },
      )
      .then(() => true)
      .catch(() => false);
    await page
      .screenshot({ path: NodePath.join(out, "new-thread.png"), timeout: 60_000 })
      .catch(() => undefined);
  }

  const called = (tool: string) => log.some((entry) => entry.text.startsWith(`→ ${tool}`));
  const reviewed = {
    "claude started": log.some((entry) => entry.text.startsWith("claude started")),
    // A steer joins the running turn, or runs right after it when it arrives as the turn ends.
    "every prompt finished without an error":
      log.filter((entry) => entry.text.startsWith("finished")).length >= prompts.length &&
      !log.some((entry) => entry.text.startsWith("failed")),
    "an empty composer cannot send": composer.emptyDisabled,
    ...(values.steer
      ? {
          "the composer's button is Stop while the agent works": composer.runningAction === "stop",
          "typing while the agent works turns it into Steer": composer.steerAction === "steer",
          "the steer joins the conversation": log.some(
            (entry) => entry.kind === "user" && entry.text === values.steer,
          ),
        }
      : {}),
    "the agent took at least two pictures": captures.length >= 2,
    "every picture is a real picture, not a blank frame": captures.every(
      (capture) => capture.length > 4_000,
    ),
    "the page shows at least one comment": comments.length >= 1,
    "the agent answered in text": log.some((entry) => entry.kind === "agent"),
  };
  // The picker names models "Claude Opus 5.5"; Claude Code reports the slug, "claude-opus-5-5".
  const pickedSlug = values.pick?.toLowerCase().replaceAll(/[ .]/g, "-");
  const checks: Record<string, boolean> = {
    ...(flow === "viewer" ? {} : { "new thread clears the conversation": newThread }),
    "the page had no script errors": pageErrors.length === 0,
    ...(pickedSlug
      ? {
          // A short name such as "Opus 5.5" matches the slug claude-opus-5-5.
          "claude ran the model picked in the composer": log.some(
            (entry) => entry.text.startsWith("claude started (") && entry.text.includes(pickedSlug),
          ),
        }
      : {}),
    ...(popout
      ? {
          "the pop-out tab shows the same comments": popoutComments === comments.length,
          "the pop-out tab shows the same pictures": popoutPictures === captures.length,
          // A signed-out tab never downloads the model, so there is nothing to show in 3D.
          ...(signedOut ? {} : { "the pop-out tab shows the model in 3D": sceneState === "ready" }),
          ...(comments.length > 0
            ? {
                "the 3D view pins the comments on the model": pinsShown >= 1,
                "selecting a comment frames it in 3D": focused === "1" && pinMoved,
                // A point pin replays the agent's view. A part pin frames the part, ghosting what
                // is in the way. Either is right; the agent chooses which kind to pin.
                "a pin frames its location": [
                  "Showing the agent's view",
                  "",
                  "Blocking parts ghosted",
                  "Target temporarily revealed",
                ].includes(pinNotice),
                "a click on empty space leaves the comment": leftComment,
              }
            : {}),
        }
      : {}),
    ...(flow === "viewer"
      ? { ...reviewed, "the agent listed the parts": called("viewer_parts") }
      : {}),
    ...(flow === "file"
      ? {
          ...reviewed,
          "the agent opened the file with Cadsense": called("cad_open"),
          "a new browser shows the saved conversation":
            saved.prompt &&
            saved.agent &&
            saved.pictures === captures.length &&
            saved.comments === comments.length,
        }
      : {}),
    ...(replacement
      ? {
          "the host noticed that the model changed": log.some((entry) =>
            entry.text.startsWith("The model changed"),
          ),
          "the agent opened the model again after the change":
            log.filter((entry) => entry.text.startsWith("→ cad_open")).length >= 2,
          "the agent compared the two versions": called("cad_diff"),
        }
      : {}),
    ...(flow === "onshape"
      ? {
          // Reaching this point means the content script added the button and the panel.
          "the panel names the Onshape tab":
            sourceShown !== null && !sourceShown.startsWith("Open an assembly"),
          "the agent opened the tab with Cadsense": called("cad_open"),
          ...(hasOnshapeKey
            ? {}
            : {
                "Cadsense's Onshape calls went through the tab's session": log.some((entry) =>
                  entry.text.startsWith("Onshape "),
                ),
              }),
          ...(signedOut
            ? {
                "Onshape refused the signed-out session with 401": log.some((entry) =>
                  /^Onshape \S+ \S+ → 401/.test(entry.text),
                ),
                "claude started": reviewed["claude started"],
                "every prompt finished without an error":
                  reviewed["every prompt finished without an error"],
              }
            : reviewed),
        }
      : {}),
  };
  NodeFS.writeFileSync(
    NodePath.join(out, "summary.json"),
    JSON.stringify(
      {
        flow,
        hasOnshapeKey,
        signedOut,
        prompts,
        checks,
        sourceShown,
        comments,
        state,
        pageErrors,
        saved,
        scene: {
          state: sceneState,
          status: sceneStatus,
          pinsShown,
          focusNotice,
          focused,
          pinMoved,
          pinNotice,
        },
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ out, flow, checks, sourceShown, comments }, null, 2));
  if (Object.values(checks).includes(false)) process.exitCode = 1;
} finally {
  // Playwright finishes writing the video when the context closes.
  await context.close();
  const recording = await page.video()?.path();
  if (recording) NodeFS.renameSync(recording, NodePath.join(out, "demo.webm"));
  NodeFS.rmSync(userDataDir, { recursive: true, force: true });
}
