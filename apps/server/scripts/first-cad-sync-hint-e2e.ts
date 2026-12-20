// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check of the first-sync hint on the CAD panel's Sync button. Onboarding arms it for the
 * Onshape project it imports, the button then keeps its accent "Sync" label on that project after
 * the import, and one press by hand ends it for good. A project removed with "Use a different link"
 * hands the hint to the project that replaces it. Another project never gets it.
 *
 *   node apps/server/scripts/first-cad-sync-hint-e2e.ts --out .cadsense/e2e/sync-hint-$(date +%s)
 *
 * It spends no Onshape requests. An Onshape import needs a real document, so the run makes real
 * snapshots by importing the local STEP fixture as two projects, then rewrites those projects into
 * Onshape projects with a connection that has no key, between server runs:
 *
 *   1. import     two local projects from dm1-id-214.stp, then a copy of the stopped data directory
 *   2. onboarding the drivetrain as an Onshape project whose first import has not finished and the
 *                 intake removed, so the home route shows onboarding for it. Then "Use a different
 *                 link" removes the drivetrain the way a student would.
 *   3. replaced   the intake as that kind of Onshape project instead, as if the student had added a
 *                 new link, so onboarding shows it
 *   4. imported   the copy from 1 again, both projects as imported Onshape projects. The intake is
 *                 the one onboarding imported, and the drivetrain stands in for a project added later
 *
 * The browser keeps its storage across the restarts, and every run of the dev app gets the same
 * port, so the client setting onboarding saved in 3 is still there in 4. Pressing Sync in 3 asks the
 * server for a sync it cannot run (the connection has no key), which is fine: the press is what
 * counts.
 *
 * Evidence under --out: NN-*.png after each step, dev.log, and summary.json.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type { Page } from "playwright-core";
import { parseE2eArgs, repo, runE2e, waitFor } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const home = NodePath.join(out, "home");
const imported = NodePath.join(out, "home-imported");
const folder = NodePath.join(out, "robot");
const files = ["drivetrain.step", "intake.step"] as const;
NodeFS.mkdirSync(folder, { recursive: true });
for (const file of files)
  NodeFS.copyFileSync(
    NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
    NodePath.join(folder, file),
  );

interface ProjectRow {
  readonly project_id: string;
  readonly title: string;
  readonly cad_json: string;
  readonly local_cad_source_json: string | null;
}
interface Cad {
  readonly catalog: {
    readonly roots: ReadonlyArray<{ readonly elementId: string; readonly kind: string }>;
  } | null;
  readonly roots: ReadonlyArray<{ readonly elementId: string; readonly current: unknown }>;
  readonly lastOutcome: { readonly status: string; readonly reason: string | null } | null;
}

const withDatabase = <T>(dir: string, use: (db: NodeSqlite.DatabaseSync) => T): T => {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, "userdata", "state.sqlite"));
  try {
    return use(db);
  } finally {
    db.close();
  }
};
const projectRows = (dir: string) =>
  withDatabase(dir, (db) =>
    db
      .prepare(
        "SELECT project_id, title, cad_json, local_cad_source_json FROM projection_projects WHERE deleted_at IS NULL ORDER BY created_at",
      )
      .all(),
  ) as unknown as ProjectRow[];

/** Rewrites a local CAD project as an Onshape project named `name`, with `cad` as its CAD state. */
const makeOnshape = (
  db: NodeSqlite.DatabaseSync,
  row: ProjectRow,
  index: number,
  name: string,
  cad: (imported: Cad) => object,
  updatedAt: string,
) => {
  const state = JSON.parse(row.cad_json) as Cad;
  const elementId = state.roots[0]?.elementId;
  if (!elementId) throw new Error(`${row.title} has no imported root`);
  const kind = state.catalog?.roots.find((root) => root.elementId === elementId)?.kind;
  const catalog = {
    ...state.catalog,
    roots: [{ elementId, name, kind }],
    sourceElement: { elementId, status: "available" },
  };
  // A connection with no saved key: the app reads the cached snapshot and can never reach Onshape.
  const source = {
    connectionId: `30000000-0000-4000-8000-00000000000${index}`,
    host: "https://cad.onshape.com",
    documentId: String(index).repeat(24),
    workspaceType: "w",
    workspaceId: "c".repeat(24),
    elementId,
    configuration: "default",
    managedWorkspaceReady: true,
  };
  db.prepare(
    "UPDATE projection_projects SET title = ?, onshape_source_json = ?, local_cad_source_json = NULL, cad_json = ?, updated_at = ? WHERE project_id = ?",
  ).run(
    name,
    JSON.stringify(source),
    JSON.stringify({ ...cad({ ...state, catalog } as Cad) }),
    updatedAt,
    row.project_id,
  );
};

