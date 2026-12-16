/**
 * PROTOTYPE. Screenshots of the sidebar and the pop-out tab with a fixed, realistic review, so a
 * change to their look can be compared with the desktop app at the same size. No browser
 * extension, host or agent runs: the built pages get a stand-in for `chrome.runtime` that hands
 * them one session state.
 *
 *   pnpm build && node scripts/ui-shot.ts --label after-fonts
 *
 * Writes `.cadsense/ui-hillclimb/<label>/`: `popout.png` at 1440 x 900, the size of the desktop
 * app's screenshot in `apps/marketing/public/landing/app-review-2880w.webp`, then `sidebar.png`
 * and `sidebar-running.png` at the docked width, `sidebar-start.png` and `popout-start.png` for a
 * model with no conversation yet, and `popout-picker.png` and `sidebar-picker.png` with the model
 * picker open, `popout-hover-user.png` and `popout-hover-agent.png` with a message's hover row
 * shown, `popout-worked.png` with the turn's folded steps open, `popout-comments.png` with the
 * comments card docked at the first comment, and `popout-redo.png` with the Redo box open. All at
 * two device pixels per CSS pixel.
 *
 * The pictures in the fixture come from earlier runs under `.cadsense/`. With none there, the
 * pages show a gray square.
 *
 * `--onshape <tab url>` also loads the real extension into a throwaway profile, opens that public
 * Onshape tab signed out, and writes `onshape-button.png` (the Cadsense button on the page),
 * `onshape-shell.png` (the sidebar's loading shell, just after the click), `onshape-sidebar.png`
 * (the sidebar open beside the squeezed page, connected to a real host), `onshape-resized.png`
 * (after dragging its edge 200 px wider), and `onshape-timing.json` (milliseconds from the click
 * to the shell, to the sidebar's own page, and to its host, and the width after the drag).
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { chromium } from "playwright-core";

import type { SessionState, ShownComment, TabInfo } from "../src/session-state.ts";
import { installForUserDataDir } from "./install-host.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const dist = NodePath.join(packageDir, "dist");
const { values } = NodeUtil.parseArgs({
  options: { label: { type: "string", default: "shot" }, onshape: { type: "string" } },
});
const outDir = NodePath.join(packageDir, ".cadsense", "ui-hillclimb", values.label);

/** The newest Chromium that Playwright has downloaded, whatever version this package pins. */
function chromiumPath() {
  const cache = NodePath.join(NodeOS.homedir(), ".cache", "ms-playwright");
  const builds = NodeFS.readdirSync(cache)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const build of builds) {
    const path = NodePath.join(cache, build, "chrome-linux64", "chrome");
    if (NodeFS.existsSync(path)) return path;
  }
  throw new Error("No Chromium found in ~/.cache/ms-playwright.");
}

const GRAY_PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";

/** Base64 PNGs of whole-part views from earlier runs, most useful first. */
function pictures() {
  const wanted = [
    ["open-hillclimb", "captures", "mid-final-16-1.png"],
    ["mesh-compare", "neo-vortex-brushless-motor-session.png"],
    ["mesh-compare", "50t-pocketed-steel-spur-gear-20-dp-1-2-h-session.png"],
    ["mesh-compare", "64t-aluminum-plate-sprocket-25-maxspline-session.png"],
    ["mesh-compare", "92l-25-chain-session.png"],
  ];
  const found = wanted
    .map((parts) => NodePath.join(packageDir, ".cadsense", ...parts))
    .filter((path) => NodeFS.existsSync(path))
    .map((path) => NodeFS.readFileSync(path).toString("base64"));
  return found.length > 0 ? found : [GRAY_PIXEL];
}

const images = pictures();
const image = (index: number) => images[index % images.length]!;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const MODEL_URL =
  "https://cad.onshape.com/documents/845feb67f84fe2f0f4941266/w/ed3525182c2ae0453fa4e34a/e/b5853545a72a73af3a19137e";

