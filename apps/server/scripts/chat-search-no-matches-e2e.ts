// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check that a shell search that finds nothing shows as a done tool call with
 * "No matches", while a search that errors still shows as failed.
 *
 * Seeds two chats and starts the dev server and web app on them:
 *   - "Claude search" runs a real Claude turn. Claude Code reaches Anthropic through the
 *     ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL in this shell, and is asked to run `rg` for text
 *     that is not in the workspace, then `grep` with a broken regex.
 *   - "Codex search" holds one tool activity, built by the server's real ingestion mapping from
 *     the runtime event CodexAdapter emits for a recorded rollout item (`rg` exit 1, no output,
 *     Codex status "failed"). CodexAdapter.test.ts asserts that same event from the same item.
 *
 *   node apps/server/scripts/chat-search-no-matches-e2e.ts --out .cadsense/e2e/search-no-matches-$(date +%s)
 *
 * `--model` picks the Claude model (default claude-sonnet-5-5). This run spends a few cents.
 *
 * Evidence under --out: NN-*.png after each step, rows.json (each tool row's label, summary and
 * status), dev.log, and summary.json.
 */
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeItemId,
  ThreadId,
  type OrchestrationCommand,
} from "@cadsense/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Page } from "playwright-core";

import { ServerConfig } from "../src/config.ts";
import { OrchestrationEngineLive } from "../src/orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../src/orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../src/orchestration/Layers/ProjectionSnapshotQuery.ts";
import { runtimeEventToActivities } from "../src/orchestration/Layers/ProviderRuntimeIngestion.ts";
import { OrchestrationEngineService } from "../src/orchestration/Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "../src/orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../src/orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../src/persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../src/persistence/Layers/OrchestrationEventStore.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import { isolatedCliEnv, parseE2eArgs, repo, runE2e } from "./e2e-harness.ts";

const { values, out } = parseE2eArgs("--out <dir> [--model <id>]", {
  model: { type: "string" },
});
const model = values.model ?? "claude-sonnet-5-5";
const home = NodePath.join(out, "home");
const workspace = NodePath.join(out, "bracket-rig");
const CLAUDE_THREAD = "Claude search";
const CODEX_THREAD = "Codex search";
const NO_MATCH_COMMAND = "rg -n zqx-not-in-this-project .";
const BAD_REGEX_COMMAND = 'grep -E "(" notes.txt';
const PROMPT = [
  "Use the Bash tool to run these two commands, one Bash call each, in order, exactly as written:",
  `1. ${NO_MATCH_COMMAND}`,
  `2. ${BAD_REGEX_COMMAND}`,
  "Run nothing else. Then reply with one short sentence.",
].join("\n");
const CODEX_COMMAND = `/bin/bash -lc 'rg -n "zone identifier|zoneId" .'`;

/** Writes one local CAD project and the two chats into the state database the dev server opens. */
const seedChats = async () => {
  NodeFS.mkdirSync(workspace, { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
    NodePath.join(workspace, "case.step"),
  );
  NodeFS.writeFileSync(NodePath.join(workspace, "notes.txt"), "bracket wall 3 mm\n");
  const layer = OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(makeSqlitePersistenceLive(NodePath.join(home, "userdata", "state.sqlite"))),
    Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "search-no-matches-seed-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const dispatch = (command: OrchestrationCommand) =>
    runtime.runPromise(engine.dispatch(command)).catch((error: unknown) => {
      throw new Error(`seeding ${command.type} failed`, { cause: error });
    });
  const projectId = ProjectId.make("search-project");
  const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model };
  const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };
  await dispatch({
    type: "project.local-cad.create",
    commandId: CommandId.make("seed-1"),
    projectId,
    title: "Search project",
    workspaceRoot: workspace,
    defaultModelSelection: claude,
    localCadSource: { filePath: "case.step" },
    createdAt: "2026-12-01T12:00:01.000Z",
  });
  const threads = [
    ["claude-search", CLAUDE_THREAD, claude],
    ["codex-search", CODEX_THREAD, codex],
  ] as const;
  for (const [index, [threadId, title, modelSelection]] of threads.entries()) {
    await dispatch({
      type: "thread.create",
      commandId: CommandId.make(`seed-thread-${index}`),
      threadId: ThreadId.make(threadId),
      projectId,
      title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: `2026-12-01T12:00:0${2 + index}.000Z`,
    });
  }
  // The event CodexAdapter emits for the recorded item, as asserted in CodexAdapter.test.ts.
  const recordedItem = {
    type: "commandExecution",
    id: "exec-rg-none",
    command: CODEX_COMMAND,
    commandActions: [],
    cwd: workspace,
    aggregatedOutput: "",
    exitCode: 1,
    status: "failed",
  };
  const [activity] = runtimeEventToActivities({
    type: "item.completed",
    eventId: EventId.make("codex-rg-completed"),
    provider: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make("codex-search"),
    createdAt: "2026-12-01T12:00:05.000Z",
    itemId: RuntimeItemId.make("exec-rg-none"),
    payload: {
      itemType: "command_execution",
      status: "completed",
      title: "Ran command",
      detail: "No matches",
      data: { threadId: "codex-search", turnId: "turn-1", item: recordedItem },
    },
  });
  if (!activity) throw new Error("ingestion produced no activity for the Codex event");
  await dispatch({
    type: "thread.activity.append",
    commandId: CommandId.make("seed-codex-activity"),
    threadId: ThreadId.make("codex-search"),
    activity,
    createdAt: activity.createdAt,
  });
  await runtime.dispose();
};

