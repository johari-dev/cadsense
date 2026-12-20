/**
 * PROTOTYPE. End-to-end run of the desktop app in a browser tab, with no fakes: Chromium loads the
 * built extension, its toolbar page (`desktop.html`) asks the native host for the real Cadsense
 * server, and frames the desktop's own web app from it. The run then uses that app as a person
 * would: its setup screen refuses to scan a folder on this computer (only the desktop's token may),
 * so the run adds the CAD file as the desktop app does, through the setup screen in a plain tab on
 * the server's address with the server's token. The page then opens the model, sends a prompt,
 * and waits for the server's agent to answer. Run `pnpm build` here and `pnpm --filter @cadsense/web build`
 * first.
 *
 *   node scripts/e2e-desktop.ts [--out <dir>] [--file <cad file>] [--prompt <text>]
 *                               [--onshape-url <public Onshape tab url>] [--first-run-only]
 *
 * Before that it checks what the page shows with no server (no native host registered, and a host
 * whose server cannot start), and that the host's Onshape relay refuses calls without its secret
 * and calls it must not pass on. Those are sent straight to the relay's socket, as the server
 * sends its calls. Only the server learns a real host's secret, so this run fixes it with the
 * host's e2e-only `CADSENSE_POC_E2E_RELAY_SECRET` in the launcher it writes.
 *
 * With --onshape-url it sends more calls the same way once an Onshape tab is open: it asks the
 * relay who it is, sends one call that names this relay and one that names another, and sends
 * one that must run as an Onshape user. The profile is signed out, so the extension's background
 * refuses that one. The background, not the tab, makes every call that goes through.
 *
 * With --onshape-url it first runs the sidebar as a new user would: a second browser and server
 * with no AI provider ready (Codex on an empty home, Claude turned off). The import card must
 * offer the reviewer sign-in, up to its link, and drop it once a provider is ready. It never
 * finishes a sign-in. --first-run-only stops after that part.
 *
 * Keeps under --out (default `.cadsense/e2e-desktop/<timestamp>`):
 *
 *   missing-host.png   the page in a browser with no native host registered
 *   server-failed.png  the page when the host starts and its server does not
 *   started.png    the app as it first appears
 *   page-folder-refused.png  the page's setup after it tried to scan a folder on this computer
 *   model.png      after the model is added
 *   answer.png     after the agent answered
 *   sidebar-*.png  the same thread in the sidebar layout: its chat, its settings, its chat at
 *                  360, 420, 640 and 900 px wide, its Model tab (-model-420/-360, after a row
 *                  tap -model-pinned), its Comments tab (-comments-expanded, after Resolve
 *                  -resolved), each tab at 360 and 420 (-<tab>-<width>), a part drawing
 *                  in the Model tab (-drawing, and -drawing-360), and the header's thread
 *                  menu (-thread-menu)
 *   sidebar-run-chat.png  the sidebar's chat while the agent works on the CAD, with
 *                  desktop-run-floating.png the desktop layout at that moment, its view floating
 *   sidebar-threads-<width>.png  the sidebar layout's Threads tab at 360 and 420 px wide
 *   sidebar-settings-scrolled.png  its settings with the page tabs scrolled to the end
 *   full-tab.png   the tab that "Open in a full tab" in the sidebar opened, on the same thread
 *   onshape-sidebar.png  with --onshape-url: the sidebar in the Onshape page after the agent answered
 *   onshape-threads.png  with --onshape-url: the sidebar's Threads tab on that document
 *   onshape-<width>.png  with --onshape-url: the sidebar dragged to 360, 420, 640 and 900 px
 *   onshape-threads-<width>.png  with --onshape-url: the Threads tab at 360 and 420 px, and
 *                  `-expanded` after the local model was expanded under the document's
 *   onshape-other-thread.png with --onshape-url: the Chat tab on the local model's thread,
 *                  picked in Threads, and onshape-own-model-again.png the import card once the
 *                  route is back on the document's model
 *   onshape-followed.png with --onshape-url: the sidebar after Onshape moved to another tab,
 *                  with onshape-review-prompt.png its Review prompt, and onshape-reviewed.png
 *                  the import that Review started
 *   onshape-full-tab.png with --onshape-url: the full tab opened from the sidebar in the Onshape page
 *   first-run-desktop.png    with --onshape-url: the desktop's setup screen with no provider ready,
 *                            and first-run-desktop-picker.png its reviewer picker
 *   first-run-<width>.png    with --onshape-url: the sidebar's import card with its reviewer step,
 *                            at 360 and 420 px, once the signed-out download asks to sign in
 *   first-run-sign-in-<width>.png  the same card once Codex's sign-in link is up
 *   first-run-cancelled-420.png    the card after Cancel, back on its two sign-in buttons
 *   first-run-ready.png      the card once a provider is ready, with no reviewer step
 *   first-run-home/          the first-run host's data, and the empty provider homes
 *   failed-N.png   each open tab, when the run stopped early
 *   layout-shifts.json  every layout shift and composer sample of the desktop layout, the
 *                  sidebar layout and the Onshape sidebar, by phase (`layout-shifts.ts`)
 *   layout-shifts.txt   the same, each layout's moved elements ranked by the shift they caused
 *   summary.json   pass or fail for each check, the server calls the app made, and each
 *                  layout's total shift by phase
 *   home/          the host's data, with the server's under app/
 *
 * Exits non-zero when a check fails.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  ONSHAPE_RELAY_ID_HEADER,
  ONSHAPE_RELAY_STATUS_PATH,
  ONSHAPE_RELAY_USER_HEADER,
  OnshapeSessionRelayStatus,
} from "@cadsense/contracts/browserExtension";
import { onshapeSourceKey } from "@cadsense/contracts/onshapeUrls";
import { embeddedAppUrl } from "@cadsense/contracts/sidebarEmbed";
import * as Schema from "effect/Schema";
import type { Frame, FrameLocator, Locator, Page } from "playwright-core";

import { launchWithExtension } from "./chromium.ts";
import { extensionId } from "./install-host.ts";
import { dragSidebar, recordLayoutShifts, totalShift } from "./layout-shifts.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
/**
 * How long after a part drawing arrives a page that first shows its card opens the drawing by
 * itself: `AUTO_OPEN_WINDOW_MS` in `apps/web/src/cad/CadChatRows.tsx` (20 seconds), and a margin.
 */
const DRAWING_OPENS_ITSELF_MS = 25_000;
const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    file: { type: "string", default: "../server/src/localCad/testFixtures/dm1-id-214.stp" },
    prompt: {
      type: "string",
      default:
        "Publish one comment on the most important problem, then say how many bolts this model has.",
    },
    /**
     * A public Onshape tab to also test the sidebar on: the Cadsense button opens the sidebar
     * layout bound to that document, and the agent reads it through the browser with no API key.
     */
    "onshape-url": { type: "string" },
    /** Runs only the first-run sidebar check, which needs --onshape-url. */
    "first-run-only": { type: "boolean", default: false },
    /** The model to pick in the composer, by its name in the picker. */
    model: { type: "string", default: "Opus 5.5" },
  },
});
const out = NodePath.resolve(
  values.out ??
    NodePath.join(
      packageDir,
      ".cadsense",
      "e2e-desktop",
      new Date().toISOString().replaceAll(":", "-"),
    ),
);
NodeFS.mkdirSync(out, { recursive: true });

// The model's folder holds only the one file, so the setup screen lists only it.
const modelDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-desktop-model-"));
const modelFile = NodePath.join(modelDir, NodePath.basename(values.file));
NodeFS.copyFileSync(NodePath.resolve(packageDir, values.file), modelFile);

/**
 * A headless Chromium with the built extension, on a new profile. With `home`, the native host is
 * registered for that profile in its standalone mode and keeps its data there: this run is of a
 * host that starts its own server. (`e2e-attach.ts` is the run of a host that attaches to the
 * desktop's.) Without, no host is registered. With `relaySecret`, the host's relay takes that
 * secret (see `host/host.ts`), so this run can call it as the server does.
 */
const launch = (home: string | null, relaySecret?: string) =>
  launchWithExtension(
    home === null
      ? null
      : { home, ...(relaySecret === undefined ? {} : { e2eRelaySecret: relaySecret }) },
  );

/**
 * What `desktop.html` shows in a browser that gets no server: one with no host registered
 * (`home` null), or one whose host keeps its data in `home`. `settled` is false when the page
 * was still showing its loading mark after 30 seconds.
 */
async function pageWithoutServer(home: string | null, picture: string) {
  const browser = await launch(home);
  try {
    const page = browser.pages()[0] ?? (await browser.newPage());
    await page.goto(`chrome-extension://${extensionId}/desktop.html`);
    const settled = await page.waitForSelector("body[data-backend]", { timeout: 30_000 }).then(
      () => true,
      () => false,
    );
    await page.screenshot({ path: NodePath.join(out, picture) });
    return {
      settled,
      state: await page.getAttribute("body", "data-backend"),
      reason: await page.getAttribute("body", "data-backend-reason"),
      title: (await page.locator("#status .card h1").allInnerTexts()).join(""),
      text: (await page.locator("#status").innerText()).trim(),
      link: await page
        .locator("#status .card a")
        .getAttribute("href", { timeout: 1_000 })
        .catch(() => null),
      loadingMarks: await page.locator("#status .loading-mark").count(),
      buttons: await page.locator("#status .card button").allInnerTexts(),
    };
  } finally {
    await browser.close();
  }
}

/**
 * The Onshape sidebar as a new user first sees it, on a browser and server of its own, with no AI
 * provider ready: Codex reads an empty home, and Claude, which also reads an empty home, starts
 * turned off. The import card must show the reviewer step, say the signed-out tab is signed out of
 * Onshape, start Codex's sign-in up to its link (never opened), and drop the step once a provider
 * is ready. Turning Claude on makes it ready the way the main run's Claude is, through this
 * process's environment, so no real provider home is used. The desktop's setup screen on the same
 * server shows its own reviewer step, as before. Returns its checks, and what it saw.
 */