await runE2e(out, async (run) => {
  const { check } = run;
  const browser = await run.launchChromium();
  // The imports get their own browser context, so onboarding later starts on clean storage.
  const importPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const importStep = run.screenshotSteps(importPage);
  const screenshotStep = run.screenshotSteps(page);
  /** A screenshot step that also hands back what its action observed. */
  const step = async <T>(name: string, action: (page: Page) => Promise<T>): Promise<T> => {
    let observed: T | undefined;
    await screenshotStep(name, async (page) => (observed = await action(page)));
    return observed as T;
  };
  const panel = page.getByRole("region", { name: "CAD panel" });
  /**
   * The Sync button in the right panel header: its visible label, accent, and tooltip. Its name is
   * "Sync" with or without the label, so the label is read from its text.
   */
  const readSync = async (page: Page, { keepTooltip = false } = {}) => {
    const button = page.getByRole("button", { name: "Sync", exact: true }).first();
    await button.waitFor({ timeout: 120_000 });
    const label = (await button.innerText()).trim();
    const accent = ((await button.getAttribute("class")) ?? "").includes("--accent-text");
    await button.hover();
    const tooltip = page.locator('[data-slot="tooltip-popup"]');
    const tip = await tooltip
      .first()
      .innerText({ timeout: 5_000 })
      .catch(() => "");
    if (keepTooltip) return { label, accent, tip };
    await page.mouse.move(5, 5);
    await tooltip
      .first()
      .waitFor({ state: "hidden", timeout: 5_000 })
      .catch(() => {});
    return { label, accent, tip };
  };
  const storedHint = (page: Page) =>
    page.evaluate(() => {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index) ?? "";
        const value = localStorage.getItem(key) ?? "";
        if (value.includes('"cadSyncHint"'))
          return (JSON.parse(value) as { cadSyncHint?: unknown }).cadSyncHint ?? null;
      }
      return null;
    });
  // The right panel opens on the CAD view. A draft can start with it closed while it loads.
  const openPanel = async (page: Page) => {
    for (let attempt = 0; !(await panel.isVisible()); attempt++) {
      if (attempt === 30) throw new Error("The right panel never showed the CAD panel");
      const toggle = page.getByRole("button", { name: /^Toggle right panel/ });
      if ((await toggle.getAttribute("aria-pressed")) !== "true")
        await toggle.click().catch(() => {});
      await panel.waitFor({ timeout: 1_000 }).catch(() => {});
    }
  };

  // 1. Two real local imports, for snapshots the later runs can show.
  const first = await run.startDevApp({ home });
  // Later runs must get the same origin, or the browser's saved client settings would not apply.
  const offset = String(Number(new URL(first.url).port) - 5733);
  const env = { ...process.env, CADSENSE_PORT_OFFSET: offset };
  for (const file of files) {
    await importStep(`import-${file.replace(".step", "")}`, async (page) => {
      // The dev server can restart while it settles, so reload until the sidebar is back.
      const addProject = page.getByRole("button", { name: "Add project" }).first();
      await waitFor("the sidebar", async () => {
        await page.goto(first.url, { waitUntil: "networkidle" });
        return await addProject.waitFor({ timeout: 10_000 }).then(
          () => true,
          () => undefined,
        );
      });
      await addProject.click();
      await page.getByRole("button", { name: "CAD file" }).click();
      await page.getByLabel("Folder").fill(folder);
      await page.getByRole("button", { name: "Scan" }).click();
      const dialog = page.getByRole("dialog", {
        name: /^(Add project|New (CAD|Onshape) project)$/,
      });
      await dialog.getByText(file, { exact: true }).click({ timeout: 60_000 });
      await page.getByRole("button", { name: "Create project" }).click();
      await dialog.waitFor({ state: "detached" });
      return waitFor(
        `the import of ${file}`,
        () => {
          const row = projectRows(home).find((entry) =>
            entry.local_cad_source_json?.includes(file),
          );
          const cad = row ? (JSON.parse(row.cad_json) as Cad) : null;
          if (cad?.lastOutcome?.status === "failed")
            throw new Error(`Import failed: ${cad.lastOutcome.reason}`);
          return cad?.roots.some((root) => root.current) ? { project: row?.title } : undefined;
        },
        10 * 60_000,
      );
    });
  }
  await importPage.close();
  await first.stop();
  NodeFS.cpSync(home, imported, { recursive: true });
  const rows = projectRows(home);
  const [drivetrain, intake] = files.map((file) =>
    rows.find((row) => row.local_cad_source_json?.includes(file)),
  );
  if (!drivetrain || !intake) throw new Error("The imports did not make two projects");

  /** CAD state for an Onshape project whose first import stopped, so onboarding shows it. */
  const unfinished = (cad: Cad) => ({
    ...cad,
    roots: [],
    operation: null,
    lastOutcome: {
      operationId: "40000000-0000-4000-8000-000000000001",
      kind: "sync",
      status: "interrupted",
      completedAt: "2026-12-20T00:00:00.000Z",
      reason: null,
    },
  });

  // 2. Onboarding: the drivetrain as an Onshape project still in its first import, nothing else.
  withDatabase(home, (db) => {
    makeOnshape(db, drivetrain, 1, "Drivetrain", unfinished, "2026-12-20T00:00:00.000Z");
    db.prepare("UPDATE projection_projects SET deleted_at = ? WHERE project_id = ?").run(
      "2026-12-20T00:00:00.000Z",
      intake.project_id,
    );
    db.exec("DELETE FROM projection_threads");
  });
  const onboarding = await run.startDevApp({ home, env, logPath: NodePath.join(out, "dev-2.log") });
  check("the restarted app keeps the same origin", onboarding.url === first.url, {
    first: first.url,
    second: onboarding.url,
  });
  await step("onboarding-armed", async (page) => {
    await page.goto(onboarding.url, { waitUntil: "networkidle" });
    await page.getByText("Set up Cadsense").waitFor({ timeout: 120_000 });
    return { hint: await waitFor("onboarding to arm the hint", () => storedHint(page)) };
  });
  check(
    "onboarding arms the hint for its Onshape project",
    JSON.stringify(await storedHint(page)) === JSON.stringify({ projectId: drivetrain.project_id }),
    { hint: await storedHint(page), projectId: drivetrain.project_id },
  );
  const linkField = page.getByRole("textbox", { name: "Onshape link" });
  await step("different-link", async (page) => {
    await page.getByRole("button", { name: "Use a different link" }).click();
    await linkField.waitFor({ timeout: 60_000 });
    return { removed: projectRows(home).every((row) => row.project_id !== drivetrain.project_id) };
  });
  check(
    "Use a different link removed the drivetrain",
    projectRows(home).every((row) => row.project_id !== drivetrain.project_id),
  );
  await onboarding.stop();

  // 3. The intake replaces it, still in its first import.
  withDatabase(home, (db) => {
    db.prepare("UPDATE projection_projects SET deleted_at = NULL WHERE project_id = ?").run(
      intake.project_id,
    );
    makeOnshape(db, intake, 2, "Intake", unfinished, "2026-12-20T00:00:00.000Z");
  });
  const replaced = await run.startDevApp({ home, env, logPath: NodePath.join(out, "dev-3.log") });
  check("the replaced run keeps the same origin", replaced.url === first.url, {
    url: replaced.url,
  });
  const rearmed = await step("replacement-armed", async (page) => {
    await page.goto(replaced.url, { waitUntil: "networkidle" });
    await page.getByText("Set up Cadsense").waitFor({ timeout: 120_000 });
    return {
      hint: await waitFor("onboarding to move the hint", async () => {
        const hint = await storedHint(page);
        return JSON.stringify(hint) === JSON.stringify({ projectId: intake.project_id })
          ? hint
          : undefined;
      }).catch(() => storedHint(page)),
    };
  });
  check(
    "the project that replaced a removed one takes the hint",
    JSON.stringify(rearmed.hint) === JSON.stringify({ projectId: intake.project_id }),
    { ...rearmed, projectId: intake.project_id },
  );
  await replaced.stop();

  // 4. Both projects imported, from the copy made after step 1.
  NodeFS.rmSync(home, { recursive: true, force: true });
  NodeFS.cpSync(imported, home, { recursive: true });
  withDatabase(home, (db) => {
    makeOnshape(db, drivetrain, 1, "Drivetrain", (cad) => cad, "2026-12-20T00:00:00.000Z");
    // The newest project is the one the home route opens.
    makeOnshape(db, intake, 2, "Intake", (cad) => cad, "2026-12-20T00:01:00.000Z");
    db.exec("DELETE FROM projection_threads");
  });
  const app = await run.startDevApp({ home, env, logPath: NodePath.join(out, "dev-4.log") });
  check("the imported run keeps the same origin", app.url === first.url, { url: app.url });

  const openProject = async (page: Page, name: string) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    // Onboarding saw no finished import before this run, so its last step offers to open the
    // project, as it does for a student whose first import just finished.
    const open = page.getByRole("button", { name: "Open Intake" });
    const landing = await waitFor("onboarding or a draft", async () =>
      (await open.isVisible())
        ? "onboarding"
        : page.url().includes("/draft/")
          ? "draft"
          : undefined,
    );
    if (landing === "onboarding") await open.click();
    if (name !== "Intake") {
      await page.waitForURL((next) => next.pathname.includes("/draft/"), { timeout: 60_000 });
      const before = page.url();
      await page.locator('[data-sidebar="menu-button"]').filter({ hasText: name }).first().hover();
      await page.getByRole("button", { name: `Create new thread in ${name}` }).click();
      await page.waitForURL((next) => next.href !== before, { timeout: 60_000 });
    }
    await page.waitForURL((next) => next.pathname.includes("/draft/"), { timeout: 60_000 });
    await openPanel(page);
    await page.getByRole("heading", { name, exact: true }).first().waitFor({ timeout: 120_000 });
    await panel.locator("canvas").first().waitFor({ timeout: 120_000 });
    await page.waitForTimeout(3000);
  };

  const hinted = await step("first-project-hinted", async (page) => {
    await openProject(page, "Intake");
    return readSync(page, { keepTooltip: true });
  });
  check(
    "after its first import, the onboarding project's Sync button shows the accent Sync label",
    hinted.label === "Sync" && hinted.accent,
    hinted,
  );
  check(
    "its tooltip says why",
    hinted.tip === "After you change this design in Onshape, press Sync to review the new version.",
    hinted,
  );

  const second = await step("second-project-plain", async (page) => {
    await openProject(page, "Drivetrain");
    return readSync(page, { keepTooltip: true });
  });
  check(
    "a second project's Sync button is the plain icon",
    second.label === "" &&
      !second.accent &&
      second.tip === "Download Drivetrain from Onshape again",
    second,
  );

  const pressed = await step("pressed-sync", async (page) => {
    await openProject(page, "Intake");
    await page.getByRole("button", { name: "Sync", exact: true }).first().click();
    // The sync cannot run without a key. Wait for the button to settle after the refusal.
    await page.waitForTimeout(5000);
    return { ...(await readSync(page)), hint: await storedHint(page) };
  });
  check("one press by hand saves the hint as done", pressed.hint === "done", pressed);
  check(
    "after the press, the Sync button is the plain icon",
    pressed.label === "" && !pressed.accent,
    pressed,
  );

  const reloaded = await step("reloaded", async (page) => {
    await openProject(page, "Intake");
    return { ...(await readSync(page)), hint: await storedHint(page) };
  });
  check(
    "after a reload, the hint stays gone",
    reloaded.label === "" && !reloaded.accent && reloaded.hint === "done",
    reloaded,
  );
});
