// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check that a left click on a file or folder chip in a chat reply reveals that path in
 * the OS file manager, instead of opening the file preview panel. Seeds one chat whose reply links
 * a folder and a file in the workspace, starts the dev server and web app on it, and clicks each
 * chip in headless Chromium.
 *
 * The server runs with a fake `xdg-open` first on PATH and the WSL variables removed, so the
 * launch goes to the fake, which writes its arguments to <out>/launches.log. Nothing opens on the
 * desktop.
 *
 *   node apps/server/scripts/file-chip-reveal-e2e.ts --out .cadsense/e2e/file-chip-reveal-$(date +%s)
 *
 * Evidence under --out: NN-*.png after each click, launches.log, dev.log, and summary.json.
 */
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
} from "@cadsense/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ServerConfig } from "../src/config.ts";
import { OrchestrationEngineLive } from "../src/orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../src/orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../src/orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../src/orchestration/Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "../src/orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../src/orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../src/persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../src/persistence/Layers/OrchestrationEventStore.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import { parseE2eArgs, poll, repo, runE2e } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const home = NodePath.join(out, "home");
const workspace = NodePath.join(out, "case-rig");
const folderPath = NodePath.join(workspace, "walkthrough");
const filePath = NodePath.join(workspace, "case.step");
const launchLog = NodePath.join(out, "launches.log");
const THREAD_TITLE = "Chip fixture";

/** Writes one local CAD project and one finished chat into the state database the dev server opens. */
const seedChat = async () => {
  NodeFS.mkdirSync(folderPath, { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
    filePath,
  );
  const layer = OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(makeSqlitePersistenceLive(NodePath.join(home, "userdata", "state.sqlite"))),
    Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "file-chip-seed-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  let clock = Date.parse("2026-12-01T12:00:00.000Z");
  const at = () => new Date((clock += 1000)).toISOString();
  let commands = 0;
  const dispatch = (command: OrchestrationCommand) => runtime.runPromise(engine.dispatch(command));
  const commandId = () => CommandId.make(`seed-${++commands}`);
  const projectId = ProjectId.make("chip-project");
  const threadId = ThreadId.make("chip-thread");
  const turnId = TurnId.make("chip-turn");
  const userMessageId = MessageId.make("chip-user");
  const assistantMessageId = MessageId.make("chip-assistant");
  const modelSelection = { instanceId: ProviderInstanceId.make("claude"), model: "claude-haiku" };

  await dispatch({
    type: "project.local-cad.create",
    commandId: commandId(),
    projectId,
    title: "Chip project",
    workspaceRoot: workspace,
    defaultModelSelection: modelSelection,
    localCadSource: { filePath: "case.step" },
    createdAt: at(),
  });
  await dispatch({
    type: "thread.create",
    commandId: commandId(),
    threadId,
    projectId,
    title: THREAD_TITLE,
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    createdAt: at(),
  });
  await dispatch({
    type: "thread.turn.start",
    commandId: commandId(),
    threadId,
    message: {
      messageId: userMessageId,
      role: "user",
      text: "Screenshot the case.",
      attachments: [],
    },
    runtimeMode: "approval-required",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    createdAt: at(),
  });
  await dispatch({
    type: "thread.turn.start.settle",
    commandId: commandId(),
    threadId,
    messageId: userMessageId,
    turnId,
  });
  await dispatch({
    type: "thread.message.assistant.delta",
    commandId: commandId(),
    threadId,
    messageId: assistantMessageId,
    delta: `The screenshots are in this folder: [walkthrough](${folderPath})\n\nThe model is [case.step](${filePath}).`,
    turnId,
    createdAt: at(),
  });
  await dispatch({
    type: "thread.message.assistant.complete",
    commandId: commandId(),
    threadId,
    messageId: assistantMessageId,
    turnId,
    createdAt: at(),
  });
  await dispatch({
    type: "thread.turn.lifecycle.settle",
    commandId: commandId(),
    threadId,
    turnId,
  });
  await runtime.dispose();
};

/** A fake `xdg-open` that appends its arguments to launches.log, and the PATH that finds it first. */
const fakeFileManagerEnv = (): NodeJS.ProcessEnv => {
  const bin = NodePath.join(out, "fake-bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  const script = NodePath.join(bin, "xdg-open");
  NodeFS.writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${launchLog}'\n`);
  NodeFS.chmodSync(script, 0o755);
  const { WSL_DISTRO_NAME: _distro, WSL_INTEROP: _interop, ...env } = process.env;
  return { ...env, PATH: `${bin}${NodePath.delimiter}${process.env.PATH ?? ""}` };
};

const launches = () =>
  NodeFS.existsSync(launchLog)
    ? NodeFS.readFileSync(launchLog, "utf8").split("\n").filter(Boolean)
    : [];

await runE2e(out, async (run) => {
  await seedChat();
  const app = await run.startDevApp({ home, env: fakeFileManagerEnv() });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  run.defer(() => context.close());
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const step = run.screenshotSteps(page);

  await step("opened-chat", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2_000 })
      .catch(() => {});
    await page.getByText(THREAD_TITLE, { exact: true }).first().click({ timeout: 30_000 });
    await page.locator('[data-message-id="chip-assistant"]').waitFor({ timeout: 30_000 });
  });

  const chip = (label: string) =>
    page.locator('[data-message-id="chip-assistant"] a.chat-markdown-file-link', {
      hasText: label,
    });

  for (const [label, path] of [
    ["walkthrough", folderPath],
    ["case.step", filePath],
  ] as const) {
    const before = launches().length;
    let launched: string | undefined;
    await step(`clicked-${label}`, async (page) => {
      await chip(label).click({ timeout: 10_000 });
      launched = await poll(() => launches()[before], 10_000, 200);
      // Let a wrongly opened file preview panel render before the screenshot.
      await page.waitForTimeout(500);
      return launched;
    });
    run.check(`clicking the ${label} chip launches the file manager on it`, launched === path, {
      launched,
      expected: path,
    });
  }

  const panelOpened = await page
    .getByText("case.step", { exact: true })
    .count()
    .then((count) => count > 1);
  run.check("clicking a chip leaves the file preview panel closed", !panelOpened);
  run.check("the page threw no errors", pageErrors.length === 0, { pageErrors });
});