const comments: ReadonlyArray<ShownComment> = [
  {
    number: 1,
    title: "Chain run has no tensioner",
    body: "The 92-link #25 chain wraps the 16T and 64T sprockets at a fixed center distance, and nothing takes up slack. #25 chain stretches in use, so this run will skip under load. Could the motor plate slide on slots, or is an idler planned?",
    targets: [
      { label: "92L #25 Chain <1>", image: image(4) },
      { label: "64t Aluminum Plate Sprocket <2>", image: image(3) },
    ],
    severity: "concern",
    category: "drivetrain",
    state: "open",
  },
  {
    number: 2,
    title: "Is the 50T gear meant to float on the shaft?",
    body: "The 50T pocketed gear sits on the hex shaft with a spacer on one side only. Under reversing loads it can walk toward the bearing. A second spacer or a shaft collar would hold it.",
    targets: [{ label: "50t Pocketed Steel Spur Gear <1>", image: image(2) }],
    severity: "question",
    category: "structure",
    state: "open",
  },
];

const finished: SessionState = {
  host: "ready",
  hostStatus: "",
  usesSession: true,
  running: false,
  model: "claude-opus-5-5",
  review: { source: MODEL_URL, title: "DriveInt | FullTelescope" },
  stream: [
    {
      kind: "user",
      text: "Review the drivetrain. Does the chain stage look right?",
      at: hoursAgo(0.05),
      steer: false,
    },
    {
      kind: "work",
      steps: ["cad_open", "cad_checks", "cad_capture", "cad_comments_publish"],
      done: 4,
      onshapeCalls: 85,
      refusedOnshapeCalls: 0,
      captures: [0, 1, 2, 3, 4],
    },
    { kind: "comments", numbers: [1, 2] },
    {
      kind: "agent",
      text: [
        "I published two comments. The automatic checks found the gear stages at the right center distances.",
        "**On the chain stage, I think it needs a tensioner.** The 16T to 64T run is at a fixed center distance, so there is nowhere for slack to go.",
        "- Is the motor plate meant to slide on slots?",
        "- Will an idler go on the slack side?",
        "That choice decides whether the side plates need to change.",
      ].join("\n\n"),
      at: hoursAgo(0.02),
    },
    { kind: "result", ok: true, turns: 14, durationMs: 96_400, costUsd: 0.412 },
  ],
  captures: images.map((picture) => ({ image: picture, tool: "cad_capture" })),
  comments,
  reviews: [
    {
      id: "live",
      title: "DriveInt | FullTelescope",
      source: MODEL_URL,
      openComments: 2,
      updatedAt: hoursAgo(0),
    },
    {
      id: "earlier",
      title: "DriveInt | FullTelescope",
      source: `${MODEL_URL}?earlier`,
      openComments: 4,
      updatedAt: hoursAgo(49),
    },
    {
      id: "robot",
      title: "Epsilon | 1678-2024-E-0000 CAD Release",
      source:
        "https://cad.onshape.com/documents/05760c4d8b40fba37db8fa48/w/f31b499c519e8471cced93dc/e/b53dde24ab8b46d679af9944",
      openComments: 18,
      updatedAt: hoursAgo(3),
    },
    {
      id: "kraken",
      title: "MKCad - Swerve | Configurable Kraken X60 Assembly",
      source:
        "https://cad.onshape.com/documents/2cad51ee956f732494213c6e/v/711fcc0deca72ba0961f4d40/e/64a06775f2e4cd5bca8709c3",
      openComments: 1,
      updatedAt: hoursAgo(28),
    },
  ],
  past: {},
  history: {},
  log: [{ kind: "status", text: "host ready" }],
};

const running: SessionState = {
  ...finished,
  running: true,
  stream: [
    finished.stream[0]!,
    {
      kind: "work",
      steps: ["cad_open", "cad_checks", "cad_capture"],
      // In the capture: the first two calls returned.
      done: 2,
      onshapeCalls: 85,
      refusedOnshapeCalls: 0,
      captures: [0, 1],
    },
  ],
  comments: [],
};