async function firstRunInSidebar(onshapeUrl: string) {
  const checks: Record<string, boolean> = {};
  const seen = {
    onshapeSignIn: "",
    onshapeSignInBeforeDownload: false,
    signedOutFailure: {
      text: "",
      href: null as string | null,
      target: null as string | null,
      card: "",
    },
    pageErrors: [] as string[],
  };
  const firstHome = NodePath.join(out, "first-run-home");
  const emptyHomes = {
    claudeAgent: NodePath.join(firstHome, "empty-claude"),
    codex: NodePath.join(firstHome, "empty-codex"),
  };
  for (const folder of Object.values(emptyHomes)) NodeFS.mkdirSync(folder, { recursive: true });
  // The server's settings, in the data folder the host gives it (`app/`). The server watches it.
  const settingsPath = NodePath.join(firstHome, "app", "userdata", "settings.json");
  const writeSettings = (claudeEnabled: boolean) =>
    NodeFS.writeFileSync(
      settingsPath,
      JSON.stringify({
        providers: {
          claudeAgent: { enabled: claudeEnabled, homePath: emptyHomes.claudeAgent },
          codex: { homePath: emptyHomes.codex },
        },
      }),
    );
  NodeFS.mkdirSync(NodePath.dirname(settingsPath), { recursive: true });
  writeSettings(false);
  const browser = await launch(firstHome);
  try {
    const page = browser.pages()[0] ?? (await browser.newPage());
    page.on("pageerror", (error) => seen.pageErrors.push(error.message));
    await page.goto(`chrome-extension://${extensionId}/desktop.html`);
    await page.waitForSelector('body[data-backend="ready"]', { timeout: 120_000 });
    const desktop = page.frameLocator("#app");
    // With Codex installed on this machine the step resumes it, at its sign-in; with neither, it
    // opens on the picker. "Choose a different AI" leads from the first to the second.
    const desktopStep = desktop.locator('section[aria-label="Connect an AI reviewer"]');
    const picker = desktopStep.getByRole("button", { name: "Start free with ChatGPT" });
    const other = desktopStep.getByRole("button", { name: "Choose a different AI" });
    await picker.or(other).first().waitFor({ timeout: 120_000 });
    await page.screenshot({ path: NodePath.join(out, "first-run-desktop.png") });
    if (await other.isVisible()) await other.click();
    await picker.waitFor({ timeout: 10_000 });
    checks["with no provider ready, the desktop's setup opens on its reviewer step, as before"] =
      (await desktopStep.getAttribute("aria-current")) === "step" &&
      (await desktopStep.getByRole("button", { name: "Use Claude" }).isVisible()) &&
      (await desktopStep.getByRole("button", { name: "Compare test results" }).isVisible());
    // The picker slides in.
    await page.waitForTimeout(600);
    await page.screenshot({ path: NodePath.join(out, "first-run-desktop-picker.png") });

    const tab = await browser.newPage();
    await tab.setViewportSize({ width: 1440, height: 900 });
    await tab.goto(onshapeUrl, { waitUntil: "domcontentloaded" });
    await tab.waitForFunction(() => document.title.includes(" | "), null, { timeout: 120_000 });
    await tab.locator("#cadsense-poc-button").click({ timeout: 120_000 });
    await tab.locator("#cadsense-poc-panel[data-ready]").waitFor({ timeout: 120_000 });
    const panel = tab.locator("#cadsense-poc-panel");
    const inTab = tab.frameLocator("#cadsense-poc-panel iframe").frameLocator("#app");
    const card = inTab.locator("[data-embed-import]");
    const reviewer = card.locator('[data-embed-step="reviewer"]');
    await reviewer.waitFor({ timeout: 120_000 });
    checks["with no provider ready, the sidebar's import card has the reviewer step"] =
      (await reviewer.getByText("Sign in to a reviewer").isVisible()) &&
      (await reviewer.getByRole("button", { name: "Sign in to Claude" }).isVisible()) &&
      (await reviewer.getByRole("button", { name: "Sign in to Codex" }).isVisible());

    // The Onshape page asks Onshape's sessioninfo and tells the sidebar. This profile never
    // signed in, so it is signed out, long before the download fails.
    const onshapeStep = card.locator('[data-embed-step="onshape-sign-in"]');
    const failure = card.locator('[data-embed-failure="sign-in"]');
    await card
      .locator('[data-embed-step="onshape-sign-in"]:not([data-state="unknown"])')
      .waitFor({ timeout: 120_000 });
    seen.onshapeSignInBeforeDownload = (await failure.count()) === 0;
    const onshapeText = (await onshapeStep.innerText()).trim();
    seen.onshapeSignIn = `${await onshapeStep.getAttribute("data-state")}: ${onshapeText}`;
    checks["the import card's Onshape step says the tab is signed out"] =
      (await onshapeStep.getAttribute("data-state")) === "signedOut" &&
      /signed out/i.test(onshapeText);
    // Signed out, the first download fails. The card asks the user to sign in, with Onshape's
    // sign-in page and Try again, and no word of existing CAD, since there is none.
    await failure.waitFor({ timeout: 900_000 });
    const signInLink = failure.getByRole("link", { name: "Sign in to Onshape" });
    seen.signedOutFailure = {
      text: (await failure.innerText()).trim(),
      href: await signInLink.getAttribute("href"),
      target: await signInLink.getAttribute("target"),
      card: (await card.innerText()).trim(),
    };
    checks["signed out, the first import asks to sign in, with Onshape's sign-in and Try again"] =
      /sign in to onshape in this browser, then try again/i.test(seen.signedOutFailure.text) &&
      seen.signedOutFailure.href === "https://cad.onshape.com/signin" &&
      seen.signedOutFailure.target === "_blank" &&
      (await failure.getByRole("button", { name: "Try again" }).isVisible());
    checks["the first import's failure says nothing of existing CAD"] =
      !/existing (downloaded|imported) cad/i.test(seen.signedOutFailure.card);
    checks["the reviewer step stays while the import waits on Onshape"] =
      await reviewer.isVisible();
    for (const width of [360, 420]) {
      await dragSidebar(tab, width);
      await panel.screenshot({ path: NodePath.join(out, `first-run-${width}.png`) });
    }

    // Codex's sign-in, up to its link. The link is never opened.
    await reviewer.getByRole("button", { name: "Sign in to Codex" }).click();
    await reviewer.getByRole("button", { name: "Copy link" }).waitFor({ timeout: 120_000 });
    checks["Sign in to Codex starts its sign-in, with the link to open and Copy link"] =
      await reviewer.getByRole("button", { name: /^Open (sign-in page|ChatGPT)$/ }).isVisible();
    for (const width of [360, 420]) {
      await dragSidebar(tab, width);
      await reviewer.scrollIntoViewIfNeeded();
      await panel.screenshot({ path: NodePath.join(out, `first-run-sign-in-${width}.png`) });
    }
    await reviewer.getByRole("button", { name: "Cancel" }).click();
    // Cancel returns the card to its two buttons. It stayed on Codex, at "Sign in to ChatGPT".
    const sidebarPicker = reviewer.getByRole("button", { name: "Sign in to Claude" });
    const backToButtons = await sidebarPicker.waitFor({ timeout: 30_000 }).then(
      () => true,
      () => false,
    );
    checks["Cancel on the sidebar's Codex sign-in returns to Sign in to Claude and to Codex"] =
      backToButtons &&
      (await reviewer.getByRole("button", { name: "Sign in to Codex" }).isVisible()) &&
      (await reviewer.getByRole("button", { name: "Choose a different AI" }).count()) === 0;
    await dragSidebar(tab, 420);
    await reviewer.scrollIntoViewIfNeeded();
    await panel.screenshot({ path: NodePath.join(out, "first-run-cancelled-420.png") });

    // A provider becomes ready: Claude is turned on.
    writeSettings(true);
    const dropped = await reviewer.waitFor({ state: "detached", timeout: 180_000 }).then(
      () => true,
      () => false,
    );
    checks["once a provider is ready the reviewer step goes, and the import card stays"] =
      dropped && (await onshapeStep.isVisible());
    await panel.screenshot({ path: NodePath.join(out, "first-run-ready.png") });
  } catch (cause) {
    checks["the first run finished"] = false;
    console.error(cause);
    for (const [index, open] of browser.pages().entries())
      await open
        .screenshot({ path: NodePath.join(out, `first-run-failed-${index}.png`), timeout: 30_000 })
        .catch(() => {});
  } finally {
    await browser.close();
  }
  checks["the first run's desktop page had no script errors"] = seen.pageErrors.length === 0;
  return { checks, seen };
}

/** Writes `summary.json`, prints each check, and fails the run when one failed. */
function finish(checks: Record<string, boolean>, summary: Record<string, unknown>) {
  NodeFS.writeFileSync(
    NodePath.join(out, "summary.json"),
    JSON.stringify({ checks, ...summary }, null, 2),
  );
  for (const [check, passed] of Object.entries(checks))
    console.log(passed ? "pass" : "FAIL", check);
  console.log(out);
  process.exitCode = Object.values(checks).every(Boolean) ? 0 : 1;
}

const firstRun = values["onshape-url"] ? await firstRunInSidebar(values["onshape-url"]) : null;
if (values["first-run-only"]) {
  finish(firstRun?.checks ?? { "--first-run-only has --onshape-url": false }, {
    firstRun: firstRun?.seen ?? null,
  });
  process.exit();
}

// The host's data folder as an older host left it, open to other users. The host closes it.
const home = NodePath.join(out, "home");
const openMode = 0o755;
for (const folder of [home, NodePath.join(home, "app")]) {
  NodeFS.mkdirSync(folder, { recursive: true });
  NodeFS.chmodSync(folder, openMode);
}
/**
 * The relay's secret for this run. A real host makes a new one for each server and gives it only
 * to that server, on its standard input. This run sends calls to the relay itself, as the server
 * does, so it fixes the secret through the host's e2e-only variable instead.
 */
const relaySecret = NodeCrypto.randomBytes(32).toString("base64url");
const context = await launch(home, relaySecret);
// What moves on screen in each layout, through the whole run: `layout-shifts.json` and `.txt`.
const layout = await recordLayoutShifts(context, out);

/**
 * Sends one Onshape call, with the JSON `body` if any, to a host's session relay, as the server
 * does: with `secret` in `x-cadsense-relay-secret`, if given. `status` is what the relay answers
 * with. `verdict` is the relay's own `x-cadsense-relay` header, when the host answered itself:
 * `unauthorized` (no or wrong secret) and `refused` (a call it must not pass on) went nowhere.
 * `bound` ties the call to one relay and one Onshape user, as the server does for an operation
 * that must stay in one browser: `wrong-relay` then went nowhere, and `wrong-user` was refused
 * by the extension's background. With no verdict, the background made the call, and `status` is
 * Onshape's.
 */
const relayCall = (
  socketPath: string,
  call: { readonly method: string; readonly url: string; readonly body?: string },
  secret: string | null = relaySecret,
  bound: { readonly relayId?: string; readonly userId?: string } = {},
) =>
  new Promise<{ readonly status: number; readonly verdict: string | null }>((resolve) => {
    const request = NodeHttp.request(
      {
        socketPath,
        method: call.method,
        path: `/?url=${encodeURIComponent(call.url)}`,
        headers: {
          ...(secret === null ? {} : { "x-cadsense-relay-secret": secret }),
          ...(bound.relayId === undefined ? {} : { [ONSHAPE_RELAY_ID_HEADER]: bound.relayId }),
          ...(bound.userId === undefined ? {} : { [ONSHAPE_RELAY_USER_HEADER]: bound.userId }),
        },
        timeout: 30_000,
      },
      (response) => {
        response.resume();
        const verdict = response.headers["x-cadsense-relay"];
        resolve({
          status: response.statusCode ?? 0,
          verdict: typeof verdict === "string" ? verdict : null,
        });
      },
    );
    request.on("error", () => resolve({ status: 0, verdict: null }));
    request.on("timeout", () => request.destroy());
    request.end(call.body);
  });

const decodeRelayStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(OnshapeSessionRelayStatus),
);
/** Asks a host's relay who it is, as the server does: its id and its browser's Onshape user. */
const relayStatus = (socketPath: string) =>
  new Promise<OnshapeSessionRelayStatus | null>((resolve) => {
    const request = NodeHttp.request(
      {
        socketPath,
        path: ONSHAPE_RELAY_STATUS_PATH,
        headers: { "x-cadsense-relay-secret": relaySecret },
        timeout: 30_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const status = decodeRelayStatus(Buffer.concat(chunks).toString("utf8"));
          resolve(status._tag === "Some" ? status.value : null);
        });
      },
    );
    request.on("error", () => resolve(null));
    request.on("timeout", () => request.destroy());
    request.end();
  });

/**
 * Presses "Open in a full tab" in a sidebar and gives the tab it opens, once the app has loaded
 * there. Server calls the new tab makes are added to `serverCalls`, like the first page's.
 */
async function openFullTab(sidebar: FrameLocator): Promise<Page> {
  const opened = context.waitForEvent("page", { timeout: 30_000 });
  await sidebar.getByRole("button", { name: "Open in a full tab" }).click();
  const full = await opened;
  full.on("pageerror", (error) => pageErrors.push(`full tab: ${error.message}`));
  full.on("response", (response) => {
    const url = new URL(response.url());
    if (url.hostname === "127.0.0.1" && url.pathname.startsWith("/api/"))
      serverCalls.push(`${response.status()} ${response.request().method()} ${url.pathname}`);
  });
  await full.waitForSelector('body[data-backend="ready"]', { timeout: 120_000 });
  return full;
}

/**
 * Whether the desktop's models column shows in a sidebar, which has tabs in its place. The
 * Threads tab's own copy of the column (`data-embed-threads`) does not count.
 */
const modelsColumnShows = async (sidebar: FrameLocator) =>
  (await sidebar
    .locator(
      '[data-slot="sidebar"]:not([data-embed-threads]):visible, [data-slot="sidebar-container"]:visible',
    )
    .count()) > 0;

/**
 * The projects in a sidebar's Threads tab, in order: each one's key, whether it shows its
 * threads, and the note beside its name.
 */
const threadsTabProjects = (sidebar: FrameLocator) =>
  sidebar.locator('[data-embed-panel="threads"] [data-sidebar-project]').evaluateAll((rows) =>
    rows.map((row) => ({
      key: row.getAttribute("data-sidebar-project") ?? "",
      expanded: row.getAttribute("data-expanded") === "true",
      note: row.querySelector("[data-sidebar-project-note]")?.textContent ?? "",
    })),
  );

/** The thread rows under one project of a sidebar's Threads tab. */
const projectThreadRows = (sidebar: FrameLocator, projectKey: string) =>
  sidebar.locator(
    `[data-embed-panel="threads"] li:has([data-sidebar-project="${projectKey}"]) [data-thread-item]`,
  );

/**
 * How many pixels of a sidebar's Threads tab reach past its right edge, or scroll sideways, in
 * the tab or the page. 0 when it fits.
 */
const threadsTabOverflow = (sidebar: FrameLocator) =>
  sidebar.locator('[data-embed-panel="threads"]').evaluate((panel) => {
    const edge = panel.getBoundingClientRect().right;
    const reach = Math.max(
      edge,
      ...[...panel.querySelectorAll("*")].map((element) => element.getBoundingClientRect().right),
    );
    const page = document.documentElement;
    return Math.max(
      Math.round(reach - edge),
      panel.scrollWidth - panel.clientWidth,
      page.scrollWidth - page.clientWidth,
    );
  });

/**
 * A control's computed text size and rendered height in px, and in rem (to the nearest 1/8),
 * since the app scales its root font size: Tailwind's `text-sm` is 0.875rem and `h-8` 2rem.
 */
const controlSize = (control: Locator) =>
  control.evaluate((element) => {
    const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const fontSize = Number.parseFloat(getComputedStyle(element).fontSize);
    // The laid-out height: the settings window scales in, which changes the box on screen.
    const height = Number.parseFloat(getComputedStyle(element).height);
    const rem = (px: number) => Math.round((px / root) * 8) / 8;
    return { fontSize, height, root, fontRem: rem(fontSize), heightRem: rem(height) };
  });

/**
 * How many square px of the camera toolbar the view cube and its home button cover in a Model
 * panel. 0 when they keep clear; -1 when one is missing.
 */
const cubeOverToolbar = (panel: Locator) =>
  panel.evaluate((root) => {
    const box = (selector: string) => root.querySelector(selector)?.getBoundingClientRect();
    const bar = box('[role="toolbar"][aria-label="CAD camera views"]');
    const cover = (part: DOMRect | undefined) =>
      part && bar
        ? Math.max(0, Math.min(part.right, bar.right) - Math.max(part.left, bar.left)) *
          Math.max(0, Math.min(part.bottom, bar.bottom) - Math.max(part.top, bar.top))
        : -1;
    return {
      home: cover(box('[aria-label="Reset view to isometric"]')),
      cube: cover(box('[role="group"][aria-label="View cube"] > svg')),
    };
  });

/** The id of a thread row in the desktop's thread sidebar (`data-testid="thread-row-<id>"`). */
const rowThreadId = async (row: ReturnType<FrameLocator["locator"]>) =>
  ((await row.locator('[data-testid^="thread-row-"]').getAttribute("data-testid")) ?? "").slice(
    "thread-row-".length,
  );

