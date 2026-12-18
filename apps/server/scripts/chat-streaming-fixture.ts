// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalTimers:off globalDate:off
/**
 * What the chat streaming end-to-end scripts share: one seeded chat, a stand-in for Anthropic's
 * Messages API that streams a fixed reply in parts the script controls, and the server
 * environment that points Claude Code at it.
 *
 *   const paths = chatStreamingPaths(out);
 *   await seedChat(paths);
 *   const gateway = await startGateway(paths, ["part one", "part two"]);
 *   const app = await run.startDevApp({ home: paths.home, env: serverEnv(paths, gateway.url) });
 *   // open THREAD_TITLE, sendPrompt(page), then gateway.streamPart(0) ... gateway.finish()
 *
 * Claude Code is never signed in and never reaches Anthropic: every CLAUDE_*, ANTHROPIC_*,
 * CODEX_* and OPENAI_* variable is removed, and the only endpoint it is given is the gateway.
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
import { isolatedCliEnv, repo, waitFor } from "./e2e-harness.ts";

export const THREAD_TITLE = "Streaming fixture";
/** Marks the turn's own request at the gateway, apart from any other request the CLI makes. */
export const PROMPT = "STREAM-FIXTURE: write up the bracket plan.";

export const TASKS = [
  "# Bracket tasks",
  "",
  "Tick each one off as it is done.",
  "",
  "- [ ] Drill the holes",
  "- [ ] Deburr the edges",
  "- [x] Anodize",
  "",
].join("\n");

/** Where one run keeps its state, its workspace files and its logs, all under --out. */
export const chatStreamingPaths = (out: string) => {
  const workspace = NodePath.join(out, "bracket-rig");
  return {
    out,
    home: NodePath.join(out, "home"),
    workspace,
    stepPath: NodePath.join(workspace, "case.step"),
    olderStepPath: NodePath.join(workspace, "archive", "case.step"),
    tasksPath: NodePath.join(workspace, "notes", "tasks.md"),
    launchLog: NodePath.join(out, "launches.log"),
    requestLog: NodePath.join(out, "gateway-requests.log"),
  };
};
export type ChatStreamingPaths = ReturnType<typeof chatStreamingPaths>;

/** Splits text into pieces of 2 to 5 characters, the sizes cycling so the run is repeatable. */
export const smallPieces = (text: string) => {
  const sizes = [3, 5, 2, 4];
  const pieces: string[] = [];
  for (let at = 0, turn = 0; at < text.length; turn++) {
    const size = sizes[turn % sizes.length] ?? 3;
    pieces.push(text.slice(at, at + size));
    at += size;
  }
  return pieces;
};