/** A model that is open but has no conversation yet, which shows the starting tasks. */
const fresh: SessionState = { ...finished, stream: [], captures: [], comments: [], model: null };

const tab: TabInfo = { url: MODEL_URL, title: "DriveInt | FullTelescope", signedIn: true };

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

const browser = await chromium.launch({ executablePath: chromiumPath() });
NodeFS.mkdirSync(outDir, { recursive: true });

/** Clicks to make before the picture, such as opening the model picker. */
type Prepare = (page: import("playwright-core").Page) => Promise<void>;

async function shot(
  name: string,
  page: "app.html" | "panel.html",
  size: { readonly width: number; readonly height: number },
  state: SessionState,
  prepare?: Prepare,
) {
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 2 });
  const tabPage = await context.newPage();
  // The built extension, served under a made-up origin so its module scripts load.
  await tabPage.route("http://cadsense.test/**", (route) => {
    const file = NodePath.join(dist, new URL(route.request().url()).pathname);
    return NodeFS.existsSync(file)
      ? route.fulfill({
          body: NodeFS.readFileSync(file),
          contentType: TYPES[NodePath.extname(file)] ?? "application/octet-stream",
        })
      : route.fulfill({ status: 404 });
  });
  // What a page gets from the background: one snapshot, then whatever events a check passes to
  // `window.cadsenseEmit`.
  await tabPage.addInitScript(
    ({ snapshot, tabInfo }) => {
      const port = {
        onMessage: {
          addListener: (listener: (message: unknown) => void) => {
            Object.assign(window, {
              cadsenseEmit: (event: unknown) => listener({ type: "event", event }),
            });
            setTimeout(() => listener({ type: "snapshot", state: snapshot, tab: tabInfo }), 0);
          },
        },
        onDisconnect: { addListener: () => undefined },
        postMessage: () => undefined,
      };
      Object.assign(window, {
        chrome: {
          runtime: { connect: () => port, getURL: (path: string) => `/${path}` },
          tabs: { create: () => undefined },
          storage: { local: { get: async () => ({}), set: async () => undefined } },
        },
      });
    },
    { snapshot: state, tabInfo: page === "panel.html" ? tab : null },
  );
  await tabPage.goto(`http://cadsense.test/${page}`);
  await tabPage.waitForSelector('body[data-host="ready"]');
  await tabPage.evaluate(() => document.fonts.ready);
  await prepare?.(tabPage);
  if (name === "sidebar-turn-end") await traceTurnEnd(tabPage);
  // Transitions and entrances settle before the picture.
  await tabPage.waitForTimeout(450);
  const target = NodePath.join(outDir, `${name}.png`);
  await tabPage.screenshot({ path: target });
  await context.close();
  console.log(target);
}

/**
 * Plays the end of a turn into the sidebar and records where its rows sit on every frame, to
 * `turn-end.json`: two more tool calls (the same tool again, then another), the answer, the
 * comments, and the result. `jumps` lists any frame where the prompt, the header or fold, or the
 * composer moved by more than a pixel, which a smooth ending should not have.
 */
