// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check that a turn the user stops keeps a "You stopped this response" note in the
 * thread, at the point where its output ended, after later turns run and after a reload.
 *
 * Seeds one empty chat, starts the dev server and web app on it, and drives headless Chromium
 * through three turns. Claude Code talks to a gateway this script runs (ANTHROPIC_BASE_URL in a
 * brand-new Claude config directory):
 *   1. PARTIAL streams a line of text and then holds the stream open. The script presses Stop.
 *   2. SILENT opens the reply and sends nothing. The script presses Stop while it shows Thinking.
 *   3. FINISH answers in full.
 *
 *   node apps/server/scripts/chat-stopped-turn-e2e.ts --out .cadsense/e2e/stopped-turn-$(date +%s)
 *
 * `claude` must be on PATH. It is never signed in and never reaches Anthropic: every CLAUDE_*,
 * ANTHROPIC_*, CODEX_* and OPENAI_* variable is removed, and the only endpoint it is given is the
 * gateway. No tokens are spent.
 *
 * Checks, all made after the third turn finished and the page reloaded:
 *   - the thread shows two stop notes
 *   - the first note comes right after the partial text of turn 1, before the next user message
 *   - the second note comes right after the user message of turn 2, which produced no output
 *   - the third turn's reply has no note
 *   - no fold row still says "You stopped" (the note replaces that label)
 *
 * Evidence under --out: NN-*.png after each step, timeline.json (the reloaded row order),
 * gateway-requests.log, dev.log, and summary.json.
 */
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationCommand,
} from "@cadsense/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import type { Page } from "playwright-core";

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
import { isolatedCliEnv, parseE2eArgs, repo, runE2e } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const home = NodePath.join(out, "home");
const workspace = NodePath.join(out, "bracket-rig");
const requestLog = NodePath.join(out, "gateway-requests.log");
const THREAD_TITLE = "Stopped turn fixture";
/** The three prompts. The gateway picks each turn's behaviour from the prompt it ends with. */
const PROMPTS = {
  partial: "STOP-FIXTURE-PARTIAL: start answering.",
  silent: "STOP-FIXTURE-SILENT: think about it.",
  finish: "STOP-FIXTURE-FINISH: answer now.",
} as const;
type TurnName = keyof typeof PROMPTS;
const PARTIAL_TEXT = "Partial answer before the stop.";
const FINISH_TEXT = "Finished answer after two stops.";
const STOP_NOTE = "You stopped this response";

/** Writes one local CAD project and one empty chat into the state database the dev server opens. */
const seedChat = async () => {
  NodeFS.mkdirSync(workspace, { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
    NodePath.join(workspace, "case.step"),
  );
  const layer = OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(makeSqlitePersistenceLive(NodePath.join(home, "userdata", "state.sqlite"))),
    Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "chat-stopped-seed-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const dispatch = (command: OrchestrationCommand) => runtime.runPromise(engine.dispatch(command));
  const projectId = ProjectId.make("stopped-project");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-haiku-4-5",
  };
  await dispatch({
    type: "project.local-cad.create",
    commandId: CommandId.make("seed-1"),
    projectId,
    title: "Stopped project",
    workspaceRoot: workspace,
    defaultModelSelection: modelSelection,
    localCadSource: { filePath: "case.step" },
    createdAt: "2026-12-01T12:00:01.000Z",
  });
  await dispatch({
    type: "thread.create",
    commandId: CommandId.make("seed-2"),
    threadId: ThreadId.make("stopped-thread"),
    projectId,
    title: THREAD_TITLE,
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    createdAt: "2026-12-01T12:00:02.000Z",
  });
  await runtime.dispose();
};

interface MessagesRequest {
  readonly model?: string;
  readonly stream?: boolean;
  readonly tools?: ReadonlyArray<{ readonly name?: string }>;
  readonly messages?: ReadonlyArray<{
    readonly content: string | ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  }>;
}

const lastTexts = (body: MessagesRequest) => {
  const content = body.messages?.at(-1)?.content ?? [];
  return typeof content === "string" ? [{ text: content }] : content;
};

/** The turn a request belongs to: its last message has that turn's prompt as a whole text block. */
const turnOf = (body: MessagesRequest): TurnName | null => {
  const texts = new Set(lastTexts(body).map((block) => block.text?.trim()));
  const match = (Object.keys(PROMPTS) as TurnName[]).find((name) => texts.has(PROMPTS[name]));
  return match ?? null;
};