/** The server's environment: isolated CLI homes, with this shell's Anthropic endpoint kept. */
const serverEnv = (): NodeJS.ProcessEnv => {
  const env = isolatedCliEnv(out);
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
};

interface ToolRowView {
  readonly text: string;
  readonly status: string | null;
}

/** Every rendered tool-call row: its text and its status glyph's label. */
const readToolRows = (page: Page) =>
  page.evaluate(`(() =>
    [...document.querySelectorAll('[aria-label="Done"], [aria-label="Failed"], [aria-label="Running"]')]
      .map((glyph) => {
        const row = glyph.parentElement;
        return {
          text: (row?.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 160),
          status: glyph.getAttribute("aria-label"),
        };
      }))()`) as Promise<ToolRowView[]>;

/** Dismisses toasts, opens the turn's "Worked for" fold, and expands its tool card. */
const revealToolRows = async (page: Page) => {
  // Codex is not signed in here, so its chat raises a sign-in toast a moment after opening.
  const dismiss = page.getByRole("button", { name: "Dismiss notification" });
  await dismiss
    .first()
    .waitFor({ timeout: 5_000 })
    .catch(() => {});
  while ((await dismiss.count()) > 0) await dismiss.first().click({ timeout: 2_000 });
  const fold = page.getByRole("button", { name: /^Worked for/u }).first();
  if ((await fold.count()) > 0 && (await fold.getAttribute("aria-expanded")) !== "true")
    await fold.click();
  const header = page.getByRole("button", { name: /^Used \d+ tools?/u }).first();
  await header.waitFor({ timeout: 30_000 });
  // A DOM click, so a toast that lands late cannot intercept it.
  if ((await header.getAttribute("aria-expanded")) === "false") await header.dispatchEvent("click");
  await page.locator('[aria-label="Done"]').first().waitFor({ state: "visible", timeout: 30_000 });
  // Let the card finish opening, then clear any toast that arrived meanwhile, for the screenshot.
  await page.waitForTimeout(1_000);
  while ((await dismiss.count()) > 0) await dismiss.first().click({ timeout: 2_000 });
  await page.waitForTimeout(500);
};

await runE2e(out, async (run) => {
  if (NodeChildProcess.spawnSync("claude", ["--version"]).status !== 0)
    throw new Error("`claude` is not on PATH. This run needs Claude Code to carry the turn.");
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN)
    throw new Error(
      "Set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN. The Claude chat needs a real endpoint.",
    );
  await seedChats();
  const app = await run.startDevApp({ home, env: serverEnv() });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
  run.defer(() => context.close());
  const page = await context.newPage();
  const step = run.screenshotSteps(page);
  const composer = page
    .locator('[data-chat-composer-form="true"] [contenteditable="true"]')
    .first();
  const userMessages = page.locator('[data-message-role="user"]');
  const stopButton = page.getByRole("button", { name: "Stop generation" });

  /** Sends `prompt` as the chat's next user message, retrying while the project import blocks it. */
  const send = async (prompt: string) => {
    const before = await userMessages.count();
    const deadline = Date.now() + 5 * 60_000;
    while ((await userMessages.count()) === before) {
      if (Date.now() > deadline) throw new Error("the prompt was never sent");
      if (!(await composer.innerText()).trim()) {
        await composer.click();
        await page.keyboard.insertText(prompt);
      }
      await page.getByRole("button", { name: "Send message" }).click();
      await page.waitForTimeout(1_000);
    }
  };

  const openChat = async (title: string) => {
    await page.getByText(title, { exact: true }).first().click({ timeout: 30_000 });
    await composer.waitFor({ timeout: 30_000 });
  };

  await step("opened-claude-chat", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2_000 })
      .catch(() => {});
    await openChat(CLAUDE_THREAD);
  });

  await step("claude-turn-finished", async (page) => {
    await send(PROMPT);
    await stopButton.waitFor({ timeout: 120_000 });
    await stopButton.waitFor({ state: "detached", timeout: 5 * 60_000 });
    await revealToolRows(page);
    await page.getByText("No matches").first().waitFor({ timeout: 30_000 });
  });
  const claudeRows = await readToolRows(page);

  await step("codex-chat", async (page) => {
    await openChat(CODEX_THREAD);
    await revealToolRows(page);
    await page.getByText("No matches").first().waitFor({ timeout: 30_000 });
  });
  const codexRows = await readToolRows(page);

  NodeFS.writeFileSync(
    NodePath.join(out, "rows.json"),
    `${JSON.stringify({ claude: claudeRows, codex: codexRows }, null, 2)}\n`,
  );
  const rowFor = (rows: ToolRowView[], text: string) => rows.find((row) => row.text.includes(text));
  const claudeSearch = rowFor(claudeRows, "zqx-not-in-this-project");
  const claudeBadRegex = rowFor(claudeRows, "notes.txt");
  const codexSearch = rowFor(codexRows, "zone identifier");

  run.check(
    "Claude's search with no matches shows as done with No matches",
    claudeSearch?.status === "Done" && claudeSearch.text.includes("No matches"),
    { claudeSearch },
  );
  run.check(
    "Claude's search with a broken regex still shows as failed",
    claudeBadRegex?.status === "Failed",
    { claudeBadRegex },
  );
  run.check(
    "the recorded Codex search with no matches shows as done with No matches",
    codexSearch?.status === "Done" && codexSearch.text.includes("No matches"),
    { codexSearch },
  );
});
