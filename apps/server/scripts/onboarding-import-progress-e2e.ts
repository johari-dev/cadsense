// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check of onboarding's "Import CAD" step while the import runs. An Onshape import
 * must show the same step text, step bar and "Step N of 6" the CAD panel's sync toast shows, and
 * move through more than one step. A local file import reports no sync steps, so it keeps its
 * elapsed clock. Both must end with the CAD imported and "Open <project>".
 *
 * Like onboarding-onshape-unreadable-e2e.ts, the run copies --seed, a data directory that already
 * has an Onshape connection, into --out and removes its projects through the sidebar. The seed is
 * never opened by a server or changed.
 *
 *   node apps/server/scripts/onboarding-import-progress-e2e.ts \
 *     --seed <data dir with an Onshape connection> --url <readable onshape link> --out <dir>
 *   node apps/server/scripts/onboarding-import-progress-e2e.ts \
 *     --seed <data dir> --file <path to a .stp> --out <dir>
 *
 * Evidence under --out: NN-*.png, one per new step the import showed and one when it finished,
 * dev.log, and summary.json with each step's text. The copied data directory is deleted when the
 * run ends. An Onshape run spends one first import's requests, about 15.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Page } from "playwright-core";
import { isolatedCliEnv, parseE2eArgs, runE2e, waitFor } from "./e2e-harness.ts";

const { values, out } = parseE2eArgs(
  "--seed <data dir> (--url <onshape link> | --file <cad file>) --out <dir>",
  { seed: { type: "string" }, url: { type: "string" }, file: { type: "string" } },
);
const { seed, url, file } = values;
if (!seed || !url === !file || !NodeFS.existsSync(NodePath.join(seed, "userdata", "state.sqlite")))
  throw new Error("Usage: --seed <data dir> (--url <link> | --file <cad file>) --out <dir>");

const home = NodePath.join(out, "home");
NodeFS.cpSync(NodePath.resolve(seed), home, { recursive: true });
for (const lock of ["state.sqlite.server-lock", "state.sqlite.server-lock.pid"])
  NodeFS.rmSync(NodePath.join(home, "userdata", lock), { force: true });

const mainText = async (page: Page) => (await page.locator("main").first().innerText()).trim();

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
  ).newPage({ viewport: { width: 1280, height: 860 } });
  const step = run.screenshotSteps(page);
  const linkField = page.getByRole("textbox", { name: "Onshape link" });

  await step("cleared-seed-projects", async (page) => {
    const removed: string[] = [];
    for (;;) {
      await page.goto(app.url, { waitUntil: "networkidle" });
      const state = await waitFor("the sidebar or onboarding", async () =>
        (await linkField.isVisible())
          ? "onboarding"
          : (await page.getByRole("button", { name: /^Project settings for / }).count()) > 0
            ? "projects"
            : undefined,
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
      await page.getByRole("button", { name: "Remove", exact: true }).last().click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Remove project" }).click();
      await page.getByRole("alertdialog").waitFor({ state: "detached" });
      await page.waitForTimeout(1000);
      if (removed.length > 10) throw new Error("Projects kept coming back after removal");
    }
    return { removed };
  });

  await step("cad-added", async (page) => {
    if (url) {
      await linkField.fill(url);
      await page.getByRole("textbox", { name: "CAD name" }).fill("Import progress");
      await page.getByRole("button", { name: "Continue" }).click();
      return;
    }
    const path = NodePath.resolve(file ?? "");
    await page.getByText("File on this computer", { exact: true }).click();
    await page.getByLabel("Folder").fill(NodePath.dirname(path));
    await page.getByRole("button", { name: "Scan" }).click();
    await page.getByText(NodePath.basename(path), { exact: true }).click({ timeout: 30_000 });
    await page.getByRole("button", { name: "Continue" }).click();
  });

  // Each time the import shows a new step, or a new kind of running row, take a screenshot.
  const finished = page.getByRole("button", { name: /^Open / });
  const seen: Array<{ step: string; text: string }> = [];
  const deadline = Date.now() + 600_000;
  while (!(await finished.isVisible())) {
    if (Date.now() > deadline) throw new Error("The import did not finish in 10 minutes");
    const text = await mainText(page).catch(() => "");
    if (await page.getByRole("button", { name: "Try again" }).isVisible())
      throw new Error(`The import failed:\n${text}`);
    const progress = /Step (\d) of 6/.exec(text)?.[0];
    const key = progress ?? (/\d+s\b|\d+:\d\d/.test(text) ? "elapsed" : null);
    if (key && !seen.some((entry) => entry.step === key)) {
      seen.push({ step: key, text });
      // The checklist card animates its height when the row changes; let it settle first.
      await step(`importing-${key.replaceAll(" ", "-").toLowerCase()}`, async () => {
        await page.waitForTimeout(400);
        return { text };
      });
    }
    await page.waitForTimeout(150);
  }
  await step("imported", async () => {
    await page.waitForTimeout(800);
    return { text: await mainText(page) };
  });
  const done = await mainText(page);

  check("the import finished with Open <project>", /Your CAD is imported/.test(done), { done });
  if (url) {
    const steps = seen.filter((entry) => entry.step.startsWith("Step"));
    check("the Onshape import showed more than one sync step", steps.length >= 2, { seen });
    check(
      "each step shows the toast's step text",
      steps.every((entry) =>
        /Reading the model's parts|Onshape is exporting|Downloading|Building part geometry|Saving the model|Checking Onshape/.test(
          entry.text,
        ),
      ),
      { seen },
    );
    check(
      "the onboarding layout and Start chatting line stayed",
      steps.every((entry) => entry.text.includes("Start chatting now. The import keeps going.")),
      { seen },
    );
  } else {
    check("the local import showed no sync steps", !seen.some((e) => e.step.startsWith("Step")), {
      seen,
    });
  }
});
