// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check that a reply streaming into an open chat keeps what it already rendered. A
 * streamed token must not rebuild the message: a code block and a table keep their DOM nodes, and
 * a `<details>` the reader opened stays open.
 *
 * Seeds one empty chat, starts the dev server and web app on it, and sends a message from headless
 * Chromium. Claude Code answers from a gateway this script runs (ANTHROPIC_BASE_URL in a brand-new
 * Claude config directory), which streams a fixed markdown reply a few characters at a time and
 * stops where the script tells it to. So every delta takes the app's real path, from the CLI
 * through the server into the page, and the script acts on a half-streamed message.
 *
 *   node apps/server/scripts/chat-streaming-e2e.ts --out .cadsense/e2e/chat-streaming-$(date +%s)
 *
 * `claude` must be on PATH. It is never signed in and never reaches Anthropic: every CLAUDE_*,
 * ANTHROPIC_*, CODEX_* and OPENAI_* variable is removed, and the only endpoint it is given is the
 * gateway. No tokens are spent.
 *
 * The server runs with a fake `xdg-open` first on PATH and the WSL variables removed, as in
 * file-chip-reveal-e2e.ts, because the run left-clicks a file chip. Nothing opens on the desktop.
 *
 * Checks, in the order they run:
 *   - the first part of the reply renders while the turn is still running
 *   - after more tokens, and again after the reply ends, the code block and the table are the
 *     same DOM nodes, and the `<details>` opened mid-stream is still open
 *   - the stream created few DOM elements compared with what the finished message holds
 *   - the whole reply arrived
 *   - copying the first code block puts its code on the clipboard and marks only that block
 *   - copying the table as Markdown puts its rows on the clipboard
 *   - a file chip that lived through the stream still reveals its own file
 *   - in the file preview, ticking a task list box changes that task's line in the file
 *   - the page logged no errors
 *
 * Evidence under --out: NN-*.png after each step, gateway-requests.log, launches.log, dev.log,
 * and summary.json. The "few DOM elements" check carries the counts: elements added and removed
 * inside the reply over the stream, the elements in the finished reply, and the deltas sent.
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
import { isolatedCliEnv, parseE2eArgs, poll, repo, runE2e, waitFor } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const home = NodePath.join(out, "home");
const workspace = NodePath.join(out, "bracket-rig");
const stepPath = NodePath.join(workspace, "case.step");
const olderStepPath = NodePath.join(workspace, "archive", "case.step");
const tasksPath = NodePath.join(workspace, "notes", "tasks.md");
const launchLog = NodePath.join(out, "launches.log");
const requestLog = NodePath.join(out, "gateway-requests.log");
const THREAD_TITLE = "Streaming fixture";
/** Marks the turn's own request at the gateway, apart from any other request the CLI makes. */
const PROMPT = "STREAM-FIXTURE: write up the bracket plan.";

const CODE = "export const holeDiameter = 4.5;\nexport const plateThickness = 3;\n";
const TASKS = [
  "# Bracket tasks",
  "",
  "Tick each one off as it is done.",
  "",
  "- [ ] Drill the holes",
  "- [ ] Deburr the edges",
  "- [x] Anodize",
  "",
].join("\n");

/**
 * The reply, in the three parts the gateway streams. The script acts between parts, while the
 * turn is still running. Part 1 ends inside the `<details>` body, after its summary is complete.
 */
const REPLY_PARTS = [
  [
    "Here is the plan for the bracket.",
    "",
    "```ts",
    CODE.trimEnd(),
    "```",
    "",
    "| Part | Qty |",
    "| --- | --- |",
    "| Plate | 1 |",
    "| Screw | 4 |",
    "",
    `The model is [case.step](${stepPath}) and the list is in \`notes/tasks.md\`.`,
    "",
    "- [ ] Drill the holes",
    "- [x] Anodize",
    "",
    "<details><summary>Why 4.5 mm</summary>",
    "",
    "The clearance hole",
  ].join("\n"),
  [
    " for an M4 screw is 4.5 mm in the normal fit class.",
    "",
    "</details>",
    "",
    "Run the check before cutting:",
    "",
    "```sh",
    "pnpm test",
    "```",
    "",
    `An older copy is [case.step](${olderStepPath}).`,
  ].join("\n"),
  ["", "", "That is the whole plan. Streaming finished."].join("\n"),
] as const;
/**
 * Text on screen once a part has rendered. Part 1 ends inside the closed `<details>`, which
 * shows only its summary until the script opens it.
 */
