// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check that a chat can move between Codex and Claude Code mid-conversation, and that
 * the provider it moves to gets the earlier conversation without the user seeing any of it.
 *
 * Seeds one chat on Codex, starts the dev server and web app on it, and drives headless Chromium
 * through four turns. Both CLIs talk to a gateway this script runs, which speaks Anthropic's
 * Messages API and OpenAI's Responses API and records the final user blocks:
 *   1. Codex:  the user gives a codeword.
 *   2. Claude: picked in the composer's model picker. The user asks for the codeword. The gateway
 *              answers with the codeword only when the request carries it, so the reply on screen
 *              shows whether the history arrived.
 *   3. Codex:  picked again. The user asks what was said last; Codex starts a fresh conversation
 *              too, and must get turn 2 handed over.
 *   4. Codex:  after a reload the same provider must get just the new prompt.
 *
 *   node apps/server/scripts/provider-switch-handoff-e2e.ts --out .cadsense/e2e/handoff-$(date +%s)
 *
 * `claude` and `codex` must be on PATH. Neither is signed in or reaches a real service: every
 * CLAUDE_*, ANTHROPIC_*, CODEX_* and OPENAI_* variable is removed, and the only endpoint they are
 * given is the gateway. No tokens are spent.
 *
 * Evidence under --out: NN-*.png after each step, gateway-requests.jsonl (the last user message
 * of every turn request), timeline.json (the reloaded rows), dev.log, and summary.json.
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
import { isolatedCliEnv, parseE2eArgs, repo, runE2e, waitFor } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const home = NodePath.join(out, "home");
const workspace = NodePath.join(out, "bracket-rig");
const requestLog = NodePath.join(out, "gateway-requests.jsonl");
const THREAD_TITLE = "Provider switch fixture";
/** The one model the gateway lists, for both CLIs. */
const MODEL = "e2e-gateway-model";
const CODEWORD = "HELIOTROPE-42";
const PROMPTS = {
  give: `Remember the codeword ${CODEWORD}.`,
  ask: "Which codeword did I give you?",
  recap: "What did I ask you last time?",
  followUp: "Thanks, that is all.",
} as const;
const REPLIES = {
  give: "Noted. I will remember it.",
  askWithHistory: `You gave me ${CODEWORD}.`,
  askWithoutHistory: "I do not know any codeword.",
  recapWithHistory: "You asked which codeword you gave me.",
  recapWithoutHistory: "I have no earlier messages.",
  followUp: "You are welcome.",
} as const;
/** Opening tag of the block the server hands to a provider the chat moved to. */
const HANDOFF_TAG = "<earlier_conversation>";

/** Writes one local CAD project and one empty chat on Codex into the dev server's database. */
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
    Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "provider-switch-seed-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const dispatch = (command: OrchestrationCommand) => runtime.runPromise(engine.dispatch(command));
  const projectId = ProjectId.make("switch-project");
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: MODEL };
  await dispatch({
    type: "project.local-cad.create",
    commandId: CommandId.make("seed-1"),
    projectId,
    title: "Switch project",
    workspaceRoot: workspace,
    defaultModelSelection: modelSelection,
    localCadSource: { filePath: "case.step" },
    createdAt: "2026-12-01T12:00:01.000Z",
  });
  await dispatch({
    type: "thread.create",
    commandId: CommandId.make("seed-2"),
    threadId: ThreadId.make("switch-thread"),
    projectId,
    title: THREAD_TITLE,
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    createdAt: "2026-12-01T12:00:02.000Z",
  });
  await runtime.dispose();
};

/**
 * One recorded turn request: which API, and the text blocks of its last user message, which is
 * where both the prompt and any handed-over history go. Only these are logged: the rest of a
 * request holds the CLIs' own system prompts and reminders.
 */
interface TurnRequest {
  readonly api: "messages" | "responses";
  readonly prompt: keyof typeof PROMPTS | null;
  /** Text blocks of the request's last user message, in order, without CLI system reminders. */
  readonly lastUserTexts: ReadonlyArray<string>;
}