const SIDEBAR_WIDTHS = [360, 420, 640, 900] as const;
/**
 * The most layout shift the sidebar layout and the Onshape sidebar may add up together, outside
 * the phases that resize them. Two runs measured 0.35 and 0.49: the agent's drawing and the
 * comments it writes differ from run to run, and the Model tab moves with them.
 */
const SIDEBAR_SHIFT_LIMIT = 0.7;
/**
 * The same for the desktop layout. Two runs measured 1.23 and 1.27, most of it the composer leaving the
 * centre for the bottom on the first message, and the model panel opening beside the chat.
 */
const DESKTOP_SHIFT_LIMIT = 1.6;

const checks: Record<string, boolean> = { ...firstRun?.checks };
const pageErrors: string[] = [];
const serverCalls: string[] = [];
let frameUrl = "";
let answerText = "";
let onshapeAnswer = "";
let onshapeCalls = 0;
let onshapeSignedOut = false;
let relayRefusals: string[] = [];
/** Each Onshape request the extension's background made: its method and address. */
const backgroundRequests: string[] = [];
let withoutServer: Record<string, Awaited<ReturnType<typeof pageWithoutServer>>> = {};
let homeModes: Record<string, string> = {};
let followedTo = "";
let onshapeRoute = "";
let fullTab = { opened: "", sidebarRoute: "", route: "" };
// The host writes its log into its data folder.
const hostLog = NodePath.join(home, "host.log");
let draftFullTab = { draftRoute: "", route: "" };
let headerHeight = 0;
let draggedWidths: Record<string, number> = {};
let slowTitle = { stayedOld: false, headerWhileUnnamed: "" };
let onshapeProjects = { first: "", followed: "" };
// The Threads tab's projects in the plain sidebar layout and in the Onshape page, and how far
// it overflowed at each width.
const threadsTab = {
  side: [] as Awaited<ReturnType<typeof threadsTabProjects>>,
  onshape: [] as Awaited<ReturnType<typeof threadsTabProjects>>,
  overflow: {} as Record<string, number>,
};
// The sidebar's Model and Comments tabs (see the checks that fill these).
let desktopPanelOpen = false;
let threadTitle = "";
/**
 * The kit's "View diagnostics" button (a default-size kit button) on the desktop at 1280 and
 * 600 px, and in the sidebar at 420; the settings tab row in the sidebar; the Threads tab's
 * desktop-only chrome; and how much of the camera toolbar the view cube covers.
 */
const density = {
  desktop: null as Awaited<ReturnType<typeof controlSize>> | null,
  narrowDesktop: null as Awaited<ReturnType<typeof controlSize>> | null,
  sidebar: null as Awaited<ReturnType<typeof controlSize>> | null,
  tabRow: { scrollWidth: 0, clientWidth: 0, fadeAfter: false, scrolledFadeBefore: false },
  threads: { footers: -1, newThreadButtons: -1, otherLabel: false },
  cube: {} as Record<string, unknown>,
};
/** The header's thread menu: its items, and the rename it starts. */
const headerMenu = {
  items: { rename: false, archive: false },
  renameValue: "",
  restored: false,
};
/** The Review prompt on a tab the Onshape sidebar followed to, and what Review did. */
const reviewPrompt = {
  shown: false,
  button: "",
  projectBefore: "",
  projectAfterWait: "",
  importAfterClick: false,
  /** The chat, still on the previous tab's thread, stayed under the prompt. */
  chatCovered: false,
};
/**
 * Whether a floating CAD view showed over the chat while an agent worked: in the sidebar (never)
 * and in the desktop layout with its model panel closed (as before), during the sidebar's run.
 */
