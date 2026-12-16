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
 *   onshape-sidebar.png  with --onshape-url: the sidebar in the Onshape page after the agent answered
 *   summary.json   pass or fail for each check, and the server calls the app made
 *   home/          the host's data, with the server's under app/
 *
 * Exits non-zero when a check fails.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { chromium, type Frame } from "playwright-core";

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

const checks: Record<string, boolean> = {};
const pageErrors: string[] = [];
const serverCalls: string[] = [];
let frameUrl = "";
let answerText = "";
let onshapeAnswer = "";
let onshapeCalls = 0;
let onshapeSignedOut = false;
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
  await side.setViewportSize({ width: 440, height: 900 });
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

  if (values["onshape-url"]) {
    // The real placement: the sidebar inside an Onshape page, bound to its document.
    const hostLog = NodePath.join(NodeOS.tmpdir(), "cadsense-extension-poc-host.log");
    const logStart = NodeFS.existsSync(hostLog) ? NodeFS.statSync(hostLog).size : 0;
    const tab = await context.newPage();
    await tab.setViewportSize({ width: 1440, height: 900 });
    await tab.goto(values["onshape-url"], { waitUntil: "domcontentloaded" });
    // Onshape sets the title, "Document | Tab", a moment after the page loads. The sidebar names
    // the model after the tab.
    await tab.waitForFunction(() => document.title.includes(" | "), null, { timeout: 120_000 });
    await tab.locator("#cadsense-poc-button").click({ timeout: 120_000 });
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
    if (onshapeSignedOut) {
      checks["a signed-out tab is told to sign in to Onshape"] = true;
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
  }
} catch (cause) {
  checks["the run finished"] = false;
  console.error(cause);
  await context
    .pages()[0]
    ?.screenshot({ path: NodePath.join(out, "failed.png") })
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
  pageErrors,
  frameUrl,
  serverCalls: [...new Set(serverCalls)],
};
NodeFS.writeFileSync(NodePath.join(out, "summary.json"), JSON.stringify(summary, null, 2));
for (const [check, passed] of Object.entries(checks)) console.log(passed ? "pass" : "FAIL", check);
console.log(out);
process.exitCode = Object.values(checks).every(Boolean) ? 0 : 1;
