// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check of onboarding with an Onshape link the account cannot fully read, such as
 * another team's public document that only allows export. Onshape answers the document and its
 * tabs, then refuses the assembly read with 403. Onboarding must say the account can't open this
 * document and how to copy it, not blame the API key, and "Use a different link" must take the
 * student back to "Add your CAD" with their Onshape key reused.
 *
 * A fresh data directory has no Onshape key, and making one costs a verification request and a
 * secret in the script. So the run copies --seed, a data directory that already has an Onshape
 * connection for cad.onshape.com, into --out and removes any projects it has through the sidebar,
 * the way a user would. The seed itself is never opened by a server or changed.
 *
 *   node apps/server/scripts/onboarding-onshape-unreadable-e2e.ts \
 *     --seed <data dir with an Onshape connection> --url <unreadable onshape link> --out <dir>
 *
 * Evidence under --out: NN-*.png after each step, dev.log, and summary.json. The copied data
 * directory (with its saved key) is deleted when the run ends. A run spends about 5 Onshape
 * requests: the project's catalog read and the refused import.
 *
 * Step 1 (the AI reviewer) is satisfied by Codex on a local model provider, as in
 * onboarding-local-reviewer-e2e.ts, so no real account is read.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Page } from "playwright-core";
import { isolatedCliEnv, parseE2eArgs, runE2e, waitFor } from "./e2e-harness.ts";

const { values, out } = parseE2eArgs("--seed <data dir> --url <onshape link> --out <dir>", {
  seed: { type: "string" },
  url: { type: "string" },
});
const seed = values.seed;
const url = values.url;
if (!seed || !url || !NodeFS.existsSync(NodePath.join(seed, "userdata", "state.sqlite")))
  throw new Error("Usage: --seed <data dir with userdata/state.sqlite> --url <link> --out <dir>");

const home = NodePath.join(out, "home");
NodeFS.cpSync(NodePath.resolve(seed), home, { recursive: true });
// The seed's last server left its lock behind; this run's server takes its own.
for (const lock of ["state.sqlite.server-lock", "state.sqlite.server-lock.pid"])
  NodeFS.rmSync(NodePath.join(home, "userdata", lock), { force: true });

const lines = async (page: Page) =>
  (await page.locator("main").first().innerText()).split("\n").filter(Boolean);

await runE2e(out, async (run) => {
  const { check } = run;
  run.defer(() => NodeFS.rmSync(home, { recursive: true, force: true }));
  const env = { ...isolatedCliEnv(out), CODEX_OSS_PORT: "9" };
  NodeFS.writeFileSync(
    NodePath.join(out, "codex-home", "config.toml"),
    'model_provider = "ollama"\nmodel = "qwen3:8b"\n',
  );
  const app = await run.startDevApp({ home, env });
  const page = await (
    await run.launchChromium()
  ).newPage({
    viewport: { width: 1280, height: 860 },
  });
  const step = run.screenshotSteps(page);
  const linkField = page.getByRole("textbox", { name: "Onshape link" });
  const keyPrompt = page.getByText("Let Cadsense read your Onshape documents");

  await step("cleared-seed-projects", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    const removed: string[] = [];
    // Going home after each removal shows the next project, or onboarding once none are left.
    for (;;) {
      await page.goto(app.url, { waitUntil: "networkidle" });
      const state = await waitFor(
        "the sidebar or onboarding",
        async () =>
          (await linkField.isVisible())
            ? "onboarding"
            : (await page.getByRole("button", { name: /^Project settings for / }).count()) > 0
              ? "projects"
              : undefined,
        120_000,
      );
      if (state === "onboarding") break;
      const label =
        (await page
          .getByRole("button", { name: /^Project settings for / })
          .first()
          .getAttribute("aria-label")) ?? "";
      const name = label.replace(/^Project settings for /, "");
      removed.push(name);
      await page
        .locator('[data-sidebar="menu-button"]')
        .filter({ hasText: name })
        .first()
        .click({ button: "right" });
      // The browser's context menu is a list of plain buttons, added last.
      await page.getByRole("button", { name: "Remove", exact: true }).last().click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Remove project" }).click();
      await page.getByRole("alertdialog").waitFor({ state: "detached" });
      await page.waitForTimeout(1000);
      if (removed.length > 10) throw new Error("Projects kept coming back after removal");
    }
    return { removed };
  });

  await step("link-entered", async () => {
    await linkField.fill(url);
    await page.getByRole("textbox", { name: "CAD name" }).fill("Other team robot");
    await page.getByRole("button", { name: "Continue" }).click();
  });
  check("the saved Onshape key is reused, with no key step", !(await keyPrompt.isVisible()));

  const failure = page.getByText(/can't open this document/);
  await step("import-failed", async () => {
    await failure.waitFor({ timeout: 180_000 });
    return { text: await lines(page) };
  });
  const text = (await lines(page)).join("\n");
  check(
    "the failure says this account can't open the document and how to copy it",
    /Your Onshape account can't open this document\./.test(text) && /Make a copy/.test(text),
    { text },
  );
  check("the failure does not blame the API key", !/required read access|credentials/.test(text), {
    text,
  });
  check("a first import does not mention existing CAD", !/is unchanged/.test(text), { text });
  const change = page.getByRole("button", { name: "Use a different link" });
  check("the failure offers Use a different link", await change.isVisible());

  await step("changed-link", async (page) => {
    await change.click();
    await linkField.waitFor({ timeout: 60_000 });
    await page.waitForTimeout(800);
    return { text: await lines(page), url: page.url() };
  });
  check(
    "onboarding returns to Add your CAD with an empty link",
    (await linkField.inputValue()) === "",
  );
  check("Settings → Archive did not open", !page.url().includes("settings="), { url: page.url() });

  await step("second-link-entered", async () => {
    await linkField.fill(url);
    await page.getByRole("textbox", { name: "CAD name" }).fill("Second try");
    await page.getByRole("button", { name: "Continue" }).click();
    // The project is created straight away when the key is reused.
    await waitFor(
      "the import step or the key step",
      async () => ((await keyPrompt.isVisible()) || (await failure.isVisible()) ? true : undefined),
      180_000,
    );
  });
  check("the second link also skips the key step", !(await keyPrompt.isVisible()));
});
