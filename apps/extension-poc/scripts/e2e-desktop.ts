/**
 * PROTOTYPE. End-to-end run of the desktop app in a browser tab, with no fakes: Chromium loads the
 * built extension, its toolbar page (`desktop.html`) asks the native host for the real Cadsense
 * server, and frames the desktop's own web app from it. The run then uses that app as a person
 * would: it adds a CAD file as a model through the setup screen, sends a prompt, and waits for
 * the server's agent to answer. Run `pnpm build` here and `pnpm --filter @cadsense/web build`
 * first.
 *
 *   node scripts/e2e-desktop.ts [--out <dir>] [--file <cad file>] [--prompt <text>]
 *                               [--onshape-url <public Onshape tab url>]
 *
 * Keeps under --out (default `.cadsense/e2e-desktop/<timestamp>`):
 *
 *   started.png    the app as it first appears
 *   model.png      after the model is added
 *   answer.png     after the agent answered
 *   sidebar-*.png  the same thread in the sidebar layout: its chat, its Comments tab, and after
 *                  Resolve
 *   full-tab.png   the tab that "Open in a full tab" in the sidebar opened, on the same thread
 *   onshape-sidebar.png  with --onshape-url: the sidebar in the Onshape page after the agent answered
 *   onshape-followed.png with --onshape-url: the sidebar after Onshape moved to another tab
 *   onshape-full-tab.png with --onshape-url: the full tab opened from the sidebar in the Onshape page
 *   failed-N.png   each open tab, when the run stopped early
 *   summary.json   pass or fail for each check, and the server calls the app made
 *   home/          the host's data, with the server's under app/
 *
 * Exits non-zero when a check fails.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { chromium, type Frame, type FrameLocator, type Page } from "playwright-core";

import { extensionId, installForUserDataDir } from "./install-host.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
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
     * layout bound to that document, and the agent reads it through the tab with no API key.
     */
    "onshape-url": { type: "string" },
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

/** The newest full Chromium that Playwright has downloaded. */
function findChromium() {
  if (process.env.CADSENSE_CHROMIUM_PATH) return process.env.CADSENSE_CHROMIUM_PATH;
  const cache = NodePath.join(NodeOS.homedir(), ".cache", "ms-playwright");
  const newest = NodeFS.readdirSync(cache)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((left, right) => Number(right.split("-")[1]) - Number(left.split("-")[1]))[0];
  if (!newest) throw new Error("No Chromium in the Playwright cache. Set CADSENSE_CHROMIUM_PATH.");
  return NodePath.join(cache, newest, "chrome-linux64", "chrome");
}

// The model's folder holds only the one file, so the setup screen lists only it.
const modelDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-desktop-model-"));
const modelFile = NodePath.join(modelDir, NodePath.basename(values.file));
NodeFS.copyFileSync(NodePath.resolve(packageDir, values.file), modelFile);

const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-desktop-profile-"));
installForUserDataDir(profile, NodePath.join(out, "home"));
const dist = NodePath.join(packageDir, "dist");
const context = await chromium.launchPersistentContext(profile, {
  executablePath: findChromium(),
  headless: true,
  viewport: { width: 1280, height: 800 },
  args: [
    `--disable-extensions-except=${dist}`,
    `--load-extension=${dist}`,
    "--enable-unsafe-swiftshader",
  ],
});

/**
 * Sends one Onshape call to a host's session relay, as the server does, and gives the status the
 * relay answers with. 502 means the host or the tab refused the call, or it failed.
 */
