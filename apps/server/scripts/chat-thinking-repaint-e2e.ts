// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check of the "Thinking" row's shimmer. While a turn runs and the assistant has not
 * answered yet, the chat shows a "Thinking" row with a brighter band sweeping across it. The sweep
 * is a linear, transform-only animation, so the compositor runs it at the display's refresh rate.
 *
 * Seeds one empty chat, starts the dev server and web app on it, and sends a message from headless
 * Chromium. Claude Code talks to a gateway this script runs (ANTHROPIC_BASE_URL in a brand-new
 * Claude config directory), which opens the turn's reply and then sends nothing more, so the turn
 * stays on "Thinking" for as long as the script measures.
 *
 *   node apps/server/scripts/chat-thinking-repaint-e2e.ts --out .cadsense/e2e/thinking-$(date +%s)
 *
 * `claude` must be on PATH. It is never signed in and never reaches Anthropic: every CLAUDE_*,
 * ANTHROPIC_*, CODEX_* and OPENAI_* variable is removed, and the only endpoint it is given is the
 * gateway. No tokens are spent.
 *
 * With the Thinking row on screen it measures two 10 s windows, one after the other:
 *   1. CPU time every Chromium process used (SystemInfo.getProcessInfo), with nothing else running
 *   2. a Chromium trace, counting main-thread Paint events and compositor frames (DrawFrame)
 * Headless Chromium composites in software (SwiftShader), so its frame rate is lower than a real
 * display's. The numbers go in summary.json to compare runs, not as a pass/fail limit.
 *
 * Then it renders thinking-row.mp4: the Thinking line at 2x scale, 60 frames a second, two sweeps long. It
 * pauses every looping animation and steps them 1/60 s at a time between screenshots, so the clip
 * shows each frame a 60 Hz display draws, however slow the headless compositor is.
 *
 * Checks:
 *   - the Thinking row is on screen while the turn runs
 *   - the row's shimmer loops in the chat timeline
 *   - the shimmer moves at a constant speed: linear timing, no steps() that would drop frames
 *
 * Evidence under --out: NN-*.png after each step, thinking-row.png (the row alone),
 * thinking-row.mp4, trace.json (open it in https://ui.perfetto.dev), gateway-requests.log, dev.log,
 * and summary.json, whose steps carry the per-second numbers.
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
const THREAD_TITLE = "Thinking fixture";
/** Marks the turn's own request at the gateway, apart from any other request the CLI makes. */
const PROMPT = "THINKING-FIXTURE: take your time.";
const WINDOW_MS = 10_000;
/** The shimmer's two keyframes: the band sliding right, and its content sliding back to stay put. */
const SHIMMER_ANIMATIONS = ["live-activity-focus", "live-activity-focus-counter"];
const VIDEO_FPS = 60;
/** Two sweeps of the 2.2 s shimmer. */
const VIDEO_FRAMES = Math.round(4.4 * VIDEO_FPS);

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
    Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "chat-thinking-seed-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const dispatch = (command: OrchestrationCommand) => runtime.runPromise(engine.dispatch(command));
  const projectId = ProjectId.make("thinking-project");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-haiku-4-5",
  };
  await dispatch({
    type: "project.local-cad.create",
    commandId: CommandId.make("seed-1"),
    projectId,
    title: "Thinking project",
    workspaceRoot: workspace,
    defaultModelSelection: modelSelection,
    localCadSource: { filePath: "case.step" },
    createdAt: "2026-12-01T12:00:01.000Z",
  });
  await dispatch({
    type: "thread.create",
    commandId: CommandId.make("seed-2"),
    threadId: ThreadId.make("thinking-thread"),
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

/** True for the turn's own request: its last message has PROMPT as a whole text block. */
const endsWithPrompt = (body: MessagesRequest) =>
  lastTexts(body).some((block) => block.text?.trim() === PROMPT);

/** True for the server's request for a chat title, answered through the StructuredOutput tool. */
const asksForTitle = (body: MessagesRequest) =>
  body.tools?.some((tool) => tool.name === "StructuredOutput") === true &&
  lastTexts(body).every((block) => !("type" in block) || block.type !== "tool_result");

/**
 * A stand-in for Anthropic's Messages API. The turn's request gets message_start and is then held
 * open with nothing in it. A request for a chat title gets the title the chat already has, and
 * anything else a short answer.
 */
const startGateway = async () => {
  let turnOpened = false;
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
      const isTurn = isMessages && body.stream === true && !turnOpened && endsWithPrompt(body);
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
      const send = (event: string, data: Record<string, unknown>) =>
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send("message_start", { type: "message_start", message });
      if (isTurn) {
        turnOpened = true;
        return;
      }
      const block = asksForTitle(body)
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
            delta: { type: "text_delta", text: "ok" },
            stop: "end_turn",
          };
      send("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: block.start,
      });
      send("content_block_delta", { type: "content_block_delta", index: 0, delta: block.delta });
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
  return { ...env, ANTHROPIC_AUTH_TOKEN: "chat-thinking-fixture" };
};