/** True for the server's request for a chat title, answered through the StructuredOutput tool. */
const asksForTitle = (body: MessagesRequest) =>
  body.tools?.some((tool) => tool.name === "StructuredOutput") === true &&
  lastTexts(body).every((block) => !("type" in block) || block.type !== "tool_result");

/**
 * A stand-in for Anthropic's Messages API. PARTIAL streams one text delta and holds the stream
 * open. SILENT sends message_start and holds. FINISH, a title request, and anything else get a
 * complete answer.
 */
const startGateway = async () => {
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      let body: MessagesRequest = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as MessagesRequest;
      } catch {}
      const isMessages =
        request.method === "POST" &&
        (request.url ?? "").startsWith("/v1/messages") &&
        !(request.url ?? "").includes("count_tokens");
      const turn = isMessages && body.stream === true ? turnOf(body) : null;
      const title = isMessages && asksForTitle(body);
      NodeFS.appendFileSync(
        requestLog,
        `${request.method} ${request.url} model=${body.model ?? "-"} stream=${body.stream ?? "-"} ${!isMessages ? "404" : title ? "title" : (turn ?? "other")}\n`,
      );
      if (!isMessages) {
        response.writeHead(404, { "content-type": "application/json" }).end("{}");
        return;
      }
      const message = {
        id: `msg_fixture_${Date.now()}`,
        type: "message",
        role: "assistant",
        model: body.model ?? "fixture",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      if (body.stream !== true) {
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            ...message,
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (event: string, data: Record<string, unknown>) =>
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send("message_start", { type: "message_start", message });
      if (turn === "silent") return;
      const block = title
        ? {
            start: { type: "tool_use", id: "toolu_title", name: "StructuredOutput", input: {} },
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify({ title: THREAD_TITLE }),
            },
            stop: "tool_use",
          }
        : {
            start: { type: "text", text: "" },
            delta: {
              type: "text_delta",
              text: turn === "partial" ? PARTIAL_TEXT : turn === "finish" ? FINISH_TEXT : "ok",
            },
            stop: "end_turn",
          };
      send("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: block.start,
      });
      send("content_block_delta", { type: "content_block_delta", index: 0, delta: block.delta });
      if (turn === "partial") return;
      send("content_block_stop", { type: "content_block_stop", index: 0 });
      send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: block.stop, stop_sequence: null },
        usage: { output_tokens: 1 },
      });
      send("message_stop", { type: "message_stop" });
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The gateway did not bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

/** The server's environment: no real CLI accounts, and Claude Code pointed at the gateway. */
const serverEnv = (gatewayUrl: string): NodeJS.ProcessEnv => {
  const env = isolatedCliEnv(out);
  NodeFS.writeFileSync(
    NodePath.join(out, "claude-config", "settings.json"),
    `${JSON.stringify(
      { env: { ANTHROPIC_BASE_URL: gatewayUrl, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } },
      null,
      2,
    )}\n`,
  );
  return { ...env, ANTHROPIC_AUTH_TOKEN: "chat-stopped-fixture" };
};

interface TimelineRow {
  readonly kind: string;
  readonly role: string | null;
  readonly text: string;
}

/** Every rendered timeline row, top to bottom, with its kind, message role, and text. */
const readTimeline = (page: Page) =>
  page.evaluate(`(() =>
    [...document.querySelectorAll("[data-timeline-row-kind]")]
      .map((row) => ({
        top: row.getBoundingClientRect().top,
        kind: row.getAttribute("data-timeline-row-kind"),
        role: row.getAttribute("data-message-role"),
        text: (row.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 120),
      }))
      .sort((a, b) => a.top - b.top)
      .map(({ kind, role, text }) => ({ kind, role, text })))()`) as Promise<TimelineRow[]>;