const floatingView = { sidebar: false, desktop: false, desktopPanelClosed: false };
/** The Model tab's measurements at 420 and 360 px wide. */
const modelLayout: Record<string, unknown> = {};
let pinToView = {
  stillBefore: false,
  canvasChanged: false,
  pinBefore: { left: "", top: "" },
  pinAfter: { left: "", top: "" },
  expanded: false,
};
let commentsTab = { rows: 0, pictures: [] as boolean[], canvases: -1 };
const drawing = {
  arrived: false,
  openedOnArrival: false,
  tab: "",
  back: false,
  header: "",
  fits: false,
  backToModel: false,
  documentNames: -1,
  backWidth360: 0,
  fits360: false,
};
const reloadErrors: string[] = [];
try {
  // No native host registered: the page says so. It must not wait on a host that never answers.
  const missing = await pageWithoutServer(null, "missing-host.png");
  checks["with no native host, the page shows the not-installed card, not a spinner"] =
    missing.settled &&
    missing.reason === "not_installed" &&
    missing.title === "Cadsense desktop isn't installed" &&
    missing.link !== null &&
    missing.loadingMarks === 0;
  // In a tab of its own the card offers Try again, and no Close: there is no sidebar to close.
  checks["the no-host card offers Try again"] =
    missing.buttons.includes("Try again") && !missing.buttons.includes("Close");
  // The host starts, and its server cannot: its data folder `app` is a file.
  const brokenHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-desktop-broken-"));
  NodeFS.writeFileSync(NodePath.join(brokenHome, "app"), "");
  const failed = await pageWithoutServer(brokenHome, "server-failed.png");
  checks["when the host starts and its server does not, the page says that, with the reason"] =
    failed.settled &&
    failed.reason === "server_failed" &&
    failed.title !== missing.title &&
    failed.text.includes("EEXIST") &&
    failed.loadingMarks === 0;
  withoutServer = { missing, failed };

  const page = context.pages()[0] ?? (await context.newPage());
  layout.label(page, "desktop");
  layout.phase("desktop: open, add the model");
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.hostname === "127.0.0.1" && url.pathname.startsWith("/api/"))
      serverCalls.push(`${response.status()} ${response.request().method()} ${url.pathname}`);
  });
  await page.goto(`chrome-extension://${extensionId}/desktop.html`);
  await page.waitForSelector('body[data-backend="ready"], body[data-backend="error"]', {
    timeout: 120_000,
  });
  checks["the host started the Cadsense server"] =
    (await page.getAttribute("body", "data-backend")) === "ready";
  const frame: Frame | null = (await (await page.$("#app"))?.contentFrame()) ?? null;
  if (!frame) throw new Error("The desktop app's frame did not load.");
  await frame.waitForSelector("text=Set up Cadsense", { timeout: 60_000 });
  frameUrl = frame.url();
  checks["the desktop app loads in the tab"] = true;
  checks["the token is not left in the app's address"] = !frameUrl.includes("cadsense-token");
  await page.screenshot({ path: NodePath.join(out, "started.png") });

  // The data folder made open above is now closed to other users, and so is the lock, which
  // holds the server's token.
  const mode = (path: string) => (NodeFS.statSync(path).mode & 0o777).toString(8);
  homeModes = {
    home: mode(home),
    app: mode(NodePath.join(home, "app")),
    lock: mode(NodePath.join(home, "app", "extension-host.lock")),
    log: mode(hostLog),
  };
  checks["the host closes an existing data folder to other users"] =
    homeModes.home === "700" &&
    homeModes.app === "700" &&
    homeModes.lock === "600" &&
    homeModes.log === "600";

  // What the host's relay will not pass on, whoever asks. Each call goes in where the server's
  // do, at the relay's socket, which the host names in its log. No Onshape tab is open, and a
  // call the host lets through is made by the extension's background all the same: it comes back
  // with Onshape's own answer. A call it stops itself comes back `unauthorized` or `refused`.
  const socket = /relay at (.+)$/m.exec(NodeFS.readFileSync(hostLog, "utf8"))?.[1] ?? "";
  context.on("request", (request) => {
    if (request.serviceWorker() !== null && request.url().startsWith("https://cad.onshape.com/"))
      backgroundRequests.push(`${request.method()} ${request.url()}`);
  });
  const documentPath = `d/${"a".repeat(24)}/w/${"b".repeat(24)}/e/${"c".repeat(24)}`;
  const translations = `https://cad.onshape.com/api/v17/assemblies/${documentPath}/translations`;
  // An export's body as the server sends it (`OnshapeBulkAcquisition.ts`, trimmed).
  const exportBody = { storeInDocument: false, notifyUser: false, formatName: "3MF" };
  type RelayCall = { readonly method: string; readonly url: string; readonly body?: string };
  const mustRefuse: ReadonlyArray<RelayCall> = [
    { method: "GET", url: "https://cad.onshape.com/api/../signout" },
    { method: "GET", url: "https://cad.onshape.com/api/%2e%2e/signout" },
    { method: "GET", url: "https://cad.onshape.com/api/v17/..%2f..%2f..%2fsignout" },
    { method: "GET", url: "https://cad.onshape.com/api/v17/../../signout" },
    { method: "GET", url: "https://cad.onshape.com/api/users/sessioninfo" },
    { method: "GET", url: "https://cad.onshape.com.example/api/v17/users/sessioninfo" },
    { method: "GET", url: "https://example.com/api/v17/users/sessioninfo" },
    { method: "DELETE", url: `https://cad.onshape.com/api/v17/documents/${"a".repeat(24)}` },
    { method: "PUT", url: `https://cad.onshape.com/api/v17/documents/${"a".repeat(24)}` },
    {
      method: "POST",
      url: `https://cad.onshape.com/api/v17/partstudios/${documentPath}/features`,
      body: JSON.stringify(exportBody),
    },
    {
      method: "POST",
      url: `https://cad.onshape.com/api/v17/assemblies/${documentPath}/export/gltf/../../x`,
      body: JSON.stringify(exportBody),
    },
    // An export the server never sends: one that stores its result in the document, or has no body.
    {
      method: "POST",
      url: translations,
      body: JSON.stringify({ ...exportBody, storeInDocument: true }),
    },
    { method: "POST", url: translations },
  ];
  // Calls the host must let through, with the secret. The background makes them with no tab
  // open, and Onshape refuses this signed-out browser a document that is not there.
  const mayPass: ReadonlyArray<RelayCall> = [
    { method: "GET", url: `https://cad.onshape.com/api/v17/documents/${documentPath}/elements` },
    { method: "POST", url: translations, body: JSON.stringify(exportBody) },
  ];
  // What another program on this machine that found the socket would send: an allowed read
  // with no secret, or with a guessed one.
  const withoutSecret = [
    { call: mayPass[0]!, secret: null },
    { call: mayPass[0]!, secret: "a-guessed-secret" },
    { call: mayPass[0]!, secret: relaySecret.slice(0, -1) },
  ];
  type RelayAnswer = Awaited<ReturnType<typeof relayCall>>;
  const describeCall = (call: RelayCall, answer: RelayAnswer | undefined) =>
    `${answer?.status} ${answer?.verdict ?? "passed on"} ${call.method} ${call.url}${call.body ? ` ${call.body}` : ""}`;

  let logBefore = NodeFS.readFileSync(hostLog, "utf8");
  const unauthorized: RelayAnswer[] = [];
  for (const { call, secret } of withoutSecret)
    unauthorized.push(await relayCall(socket, call, secret));
  // The host logs `refused relay request …` for each call without the secret, and
  // `onshape call <id>: …` for each it sends on.
  let logged = NodeFS.readFileSync(hostLog, "utf8").slice(logBefore.length);
  checks["the host's relay refuses a call without its secret, before any tab"] =
    socket !== "" &&
    unauthorized.every((answer) => answer.status === 502 && answer.verdict === "unauthorized") &&
    (logged.match(/refused relay request without the right secret/g) ?? []).length ===
      withoutSecret.length &&
    !/onshape call \S+: /.test(logged);

  logBefore = NodeFS.readFileSync(hostLog, "utf8");
  const answers: RelayAnswer[] = [];
  for (const call of mustRefuse) answers.push(await relayCall(socket, call));
  const passed: RelayAnswer[] = [];
  for (const call of mayPass) passed.push(await relayCall(socket, call));
  relayRefusals = [
    ...withoutSecret.map(
      ({ call, secret }, index) =>
        `${describeCall(call, unauthorized[index])}, ${secret === null ? "no secret" : "a wrong secret"}`,
    ),
    ...mustRefuse.map((call, index) => describeCall(call, answers[index])),
    ...mayPass.map((call, index) => describeCall(call, passed[index])),
  ];
  // The host logs `onshape call <id>: …` for each call it sends on, and `refused onshape call`
  // for each it does not.
  logged = NodeFS.readFileSync(hostLog, "utf8").slice(logBefore.length);
  checks["the host's relay refuses a traversal address, DELETE, and POST outside the exports"] =
    socket !== "" &&
    answers.every((answer) => answer.status === 502 && answer.verdict === "refused") &&
    (logged.match(/refused onshape call/g) ?? []).length === mustRefuse.length;
  checks[
    "the host's relay passes on a read and an export, which the background makes with no tab"
  ] =
    passed.every(
      (answer) => answer.verdict === null && answer.status >= 400 && answer.status < 500,
    ) &&
    (logged.match(/onshape call \S+: /g) ?? []).length === mayPass.length &&
    mayPass.every((call) => backgroundRequests.includes(`${call.method} ${call.url}`));

  // The page's setup screen cannot add a file on this computer: browsing a folder that is no
  // project's needs the desktop's token, which the page's credential is not.
  await frame.getByText("File on this computer").click();
  await frame.getByPlaceholder("~/cad/my-robot").fill(modelDir);
  await frame.getByRole("button", { name: "Scan" }).click();
  const folderRefusal = frame.getByText(
    `'${modelDir}' is no project's folder. Only Cadsense desktop may reach it.`,
  );
  await folderRefusal.waitFor({ timeout: 30_000 }).catch(() => undefined);
  await page.screenshot({ path: NodePath.join(out, "page-folder-refused.png") });
  checks["the page's setup refuses a folder that is no project's"] =
    (await folderRefusal.count()) > 0;

  // So the model is added as the desktop app adds it: its setup screen in a plain tab on the
  // server's own address, with the server's token. The host's lock holds both.
  const hostServer = (
    JSON.parse(NodeFS.readFileSync(NodePath.join(home, "app", "extension-host.lock"), "utf8")) as {
      readonly server?: { readonly httpUrl: string; readonly token: string };
    }
  ).server;
  if (!hostServer) throw new Error("The host's lock names no server.");
  const desktopTab = await context.newPage();
  await desktopTab.goto(
    embeddedAppUrl({ server: hostServer.httpUrl, search: "", token: hostServer.token }),
  );
  await desktopTab.getByText("File on this computer").click({ timeout: 120_000 });
  await desktopTab.getByPlaceholder("~/cad/my-robot").fill(modelDir);
  await desktopTab.getByRole("button", { name: "Scan" }).click();
  await desktopTab.getByText(NodePath.basename(modelFile)).first().click();
  await desktopTab.getByRole("button", { name: "Continue" }).click();
  // The page sees the model on the same server, and once the server has imported the file its
  // setup offers to open it. If the import ended before the page saw it, the page opens a draft
  // on it by itself.
  const composerSurface = frame.locator('[data-chat-composer-surface="true"]');
  const openModel = frame.getByRole("button", { name: `Open ${NodePath.basename(modelDir)}` });
  await openModel.or(composerSurface).first().waitFor({ timeout: 300_000 });
  await desktopTab.close();
  await page.bringToFront();
  if (await openModel.isVisible()) await openModel.click();
  await frame.waitForSelector('[data-chat-composer-surface="true"]', { timeout: 60_000 });
  checks["a CAD file becomes a model"] = true;
  await page.screenshot({ path: NodePath.join(out, "model.png") });

  // Pick the model in the composer's picker, as a person would. The default is whichever
  // provider the server lists first, which need not be signed in on this machine.
  const composer = frame.locator('[data-chat-composer-surface="true"]');
  await frame.getByRole("button", { name: "Change model and reasoning" }).click();
  await frame
    .getByRole("tab", { name: /claude/i })
    .click()
    .catch(() => undefined);
  await frame.locator("[data-model-picker-row]", { hasText: values.model }).first().click();
  checks["the composer picks the model"] = (await composer.innerText())
    .toLowerCase()
    .includes(values.model.toLowerCase());

  // Ask about it, and wait for the server's agent to answer.
  const editor = composer.locator('[contenteditable="true"]');
  layout.phase("desktop: agent turn");
  await editor.click();
  await editor.pressSequentially(values.prompt, { delay: 5 });
  await editor.press("Enter");
  await frame.waitForSelector("text=Worked for", { timeout: 600_000 });
  // The agent's own message, not the prompt: the sample has three bolts.
  const answer = (
    (await frame.locator('[data-message-role="assistant"]').allInnerTexts()).at(-1) ?? ""
  ).trim();
  checks["the run raised no error"] = (await frame.locator('[role="alert"]').count()) === 0;
  checks["the server's agent answers"] = /\b(3|three)\b/i.test(answer);
  answerText = answer;
  await page.screenshot({ path: NodePath.join(out, "answer.png") });

  layout.phase("desktop: model panel, settings, resize");
  // The desktop layout opened the model beside the chat on the thread's first view, and keeps
  // that in storage the sidebar layout below shares.
  desktopPanelOpen = (await frame.locator("[data-preview-panel-mode]").count()) > 0;
  // In the desktop's model panel the view cube keeps its home button beside it. Only a viewport
  // as narrow as the browser sidebar's stacks them.
  // The cube draws its SVG once the model has loaded, which can trail the panel itself.
  await frame
    .locator('[role="group"][aria-label="View cube"] > svg')
    .waitFor({ state: "visible", timeout: 30_000 })
    .catch(() => undefined);
  const desktopCube = await frame
    .locator('[role="group"][aria-label="View cube"]')
    .filter({ visible: true })
    .first()
    .evaluate((group) => {
      const home = group.querySelector('[aria-label="Reset view to isometric"]');
      const cube = group.querySelector(":scope > svg");
      const homeBox = home?.getBoundingClientRect();
      const cubeBox = cube?.getBoundingClientRect();
      return {
        viewport: group.closest(".\\@container\\/cad-overlay")?.clientWidth ?? 0,
        groups: document.querySelectorAll('[role="group"][aria-label="View cube"]').length,
        home: homeBox ? [homeBox.left, homeBox.right, homeBox.top] : null,
        cube: cubeBox ? [cubeBox.left, cubeBox.right, cubeBox.top] : null,
        // Beside, not stacked: a narrow viewport puts the home button above the cube, so it ends
        // before the cube's top. Side by side, it sits within the cube's height, left of its
        // middle. (The SVG's box is wider than the drawn cube, so edges overlap a little.)
        beside:
          homeBox !== undefined &&
          cubeBox !== undefined &&
          homeBox.width > 0 &&
          cubeBox.width > 0 &&
          homeBox.bottom > cubeBox.top &&
          homeBox.right < cubeBox.left + cubeBox.width / 2,
      };
    });
  density.cube.desktop = desktopCube;
  checks["the desktop's view cube keeps its home button beside it"] = desktopCube.beside;

  // The kit's controls at the desktop's own widths, which the sidebar's must match: compact from
  // 640 px up, touch-sized in a narrower window.
  await frame.getByRole("button", { name: "Settings", exact: true }).first().click();
  // By CSS, not role: under 640 px the model panel's sheet hides the rest from the role tree.
  const desktopSettings = frame.locator('[role="dialog"][aria-label="Settings"]');
  const desktopButton = desktopSettings.locator('[data-slot="button"]', {
    hasText: "View diagnostics",
  });
  await desktopButton.waitFor({ timeout: 30_000 });
  density.desktop = await controlSize(desktopButton);
  await page.setViewportSize({ width: 600, height: 800 });
  await page.waitForTimeout(400);
  density.narrowDesktop = await controlSize(desktopButton);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(400);
  await desktopSettings.locator('[aria-label="Close settings"]').click();
  await desktopSettings.waitFor({ state: "detached", timeout: 10_000 });
  checks["the desktop's kit buttons are compact (text-sm, h-8) from 640 px up"] =
    density.desktop.fontRem === 0.875 && density.desktop.heightRem === 2;
  checks["the desktop's kit buttons stay touch-sized (text-base, h-9) in a 600 px window"] =
    density.narrowDesktop.fontRem === 1 && density.narrowDesktop.heightRem === 2.25;

  // The same server and data in the sidebar layout, at the Onshape sidebar's width.
  const side = await context.newPage();
  layout.label(side, "sidebar");
  layout.phase("sidebar: open, Threads tab");
  side.on("pageerror", (error) => pageErrors.push(`sidebar: ${error.message}`));
  await side.setViewportSize({ width: 420, height: 900 });
  await side.goto(`chrome-extension://${extensionId}/desktop.html?embed=sidebar`);
  await side.waitForSelector('body[data-backend="ready"]', { timeout: 120_000 });
  const sidebar = side.frameLocator("#app");
  // The Threads tab is the desktop's own thread sidebar, its rows with their menu and archive
  // button, the open thread's model first and expanded. It fits the sidebar at 360 and 420 px.
  await sidebar.locator('[data-embed-tab="threads"]').click({ timeout: 60_000 });
  const sideRow = sidebar.locator('[data-embed-panel="threads"] [data-thread-item]').first();
  await sideRow.waitFor({ timeout: 60_000 });
  await sideRow.click({ button: "right" });
  const threadMenu = await sidebar
    .getByRole("button", { name: "Rename thread" })
    .waitFor({ timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );
  await side.keyboard.press("Escape");
  const sideProjects = await threadsTabProjects(sidebar);
  threadsTab.side = sideProjects;
  checks[
    "the Threads tab is the desktop's thread sidebar, a row with its menu and archive button"
  ] =
    threadMenu &&
    (await sideRow.locator('[data-testid^="thread-archive-"]').isVisible()) &&
    sideProjects[0]?.expanded === true;
  // The shell's header has the new-thread and settings buttons. The desktop's own (the models
  // header's new-thread button, the footer's app mark that opens settings) stay out of the tab.
  const threadsChrome = await sidebar.locator("[data-embed-shell]").evaluate((shell) => ({
    footers: shell.querySelectorAll('[data-embed-panel="threads"] [data-sidebar="footer"]').length,
    newThreadButtons: [...shell.querySelectorAll('button[aria-label^="New thread"]')].filter(
      (button) => button.checkVisibility(),
    ).length,
  }));
  density.threads = { ...density.threads, ...threadsChrome };
  checks["the Threads tab has no desktop footer, and the sidebar one New thread button"] =
    threadsChrome.footers === 0 && threadsChrome.newThreadButtons === 1;
  layout.phase("sidebar: resize (Threads tab)");
  for (const width of [360, 420] as const) {
    await side.setViewportSize({ width, height: 900 });
    await side.waitForTimeout(400);
    threadsTab.overflow[`sidebar ${width}`] = await threadsTabOverflow(sidebar);
    await side.screenshot({ path: NodePath.join(out, `sidebar-threads-${width}.png`) });
  }
  layout.phase("sidebar: open the thread in Chat, header, tabs");
  checks["the Threads tab fits the sidebar at 360 and 420 px"] =
    threadsTab.overflow["sidebar 360"] === 0 && threadsTab.overflow["sidebar 420"] === 0;
  // Choosing a thread shows it in the Chat tab.
  const sideThread = await rowThreadId(sideRow);
  await sideRow.locator('[data-testid^="thread-title-"]').click();
  await sidebar.locator('[data-message-role="assistant"]').first().waitFor({ timeout: 60_000 });
  checks["choosing a thread in the Threads tab shows it in the Chat tab"] =
    (await sidebar
      .getByRole("tablist", { name: "Cadsense" })
      .getByRole("tab", { selected: true })
      .getAttribute("data-embed-tab")) === "chat" &&
    (await sidebar.locator("body").evaluate(() => location.pathname)).endsWith(`/${sideThread}`);
  checks["the sidebar layout opens the thread from its Threads tab"] = true;
  // The thread's first view here would open its model too (CadAutoPreview), and the storage
  // says the desktop left it open. The sidebar stays on the chat.
  await side.waitForTimeout(3_000);
  const tablist = sidebar.getByRole("tablist", { name: "Cadsense" });
  const selectedTab = () =>
    tablist.getByRole("tab", { selected: true }).getAttribute("data-embed-tab");
  const cadCanvases = () => sidebar.locator('canvas[aria-label="CAD viewer"]').count();
  checks["a thread's first view in the sidebar stays on Chat, with no CAD canvas"] =
    (await selectedTab()) === "chat" && (await cadCanvases()) === 0;
  await side.screenshot({ path: NodePath.join(out, "sidebar-chat.png") });
  const shellHeader = sidebar.locator("[data-embed-shell] > header");
  // The header's second line is the open thread's title.
  threadTitle = (await shellHeader.innerText()).split("\n")[1]?.trim() ?? "";
  // The title opens the thread's action menu, which the desktop's chat header holds and the
  // sidebar hides. Rename edits the title in place; Escape leaves it as it was.
  const threadMenuButton = shellHeader.getByRole("button", { name: /^Thread actions for / });
  await threadMenuButton.click();
  const renameItem = sidebar.getByRole("button", { name: "Rename thread" });
  headerMenu.items = await renameItem.waitFor({ timeout: 10_000 }).then(
    async () => ({
      rename: true,
      archive: await sidebar.getByRole("button", { name: "Archive thread" }).isVisible(),
    }),
    () => ({ rename: false, archive: false }),
  );
  await side.screenshot({ path: NodePath.join(out, "sidebar-thread-menu.png") });
  if (headerMenu.items.rename) {
    await renameItem.click();
    const titleInput = shellHeader.getByRole("textbox", { name: "Thread title" });
    headerMenu.renameValue = await titleInput
      .inputValue({ timeout: 10_000 })
      .catch(() => "(no input)");
    await titleInput.press("Escape").catch(() => undefined);
    headerMenu.restored = await threadMenuButton.isVisible();
  }
  checks["the header's thread title opens the thread menu, with Rename and Archive"] =
    headerMenu.items.rename && headerMenu.items.archive;
  checks["Rename from the header's menu edits the title in place, and Escape keeps it"] =
    headerMenu.renameValue === threadTitle && headerMenu.restored;

  // The shell's frame: a header as tall as the desktop's top bar, and real tabs.
  headerHeight = await shellHeader.evaluate((header) => header.getBoundingClientRect().height);
  checks["the sidebar's header is 52 px tall, like the desktop's top bar"] = headerHeight === 52;
  const tabOrder = await tablist
    .getByRole("tab")
    .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute("data-embed-tab")));
  checks["the sidebar has four tabs: Chat, Model, Comments, Threads"] =
    tabOrder.join(",") === "chat,model,comments,threads";
  checks["the sidebar's tabs have the tab roles, with one panel showing"] =
    (await selectedTab()) === "chat" &&
    (await sidebar.locator('[data-embed-shell] [role="tabpanel"]:visible').count()) === 1;
  // The arrow keys move focus along the tabs, and Enter opens the focused one.
  const focusedTab = () =>
    sidebar
      .locator("body")
      .evaluate(() => document.activeElement?.getAttribute("data-embed-tab") ?? "");
  await sidebar.locator('[data-embed-tab="chat"]').focus();
  const walked: string[] = [];
  for (const key of ["ArrowRight", "ArrowRight", "ArrowLeft", "ArrowRight"]) {
    await side.keyboard.press(key);
    walked.push(await focusedTab());
  }
  checks["the arrow keys move focus along the sidebar's tabs"] =
    walked.join(",") === "model,comments,model,comments";
  checks["the focused tab shows a focus ring"] = await sidebar
    .locator('[data-embed-tab="comments"]')
    .evaluate((tab) => tab.matches(":focus-visible") && getComputedStyle(tab).boxShadow !== "none");
  await side.keyboard.press("Enter");
  checks["Enter opens the focused tab"] = (await selectedTab()) === "comments";
  await sidebar.locator('[data-embed-tab="chat"]').click();

  // The gear opens the desktop's settings over the sidebar, inside its 420 px.
  layout.phase("sidebar: settings");
  await sidebar.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = sidebar.getByRole("dialog", { name: "Settings" });
  await settings.waitFor({ timeout: 30_000 });
  const settingsBox = await settings.boundingBox();
  checks["the gear opens settings, inside the sidebar's width"] =
    settingsBox !== null && settingsBox.x >= 0 && settingsBox.x + settingsBox.width <= 420;
  // The sidebar is narrower than 640 px, but under a mouse: its kit buttons take the desktop's
  // compact size, not a phone's.
  density.sidebar = await controlSize(
    settings.locator('[data-slot="button"]', { hasText: "View diagnostics" }),
  );
  checks["a kit button in the sidebar at 420 px matches the desktop's (text-sm, h-8)"] =
    density.desktop !== null &&
    density.sidebar.fontRem === 0.875 &&
    density.sidebar.fontSize === density.desktop.fontSize &&
    density.sidebar.height === density.desktop.height;
  // The page tabs run past the modal's width. They scroll, with a fade at each edge that has
  // more tabs past it.
  const tabRow = settings.locator("[data-settings-tab-row]");
  const fadeShows = (edge: string) =>
    settings.locator(`[data-settings-tab-fade="${edge}"]`).isVisible();
  const rowWidths = await tabRow.evaluate((row) => ({
    scrollWidth: row.scrollWidth,
    clientWidth: row.clientWidth,
  }));
  const fadeAfter = await fadeShows("after");
  await side.screenshot({ path: NodePath.join(out, "sidebar-settings.png") });
  await tabRow.evaluate((row) => row.scrollTo({ left: row.scrollWidth }));
  await side.waitForTimeout(300);
  const scrolledFadeBefore = (await fadeShows("before")) && !(await fadeShows("after"));
  density.tabRow = { ...rowWidths, fadeAfter, scrolledFadeBefore };
  checks["the settings tab row scrolls in the sidebar, with a fade where more tabs are"] =
    rowWidths.scrollWidth > rowWidths.clientWidth && fadeAfter && scrolledFadeBefore;
  await side.screenshot({ path: NodePath.join(out, "sidebar-settings-scrolled.png") });
  await sidebar.getByRole("button", { name: "Close settings" }).click();
  await settings.waitFor({ state: "detached", timeout: 10_000 });

  // The one-column layout holds at every width the Onshape page can drag the sidebar to. Past
  // 768 px the desktop's models column used to show beside the chat.
  const columnAt: number[] = [];
  layout.phase("sidebar: resize 360-900 (Chat tab)");
  for (const width of SIDEBAR_WIDTHS) {
    await side.setViewportSize({ width, height: 900 });
    await side.waitForTimeout(400);
    if (await modelsColumnShows(sidebar)) columnAt.push(width);
    await side.screenshot({ path: NodePath.join(out, `sidebar-${width}.png`) });
  }
  checks["the sidebar has no models column at 360, 420, 640 or 900 px"] = columnAt.length === 0;

  // The Model tab is the desktop's right panel: the panel's title row (scene picker, Sync, brief)
  // joins the shell's header, and the model sits over its comments list. 420 by 760 is the
  // layout the design was drawn for.
  layout.phase("sidebar: resize to 420 x 760");
  await side.setViewportSize({ width: 420, height: 760 });
  await side.waitForTimeout(400);
  layout.phase("sidebar: Model tab");
  const modelPanel = sidebar.locator('[data-embed-panel="model"]');
  const modelList = modelPanel.locator('[aria-label="CAD comments"]');
  const cameraToolbar = modelPanel.getByRole("toolbar", { name: "CAD camera views" });
  await sidebar.locator('[data-embed-tab="model"]').click();
  await cameraToolbar.waitFor({ timeout: 180_000 });
  const measureModel = () =>
    sidebar.locator("[data-embed-shell]").evaluate((shell) => {
      const viewport = shell.querySelector("[data-cad-stacked] > div")?.getBoundingClientRect();
      const list = shell
        .querySelector('[data-cad-stacked] > aside[aria-label="Comments panel"]')
        ?.getBoundingClientRect();
      const canvas = shell.querySelector<HTMLCanvasElement>('canvas[aria-label="CAD viewer"]');
      return {
        chrome: viewport ? viewport.top - shell.getBoundingClientRect().top : -1,
        viewport: viewport ? { top: viewport.top, height: viewport.height } : null,
        list: list ? { top: list.top, height: list.height } : null,
        canvas: canvas
          ? {
              pixels: `${canvas.width}x${canvas.height}`,
              css: `${canvas.clientWidth}x${canvas.clientHeight}`,
              devicePixelRatio,
            }
          : null,
        titleSlot: shell.querySelector("header [data-embed-panel-title]")?.childElementCount ?? 0,
        ownTitleRow:
          shell.querySelector('[data-embed-panel="model"] [data-right-panel-header]') !== null,
        header: shell.querySelector("header")?.textContent ?? "",
      };
    });
  const at420 = await measureModel();
  modelLayout["420"] = at420;
  checks["Model shows the model under the shell's header and tabs only (<= 80 px of chrome)"] =
    at420.canvas !== null && at420.chrome > 0 && at420.chrome <= 80;
  checks["the panel's title row (scene picker, Sync, brief) is in the shell's header"] =
    at420.titleSlot > 0 && !at420.ownTitleRow;
  checks["the thread's title leaves the header while Model shows"] =
    threadTitle.length > 0 && !at420.header.includes(threadTitle);
  checks["the comments list docks below the model, which keeps about 270 px"] =
    at420.viewport !== null &&
    at420.list !== null &&
    at420.list.top >= at420.viewport.top + at420.viewport.height - 1 &&
    at420.list.height > 200 &&
    Math.abs(at420.viewport.height - 270) <= 30;
  await side.screenshot({ path: NodePath.join(out, "sidebar-model-420.png") });
  density.cube["420"] = await cubeOverToolbar(modelPanel);

  // Tapping a row moves the camera to that comment. The pins follow the camera, so a moved pin
  // shows it; the canvas alone (the overlays hidden) shows it too when the pin was centered.
  const rowButton = modelList.locator("article > button").first();
  await rowButton.waitFor({ timeout: 60_000 });
  const canvasShot = () =>
    modelPanel.locator('canvas[aria-label="CAD viewer"]').screenshot({
      style: "[data-cad-stacked] > div > :not(:first-child) { visibility: hidden !important; }",
    });
  const pinAt = () =>
    modelPanel
      .locator("[data-comment]")
      .first()
      .evaluate((pin: HTMLElement) => ({ left: pin.style.left, top: pin.style.top }));
  await side.waitForTimeout(2_000);
  const stillBefore = (await canvasShot()).equals(await canvasShot());
  const canvasBefore = await canvasShot();
  const pinBefore = await pinAt();
  await rowButton.click();
  await side.waitForTimeout(2_500);
  const pinAfter = await pinAt();
  pinToView = {
    stillBefore,
    canvasChanged: !canvasBefore.equals(await canvasShot()),
    pinBefore,
    pinAfter,
    expanded: (await rowButton.getAttribute("aria-expanded")) === "true",
  };
  checks["tapping a comment row moves the camera to that comment"] =
    pinToView.stillBefore &&
    pinToView.expanded &&
    (pinToView.canvasChanged || JSON.stringify(pinBefore) !== JSON.stringify(pinAfter));
  await side.screenshot({ path: NodePath.join(out, "sidebar-model-pinned.png") });
  layout.phase("sidebar: resize (Model tab)");
  await side.setViewportSize({ width: 360, height: 760 });
  await side.waitForTimeout(600);
  modelLayout["360"] = await measureModel();
  await side.screenshot({ path: NodePath.join(out, "sidebar-model-360.png") });
  density.cube["360"] = await cubeOverToolbar(modelPanel);
  checks["the view cube and its home button keep clear of the camera toolbar at 360 and 420"] = [
    density.cube["360"],
    density.cube["420"],
  ].every((cover) => JSON.stringify(cover) === JSON.stringify({ home: 0, cube: 0 }));
  await side.setViewportSize({ width: 420, height: 760 });
  layout.phase("sidebar: Model and Comments tabs, chat cards");

  // A long unbroken title wraps in the list instead of running out of it (a QA run found titles
  // cut off in a 313 px card). The row's own title element gets one.
  const longTitleFits = (list: typeof modelList) =>
    list
      .locator("article")
      .first()
      .evaluate((article) => {
        const title = article.querySelector<HTMLElement>("button > span.min-w-0 > span");
        if (!title) return false;
        const before = title.textContent;
        title.textContent = "W".repeat(240);
        const fits =
          title.scrollWidth <= title.clientWidth + 1 &&
          article.scrollWidth <= article.clientWidth + 1;
        title.textContent = before;
        return fits;
      });
  checks["a long unbroken comment title wraps in the Model tab's list"] =
    await longTitleFits(modelList);

  // Leaving Model takes its canvas out of the page, and the scene stops drawing.
  await sidebar.locator('[data-embed-tab="chat"]').click();
  checks["leaving the Model tab takes the CAD canvas out of the page"] =
    (await cadCanvases()) === 0;

  // A card in the chat that opens the panel lands in the Model tab: here the published
  // comment's row, which also picks that comment.
  await sidebar
    .locator('[data-embed-panel="chat"] section[aria-label] button')
    .first()
    .click({ timeout: 30_000 });
  await cameraToolbar.waitFor({ timeout: 120_000 });
  checks["a comment card in the chat opens the Model tab on that comment"] =
    (await selectedTab()) === "model" &&
    (await modelList.locator('article > button[aria-expanded="true"]').count()) === 1;

  // The Comments tab is the same list, read without the model: a picture for every comment,
  // and "Open in model" on the expanded one.
  await sidebar.locator('[data-embed-tab="comments"]').click();
  const commentsList = sidebar.locator('[data-embed-panel="comments"] [aria-label="CAD comments"]');
  const rows = commentsList.locator("article");
  await rows.first().waitFor({ timeout: 60_000 });
  // The pictures load from the server through signed addresses.
  await commentsList
    .locator("[data-embed-comment-picture] img")
    .first()
    .waitFor({ timeout: 30_000 })
    .catch(() => undefined);
  await side.waitForTimeout(1_000);
  const pictures = await commentsList.locator("[data-embed-comment-picture]").evaluateAll((spans) =>
    spans.map((span) => {
      const image = span.querySelector("img");
      return image !== null && image.complete && image.naturalWidth > 0;
    }),
  );
  commentsTab = { rows: await rows.count(), pictures, canvases: await cadCanvases() };
  checks["the Comments tab shows a picture for each comment"] =
    commentsTab.rows > 0 &&
    pictures.length === commentsTab.rows &&
    pictures.every((loaded) => loaded);
  checks["the Comments tab reads comments with no CAD canvas in the page"] =
    commentsTab.canvases === 0;
  await side.screenshot({ path: NodePath.join(out, "sidebar-comments-420.png") });
  checks["a long unbroken comment title wraps in the Comments tab"] =
    await longTitleFits(commentsList);
  await rows.first().locator(":scope > button").click();
  await commentsList.getByRole("button", { name: "Open in model" }).waitFor({ timeout: 10_000 });
  await side.screenshot({ path: NodePath.join(out, "sidebar-comments-expanded.png") });
  await commentsList.getByRole("button", { name: "Open in model" }).click();
  await cameraToolbar.waitFor({ timeout: 120_000 });
  checks["Open in model switches to the Model tab on that comment"] =
    (await selectedTab()) === "model" &&
    (await modelList.locator('article > button[aria-expanded="true"]').count()) === 1;

  await sidebar.locator('[data-embed-tab="comments"]').click();
  await rows.first().locator(":scope > button").click();
  await commentsList.getByRole("button", { name: "Discuss" }).click();
  const seeded = sidebar.locator('[data-chat-composer-surface="true"] [contenteditable="true"]');
  await seeded.waitFor({ timeout: 10_000 });
  checks["Discuss returns to the chat with the comment in the composer"] =
    (await selectedTab()) === "chat" && /About CAD comment #1/.test(await seeded.innerText());
  await sidebar.locator('[data-embed-tab="comments"]').click();
  await rows.first().locator(":scope > button").click();
  await commentsList.getByRole("button", { name: "Resolve" }).click();
  await commentsList.getByRole("button", { name: /^Reviewed\s*1$/ }).waitFor({ timeout: 15_000 });
  checks["Resolve moves the comment to Reviewed"] = true;
  await side.screenshot({ path: NodePath.join(out, "sidebar-resolved.png") });

  // Each tab at the narrowest and the usual width.
  layout.phase("sidebar: resize (each tab)");
  for (const width of [360, 420]) {
    await side.setViewportSize({ width, height: 760 });
    for (const name of ["chat", "comments", "threads"] as const) {
      await sidebar.locator(`[data-embed-tab="${name}"]`).click();
      await side.waitForTimeout(400);
      await side.screenshot({ path: NodePath.join(out, `sidebar-${name}-${width}.png`) });
    }
  }
  await side.setViewportSize({ width: 420, height: 900 });
  layout.phase("sidebar: Chat tab, copy");

  // The app's copy buttons work in the frame: the extension page allows it the clipboard.
  await sidebar.locator('[data-embed-tab="chat"]').click();
  await sidebar
    .locator('[data-message-role="assistant"]')
    .last()
    .locator("xpath=ancestor-or-self::*[.//button[@aria-label='Copy message']][1]")
    .getByRole("button", { name: "Copy message" })
    .last()
    .click({ force: true });
  checks["a copy button in the sidebar copies"] = await sidebar
    .getByText("Copied!")
    .waitFor({ timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );

  // The composer grows by three lines and shrinks back, with the chat at its end, as it does when
  // a drawer opens over it and closes: the layout-shift record shows what the chat does then.
  layout.phase("sidebar: composer grows and shrinks");
  await seeded.click();
  await seeded.press("ControlOrMeta+End");
  for (let line = 0; line < 3; line++) await seeded.press("Shift+Enter");
  await side.waitForTimeout(800);
  for (let line = 0; line < 3; line++) await seeded.press("Backspace");
  await side.waitForTimeout(800);

  // Enter sends at the sidebar's width, as on a desktop, and the composer keeps the focus. A
  // phone as narrow gets a new line and loses the focus.
  // The agent's part drawing is the chat card the Model tab is checked with below.
  const drawingPrompt = "Make a part drawing of one bolt, and reply in one sentence.";
  // The desktop layout shows the same thread. With its model panel closed, the agent's CAD work
  // floats a view over its chat, as before. The sidebar has the Model tab for that, so a view
  // floating over its 420 px chat covered the chat's cards. Each frame notes whether one showed.
  const floatingSelector = 'section[aria-label="Floating CAD preview"]';
  if ((await frame.locator("[data-preview-panel-mode]").count()) > 0)
    await frame
      .getByRole("button", { name: /^Toggle right panel/ })
      .first()
      .click()
      .catch(() => undefined);
  floatingView.desktopPanelClosed = await frame
    .locator("[data-preview-panel-mode]")
    .waitFor({ state: "detached", timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );
  for (const view of [frame, sidebar])
    await view.locator("body").evaluate((body, selector) => {
      const note = () => {
        if (body.querySelector(selector)) body.dataset.e2eFloatingSeen = "";
      };
      new MutationObserver(note).observe(body, { childList: true, subtree: true });
    }, floatingSelector);
  // What the chat shows of the sent message: whether the composer holds the focus at the moment
  // its row arrives, and the most rows with its text that showed together in the two seconds
  // from then. One row is one send: a second send would show its row with the first or just
  // after it. Null when the message never shows. The page itself looks, for two reasons. A quick
  // agent's drawing card opens the Model tab a second or two after the message is sent, which
  // hides the chat and its composer. And the timeline is a virtual list, so an earlier message
  // can leave the page as this one arrives: the rows are found by their text, and the count of
  // all rows before and after says nothing.
  const sent = sidebar.locator("body").evaluate(
    (body, text) =>
      new Promise<{ readonly focused: boolean; readonly rows: number } | null>((resolve) => {
        let seen: { focused: boolean; rows: number } | null = null;
        const look = () => {
          const rows = [...body.querySelectorAll('[data-message-role="user"]')].filter((message) =>
            message.textContent?.includes(text),
          ).length;
          if (rows === 0) return;
          if (seen !== null) {
            seen.rows = Math.max(seen.rows, rows);
            return;
          }
          const composer = body.querySelector('[data-chat-composer-surface="true"]');
          seen = { focused: composer?.contains(document.activeElement) === true, rows };
          setTimeout(() => {
            observer.disconnect();
            resolve(seen);
          }, 2_000);
        };
        const observer = new MutationObserver(look);
        observer.observe(body, { childList: true, subtree: true, characterData: true });
        look();
        setTimeout(() => resolve(seen), 30_000);
      }),
    drawingPrompt,
  );
  layout.phase("sidebar: agent turn (drawing prompt)");
  await seeded.click();
  await seeded.pressSequentially(` ${drawingPrompt}`, { delay: 5 });
  await seeded.press("Enter");
  const sentRows = await sent;
  checks["Enter sends from the sidebar at 420 px, once, and the composer keeps the focus"] =
    sentRows !== null && sentRows.rows === 1 && sentRows.focused;
  // Once the desktop floats its view, the agent is at work on the CAD, and the sidebar's chat
  // shows its tool rows with nothing over them.
  await frame
    .locator(floatingSelector)
    .waitFor({ timeout: 300_000 })
    .catch(() => undefined);
  await side.screenshot({ path: NodePath.join(out, "sidebar-run-chat.png") });
  await page.screenshot({ path: NodePath.join(out, "desktop-run-floating.png") });

  // A drawing card from the chat opens in the Model tab, with the panel's Back row (in the
  // shell's header) to the model. The card opens itself once when it arrives.
  const drawingCard = sidebar.locator('[data-testid="cad-part-drawing-card"]').first();
  // Attached, not visible: on arrival the card shows the Model tab, which hides the chat.
  drawing.arrived = await drawingCard.waitFor({ state: "attached", timeout: 600_000 }).then(
    () => true,
    () => false,
  );
  const drawingArrivedAt = Date.now();
  layout.phase("sidebar: drawing in the Model tab");
  const floatingSeen = (view: Frame | FrameLocator) =>
    view.locator("body").evaluate((body) => "e2eFloatingSeen" in body.dataset);
  floatingView.sidebar = await floatingSeen(sidebar);
  floatingView.desktop = await floatingSeen(frame);
  checks["the agent's CAD work floats no view over the sidebar's chat"] =
    drawing.arrived && !floatingView.sidebar;
  checks["with its model panel closed, the desktop still floats the view over its chat"] =
    floatingView.desktopPanelClosed && floatingView.desktop;
  if (drawing.arrived) {
    await side.waitForTimeout(1_000);
    drawing.openedOnArrival = (await selectedTab()) === "model";
    await sidebar.locator('[data-embed-tab="chat"]').click();
    await drawingCard.getByRole("button", { name: "Open drawing" }).click();
    const back = shellHeader.getByRole("button", { name: /^Back to / });
    drawing.back = await back.waitFor({ timeout: 30_000 }).then(
      () => true,
      () => false,
    );
    drawing.tab = (await selectedTab()) ?? "";
    drawing.header = (await shellHeader.innerText()).replaceAll("\n", " ");
    // The Back row truncates inside its place in the header, clear of the header's buttons.
    drawing.fits = await shellHeader
      .locator("[data-embed-panel-title]")
      .evaluate((slot) => slot.scrollWidth <= slot.clientWidth + 1);
    // The document's name leaves the header while a drawing shows: the Back row takes its width.
    drawing.documentNames = await shellHeader.locator("h1").count();
    await side.screenshot({ path: NodePath.join(out, "sidebar-drawing.png") });
    await side.setViewportSize({ width: 360, height: 900 });
    await side.waitForTimeout(400);
    drawing.backWidth360 = await back
      .evaluate((button) => button.getBoundingClientRect().width, null, { timeout: 5_000 })
      .catch(() => 0);
    drawing.fits360 = await shellHeader
      .locator("[data-embed-panel-title]")
      .evaluate((slot) => slot.scrollWidth <= slot.clientWidth + 1, null, { timeout: 5_000 })
      .catch(() => false);
    await side.screenshot({ path: NodePath.join(out, "sidebar-drawing-360.png") });
    await side.setViewportSize({ width: 420, height: 900 });
    if (drawing.back) {
      await back.click();
      drawing.backToModel = await cameraToolbar.waitFor({ timeout: 120_000 }).then(
        () => true,
        () => false,
      );
    }
    await sidebar.locator('[data-embed-tab="chat"]').click();
  }
  checks["a drawing card from the chat opens in the Model tab, with Back to the model"] =
    drawing.arrived &&
    drawing.tab === "model" &&
    drawing.back &&
    drawing.header.includes("Part drawing") &&
    drawing.fits &&
    drawing.backToModel;
  checks["with a drawing in the Model tab the header drops the document's name"] =
    drawing.arrived && drawing.documentNames === 0 && drawing.fits360;

  // "Open in a full tab": the extension opens its own page again, which passes the token again.
  // The new tab shows the same thread in the desktop layout, read from the server.
  layout.phase("sidebar: full tab, new thread");
  const sideRoute = await sidebar.locator("body").evaluate(() => location.pathname);
  const full = await openFullTab(sidebar);
  const fullApp = full.frameLocator("#app");
  await fullApp.locator('[data-message-role="assistant"]').first().waitFor({ timeout: 60_000 });
  const fullRoute = await fullApp.locator("body").evaluate(() => location.pathname);
  fullTab = { opened: full.url(), sidebarRoute: sideRoute, route: fullRoute };
  checks["Open in a full tab lands signed in, on the same thread"] =
    full.url().startsWith(`chrome-extension://${extensionId}/desktop.html`) &&
    fullRoute === sideRoute &&
    sideRoute.length > 1;
  checks["the full tab has the desktop layout, not the sidebar's"] =
    (await fullApp.locator("[data-embed-shell]").count()) === 0;
  // The desktop's models column is as it was: beside the chat, with its own header, its resize
  // rail and its toggle, every model expanded and none marked as a tab's.
  const desktopColumn = fullApp.locator("[data-app-sidebar]");
  checks["the full tab's models column is the desktop's, unchanged by the sidebar's Threads tab"] =
    (await desktopColumn.isVisible()) &&
    (await desktopColumn.locator('[data-sidebar="header"]').count()) === 1 &&
    (await fullApp.locator('[data-sidebar="rail"]').count()) === 1 &&
    (await fullApp.locator("[data-sidebar-control]").count()) === 1 &&
    (await desktopColumn.locator("[data-sidebar-project]").count()) > 0 &&
    (await desktopColumn.locator('[data-sidebar-project][data-expanded="false"]').count()) === 0 &&
    (await fullApp.locator("[data-sidebar-project-note], [data-embed-threads]").count()) === 0;
  await full.screenshot({ path: NodePath.join(out, "full-tab.png") });
  await full.close();

  // From a draft, which lives in the sidebar's own storage, the full tab opens the model's
  // latest thread. Asked for the draft it would land on whichever model was used last.
  await sidebar.getByRole("button", { name: "New thread" }).click();
  const routeOf = (app: FrameLocator) => app.locator("body").evaluate(() => location.pathname);
  for (let tries = 0; tries < 100 && !(await routeOf(sidebar)).startsWith("/draft/"); tries++)
    await side.waitForTimeout(100);
  const draftRoute = await routeOf(sidebar);
  const fromDraft = await openFullTab(sidebar);
  await fromDraft
    .frameLocator("#app")
    .locator('[data-message-role="assistant"]')
    .first()
    .waitFor({ timeout: 60_000 })
    .catch(() => undefined);
  const fromDraftRoute = await routeOf(fromDraft.frameLocator("#app"));
  draftFullTab = { draftRoute, route: fromDraftRoute };
  checks["Open in a full tab from a draft lands on that model's latest thread"] =
    draftRoute.startsWith("/draft/") && fromDraftRoute === sideRoute;
  await fromDraft.close();

  if (values["onshape-url"]) {
    // The real placement: the sidebar inside an Onshape page, bound to its document.
    const logStart = NodeFS.existsSync(hostLog) ? NodeFS.statSync(hostLog).size : 0;
    const tab = await context.newPage();
    layout.label(tab, "onshape sidebar");
    layout.phase("onshape: open the sidebar, import");
    // Errors from this extension's script in the Onshape page. Onshape's own are not this run's.
    tab.on("pageerror", (error) => {
      if (/extension context invalidated/i.test(error.message)) reloadErrors.push(error.message);
    });
    await tab.setViewportSize({ width: 1440, height: 900 });
    await tab.goto(values["onshape-url"], { waitUntil: "domcontentloaded" });
    // Onshape sets the title, "Document | Tab", a moment after the page loads. The sidebar names
    // the model after the tab.
    await tab.waitForFunction(() => document.title.includes(" | "), null, { timeout: 120_000 });
    // The extension's background makes the server's Onshape calls, with the Onshape tab open
    // and its Cadsense button not pressed. The call goes in where the server's do, at the host's
    // relay socket. The background's requests show that it made it, and the tab's that it did
    // not.
    const tabRequests: string[] = [];
    tab.on("request", (request) => {
      if (request.url().startsWith("https://cad.onshape.com/"))
        tabRequests.push(`${request.method()} ${request.url()}`);
    });
    const mark = `cadsense-e2e-${Date.now()}`;
    const read = await relayCall(socket, {
      method: "GET",
      url: `https://cad.onshape.com/api/v17/users/sessioninfo?${mark}`,
    });
    checks["an Onshape read through the relay is made by the background, not the Onshape tab"] =
      read.status >= 200 &&
      read.status < 300 &&
      backgroundRequests.some((request) => request.includes(mark)) &&
      !tabRequests.some((request) => request.includes(mark));
    // One browser, one account. The server can ask who a relay is, send a call to that relay
    // and no other, and name the Onshape user the call must run as. This profile is signed
    // out: the relay names no user, and the background refuses a call that must run as one.
    const who = await relayStatus(socket);
    const markedRead = (suffix: string) => ({
      method: "GET",
      url: `https://cad.onshape.com/api/v17/users/sessioninfo?${mark}-${suffix}`,
    });
    const reached = (suffix: string) =>
      backgroundRequests.some((request) => request.includes(`${mark}-${suffix}`));
    const toThisRelay = await relayCall(socket, markedRead("this"), relaySecret, {
      relayId: who?.id ?? "",
    });
    const toAnotherRelay = await relayCall(socket, markedRead("another"), relaySecret, {
      relayId: "another-relay",
    });
    const asSomeUser = await relayCall(socket, markedRead("user"), relaySecret, {
      relayId: who?.id ?? "",
      userId: "0".repeat(24),
    });
    checks["the relay says who it is: an id, and no Onshape user in a signed-out browser"] =
      who !== null && who.id.length > 8 && who.userId === null;
    checks[
      "a call for this relay goes through the browser, and a call for another relay goes nowhere"
    ] =
      toThisRelay.status >= 200 &&
      toThisRelay.status < 300 &&
      reached("this") &&
      toAnotherRelay.status === 421 &&
      toAnotherRelay.verdict === "wrong-relay" &&
      !reached("another");
    checks["a browser not signed in as the user a call names refuses to make the call"] =
      asSomeUser.status === 409 && asSomeUser.verdict === "wrong-user" && !reached("user");
    await tab.locator("#cadsense-poc-button").click({ timeout: 120_000 });
    // The page shows its own loading mark until the sidebar has drawn, then the frame.
    await tab.locator("#cadsense-poc-panel[data-ready]").waitFor({ timeout: 120_000 });
    checks["the sidebar's frame shows once the sidebar has drawn"] =
      (await tab
        .frameLocator("#cadsense-poc-panel iframe")
        .frameLocator("#app")
        .locator("[data-embed-shell]")
        .count()) === 1;
    const inTab = tab.frameLocator("#cadsense-poc-panel iframe").frameLocator("#app");
    const tabName = (await tab.title()).split(" | ").at(-1) ?? "";
    await inTab
      .locator("[data-embed-shell] header")
      .getByText(tabName)
      .waitFor({ timeout: 120_000 });
    // The shell says which Onshape tab it is on and which model that is: the one its Threads tab
    // and New thread use. The header alone would also pass under another model's threads.
    const shell = inTab.locator("[data-embed-shell]");
    await inTab.locator("[data-embed-shell][data-embed-project]").waitFor({ timeout: 120_000 });
    onshapeProjects.first = (await shell.getAttribute("data-embed-project")) ?? "";
    checks["the Onshape sidebar opens on the tab's document, with no API key"] =
      (await shell.getAttribute("data-embed-onshape-tab")) ===
        (onshapeSourceKey(tab.url()) ?? "") && onshapeProjects.first.length > 0;
    // The document imports first. A signed-in tab ends at the composer. A signed-out one, such
    // as this script's fresh profile, ends at the import step asking the user to sign in.
    const tabComposer = inTab.locator(
      '[data-embed-shell]:not(:has([data-embed-import])) [data-chat-composer-surface="true"]',
    );
    const signIn = inTab.locator('[data-embed-import] [data-embed-failure="sign-in"]');
    await tabComposer.or(signIn).first().waitFor({ timeout: 900_000 });
    onshapeSignedOut = await signIn.isVisible();
    // The local model from earlier is the most recently used one. The sidebar must not open its
    // draft under this document's name: the app's index route forwards there everywhere else.
    const inTabRoute = await inTab.locator("body").evaluate(() => location.pathname);
    onshapeRoute = inTabRoute;
    checks["the frame in the Onshape page may use the clipboard"] = await inTab
      .locator("body")
      .evaluate(
        () =>
          (
            document as Document & {
              readonly featurePolicy?: { allowsFeature(name: string): boolean };
            }
          ).featurePolicy?.allowsFeature("clipboard-write") === true,
      );
    if (onshapeSignedOut) {
      // The document has a model but no CAD yet. A new thread would be an empty draft, the
      // Threads tab shows this document's threads (none), not the local model's from earlier,
      // which stays collapsed, and the import step belongs to the Chat tab.
      checks["New thread is off until the document's CAD is in"] = await inTab
        .getByRole("button", { name: "New thread" })
        .isDisabled();
      await inTab.locator('[data-embed-tab="threads"]').click();
      await inTab.locator('[data-embed-panel="threads"]').waitFor({ timeout: 10_000 });
      checks["the Threads tab lists only the document's threads while it is set up"] =
        (await inTab.locator('[data-embed-panel="threads"] [data-thread-item]').count()) === 0;
      const importShows = () => inTab.locator("[data-embed-import]").isVisible();
      const onThreads = await importShows();
      await tab
        .screenshot({ path: NodePath.join(out, "onshape-threads.png"), timeout: 60_000 })
        .catch(() => undefined);
      await inTab.locator('[data-embed-tab="comments"]').click();
      const onComments = await importShows();
      await inTab.locator('[data-embed-tab="chat"]').click();
      checks["the import step shows in the Chat tab only"] =
        !onThreads && !onComments && (await importShows());
      checks[
        "a signed-out tab is told to sign in to Onshape, with the sign-in page and Try again"
      ] =
        (await signIn.getByRole("link", { name: "Sign in to Onshape" }).getAttribute("href")) ===
          "https://cad.onshape.com/signin" &&
        (await signIn.getByRole("button", { name: "Try again" }).isVisible()) &&
        !/existing (downloaded|imported) cad/i.test(
          await inTab.locator("[data-embed-import]").innerText(),
        );
      const onshapeStep = inTab.locator('[data-embed-import] [data-embed-step="onshape-sign-in"]');
      checks["the import card's Onshape step says the tab is signed out"] =
        (await onshapeStep.getAttribute("data-state")) === "signedOut" &&
        /signed out/i.test(await onshapeStep.innerText());
      // This run's server has a provider signed in.
      checks["with a provider ready, the import card has no reviewer step"] =
        (await inTab.locator('[data-embed-import] [data-embed-step="reviewer"]').count()) === 0;
      // Signed out, the document never imports, so its chat never opens: the route stays put.
      checks["the sidebar does not open the most recent model's chat in place of the tab's"] =
        inTabRoute === "/";
    } else {
      await inTab.getByRole("button", { name: "Change model and reasoning" }).click();
      await inTab
        .getByRole("tab", { name: /claude/i })
        .click()
        .catch(() => undefined);
      await inTab.locator("[data-model-picker-row]", { hasText: values.model }).first().click();
      const tabEditor = tabComposer.locator('[contenteditable="true"]');
      await tabEditor.click();
      await tabEditor.pressSequentially(
        "Open this model. How many parts does it have? Answer in one sentence.",
        { delay: 5 },
      );
      await tabEditor.press("Enter");
      await inTab.getByText("Worked for").first().waitFor({ timeout: 900_000 });
      onshapeAnswer = (
        (await inTab.locator('[data-message-role="assistant"]').allInnerTexts()).at(-1) ?? ""
      ).trim();
      checks["the agent answers about the Onshape document"] =
        /\d/.test(onshapeAnswer) && (await inTab.locator('[role="alert"]').count()) === 0;
    }
    // The host logs each Onshape call it relays to the browser, and the answer. The server's
    // calls carry the secret it got in its bootstrap envelope, so the host refused none.
    const relayed = NodeFS.readFileSync(hostLog, "utf8").slice(logStart);
    onshapeCalls = (relayed.match(/onshape call \S+ answered \d+/g) ?? []).length;
    checks["the server's Onshape calls went through the browser's relay"] =
      onshapeCalls > 0 && !relayed.includes("refused relay request");
    await tab
      .screenshot({ path: NodePath.join(out, "onshape-sidebar.png"), timeout: 60_000 })
      .catch(() => undefined);

    // The sidebar's left edge drags to resize it. Dragging it narrower moves the pointer onto
    // the sidebar's frame at once, which used to take the events: the width stayed, and the page
    // was left in its resizing state with a column-resize cursor.
    const panelWidth = () =>
      tab.locator("#cadsense-poc-panel").evaluate((box) => box.getBoundingClientRect().width);
    const resizing = () =>
      tab.evaluate(
        () =>
          "cadsenseResizing" in document.documentElement.dataset ||
          getComputedStyle(document.body).cursor === "col-resize",
      );
    const dragTo = async (width: number) => {
      const handle = await tab.locator("#cadsense-poc-panel .cadsense-handle").boundingBox();
      if (!handle) throw new Error("The sidebar has no resize handle.");
      await tab.mouse.move(handle.x + handle.width / 2, 450);
      await tab.mouse.down();
      await tab.mouse.move(1440 - width, 450, { steps: 12 });
      await tab.mouse.up();
      await tab.waitForTimeout(300);
      return panelWidth();
    };
    layout.phase("onshape: resize by dragging, Threads, follow tabs");
    const startWidth = await panelWidth();
    const narrowed = await dragTo(startWidth - 60);
    draggedWidths = { start: startWidth, narrowed };
    checks["dragging the sidebar's edge narrower narrows it and ends the resize"] =
      narrowed === startWidth - 60 && !(await resizing());
    const columnInOnshapeAt: number[] = [];
    // 300 and 1100 are outside the range: the width stops at 360 and 900.
    for (const [asked, expected] of [
      [300, 360],
      [420, 420],
      [640, 640],
      [1100, 900],
    ] as const) {
      draggedWidths[`asked ${asked}`] = await dragTo(asked);
      if (await modelsColumnShows(inTab)) columnInOnshapeAt.push(expected);
      await tab
        .screenshot({ path: NodePath.join(out, `onshape-${expected}.png`), timeout: 60_000 })
        .catch(() => undefined);
    }
    checks["the drag stops at 360 and 900 px"] =
      draggedWidths["asked 300"] === 360 &&
      draggedWidths["asked 420"] === 420 &&
      draggedWidths["asked 640"] === 640 &&
      draggedWidths["asked 1100"] === 900 &&
      !(await resizing());
    checks["the sidebar in Onshape has no models column at any dragged width"] =
      columnInOnshapeAt.length === 0;

    // The Threads tab in the Onshape page: this document's model first, expanded and marked as
    // this tab's, and every other model collapsed under it, one click from its threads. Those
    // archive from their row, and open in the Chat tab. The tab fits the sidebar at 360 and 420.
    await inTab.locator('[data-embed-tab="threads"]').click();
    await inTab
      .locator('[data-embed-panel="threads"] [data-sidebar-project]')
      .first()
      .waitFor({ timeout: 30_000 });
    threadsTab.onshape = await threadsTabProjects(inTab);
    const [ownProject, ...otherProjects] = threadsTab.onshape;
    checks["the Onshape Threads tab lists this document's model first, expanded, as this tab's"] =
      ownProject !== undefined &&
      ownProject.key.endsWith(onshapeProjects.first) &&
      ownProject.expanded &&
      ownProject.note === "This tab";
    checks["the Onshape Threads tab lists the other models collapsed under it"] =
      otherProjects.length > 0 &&
      otherProjects.every((project) => !project.expanded && project.note === "");
    // A label heads them, between this document's model and the first of them.
    density.threads.otherLabel = await inTab
      .locator('[data-embed-panel="threads"]')
      .evaluate((panel) => {
        const labels = panel.querySelectorAll("[data-embed-other-projects]");
        const projects = panel.querySelectorAll("[data-sidebar-project]");
        const label = labels[0];
        const first = projects[0];
        const second = projects[1];
        const follows = (a: Node, b: Node) =>
          Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
        return (
          labels.length === 1 &&
          label !== undefined &&
          first !== undefined &&
          second !== undefined &&
          follows(first, label) &&
          follows(label, second)
        );
      });
    checks["an Other models label heads the other models in the Onshape Threads tab"] =
      density.threads.otherLabel;
    for (const width of [360, 420] as const) {
      await dragTo(width);
      threadsTab.overflow[`onshape ${width}`] = await threadsTabOverflow(inTab);
      await tab
        .locator("#cadsense-poc-panel")
        .screenshot({ path: NodePath.join(out, `onshape-threads-${width}.png`), timeout: 60_000 })
        .catch(() => undefined);
    }
    checks["the Onshape Threads tab fits the sidebar at 360 and 420 px"] =
      threadsTab.overflow["onshape 360"] === 0 && threadsTab.overflow["onshape 420"] === 0;
    // The local model from earlier, with its thread.
    const localProject = otherProjects.at(-1)?.key ?? "";
    await inTab
      .locator(
        `[data-embed-panel="threads"] [data-sidebar-project="${localProject}"] > [data-sidebar="menu-button"]`,
      )
      .click();
    const localRow = projectThreadRows(inTab, localProject).first();
    checks["one click on a collapsed model shows its threads"] = await localRow
      .waitFor({ timeout: 10_000 })
      .then(
        () => true,
        () => false,
      );
    // The rows fade in.
    await tab.waitForTimeout(400);
    await tab
      .locator("#cadsense-poc-panel")
      .screenshot({ path: NodePath.join(out, "onshape-threads-expanded.png"), timeout: 60_000 })
      .catch(() => undefined);
    const localThread = await rowThreadId(localRow);
    const localThreadRow = inTab.locator(
      `[data-embed-panel="threads"] [data-testid="thread-row-${localThread}"]`,
    );
    // A thread whose turn still runs has no archive button until the turn ends.
    await inTab
      .locator(`[data-testid="thread-archive-${localThread}"]`)
      .click({ timeout: 300_000 });
    const archivedGone = await localThreadRow.waitFor({ state: "detached", timeout: 15_000 }).then(
      () => true,
      () => false,
    );
    await inTab.getByRole("button", { name: "Undo" }).click({ timeout: 10_000 });
    const undoneBack = await localThreadRow.waitFor({ timeout: 15_000 }).then(
      () => true,
      () => false,
    );
    checks["archiving from a thread row archives it, and Undo brings it back"] =
      archivedGone && undoneBack;
    // The local thread holds the drawing card from the run above. A page that first shows a card
    // under 20 seconds old opens its drawing in the Model tab by itself, and this check is of the
    // Chat tab, so it waits that time out. A quick agent leaves less than that between the two.
    await tab.waitForTimeout(
      Math.max(0, DRAWING_OPENS_ITSELF_MS - (Date.now() - drawingArrivedAt)),
    );
    await localThreadRow.locator('[data-testid^="thread-title-"]').click();
    await inTab
      .locator('[data-embed-tab="chat"][aria-selected="true"]')
      .waitFor({ timeout: 10_000 })
      .catch(() => undefined);
    checks["choosing another model's thread in the Onshape sidebar opens it in the Chat tab"] =
      (await inTab
        .getByRole("tablist", { name: "Cadsense" })
        .getByRole("tab", { selected: true })
        .getAttribute("data-embed-tab")) === "chat" &&
      (await inTab.locator("body").evaluate(() => location.pathname)).endsWith(`/${localThread}`);
    // The tab's import card took the chat's place even then, so the thread never showed. Its
    // messages show, and the card comes back once the route is on this tab's model again: here
    // a new thread of it from its row in Threads. Signed out, the card never goes by itself.
    if (onshapeSignedOut) {
      const otherShown = await inTab
        .locator('[data-message-role="assistant"]')
        .first()
        .waitFor({ timeout: 30_000 })
        .then(
          () => true,
          () => false,
        );
      checks["another model's thread picked in the Onshape sidebar shows, not the import card"] =
        otherShown && (await inTab.locator("[data-embed-import]").count()) === 0;
      // The header names the model the thread is on, not the Onshape document.
      checks["while another model's thread shows, the sidebar header names that model"] = (
        await inTab.locator("[data-embed-shell] > header").innerText()
      ).includes(NodePath.basename(modelDir));
      await tab
        .locator("#cadsense-poc-panel")
        .screenshot({ path: NodePath.join(out, "onshape-other-thread.png"), timeout: 60_000 })
        .catch(() => undefined);
      await inTab.locator('[data-embed-tab="threads"]').click();
      const ownHeader = inTab.locator(
        `[data-embed-panel="threads"] [data-sidebar-project="${ownProject?.key ?? ""}"]`,
      );
      await ownHeader.hover();
      await ownHeader.getByRole("button", { name: /^Create new thread in / }).click();
      checks["back on the tab's own model, its import card covers the chat again"] = await inTab
        .locator('[data-embed-panel="chat"] [data-embed-import]')
        .waitFor({ timeout: 15_000 })
        .then(
          () => true,
          () => false,
        );
      await tab
        .locator("#cadsense-poc-panel")
        .screenshot({ path: NodePath.join(out, "onshape-own-model-again.png"), timeout: 60_000 })
        .catch(() => undefined);
      // Back on the local thread, which the tab move below leaves on the route.
      await inTab.locator('[data-embed-tab="threads"]').click();
      if (!(await localThreadRow.isVisible()))
        await inTab
          .locator(
            `[data-embed-panel="threads"] [data-sidebar-project="${localProject}"] > [data-sidebar="menu-button"]`,
          )
          .click();
      await localThreadRow.locator('[data-testid^="thread-title-"]').click();
      await inTab
        .locator('[data-message-role="assistant"]')
        .first()
        .waitFor({ timeout: 30_000 })
        .catch(() => undefined);
    }
    await dragTo(480);

    // Onshape is a single-page app. Moving to another tab of the document changes the address
    // with no page load, and the open sidebar follows it without loading its frame again.
    const frameBefore = await tab.locator("#cadsense-poc-panel iframe").getAttribute("src");
    const other = tab.locator("tab-list-item.os-tab-bar-tab:not(.active)").first();
    const otherName = (await other.locator('[data-automation="tab-name"]').innerText()).trim();
    const otherId = (await other.getAttribute("data-id")) ?? "";
    // Onshape names a tab a moment after it changes the address, and on a slow day much later.
    // Here every title it sets arrives six seconds late, however it sets it, so the sidebar has
    // to switch before it knows the new tab's name, and must not use the previous tab's.
    await tab.evaluate(() => {
      const late = (apply: () => void) => void setTimeout(apply, 6_000);
      const slow = (target: object, owner: object, name: string) => {
        const real = Object.getOwnPropertyDescriptor(owner, name);
        if (!real?.get || !real.set) return;
        const { get, set } = real;
        Object.defineProperty(target, name, {
          configurable: true,
          get: () => get.call(target),
          set: (value: unknown) => late(() => set.call(target, value)),
        });
      };
      slow(document, Document.prototype, "title");
      const element = document.querySelector("title");
      if (!element) return;
      slow(element, Node.prototype, "textContent");
      slow(element, HTMLElement.prototype, "innerText");
      slow(element, HTMLTitleElement.prototype, "text");
      slow(element, Element.prototype, "innerHTML");
    });
    await other.click();
    await tab.waitForURL((url) => url.pathname.endsWith(`/e/${otherId}`), { timeout: 60_000 });
    const otherKey = onshapeSourceKey(tab.url()) ?? "";
    await inTab
      .locator(`[data-embed-shell][data-embed-onshape-tab="${otherKey}"]`)
      .waitFor({ timeout: 30_000 });
    slowTitle = {
      stayedOld: (await tab.title()).endsWith(tabName),
      headerWhileUnnamed: (await inTab.locator("[data-embed-shell] > header").innerText()).trim(),
    };
    checks["a tab whose title is slow is not named after the previous tab"] =
      slowTitle.stayedOld && !slowTitle.headerWhileUnnamed.includes(tabName);
    await inTab
      .locator("[data-embed-shell] header")
      .getByText(otherName)
      .waitFor({ timeout: 60_000 });
    await tab.evaluate(() => {
      Reflect.deleteProperty(document, "title");
      const element = document.querySelector("title");
      for (const name of ["textContent", "innerText", "text", "innerHTML"])
        if (element) Reflect.deleteProperty(element, name);
    });
    followedTo = `${otherName} (${otherId})`;
    checks["switching the Onshape tab rebinds the open sidebar, with no reload"] =
      otherName !== tabName &&
      (await shell.getAttribute("data-embed-onshape-tab")) === otherKey &&
      (await tab.locator("#cadsense-poc-panel iframe").getAttribute("src")) === frameBefore;
    // A tab the sidebar only followed to gets no model and no download by itself: it offers
    // Review in the import card's place. Clicking through tabs no longer adds one each.
    const review = inTab.locator("[data-embed-review]");
    reviewPrompt.shown = await review.waitFor({ timeout: 30_000 }).then(
      () => true,
      () => false,
    );
    const reviewButton = review.getByRole("button", { name: /^Review / });
    reviewPrompt.button = (await reviewButton.innerText().catch(() => "")).trim();
    reviewPrompt.projectBefore = (await shell.getAttribute("data-embed-project")) ?? "";
    // Long enough for a model to have been added, now that the tab has its name.
    await tab.waitForTimeout(5_000);
    reviewPrompt.projectAfterWait = (await shell.getAttribute("data-embed-project")) ?? "";
    await tab
      .screenshot({ path: NodePath.join(out, "onshape-followed.png"), timeout: 60_000 })
      .catch(() => undefined);
    await tab
      .locator("#cadsense-poc-panel")
      .screenshot({ path: NodePath.join(out, "onshape-review-prompt.png"), timeout: 60_000 })
      .catch(() => undefined);
    // The route still shows the local model's thread from the previous tab. It stays covered.
    reviewPrompt.chatCovered = !(await inTab.locator("[data-embed-chat]").isVisible());
    checks["a followed tab shows Review <tab> and adds no model until it is clicked"] =
      reviewPrompt.chatCovered &&
      reviewPrompt.shown &&
      reviewPrompt.button === `Review ${otherName}` &&
      reviewPrompt.projectBefore === "" &&
      reviewPrompt.projectAfterWait === "";
    if (reviewPrompt.shown) await reviewButton.click();
    // Review adds the tab's own model, named after it, and starts its import.
    await inTab
      .locator(
        `[data-embed-shell][data-embed-project]:not([data-embed-project="${onshapeProjects.first}"])`,
      )
      .waitFor({ timeout: 120_000 })
      .catch(() => undefined);
    onshapeProjects.followed = (await shell.getAttribute("data-embed-project")) ?? "";
    reviewPrompt.importAfterClick = await inTab
      .locator("[data-embed-import]:not([data-embed-review])")
      .waitFor({ timeout: 30_000 })
      .then(
        () => true,
        () => false,
      );
    checks["Review adds the followed tab's model and starts its import"] =
      onshapeProjects.followed.length > 0 &&
      onshapeProjects.followed !== onshapeProjects.first &&
      reviewPrompt.importAfterClick;
    await tab
      .locator("#cadsense-poc-panel")
      .screenshot({ path: NodePath.join(out, "onshape-reviewed.png"), timeout: 60_000 })
      .catch(() => undefined);

    // The sidebar's own close button hides it and brings the Cadsense button back, which opens
    // it again as it was.
    await inTab.getByRole("button", { name: "Close Cadsense" }).click();
    await tab.locator("#cadsense-poc-panel:not([data-open])").waitFor({ timeout: 10_000 });
    const reopen = tab.locator("#cadsense-poc-button");
    checks["the sidebar's close button hides it and shows the Cadsense button again"] =
      await reopen.isVisible();
    await reopen.click();
    await tab.locator("#cadsense-poc-panel[data-open]").waitFor({ timeout: 10_000 });
    // The sidebar slides in. A click inside its frame before it stops lands beside its target.
    await tab.waitForTimeout(500);
    checks["the reopened sidebar is still on the tab it followed to"] =
      (await inTab.locator("[data-embed-shell] header").getByText(otherName).isVisible()) &&
      (await tab.locator("#cadsense-poc-panel iframe").getAttribute("src")) === frameBefore;

    // The case the fix is for: the sidebar's frame sits under cad.onshape.com, so a tab opened
    // from it gets none of its session storage. The model added earlier shows only when the new
    // tab reads the server with the token.
    const onshapeFull = await openFullTab(inTab);
    await onshapeFull
      .frameLocator("#app")
      .getByText(NodePath.basename(modelDir))
      .first()
      .waitFor({ timeout: 60_000 });
    checks["Open in a full tab from the Onshape sidebar lands signed in"] =
      (await onshapeFull.frameLocator("#app").locator("[data-embed-shell]").count()) === 0;
    // Both Onshape tabs are models there, each under its own tab's name.
    checks["the model of the tab with the slow title has that tab's name"] =
      otherName !== tabName &&
      (await onshapeFull.frameLocator("#app").getByText(otherName).count()) > 0;
    await onshapeFull.screenshot({ path: NodePath.join(out, "onshape-full-tab.png") });
    await onshapeFull.close();

    // Last, because it ends the extension's pages: reloading the extension leaves its old script
    // in the Onshape page with nothing behind it. It must stop, not throw once a second.
    const reloader = await context.newPage();
    await reloader.goto(`chrome-extension://${extensionId}/desktop.html`);
    await reloader.evaluate(() => chrome.runtime.reload()).catch(() => undefined);
    await tab.waitForTimeout(5_000);
    checks["a reloaded extension's old script stops in the open Onshape tab"] =
      reloadErrors.length === 0 && (await tab.locator("#cadsense-poc-button").count()) === 0;
  }
} catch (cause) {
  checks["the run finished"] = false;
  console.error(cause);
  // Every open tab, so the one that stopped the run is among them.
  for (const [index, open] of context.pages().entries())
    await open
      .screenshot({ path: NodePath.join(out, `failed-${index}.png`), timeout: 30_000 })
      .catch(() => {});
} finally {
  await context.close();
}

// What moved on screen: each layout's total, and its total in each phase of the run.
layout.write("layout-shifts");
const layoutShift = Object.fromEntries(
  ["desktop", "sidebar", "onshape sidebar"].map((page) => {
    const shifts = layout.shifts(page);
    const phases = [...new Set(shifts.map((shift) => shift.phase))];
    return [
      page,
      {
        total: totalShift(shifts),
        byPhase: Object.fromEntries(
          phases.map((phase) => [
            phase,
            totalShift(shifts.filter((shift) => shift.phase === phase)),
          ]),
        ),
      },
    ];
  }),
);

// Outside the phases that resize a page on purpose, the layouts move no more than they did once
// the sidebar's sync drawer kept one height, with a margin for the agent's own pace.
const settledShift = (page: string) =>
  totalShift(layout.shifts(page).filter((shift) => !shift.phase.includes("resize")));
checks[
  `the sidebar layouts' layout shift outside resizes stays at or under ${SIDEBAR_SHIFT_LIMIT}`
] = settledShift("sidebar") + settledShift("onshape sidebar") <= SIDEBAR_SHIFT_LIMIT;
checks[
  `the desktop layout's layout shift outside resizes stays at or under ${DESKTOP_SHIFT_LIMIT}`
] = settledShift("desktop") <= DESKTOP_SHIFT_LIMIT;
checks["the page had no script errors"] = pageErrors.length === 0;
checks["every server call was authorized"] =
  serverCalls.length > 0 && serverCalls.every((call) => !call.startsWith("401"));
finish(checks, {
  firstRun: firstRun?.seen ?? null,
  answer: answerText,
  onshapeAnswer,
  onshapeCalls,
  onshapeSignedOut,
  relayRefusals,
  withoutServer,
  homeModes,
  followedTo,
  onshapeRoute,
  fullTab,
  draftFullTab,
  headerHeight,
  desktopPanelOpen,
  threadTitle,
  modelLayout,
  density,
  pinToView,
  commentsTab,
  drawing,
  draggedWidths,
  slowTitle,
  onshapeProjects,
  reviewPrompt,
  floatingView,
  headerMenu,
  threadsTab,
  reloadErrors,
  layoutShift,
  pageErrors,
  frameUrl,
  serverCalls: [...new Set(serverCalls)],
});