interface ProcessInfo {
  readonly processInfo: ReadonlyArray<{
    readonly type: string;
    readonly id: number;
    readonly cpuTime: number;
  }>;
}
interface TraceEvent {
  readonly name?: string;
  readonly ph?: string;
}

const perSecond = (count: number, ms: number) => Math.round((count / ms) * 10_000) / 10;

await runE2e(out, async (run) => {
  if (NodeChildProcess.spawnSync("claude", ["--version"]).status !== 0)
    throw new Error("`claude` is not on PATH. This run needs Claude Code to carry the turn.");
  await seedChat();
  const gateway = await startGateway();
  run.defer(gateway.close);
  const app = await run.startDevApp({ home, env: serverEnv(gateway.url) });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  run.defer(() => context.close());
  const page = await context.newPage();
  const step = run.screenshotSteps(page);
  const composer = page
    .locator('[data-chat-composer-form="true"] [contenteditable="true"]')
    .first();
  const thinkingRow = page.locator('[data-timeline-row-kind="working"]').last();

  await step("opened-chat", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2_000 })
      .catch(() => {});
    await page.getByText(THREAD_TITLE, { exact: true }).first().click({ timeout: 30_000 });
    await composer.waitFor({ timeout: 30_000 });
  });

  await step("thinking", async (page) => {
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
    await page.getByRole("button", { name: "Stop generation" }).waitFor({ timeout: 120_000 });
    await thinkingRow.getByText("Thinking", { exact: true }).first().waitFor({ timeout: 60_000 });
    // Let the page settle: fonts, the composer, and any entrance transition.
    await page.waitForTimeout(2_000);
  });
  await thinkingRow.screenshot({ path: NodePath.join(out, "thinking-row.png") });

  const cdp = await browser.newBrowserCDPSession();
  const cpuTime = async () => {
    const { processInfo } = (await cdp.send("SystemInfo.getProcessInfo")) as ProcessInfo;
    return processInfo.reduce((sum, process) => sum + process.cpuTime, 0);
  };
  /**
   * The animations that repeat forever, split by whether they run in the timeline, with the
   * timing function each timeline one's element uses.
   */
  const infiniteAnimations = () =>
    page.evaluate(`(() => {
      const looping = document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations === Infinity);
      const name = (animation) => animation.animationName ?? animation.constructor.name;
      const inTimeline = (animation) =>
        animation.effect?.target?.closest('[data-timeline-root="true"]') != null;
      return {
        timeline: looping.filter(inTimeline).map((animation) => ({
          name: name(animation),
          timing: getComputedStyle(animation.effect.target).animationTimingFunction,
        })),
        elsewhere: looping.filter((animation) => !inTimeline(animation)).map(name),
      };
    })()`) as Promise<{ timeline: { name: string; timing: string }[]; elsewhere: string[] }>;

  const cpu = { start: 0, end: 0, ms: 0 };
  await step("cpu-window", async () => {
    cpu.start = await cpuTime();
    const started = Date.now();
    await new Promise((resolve) => setTimeout(resolve, WINDOW_MS));
    cpu.end = await cpuTime();
    cpu.ms = Date.now() - started;
    return {
      // getProcessInfo reports cpuTime in seconds.
      chromiumCpuMsPerSecond: Math.round(((cpu.end - cpu.start) / cpu.ms) * 1_000_000),
      chromiumCpuSeconds: Math.round((cpu.end - cpu.start) * 1_000) / 1_000,
      cpuWindowMs: cpu.ms,
    };
  });

  const trace = { paints: 0, frames: 0, ms: 0 };
  await step("trace-window", async (page) => {
    await browser.startTracing(page, {
      categories: [
        "devtools.timeline",
        "disabled-by-default-devtools.timeline",
        "disabled-by-default-devtools.timeline.frame",
      ],
    });
    const started = Date.now();
    await new Promise((resolve) => setTimeout(resolve, WINDOW_MS));
    const buffer = await browser.stopTracing();
    trace.ms = Date.now() - started;
    NodeFS.writeFileSync(NodePath.join(out, "trace.json"), buffer);
    const parsed = JSON.parse(buffer.toString("utf8")) as {
      traceEvents: ReadonlyArray<TraceEvent>;
    };
    const count = (name: string) =>
      parsed.traceEvents.filter((event) => event.name === name && event.ph !== "E").length;
    trace.paints = count("Paint");
    trace.frames = count("DrawFrame");
    return {
      paintsPerSecond: perSecond(trace.paints, trace.ms),
      framesPerSecond: perSecond(trace.frames, trace.ms),
      paints: trace.paints,
      frames: trace.frames,
      traceWindowMs: trace.ms,
    };
  });

  const stillThinking = await thinkingRow
    .getByText("Thinking", { exact: true })
    .first()
    .isVisible();
  run.check("the Thinking row is on screen while the turn runs", stillThinking, { stillThinking });

  const looping = await infiniteAnimations();
  const shimmer = looping.timeline.filter((animation) =>
    SHIMMER_ANIMATIONS.includes(animation.name),
  );
  run.check(
    "the Thinking row's shimmer loops in the chat timeline",
    SHIMMER_ANIMATIONS.every((name) => shimmer.some((animation) => animation.name === name)),
    { ...looping },
  );
  run.check(
    "the shimmer moves at a constant speed",
    shimmer.length > 0 && shimmer.every((animation) => animation.timing === "linear"),
    { shimmer },
  );

  await step("video", async () => {
    // A 2x page of its own, so the clip is sharp; the turn is still running, so it shows the row.
    const videoContext = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 2,
    });
    run.defer(() => videoContext.close());
    const videoPage = await videoContext.newPage();
    await videoPage.goto(app.url, { waitUntil: "networkidle" });
    await videoPage.getByText(THREAD_TITLE, { exact: true }).first().click({ timeout: 30_000 });
    const label = videoPage
      .locator('[data-timeline-row-kind="working"]')
      .last()
      .getByText("Thinking", { exact: true })
      .first();
    await label.waitFor({ timeout: 60_000 });
    await videoPage.waitForTimeout(1_000);
    // Only the Thinking line: the "Working for" timer above it ticks on the wall clock, which the
    // frame-by-frame capture does not follow.
    const box = await label.boundingBox();
    if (box === null) throw new Error("The Thinking line has no box");
    const clip = { x: box.x - 24, y: box.y - 14, width: 200, height: box.height + 28 };
    // Pause every looping animation at the same clock, so the band and its counter-slide stay
    // locked together, then step that clock one display frame at a time.
    await videoPage.evaluate(`(() => {
      window.__loops = document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations === Infinity);
      for (const animation of window.__loops) animation.pause();
    })()`);
    const frames = NodePath.join(out, "video-frames");
    NodeFS.mkdirSync(frames, { recursive: true });
    for (let frame = 0; frame < VIDEO_FRAMES; frame++) {
      await videoPage.evaluate(
        `(() => { for (const animation of window.__loops) animation.currentTime = ${(frame * 1000) / VIDEO_FPS}; })()`,
      );
      await videoPage.screenshot({
        clip,
        path: NodePath.join(frames, `${String(frame).padStart(4, "0")}.png`),
      });
    }
    const video = NodePath.join(out, "thinking-row.mp4");
    const ffmpeg = NodeChildProcess.spawnSync(
      "ffmpeg",
      [
        ...["-y", "-loglevel", "error", "-framerate", String(VIDEO_FPS)],
        ...["-i", NodePath.join(frames, "%04d.png")],
        ...["-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", video],
      ],
      { encoding: "utf8" },
    );
    if (ffmpeg.status !== 0) throw new Error(`ffmpeg failed: ${ffmpeg.stderr}`);
    return { video, frames: VIDEO_FRAMES, fps: VIDEO_FPS };
  });
});