await runE2e(out, async (run) => {
  if (NodeChildProcess.spawnSync("claude", ["--version"]).status !== 0)
    throw new Error("`claude` is not on PATH. This run needs Claude Code to carry the turns.");
  await seedChat();
  const gateway = await startGateway();
  run.defer(gateway.close);
  const app = await run.startDevApp({ home, env: serverEnv(gateway.url) });
  const browser = await run.launchChromium();
  // Tall enough that the whole short thread renders without virtualization cutting rows.
  const context = await browser.newContext({ viewport: { width: 1280, height: 1600 } });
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
      if (Date.now() > deadline) throw new Error(`"${prompt}" was never sent`);
      if (!(await composer.innerText()).trim()) {
        await composer.click();
        await page.keyboard.type(prompt);
      }
      await page.getByRole("button", { name: "Send message" }).click();
      await page.waitForTimeout(1_000);
    }
  };

  /** Presses Stop and waits for the turn to settle (the composer shows Send again). */
  const stop = async () => {
    await stopButton.click();
    await stopButton.waitFor({ state: "detached", timeout: 60_000 });
  };

  await step("opened-chat", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2_000 })
      .catch(() => {});
    await page.getByText(THREAD_TITLE, { exact: true }).first().click({ timeout: 30_000 });
    await composer.waitFor({ timeout: 30_000 });
  });

  await step("partial-streaming", async (page) => {
    await send(PROMPTS.partial);
    await page.getByText(PARTIAL_TEXT).first().waitFor({ timeout: 120_000 });
    await stopButton.waitFor({ timeout: 30_000 });
  });
  await step("partial-stopped", async () => {
    await stop();
    await page.getByText(STOP_NOTE).first().waitFor({ timeout: 30_000 });
  });

  await step("silent-thinking", async (page) => {
    await send(PROMPTS.silent);
    await stopButton.waitFor({ timeout: 120_000 });
    await page
      .locator('[data-timeline-row-kind="working"]')
      .getByText("Thinking", { exact: true })
      .first()
      .waitFor({ timeout: 60_000 });
  });
  await step("silent-stopped", async () => {
    await stop();
    await page.waitForFunction(
      `document.querySelectorAll('[data-timeline-row-kind="turn-stopped"]').length >= 2`,
      undefined,
      { timeout: 30_000 },
    );
  });

  await step("finished", async (page) => {
    await send(PROMPTS.finish);
    await page.getByText(FINISH_TEXT).first().waitFor({ timeout: 120_000 });
    await stopButton.waitFor({ state: "detached", timeout: 60_000 });
  });

  await step("reloaded", async (page) => {
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText(FINISH_TEXT).first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1_000);
  });

  const rows = await readTimeline(page);
  NodeFS.writeFileSync(NodePath.join(out, "timeline.json"), `${JSON.stringify(rows, null, 2)}\n`);
  const stopIndexes = rows.flatMap((row, index) => (row.kind === "turn-stopped" ? [index] : []));
  const userIndex = (prompt: string) =>
    rows.findIndex((row) => row.role === "user" && row.text.includes(prompt));
  const partialReplyIndex = rows.findIndex(
    (row) => row.role === "assistant" && row.text.includes(PARTIAL_TEXT),
  );
  const finishReplyIndex = rows.findIndex(
    (row) => row.role === "assistant" && row.text.includes(FINISH_TEXT),
  );
  const [firstStop, secondStop] = stopIndexes;
  const silentUser = userIndex(PROMPTS.silent);
  const finishUser = userIndex(PROMPTS.finish);

  run.check("the reloaded thread shows two stop notes", stopIndexes.length === 2, {
    stopIndexes,
  });
  run.check(
    "the first note follows turn 1's partial text and comes before the next user message",
    firstStop !== undefined &&
      partialReplyIndex !== -1 &&
      firstStop > partialReplyIndex &&
      firstStop < silentUser,
    { firstStop, partialReplyIndex, silentUser },
  );
  run.check(
    "the second note comes right after turn 2's user message, which had no output",
    secondStop !== undefined && silentUser !== -1 && secondStop === silentUser + 1,
    { secondStop, silentUser },
  );
  run.check(
    "the finished turn has no note",
    finishReplyIndex > finishUser && stopIndexes.every((index) => index < finishUser),
    { finishReplyIndex, finishUser, stopIndexes },
  );
  run.check(
    "the note text is 'You stopped this response'",
    stopIndexes.every((index) => rows[index]?.text === STOP_NOTE),
    { texts: stopIndexes.map((index) => rows[index]?.text) },
  );
  run.check(
    "no fold row still says 'You stopped'",
    rows.every((row) => row.kind !== "turn-fold" || !row.text.includes("You stopped")),
    { folds: rows.filter((row) => row.kind === "turn-fold").map((row) => row.text) },
  );
});