const PART_SHOWN = ["Why 4.5 mm", "An older copy is", "Streaming finished."] as const;

/** Splits text into pieces of 2 to 5 characters, the sizes cycling so the run is repeatable. */
const smallPieces = (text: string) => {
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
const seedChat = async () => {
  NodeFS.mkdirSync(NodePath.dirname(olderStepPath), { recursive: true });
  NodeFS.mkdirSync(NodePath.dirname(tasksPath), { recursive: true });
  const fixture = NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp");
  NodeFS.copyFileSync(fixture, stepPath);
  NodeFS.copyFileSync(fixture, olderStepPath);
  NodeFS.writeFileSync(tasksPath, TASKS);
  const layer = OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(makeSqlitePersistenceLive(NodePath.join(home, "userdata", "state.sqlite"))),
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
    workspaceRoot: workspace,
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

interface Gateway {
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
 * `streamPart`. A request for a chat title gets the title the chat already has, and anything
 * else a short answer.
 */
const startGateway = async (): Promise<Gateway> => {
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
        requestLog,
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
      for (const piece of smallPieces(REPLY_PARTS[index] ?? "")) {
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
 * `xdg-open` that appends its arguments to launches.log in place of the file manager.
 */
const serverEnv = (gatewayUrl: string): NodeJS.ProcessEnv => {
  const { WSL_DISTRO_NAME: _distro, WSL_INTEROP: _interop, ...env } = isolatedCliEnv(out);
  NodeFS.writeFileSync(
    NodePath.join(out, "claude-config", "settings.json"),
    `${JSON.stringify(
      { env: { ANTHROPIC_BASE_URL: gatewayUrl, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } },
      null,
      2,
    )}\n`,
  );
  const bin = NodePath.join(out, "fake-bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  const script = NodePath.join(bin, "xdg-open");
  NodeFS.writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${launchLog}'\n`);
  NodeFS.chmodSync(script, 0o755);
  return {
    ...env,
    ANTHROPIC_AUTH_TOKEN: "chat-streaming-fixture",
    PATH: `${bin}${NodePath.delimiter}${process.env.PATH ?? ""}`,
  };
};

const launches = () =>
  NodeFS.existsSync(launchLog)
    ? NodeFS.readFileSync(launchLog, "utf8").split("\n").filter(Boolean)
    : [];

/** What the page reports about the streamed reply. `same*` compare against the marked nodes. */
interface ReplyState {
  readonly sameCodeBlock: boolean;
  readonly sameCode: boolean;
  readonly sameTable: boolean;
  readonly sameFirstParagraph: boolean;
  readonly sameChip: boolean;
  readonly detailsOpen: string | null;
  /** Elements in the reply now. */
  readonly elements: number;
  /** Elements added to and removed from the reply since the probe was installed. */
  readonly added: number;
  readonly removed: number;
}

/** What the finished reply shows, read back from the page. */
interface RenderedReply {
  readonly text: string;
  readonly codeBlocks: ReadonlyArray<string>;
  readonly tableRows: ReadonlyArray<ReadonlyArray<string>>;
  readonly chips: ReadonlyArray<{ readonly label: string; readonly href: string | null }>;
  readonly taskBoxes: ReadonlyArray<boolean>;
}

/**
 * The page's half of the checks, installed as `window.__chatStreaming` before the reply exists.
 * From then on it counts elements added to and removed from assistant replies, wherever the
 * reply's row ends up in the document.
 *
 *   mark()      remembers the reply's code block, table, first paragraph and file chip as they are
 *   read()      a ReplyState: whether those are still the same connected nodes, and the counts
 *   rendered()  a RenderedReply
 */
const PROBE = `(() => {
  const replySelector = '[data-message-role="assistant"] .chat-markdown';
  const tracked = {
    codeBlock: ".chat-markdown-codeblock",
    code: ".chat-markdown-codeblock pre code",
    table: "table",
    firstParagraph: "p",
    chip: "a.chat-markdown-file-link",
  };
  const counts = { added: 0, removed: 0 };
  let marks = {};
  const reply = () => {
    const found = [...document.querySelectorAll(replySelector)].at(-1);
    if (!found) throw new Error("No assistant reply on the page");
    return found;
  };
  const size = (node, insideReply) => {
    if (!(node instanceof Element)) return 0;
    if (insideReply) return 1 + node.querySelectorAll("*").length;
    const replies = node.matches(replySelector) ? [node] : [...node.querySelectorAll(replySelector)];
    return replies.reduce((sum, root) => sum + 1 + root.querySelectorAll("*").length, 0);
  };
  new MutationObserver((records) => {
    for (const record of records) {
      const insideReply = record.target instanceof Element && record.target.closest(replySelector) !== null;
      for (const node of record.addedNodes) counts.added += size(node, insideReply);
      // A removed node no longer has the row above it, so only removals inside a reply count.
      if (insideReply) for (const node of record.removedNodes) counts.removed += size(node, true);
    }
  }).observe(document.body, { childList: true, subtree: true });
  const same = (name) => {
    const marked = marks[name];
    return Boolean(marked) && marked.isConnected && marked === reply().querySelector(tracked[name]);
  };
  const texts = (root, selector) => [...root.querySelectorAll(selector)].map((node) => node.textContent ?? "");
  window.__chatStreaming = {
    mark: () => {
      marks = Object.fromEntries(
        Object.entries(tracked).map(([name, selector]) => [name, reply().querySelector(selector)]),
      );
    },
    read: () => ({
      sameCodeBlock: same("codeBlock"),
      sameCode: same("code"),
      sameTable: same("table"),
      sameFirstParagraph: same("firstParagraph"),
      sameChip: same("chip"),
      detailsOpen:
        reply().querySelector("[data-markdown-details]")?.getAttribute("data-markdown-details-open") ?? null,
      elements: reply().querySelectorAll("*").length,
      added: counts.added,
      removed: counts.removed,
    }),
    rendered: () => ({
      text: reply().textContent ?? "",
      codeBlocks: texts(reply(), ".chat-markdown-codeblock pre code"),
      tableRows: [...reply().querySelectorAll("table tr")].map((row) => texts(row, "th,td")),
      chips: [...reply().querySelectorAll("a.chat-markdown-file-link")].map((chip) => ({
        label: chip.textContent ?? "",
        href: chip.getAttribute("href"),
      })),
      taskBoxes: [...reply().querySelectorAll('li input[type="checkbox"]')].map((box) => box.checked),
    }),
  };
})()`;

const readReply = (page: Page) =>
  page.evaluate("window.__chatStreaming.read()") as Promise<ReplyState>;

await runE2e(out, async (run) => {
  if (NodeChildProcess.spawnSync("claude", ["--version"]).status !== 0)
    throw new Error("`claude` is not on PATH. This run needs Claude Code to carry the reply.");
  await seedChat();
  const gateway = await startGateway();
  run.defer(gateway.close);
  const app = await run.startDevApp({ home, env: serverEnv(gateway.url) });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  run.defer(() => context.close());
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(app.url).origin,
  });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(`console.error: ${message.text()}`);
  });
  const step = run.screenshotSteps(page);

  const reply = page.locator('[data-message-role="assistant"] .chat-markdown').last();
  const composer = page
    .locator('[data-chat-composer-form="true"] [contenteditable="true"]')
    .first();
  const stop = page.getByRole("button", { name: "Stop generation" });
  const clipboard = () => page.evaluate("navigator.clipboard.readText()") as Promise<string>;
  /** Waits for a part's last visible text, then until the reply has stopped changing. */
  const waitForPart = async (index: number) => {
    await reply
      .getByText(PART_SHOWN[index] ?? "")
      .first()
      .waitFor({ timeout: 60_000 });
    let last = -1;
    await waitFor(
      "the reply to stop changing",
      async () => {
        const size = await reply.evaluate((element) => element.innerHTML.length);
        const settled = size === last;
        last = size;
        return settled ? true : undefined;
      },
      30_000,
    );
  };

  await step("opened-chat", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2_000 })
      .catch(() => {});
    await page.getByText(THREAD_TITLE, { exact: true }).first().click({ timeout: 30_000 });
    await composer.waitFor({ timeout: 30_000 });
    await page.evaluate(PROBE);
  });

  await step("turn-started", async (page) => {
    // A message can't be sent while the project's first import runs, so keep trying until the
    // chat shows it. Sending it twice would start a second turn.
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
    await stop.waitFor({ timeout: 120_000 });
  });

  await step("part-1-streamed", async () => {
    await gateway.streamPart(0);
    await waitForPart(0);
    await reply.locator(".chat-markdown-codeblock").first().waitFor();
    await reply.locator("table").first().waitFor();
  });
  const turnRunningAfterPart1 = await stop.isVisible();
  run.check(
    "the first part of the reply renders while the turn is still running",
    turnRunningAfterPart1,
    { turnRunningAfterPart1, deltasSent: gateway.deltasSent() },
  );

  await step("details-opened-mid-stream", async (page) => {
    await page.evaluate("window.__chatStreaming.mark()");
    await reply.locator("[data-markdown-details-summary]").click();
    await reply.locator('[data-markdown-details-open="true"]').waitFor({ timeout: 5_000 });
    // The end of part 1, inside the body that just opened.
    await reply.getByText("The clearance hole").waitFor({ timeout: 5_000 });
    return readReply(page);
  });

  /** The three things a streamed token must leave alone, checked at one point in the reply. */
  const checkKept = async (when: string) => {
    const state = await readReply(page);
    const detail = { ...state };
    const sameCode = state.sameCodeBlock && state.sameCode;
    run.check(`${when}, the code block is the same DOM node`, sameCode, detail);
    run.check(`${when}, the table is the same DOM node`, state.sameTable, detail);
    const stillOpen = state.detailsOpen === "true";
    run.check(`${when}, the details opened mid-stream is still open`, stillOpen, detail);
    return state;
  };

  await step("part-2-streamed", async () => {
    await gateway.streamPart(1);
    await waitForPart(1);
  });
  const turnRunningAfterPart2 = await stop.isVisible();
  await checkKept("after more tokens");

  await step("reply-finished", async () => {
    await gateway.streamPart(2);
    await waitForPart(2);
    gateway.finish();
    await stop.waitFor({ state: "detached", timeout: 120_000 });
    // Let anything the end of the turn re-renders settle before the nodes are compared.
    await page.waitForTimeout(1_000);
  });
  const finished = await checkKept("after the reply ends");
  const deltasSent = gateway.deltasSent();
  run.check(
    "the stream added fewer DOM elements than three times what the finished reply holds",
    finished.added < finished.elements * 3,
    {
      elementsAddedOverStream: finished.added,
      elementsRemovedOverStream: finished.removed,
      elementsInFinishedReply: finished.elements,
      deltasSent,
      turnRunningAfterPart2,
    },
  );

  // Read with the details open either way, so this check is about the text alone.
  if ((await reply.locator('[data-markdown-details-open="true"]').count()) === 0)
    await reply.locator("[data-markdown-details-summary]").click();
  await reply.getByText("in the normal fit class.").waitFor({ timeout: 5_000 });
  const rendered = (await page.evaluate("window.__chatStreaming.rendered()")) as RenderedReply;
  run.check(
    "the whole reply arrived",
    rendered.text.includes("Here is the plan for the bracket.") &&
      rendered.text.includes("for an M4 screw is 4.5 mm in the normal fit class.") &&
      rendered.text.includes("That is the whole plan. Streaming finished.") &&
      rendered.codeBlocks.length === 2 &&
      rendered.codeBlocks[0] === CODE &&
      rendered.codeBlocks[1] === "pnpm test\n" &&
      JSON.stringify(rendered.tableRows) ===
        JSON.stringify([
          ["Part", "Qty"],
          ["Plate", "1"],
          ["Screw", "4"],
        ]) &&
      JSON.stringify(rendered.taskBoxes) === JSON.stringify([false, true]) &&
      rendered.chips.length === 3,
    { ...rendered },
  );

  let copiedCode = "";
  let copyLabels: Array<string | null> = [];
  await step("code-copied", async (page) => {
    await reply.locator(".chat-markdown-codeblock").first().getByRole("button").first().click();
    // "Copied" lasts 1.2 s, so every block's label is read in the frame one first says it.
    const labels = await page.waitForFunction(
      `(() => {
        const labels = [...document.querySelectorAll('[data-message-role="assistant"] .chat-markdown-codeblock')]
          .map((block) => block.querySelector("button")?.getAttribute("aria-label") ?? null);
        return labels.includes("Copied") ? labels : null;
      })()`,
      undefined,
      { timeout: 5_000 },
    );
    copyLabels = (await labels.jsonValue()) as Array<string | null>;
    copiedCode = await clipboard();
    return { copiedCode, copyLabels };
  });
  run.check(
    "copying the first code block copies its code and marks only that block as copied",
    copiedCode === CODE && JSON.stringify(copyLabels) === JSON.stringify(["Copied", "Copy code"]),
    { copiedCode, expected: CODE, copyLabels },
  );

  let copiedTable = "";
  await step("table-copied", async (page) => {
    await reply.getByRole("button", { name: "Copy table" }).click();
    await page.getByRole("menuitem", { name: "Copy as Markdown" }).click();
    copiedTable =
      (await poll(
        async () => {
          const text = await clipboard();
          return text.includes("Plate") ? text : undefined;
        },
        5_000,
        100,
      )) ?? (await clipboard());
    return { copiedTable };
  });
  run.check(
    "copying the table as Markdown copies its rows",
    ["| Part | Qty |", "| Plate | 1 |", "| Screw | 4 |"].every((row) => copiedTable.includes(row)),
    { copiedTable },
  );

  // The chip that was on screen from part 1. The second case.step link in part 2 changed its
  // label, so it has re-rendered since without being rebuilt.
  let launched: string | undefined;
  await step("chip-clicked", async (page) => {
    const before = launches().length;
    await reply.locator("a.chat-markdown-file-link").first().click({ timeout: 10_000 });
    launched = await poll(() => launches()[before], 10_000, 200);
    await page.waitForTimeout(500);
    return { launched, chips: rendered.chips };
  });
  run.check("the file chip from the first part still reveals its own file", launched === stepPath, {
    launched,
    expected: stepPath,
    chips: rendered.chips,
  });

  // Task list boxes in a chat reply are read-only. The file preview is where ticking one edits
  // the file, through the same list item renderer.
  const taskBoxes = page.locator('input[name="markdown-task"]');
  await step("tasks-file-opened", async (page) => {
    await reply
      .locator("a.chat-markdown-file-link", { hasText: "tasks.md" })
      .click({ button: "right" });
    await page.getByText("Open in file preview", { exact: true }).click();
    // The preview opens on the file's source until this is switched on.
    const showRendered = page.getByRole("button", { name: "Show rendered markdown" });
    await showRendered.or(taskBoxes.first()).first().waitFor({ timeout: 30_000 });
    if (await showRendered.isVisible()) await showRendered.click();
    await taskBoxes.nth(2).waitFor({ timeout: 10_000 });
  });
  const tasksOnDisk = () => NodeFS.readFileSync(tasksPath, "utf8");
  for (const [index, from, to] of [
    [1, "- [ ] Deburr the edges", "- [x] Deburr the edges"],
    [0, "- [ ] Drill the holes", "- [x] Drill the holes"],
    [2, "- [x] Anodize", "- [ ] Anodize"],
  ] as const) {
    const expected = tasksOnDisk().replace(from, to);
    let saved: string | undefined;
    await step(`task-${index}-toggled`, async () => {
      await taskBoxes.nth(index).click();
      saved = await poll(() => (tasksOnDisk() === expected ? expected : undefined), 15_000, 200);
    });
    run.check(
      `ticking task box ${index + 1} changes only "${from}" in the file`,
      saved !== undefined,
      {
        expected,
        onDisk: tasksOnDisk(),
      },
    );
  }

  run.check("the page logged no errors", pageErrors.length === 0, { pageErrors });
});