/** Text blocks of the last user message, for both APIs' message shapes. */
const lastUserTexts = (messages: unknown): string[] => {
  if (!Array.isArray(messages)) return [];
  const last = messages.findLast(
    (message: { role?: unknown; type?: unknown }) =>
      message.role === "user" && (message.type === undefined || message.type === "message"),
  ) as { content?: unknown } | undefined;
  const content = last?.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: { type?: unknown; text?: unknown }) =>
    (block.type === "text" || block.type === "input_text") &&
    typeof block.text === "string" &&
    !block.text.startsWith("<system-reminder>")
      ? [block.text]
      : [],
  );
};

const promptOf = (texts: ReadonlyArray<string>): TurnRequest["prompt"] => {
  const last = texts.at(-1)?.trim();
  return (
    (Object.keys(PROMPTS) as Array<keyof typeof PROMPTS>).find((name) => last === PROMPTS[name]) ??
    null
  );
};

/** The reply a turn gets. Replies to asks depend on whether the request carried the history. */
const replyFor = (request: TurnRequest): string => {
  const seen = request.lastUserTexts.join("\n");
  switch (request.prompt) {
    case "give":
      return REPLIES.give;
    case "ask":
      return seen.includes(CODEWORD) ? REPLIES.askWithHistory : REPLIES.askWithoutHistory;
    case "recap":
      return seen.includes(PROMPTS.ask) ? REPLIES.recapWithHistory : REPLIES.recapWithoutHistory;
    case "followUp":
      return REPLIES.followUp;
    default:
      return JSON.stringify({ title: THREAD_TITLE });
  }
};

/**
 * A stand-in for both model APIs. GET /v1/models lists MODEL in a shape both CLIs read. Streaming
 * POST /v1/messages and /v1/responses answer from replyFor and are appended to requestLog; other
 * calls (counts, titles, warmups) get a short complete answer.
 */
const startGateway = async () => {
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = request.url ?? "";
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {}
      if (request.method === "GET" && url.startsWith("/v1/models")) {
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: MODEL,
                object: "model",
                type: "model",
                display_name: MODEL,
                created: 1_767_225_600,
                created_at: "2026-01-01T00:00:00Z",
                owned_by: "e2e",
              },
            ],
            has_more: false,
            first_id: MODEL,
            last_id: MODEL,
          }),
        );
        return;
      }
      const api =
        request.method === "POST" && url.startsWith("/v1/messages") && !url.includes("count_tokens")
          ? "messages"
          : request.method === "POST" && url.startsWith("/v1/responses")
            ? "responses"
            : null;
      if (api === null) {
        NodeFS.appendFileSync(
          requestLog,
          `${JSON.stringify({ unhandled: `${request.method} ${url}` })}\n`,
        );
        response.writeHead(404, { "content-type": "application/json" }).end("{}");
        return;
      }
      const texts = lastUserTexts(api === "messages" ? body.messages : body.input);
      const turn: TurnRequest = { api, prompt: promptOf(texts), lastUserTexts: texts };
      if (turn.prompt !== null) NodeFS.appendFileSync(requestLog, `${JSON.stringify(turn)}\n`);
      const text = replyFor(turn);
      const send = (event: string, data: Record<string, unknown>) =>
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      if (api === "messages") {
        const message = {
          id: `msg_e2e_${Date.now()}`,
          type: "message",
          role: "assistant",
          model: body.model ?? MODEL,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        };
        if (body.stream !== true) {
          response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              ...message,
              content: [{ type: "text", text }],
              stop_reason: "end_turn",
            }),
          );
          return;
        }
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        send("message_start", { type: "message_start", message });
        send("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        send("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        });
        send("content_block_stop", { type: "content_block_stop", index: 0 });
        send("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        });
        send("message_stop", { type: "message_stop" });
        response.end();
        return;
      }

      const id = `resp_e2e_${Date.now()}`;
      const item = {
        type: "message",
        id: `msg_${id}`,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      };
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      send("response.created", {
        type: "response.created",
        response: { id, status: "in_progress" },
      });
      send("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...item, status: "in_progress", content: [] },
      });
      send("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta: text,
      });
      send("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item,
      });
      send("response.completed", {
        type: "response.completed",
        response: {
          id,
          status: "completed",
          output: [item],
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 1,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 2,
          },
        },
      });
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