const relayCall = (socketPath: string, method: string, url: string) =>
  new Promise<number>((resolve) => {
    const request = NodeHttp.request(
      { socketPath, method, path: `/?url=${encodeURIComponent(url)}`, timeout: 30_000 },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.on("error", () => resolve(0));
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

const checks: Record<string, boolean> = {};
const pageErrors: string[] = [];
const serverCalls: string[] = [];
let frameUrl = "";
let answerText = "";
let onshapeAnswer = "";
let onshapeCalls = 0;
let onshapeSignedOut = false;
let relayRefusals: string[] = [];
let followedTo = "";
let onshapeRoute = "";
let fullTab = { opened: "", sidebarRoute: "", route: "" };
const startedAt = Date.now();
try {
  const page = context.pages()[0] ?? (await context.newPage());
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

  // Add the CAD file as a model through the setup screen, as a person would.
  await frame.getByText("File on this computer").click();
  await frame.getByPlaceholder("~/cad/my-robot").fill(modelDir);
  await frame.getByRole("button", { name: "Scan" }).click();
  await frame.getByText(NodePath.basename(modelFile)).first().click();
  await frame.getByRole("button", { name: "Continue" }).click();
  // The server imports the file, then setup offers to open the model.
  await frame
    .getByRole("button", { name: `Open ${NodePath.basename(modelDir)}` })
    .click({ timeout: 300_000 });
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

  // The same server and data in the sidebar layout, at the Onshape sidebar's width.
  const side = await context.newPage();
  side.on("pageerror", (error) => pageErrors.push(`sidebar: ${error.message}`));
  await side.setViewportSize({ width: 420, height: 900 });
  await side.goto(`chrome-extension://${extensionId}/desktop.html?embed=sidebar`);
  await side.waitForSelector('body[data-backend="ready"]', { timeout: 120_000 });
  const sidebar = side.frameLocator("#app");
  await sidebar.locator('[data-embed-tab="threads"]').click({ timeout: 60_000 });
  await sidebar.locator("[data-embed-thread]").first().click();
  await sidebar.locator('[data-message-role="assistant"]').first().waitFor({ timeout: 60_000 });
  checks["the sidebar layout opens the thread from its Threads tab"] = true;
  await side.screenshot({ path: NodePath.join(out, "sidebar-chat.png") });
  await sidebar.locator('[data-embed-tab="comments"]').click();
  const comment = sidebar.locator("[data-embed-comment]").first();
  await comment.waitFor({ timeout: 60_000 });
  // The picture loads from the server through a signed address.
  await comment
    .locator("img")
    .waitFor({ timeout: 30_000 })
    .catch(() => undefined);
  checks["the Comments tab shows the comment with the agent's picture"] = await comment
    .locator("img")
    .evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)
    .catch(() => false);
  await side.screenshot({ path: NodePath.join(out, "sidebar-comments.png") });
  await comment.getByRole("button", { name: "Discuss" }).click();
  const seeded = sidebar.locator('[data-chat-composer-surface="true"] [contenteditable="true"]');
  await seeded.waitFor({ timeout: 10_000 });
  checks["Discuss returns to the chat with the comment in the composer"] =
    /About CAD comment #1/.test(await seeded.innerText());
  await sidebar.locator('[data-embed-tab="comments"]').click();
  await sidebar
    .locator("[data-embed-comment]")
    .first()
    .getByRole("button", { name: "Resolve" })
    .click();
  await sidebar.getByRole("tab", { name: /reviewed 1/i }).waitFor({ timeout: 15_000 });
  checks["Resolve moves the comment to Reviewed"] = true;
  await side.screenshot({ path: NodePath.join(out, "sidebar-resolved.png") });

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

  // Enter sends at the sidebar's width, as on a desktop, and the composer keeps the focus. A
  // phone as narrow gets a new line and loses the focus.
  const sent = sidebar.locator('[data-message-role="user"]');
  const sentBefore = await sent.count();
  await seeded.click();
  await seeded.pressSequentially(" Reply with only the word ok.", { delay: 5 });
  await seeded.press("Enter");
  await sidebar
    .locator('[data-message-role="user"]')
    .nth(sentBefore)
    .waitFor({ timeout: 30_000 })
    .catch(() => undefined);
  checks["Enter sends from the sidebar at 420 px, and the composer keeps the focus"] =
    (await sent.count()) === sentBefore + 1 &&
    (await sidebar
      .locator('[data-chat-composer-surface="true"]')
      .evaluate((surface) => surface.contains(document.activeElement)));

  // "Open in a full tab": the extension opens its own page again, which passes the token again.
  // The new tab shows the same thread in the desktop layout, read from the server.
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
  await full.screenshot({ path: NodePath.join(out, "full-tab.png") });
  await full.close();

  if (values["onshape-url"]) {
    // The real placement: the sidebar inside an Onshape page, bound to its document.
    // The host writes its log into its data folder, the `home` given to `installForUserDataDir`.
    const hostLog = NodePath.join(out, "home", "host.log");
    const logStart = NodeFS.existsSync(hostLog) ? NodeFS.statSync(hostLog).size : 0;
    const tab = await context.newPage();
    await tab.setViewportSize({ width: 1440, height: 900 });
    await tab.goto(values["onshape-url"], { waitUntil: "domcontentloaded" });
    // Onshape sets the title, "Document | Tab", a moment after the page loads. The sidebar names
    // the model after the tab.
    await tab.waitForFunction(() => document.title.includes(" | "), null, { timeout: 120_000 });
    // The tab relays Onshape calls from the moment it shows a document, before its Cadsense
    // button is pressed: the desktop app in the toolbar's tab reads Onshape through it too. And
    // what the tab will not do with the user's Onshape session. Each call goes in where the
    // server's do, at the host's relay socket, and the tab's own requests show what it fetched.
    const tabRequests: string[] = [];
    tab.on("request", (request) => {
      if (request.url().startsWith("https://cad.onshape.com/"))
        tabRequests.push(`${request.method()} ${request.url()}`);
    });
    // This run's host is the one whose call shows up in this tab. Other runs may have hosts too.
    let socket: string | null = null;
    const mark = `cadsense-e2e-${Date.now()}`;
    for (const name of NodeFS.readdirSync(NodeOS.tmpdir())) {
      const path = NodePath.join(NodeOS.tmpdir(), name, "onshape-session.sock");
      if (!name.startsWith("cadsense-extension-poc-") || !NodeFS.existsSync(path)) continue;
      if (NodeFS.statSync(path).mtimeMs < startedAt) continue;
      const status = await relayCall(
        path,
        "GET",
        `https://cad.onshape.com/api/v17/users/sessioninfo?${mark}`,
      );
      if (status >= 200 && status < 300 && tabRequests.some((request) => request.includes(mark)))
        socket = path;
    }
    checks["an Onshape read goes through the tab before its Cadsense button is pressed"] =
      socket !== null;
    if (socket) {
      const documentPath = `d/${"a".repeat(24)}/w/${"b".repeat(24)}/e/${"c".repeat(24)}`;
      const refused = [
        ["GET", "https://cad.onshape.com/api/../signout"],
        ["GET", "https://cad.onshape.com/api/%2e%2e/signout"],
        ["GET", "https://cad.onshape.com/api/v17/..%2f..%2f..%2fsignout"],
        ["GET", "https://cad.onshape.com/api/v17/../../signout"],
        ["DELETE", `https://cad.onshape.com/api/v17/documents/${"a".repeat(24)}`],
        ["POST", `https://cad.onshape.com/api/v17/partstudios/${documentPath}/features`],
        ["POST", `https://cad.onshape.com/api/v17/assemblies/${documentPath}/export/gltf/../../x`],
      ] as const;
      const statuses: number[] = [];
      for (const [method, url] of refused) statuses.push(await relayCall(socket, method, url));
      // A refusal reaches the server as 502, and the tab made no request for any of them.
      relayRefusals = refused.map(([method, url], index) => `${statuses[index]} ${method} ${url}`);
      const fetched = tabRequests.filter(
        (request) => request.includes("signout") || request.includes("a".repeat(24)),
      );
      checks["the tab refuses a traversal address, DELETE, and POST outside the exports"] =
        statuses.every((status) => status === 502) && fetched.length === 0;
    }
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
    checks["the Onshape sidebar opens on the tab's document, with no API key"] = true;
    // The document imports first. A signed-in tab ends at the composer. A signed-out one, such
    // as this script's fresh profile, ends at the import step asking the user to sign in.
    const tabComposer = inTab.locator(
      '[data-embed-shell]:not(:has([data-embed-import])) [data-chat-composer-surface="true"]',
    );
    const signIn = inTab.locator("[data-embed-import]").getByText(/Sign in to Onshape/);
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
      checks["a signed-out tab is told to sign in to Onshape"] = true;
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
    // The host logs each Onshape call it relays to the tab, and the tab's answer.
    const relayed = NodeFS.readFileSync(hostLog, "utf8").slice(logStart);
    onshapeCalls = (relayed.match(/onshape call \d+ answered \d+/g) ?? []).length;
    checks["the server's Onshape calls went through the tab"] = onshapeCalls > 0;
    await tab
      .screenshot({ path: NodePath.join(out, "onshape-sidebar.png"), timeout: 60_000 })
      .catch(() => undefined);

    // Onshape is a single-page app. Moving to another tab of the document changes the address
    // with no page load, and the open sidebar follows it without loading its frame again.
    const frameBefore = await tab.locator("#cadsense-poc-panel iframe").getAttribute("src");
    const other = tab.locator("tab-list-item.os-tab-bar-tab:not(.active)").first();
    const otherName = (await other.locator('[data-automation="tab-name"]').innerText()).trim();
    const otherId = (await other.getAttribute("data-id")) ?? "";
    await other.click();
    await tab.waitForURL((url) => url.pathname.endsWith(`/e/${otherId}`), { timeout: 60_000 });
    await inTab
      .locator("[data-embed-shell] header")
      .getByText(otherName)
      .waitFor({ timeout: 60_000 });
    followedTo = `${otherName} (${otherId})`;
    checks["switching the Onshape tab rebinds the open sidebar, with no reload"] =
      otherName !== tabName &&
      (await tab.locator("#cadsense-poc-panel iframe").getAttribute("src")) === frameBefore;
    await tab
      .screenshot({ path: NodePath.join(out, "onshape-followed.png"), timeout: 60_000 })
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
    await onshapeFull.screenshot({ path: NodePath.join(out, "onshape-full-tab.png") });
    await onshapeFull.close();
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

checks["the page had no script errors"] = pageErrors.length === 0;
checks["every server call was authorized"] =
  serverCalls.length > 0 && serverCalls.every((call) => !call.startsWith("401"));
const summary = {
  checks,
  answer: answerText,
  onshapeAnswer,
  onshapeCalls,
  onshapeSignedOut,
  relayRefusals,
  followedTo,
  onshapeRoute,
  fullTab,
  pageErrors,
  frameUrl,
  serverCalls: [...new Set(serverCalls)],
};
NodeFS.writeFileSync(NodePath.join(out, "summary.json"), JSON.stringify(summary, null, 2));
for (const [check, passed] of Object.entries(checks)) console.log(passed ? "pass" : "FAIL", check);
console.log(out);
process.exitCode = Object.values(checks).every(Boolean) ? 0 : 1;