async function traceTurnEnd(page: import("playwright-core").Page) {
  const emit = (event: unknown) =>
    page.evaluate((value) => {
      (window as unknown as { cadsenseEmit(event: unknown): void }).cadsenseEmit(value);
    }, event);
  const at = () => new Date().toISOString();
  await page.evaluate(() => {
    const frames: Array<Record<string, number | string>> = [];
    const top = (selector: string) =>
      Math.round(document.querySelector(selector)?.getBoundingClientRect().top ?? -1);
    const start = performance.now();
    const tick = () => {
      frames.push({
        t: Math.round(performance.now() - start),
        prompt: top("#stream .user"),
        header: top(".working-row, .turn-fold-row"),
        composer: top("#form"),
        label:
          document.querySelector(".tool-stack .tool-viewport > :last-child")?.textContent ?? "",
      });
      if (performance.now() - start < 4000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    Object.assign(window, { turnFrames: frames });
  });
  await page.waitForTimeout(400);
  await emit({ type: "tool_use", name: "mcp__cad__cad_capture", input: {} });
  await page.waitForTimeout(500);
  await emit({ type: "tool_use", name: "mcp__cad__cad_comments_publish", input: {} });
  await page.waitForTimeout(700);
  await emit({ type: "comments", comments: finished.comments });
  // While the turn runs, its comments are one line in the work log, not the card.
  await page.waitForTimeout(500);
  await page.screenshot({ path: NodePath.join(outDir, "turn-end-publishing.png") });
  await emit({ type: "agent_text", text: "I published two comments.", at: at() });
  await emit({ type: "finished", ok: true, turns: 9, durationMs: 98_000, costUsd: 0.4 });
  await emit({ type: "exited" });
  // Partway through the header turning into the fold.
  await page.waitForTimeout(160);
  await page.screenshot({ path: NodePath.join(outDir, "turn-end-morph.png") });
  await page.waitForTimeout(2_600);
  const frames = (await page.evaluate(
    () => (window as unknown as { turnFrames: unknown }).turnFrames,
  )) as Array<Record<string, number | string>>;
  const jumps = frames.flatMap((frame, index) => {
    const before = frames[index - 1];
    if (!before) return [];
    return (["prompt", "header", "composer"] as const).flatMap((field) => {
      const from = Number(before[field]);
      const to = Number(frame[field]);
      return from >= 0 && to >= 0 && Math.abs(to - from) > 1
        ? [{ t: frame.t, field, from, to }]
        : [];
    });
  });
  NodeFS.writeFileSync(
    NodePath.join(outDir, "turn-end.json"),
    JSON.stringify({ jumps, frames }, null, 2),
  );
  console.log({ jumps: jumps.length, firstJumps: jumps.slice(0, 6) });
}

await shot("sidebar-turn-end", "panel.html", { width: 480, height: 900 }, running);
await shot("popout", "app.html", { width: 1440, height: 900 }, finished);
await shot("sidebar", "panel.html", { width: 480, height: 900 }, finished);
await shot("sidebar-running", "panel.html", { width: 480, height: 900 }, running);
await shot("sidebar-start", "panel.html", { width: 480, height: 900 }, fresh);
await shot("popout-start", "app.html", { width: 1440, height: 900 }, fresh);
const openPicker: Prepare = (page) => page.click(".picker-trigger");
await shot("popout-picker", "app.html", { width: 1440, height: 900 }, finished, async (page) => {
  await openPicker(page);
  // The effort options, as the desktop shows them beside the panel.
  await page.click(".trait-row");
});
await shot("sidebar-picker", "panel.html", { width: 480, height: 900 }, finished, async (page) => {
  await openPicker(page);
  await page.click(".picker-row.more");
});
// The desktop's hover rows under each message, the turn's folded steps, and the comments card.
await shot("popout-hover-user", "app.html", { width: 1440, height: 900 }, finished, (page) =>
  page.hover("#stream .user"),
);
await shot("popout-hover-agent", "app.html", { width: 1440, height: 900 }, finished, (page) =>
  page.hover("#stream .agent"),
);
await shot("popout-worked", "app.html", { width: 1440, height: 900 }, finished, (page) =>
  page.click(".turn-fold"),
);
await shot("popout-comments", "app.html", { width: 1440, height: 900 }, finished, (page) =>
  page.click(".review-card-row"),
);
await shot("popout-redo", "app.html", { width: 1440, height: 900 }, finished, async (page) => {
  await page.hover("#stream .agent");
  await page.click('[aria-label="Redo with feedback"]');
});
// The model list collapsed to the desktop's icon rail by its toggle, and opened again.
await shot("popout-rail", "app.html", { width: 1440, height: 900 }, finished, async (page) => {
  await page.click("#nav-hide");
  await page.waitForTimeout(400);
});
await shot("popout-nav-back", "app.html", { width: 1440, height: 900 }, finished, async (page) => {
  await page.click("#nav-hide");
  await page.click("#nav-hide");
  await page.waitForTimeout(400);
});
// The tool-call stack opened, and hovered while folded.
await shot("sidebar-stack-open", "panel.html", { width: 480, height: 900 }, running, (page) =>
  page.click(".tool-toggle"),
);
await shot("sidebar-stack-hover", "panel.html", { width: 480, height: 900 }, running, (page) =>
  page.hover(".tool-stack"),
);
// While the agent runs: the composer's button is Stop, and Steer once something is typed.
await shot("sidebar-steer", "panel.html", { width: 480, height: 900 }, running, (page) =>
  page.fill("#prompt", "Also check the chain wrap angle"),
);
await browser.close();

if (values.onshape) {
  const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-ui-shot-"));
  installForUserDataDir(profile, NodePath.join(profile, "home"));
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: chromiumPath(),
    headless: true,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    args: [
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
      // WSL has no usable GPU, and Chrome no longer falls back to SwiftShader on its own.
      "--enable-unsafe-swiftshader",
    ],
  });
  const tabPage = context.pages()[0] ?? (await context.newPage());
  await tabPage.goto(values.onshape, { waitUntil: "domcontentloaded" });
  const button = tabPage.locator("#cadsense-poc-button");
  await button.waitFor({ state: "visible", timeout: 60_000 });
  // Onshape draws its own page for a while after the button appears.
  await tabPage.waitForTimeout(8_000);
  await tabPage.screenshot({
    path: NodePath.join(outDir, "onshape-button.png"),
    clip: { x: 1440 - 420, y: 0, width: 420, height: 260 },
  });
  // How long the sidebar takes to show its shell, and then its own page, after the click.
  const clicked = Date.now();
  await button.click();
  await tabPage.locator("#cadsense-poc-panel[data-open]").waitFor({ timeout: 10_000 });
  const shellMs = Date.now() - clicked;
  await tabPage.screenshot({ path: NodePath.join(outDir, "onshape-shell.png") });
  await tabPage.locator("#cadsense-poc-panel[data-ready]").waitFor({ timeout: 30_000 });
  const readyMs = Date.now() - clicked;
  const panel = tabPage.frameLocator("#cadsense-poc-panel iframe");
  await panel.locator('body[data-host="ready"]').waitFor({ timeout: 30_000 });
  const hostMs = Date.now() - clicked;
  await tabPage.waitForTimeout(1_500);
  await tabPage.screenshot({ path: NodePath.join(outDir, "onshape-sidebar.png") });
  // Drags the sidebar's left edge 200 px to the left, which widens it.
  const handle = await tabPage.locator("#cadsense-poc-panel .cadsense-handle").boundingBox();
  if (handle) {
    const x = handle.x + handle.width / 2;
    const y = handle.y + 300;
    await tabPage.mouse.move(x, y);
    await tabPage.mouse.down();
    await tabPage.mouse.move(x - 200, y, { steps: 10 });
    await tabPage.mouse.up();
    await tabPage.waitForTimeout(1_500);
  }
  const width = await tabPage
    .locator("#cadsense-poc-panel")
    .evaluate((element) => element.getBoundingClientRect().width);
  await tabPage.screenshot({ path: NodePath.join(outDir, "onshape-resized.png") });
  const timing = { shellMs, readyMs, hostMs, widthAfterDrag: width };
  NodeFS.writeFileSync(
    NodePath.join(outDir, "onshape-timing.json"),
    JSON.stringify(timing, null, 2),
  );
  console.log(timing);
  await context.close();
  NodeFS.rmSync(profile, { recursive: true, force: true });
}