/** The server's environment: no real CLI accounts, and both CLIs pointed at the gateway. */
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
  NodeFS.writeFileSync(
    NodePath.join(out, "codex-home", "config.toml"),
    [
      `model_provider = "local"`,
      `model = "${MODEL}"`,
      ``,
      `[model_providers.local]`,
      `name = "E2E gateway"`,
      `base_url = "${gatewayUrl}/v1"`,
      ``,
    ].join("\n"),
  );
  return { ...env, ANTHROPIC_AUTH_TOKEN: "provider-switch-fixture" };
};

const readTurnRequests = (): TurnRequest[] =>
  NodeFS.existsSync(requestLog)
    ? NodeFS.readFileSync(requestLog, "utf8")
        .split("\n")
        .filter((line) => line.startsWith('{"api"'))
        .map((line) => JSON.parse(line) as TurnRequest)
    : [];

interface TimelineRow {
  readonly kind: string;
  readonly role: string | null;
  readonly text: string;
}

/** Every rendered timeline row, top to bottom, with its kind, message role, and full text. */
const readTimeline = (page: Page) =>
  page.evaluate(`(() =>
    [...document.querySelectorAll("[data-timeline-row-kind]")]
      .map((row) => ({
        top: row.getBoundingClientRect().top,
        kind: row.getAttribute("data-timeline-row-kind"),
        role: row.getAttribute("data-message-role"),
        text: (row.textContent ?? "").replace(/\\s+/g, " ").trim(),
      }))
      .sort((a, b) => a.top - b.top)
      .map(({ kind, role, text }) => ({ kind, role, text })))()`) as Promise<TimelineRow[]>;