/** Writes one local CAD project and one empty chat into the state database the dev server opens. */
export const seedChat = async (paths: ChatStreamingPaths) => {
  NodeFS.mkdirSync(NodePath.dirname(paths.olderStepPath), { recursive: true });
  NodeFS.mkdirSync(NodePath.dirname(paths.tasksPath), { recursive: true });
  const fixture = NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp");
  NodeFS.copyFileSync(fixture, paths.stepPath);
  NodeFS.copyFileSync(fixture, paths.olderStepPath);
  NodeFS.writeFileSync(paths.tasksPath, TASKS);
  const layer = OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(makeSqlitePersistenceLive(NodePath.join(paths.home, "userdata", "state.sqlite"))),
    Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "chat-streaming-seed-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const dispatch = (command: OrchestrationCommand) => runtime.runPromise(engine.dispatch(command));
  const projectId = ProjectId.make("streaming-project");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-haiku-4-5",
  };
  await dispatch({
    type: "project.local-cad.create",
    commandId: CommandId.make("seed-1"),
    projectId,
    title: "Streaming project",
    workspaceRoot: paths.workspace,
    defaultModelSelection: modelSelection,
    localCadSource: { filePath: "case.step" },
    createdAt: "2026-12-01T12:00:01.000Z",
  });
  await dispatch({
    type: "thread.create",
    commandId: CommandId.make("seed-2"),
    threadId: ThreadId.make("streaming-thread"),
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

/**
 * True for the turn's own request: its last message has PROMPT as a whole text block. The server
 * also asks Claude for a chat title, and that request only quotes PROMPT inside its instructions.
 */
const endsWithPrompt = (body: MessagesRequest) => {
  const content = body.messages?.at(-1)?.content ?? [];
  const texts = typeof content === "string" ? [content] : content.map((block) => block.text);
  return texts.some((text) => text?.trim() === PROMPT);
};

/**
 * True for the server's request for a chat title: Claude Code must answer it through its
 * StructuredOutput tool, and has not been given that tool's result yet.
 */
const asksForTitle = (body: MessagesRequest) => {
  const content = body.messages?.at(-1)?.content ?? [];
  return (
    body.tools?.some((tool) => tool.name === "StructuredOutput") === true &&
    (typeof content === "string" || content.every((block) => block.type !== "tool_result"))
  );
};

export interface Gateway {
  readonly url: string;
  /** Streams one part of the reply to the turn, a few characters per delta. */
  readonly streamPart: (index: number) => Promise<void>;
  /** Ends the reply, which ends the turn. */
  readonly finish: () => void;
  /** Deltas sent to the turn so far. */
  readonly deltasSent: () => number;
  readonly close: () => Promise<void>;
}

/**
 * A stand-in for Anthropic's Messages API. The turn's request is held open and fed by
 * `streamPart`, which sends `parts[index]` cut by `pieces`, one delta every 10 ms. A request for
 * a chat title gets THREAD_TITLE, and anything else a short answer.
 */
export const startGateway = async (
  paths: ChatStreamingPaths,
  parts: ReadonlyArray<string>,
  pieces: (text: string) => ReadonlyArray<string> = smallPieces,
): Promise<Gateway> => {
  type Send = (event: string, data: Record<string, unknown>) => void;
  let turn: { send: Send; end: () => void } | undefined;
  let deltas = 0;
  const textDelta = (text: string) => ({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  });
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: MessagesRequest = {};
      try {
        body = JSON.parse(raw) as MessagesRequest;
      } catch {}
      const isMessages =
        request.method === "POST" &&
        (request.url ?? "").startsWith("/v1/messages") &&
        !(request.url ?? "").includes("count_tokens");
      const isTurn =
        isMessages && body.stream === true && turn === undefined && endsWithPrompt(body);
      NodeFS.appendFileSync(
        paths.requestLog,
        `${request.method} ${request.url} model=${body.model ?? "-"} stream=${body.stream ?? "-"} ${isTurn ? "turn" : !isMessages ? "404" : asksForTitle(body) ? "title" : "other"}\n`,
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
      const send: Send = (event, data) =>
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const end = (stopReason = "end_turn") => {
        send("content_block_stop", { type: "content_block_stop", index: 0 });
        send("message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: { output_tokens: 1 },
        });
        send("message_stop", { type: "message_stop" });
        response.end();
      };
      send("message_start", { type: "message_start", message });
      if (asksForTitle(body)) {
        send("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_title",
            name: "StructuredOutput",
            input: {},
          },
        });
        send("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "input_json_delta",
            partial_json: JSON.stringify({ title: THREAD_TITLE }),
          },
        });
        end("tool_use");
        return;
      }
      send("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      if (isTurn) {
        turn = { send, end };
        return;
      }
      send("content_block_delta", textDelta("ok"));
      end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The gateway did not bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    streamPart: async (index) => {
      const open = await waitFor("the turn's request at the gateway", () => turn, 120_000);
      for (const piece of pieces(parts[index] ?? "")) {
        open.send("content_block_delta", textDelta(piece));
        deltas += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    finish: () => turn?.end(),
    deltasSent: () => deltas,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

/**
 * The server's environment: no real CLI accounts, Claude Code pointed at the gateway, and a fake
 * `xdg-open` that appends its arguments to launches.log in place of the file manager. The WSL
 * variables are removed so a file chip reveal goes through that `xdg-open`.
 */
export const serverEnv = (paths: ChatStreamingPaths, gatewayUrl: string): NodeJS.ProcessEnv => {
  const { WSL_DISTRO_NAME: _distro, WSL_INTEROP: _interop, ...env } = isolatedCliEnv(paths.out);
  NodeFS.writeFileSync(
    NodePath.join(paths.out, "claude-config", "settings.json"),
    `${JSON.stringify(
      { env: { ANTHROPIC_BASE_URL: gatewayUrl, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } },
      null,
      2,
    )}\n`,
  );
  const bin = NodePath.join(paths.out, "fake-bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  const script = NodePath.join(bin, "xdg-open");
  NodeFS.writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${paths.launchLog}'\n`);
  NodeFS.chmodSync(script, 0o755);
  return {
    ...env,
    ANTHROPIC_AUTH_TOKEN: "chat-streaming-fixture",
    PATH: `${bin}${NodePath.delimiter}${process.env.PATH ?? ""}`,
  };
};

/** The composer of the open chat. */
export const chatComposer = (page: Page) =>
  page.locator('[data-chat-composer-form="true"] [contenteditable="true"]').first();

/** Opens the seeded chat from the app's start page and waits for its composer. */
export const openSeededChat = async (page: Page, appUrl: string) => {
  await page.goto(appUrl, { waitUntil: "networkidle" });
  await page
    .getByRole("button", { name: "Dismiss notification" })
    .click({ timeout: 2_000 })
    .catch(() => {});
  await page.getByText(THREAD_TITLE, { exact: true }).first().click({ timeout: 30_000 });
  await chatComposer(page).waitFor({ timeout: 30_000 });
};

/**
 * Sends PROMPT and waits until the turn runs. A message can't be sent while the project's first
 * import runs, so this keeps trying until the chat shows it. Sending it twice would start a
 * second turn.
 */
export const sendPrompt = async (page: Page) => {
  const composer = chatComposer(page);
  const sent = page.locator('[data-message-role="user"]');
  const deadline = Date.now() + 5 * 60_000;
  while ((await sent.count()) === 0) {
    if (Date.now() > deadline) throw new Error("The message was never sent");
    if (!(await composer.innerText()).trim()) {
      await composer.click();
      await page.keyboard.type(PROMPT);
    }
    await page.getByRole("button", { name: "Send message" }).click();
    await sent
      .first()
      .waitFor({ timeout: 3_000 })
      .catch(() => {});
  }
  await page.getByRole("button", { name: "Stop generation" }).waitFor({ timeout: 120_000 });
};