await runE2e(out, async (run) => {
  for (const cli of ["claude", "codex"])
    if (NodeChildProcess.spawnSync(cli, ["--version"]).status !== 0)
      throw new Error(`\`${cli}\` is not on PATH. This run needs it to carry turns.`);
  await seedChat();
  const gateway = await startGateway();
  run.defer(gateway.close);
  const app = await run.startDevApp({ home, env: serverEnv(gateway.url) });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1400 } });
  run.defer(() => context.close());
  const page = await context.newPage();
  const step = run.screenshotSteps(page);
  const composer = page
    .locator('[data-chat-composer-form="true"] [contenteditable="true"]')
    .first();
  const userMessages = page.locator('[data-message-role="user"]');
  const pickerRows = page.locator("[data-model-picker-row]");

  /** Opens the composer's model picker on `tab` and picks MODEL there. */
  const pickModel = (tab: "Claude" | "Codex") =>
    waitFor(
      `${MODEL} on the ${tab} tab`,
      async () => {
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Change model and reasoning" }).click();
        const tabButton = page
          .getByRole("tablist", { name: "Model sources" })
          .getByRole("tab", { name: tab, exact: true });
        if (!(await tabButton.isVisible())) return undefined;
        await tabButton.click();
        const more = page.locator("[data-model-picker-content]").getByText("More models");
        if (await more.isVisible()) await more.click();
        const row = pickerRows.filter({ hasText: MODEL }).first();
        if (!(await row.isVisible({ timeout: 3_000 }).catch(() => false))) return undefined;
        await row.click();
        return true;
      },
      180_000,
    );

  /** Sends `prompt` and waits until the gateway's `reply` shows, retrying while the import blocks sends. */
  const send = async (prompt: string, replyOptions: ReadonlyArray<string>) => {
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
    await waitFor(
      `a reply to "${prompt}"`,
      async () => {
        for (const reply of replyOptions)
          if (
            await page
              .getByText(reply)
              .first()
              .isVisible()
              .catch(() => false)
          )
            return reply;
        return undefined;
      },
      180_000,
    );
    await page
      .getByRole("button", { name: "Stop generation" })
      .waitFor({ state: "detached", timeout: 60_000 });
  };

  await step("opened-chat-on-codex", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2_000 })
      .catch(() => {});
    await page.getByText(THREAD_TITLE, { exact: true }).first().click({ timeout: 30_000 });
    await composer.waitFor({ timeout: 30_000 });
  });
  await step("codex-turn", () => send(PROMPTS.give, [REPLIES.give]));
  await step("picked-claude", () => pickModel("Claude"));
  await step("claude-turn", () =>
    send(PROMPTS.ask, [REPLIES.askWithHistory, REPLIES.askWithoutHistory]),
  );
  await step("picked-codex-again", () => pickModel("Codex"));
  await step("codex-again-turn", () =>
    send(PROMPTS.recap, [REPLIES.recapWithHistory, REPLIES.recapWithoutHistory]),
  );
  await step("reloaded", async (page) => {
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText(PROMPTS.recap).first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1_000);
  });

  await step("follow-up-on-codex", () => send(PROMPTS.followUp, [REPLIES.followUp]));
  const rows = await readTimeline(page);
  NodeFS.writeFileSync(NodePath.join(out, "timeline.json"), `${JSON.stringify(rows, null, 2)}\n`);
  const requests = readTurnRequests();
  const requestFor = (prompt: keyof typeof PROMPTS) =>
    requests.find((request) => request.prompt === prompt);
  const give = requestFor("give");
  const ask = requestFor("ask");
  const recap = requestFor("recap");
  const summarize = (request: TurnRequest | undefined) =>
    request && {
      api: request.api,
      lastUserTexts: request.lastUserTexts.map((text) => text.slice(0, 300)),
    };

  run.check(
    "turn 1 reached Codex with no handed-over history",
    give?.api === "responses" &&
      give.lastUserTexts.length === 1 &&
      !give.lastUserTexts[0]!.includes(HANDOFF_TAG),
    { give: summarize(give) },
  );
  // CLI system reminders are dropped when recorded, so the history is the block before the prompt.
  const handoffBlock = ask?.lastUserTexts.at(-2);
  run.check(
    "turn 2 reached Claude with the history in its own block just ahead of the prompt",
    ask?.api === "messages" &&
      handoffBlock?.startsWith(HANDOFF_TAG) === true &&
      handoffBlock.includes(PROMPTS.give) &&
      handoffBlock.includes(REPLIES.give) &&
      !handoffBlock.includes(PROMPTS.ask) &&
      ask.lastUserTexts.at(-1) === PROMPTS.ask,
    { ask: summarize(ask) },
  );
  run.check(
    "turn 2's reply names the codeword",
    rows.some((row) => row.role === "assistant" && row.text.includes(REPLIES.askWithHistory)),
    { assistantRows: rows.filter((row) => row.role === "assistant").map((row) => row.text) },
  );
  run.check(
    "turn 3 reached Codex with turn 2 handed over",
    recap?.api === "responses" &&
      recap.lastUserTexts.length === 2 &&
      recap.lastUserTexts[0]!.startsWith(HANDOFF_TAG) &&
      recap.lastUserTexts[0]!.includes(PROMPTS.ask) &&
      recap.lastUserTexts[0]!.includes(REPLIES.askWithHistory) &&
      recap.lastUserTexts[1] === PROMPTS.recap &&
      rows.some((row) => row.role === "assistant" && row.text.includes(REPLIES.recapWithHistory)),
    { recap: summarize(recap) },
  );
  const followUp = requestFor("followUp");
  run.check(
    "the same provider gets only the new prompt after reload",
    followUp?.api === "responses" &&
      followUp.lastUserTexts.length === 1 &&
      followUp.lastUserTexts[0] === PROMPTS.followUp,
    { followUp: summarize(followUp) },
  );
  const userRows = rows.filter((row) => row.role === "user").map((row) => row.text);
  run.check(
    "the timeline shows exactly the four prompts the user typed",
    userRows.length === 4 &&
      Object.values(PROMPTS).every((prompt, index) => userRows[index]?.includes(prompt)),
    { userRows },
  );
  run.check(
    "no handed-over text shows anywhere on the page",
    !(await page.locator("body").innerText()).includes("earlier_conversation") &&
      !(await page.locator("body").innerText()).includes("Continue the conversation below"),
    {},
  );
  run.check(
    "no turn failed",
    !(await page
      .getByText("Provider turn start failed")
      .first()
      .isVisible()
      .catch(() => false)) && rows.every((row) => !/cannot switch|failed/i.test(row.text)),
    { rowKinds: rows.map((row) => row.kind) },
  );
});
