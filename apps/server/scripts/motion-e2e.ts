// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check of the app's motion: what moves, blinks, or snaps during the interactions a
 * person repeats all day. Seeds a long chat and a second chat, starts the dev server and web app
 * on them, and drives headless Chromium through each scenario while a sampler in the page records
 * the state of the composer, the timeline rows, and every open popup after each painted frame.
 *
 *   send          a message sent into a long chat, up to the moment Stop shows
 *   quick-reply   a short reply landing, fading in, and ending its turn
 *   long-stream   a long reply streamed a few characters at a time, then the turn ending
 *   steer         a message sent while a turn runs
 *   thread-switch another chat opened, then the first one again
 *   popups        the model picker, the Add project dialog and Settings, opened and closed
 *   new-thread    a new chat's first message, the turn thinking for a while, then the first
 *                 reply streaming in after a thinking block
 *
 * Claude Code answers from a gateway this script runs (ANTHROPIC_BASE_URL in a brand-new Claude
 * config directory), as in chat-streaming-e2e.ts, so every delta takes the app's real path and no
 * tokens are spent. `claude` must be on PATH.
 *
 *   node apps/server/scripts/motion-e2e.ts --out .cadsense/e2e/motion-$(date +%s) \
 *     [--only send] [--video] [--cli-start-ms 2500]
 *
 * --video records the whole run and notes where each scenario sits in the recording, so clips
 * can be cut from it. --cli-start-ms holds each Claude Code session in "starting" that long, as
 * a real config with MCP servers and plugins does. A brand-new config starts in about 250 ms.
 *
 * Headless Chromium paints with SwiftShader, so the frame times here show main-thread stalls, not
 * what a GPU would hold. The checks are about what a frame shows: a control state that lasts a
 * few frames (a blink), a row that moves one way and then back (a bounce), a popup that appears
 * without easing in.
 *
 * Evidence under --out:
 *
 *   NN-*.png        a screenshot after each scenario
 *   frames/*.json   every sampled frame of each scenario
 *   video/*.webm, video-marks.json   the recording, and each scenario's start and end in it
 *                   in milliseconds (--video)
 *   dev.log         dev runner, server, and web output
 *   summary.json    each scenario's measurements, and the checks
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

const { out, values: flags } = parseE2eArgs(
  "--out <dir> [--only <scenario>] [--video] [--cli-start-ms <ms>]",
  {
    only: { type: "string" },
    video: { type: "boolean" },
    "cli-start-ms": { type: "string" },
  },
);
/** How long each Claude Code session takes to start, as with a config full of MCP servers. */
const cliStartMs = Number(flags["cli-start-ms"] ?? 0);
const home = NodePath.join(out, "home");
const workspace = NodePath.join(out, "bracket-rig");
const requestLog = NodePath.join(out, "gateway-requests.log");
const THREAD_TITLE = "Motion fixture";
const OTHER_THREAD_TITLE = "Other chat";
const TURNS = 8;
/** Starts every prompt this script sends, so the gateway can tell a turn from any other request. */
const PROMPT_MARK = "MOTION:";

const paragraph = (turn: number, index: number) =>
  `Paragraph ${index} of answer ${turn}. The bracket carries the load through both flanges, so the hole spacing and the plate thickness have to change together or the bolts end up in shear.`;
const assistantText = (turn: number) =>
  [1, 2, 3].map((index) => paragraph(turn, index)).join("\n\n");
const THINKING =
  "The user wants to know whether the bracket still fits. I should check the flange spacing first.";
const NEW_THREAD_REPLY = [1, 2].map((index) => paragraph(97, index)).join("\n\n");
const LONG_REPLY = Array.from({ length: 14 }, (_, index) => paragraph(99, index + 1)).join("\n\n");

/** Writes one local CAD project and two finished chats into the state database. */
const seedChats = async () => {
  NodeFS.mkdirSync(workspace, { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
    NodePath.join(workspace, "bracket.step"),
  );
  const layer = OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(makeSqlitePersistenceLive(NodePath.join(home, "userdata", "state.sqlite"))),
    Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "motion-seed-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const dispatch = (command: OrchestrationCommand) => runtime.runPromise(engine.dispatch(command));
  let sequence = 0;
  const commandId = () => CommandId.make(`motion-seed-${++sequence}`);
  const at = () => new Date(Date.UTC(2026, 11, 1, 12, 0, sequence)).toISOString();
  const projectId = ProjectId.make("motion-project");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-haiku-4-5",
  };
  await dispatch({
    type: "project.local-cad.create",
    commandId: commandId(),
    projectId,
    title: "Motion project",
    workspaceRoot: workspace,
    defaultModelSelection: modelSelection,
    localCadSource: { filePath: "bracket.step" },
    createdAt: at(),
  });
  /** Message, turn, and thread ids start with `prefix`, so two chats never share one. */
  const seedThread = async (prefix: string, title: string, turns: number) => {
    const threadId = ThreadId.make(`${prefix}thread`);
    await dispatch({
      type: "thread.create",
      commandId: commandId(),
      threadId,
      projectId,
      title,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: at(),
    });
    for (let turn = 1; turn <= turns; turn++) {
      const userMessageId = MessageId.make(`${prefix}user-${turn}`);
      const assistantMessageId = MessageId.make(`${prefix}assistant-${turn}`);
      const turnId = TurnId.make(`${prefix}turn-${turn}`);
      await dispatch({
        type: "thread.turn.start",
        commandId: commandId(),
        threadId,
        message: {
          messageId: userMessageId,
          role: "user",
          text: `Question ${turn}: does the bracket still fit after the change?`,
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
        delta: assistantText(turn),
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
    }
  };
  await seedThread("other-", OTHER_THREAD_TITLE, 6);
  await seedThread("", THREAD_TITLE, TURNS);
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

/** True for a turn's own request: its last message has a text block that starts with the mark. */
const endsWithPrompt = (body: MessagesRequest) => {
  const content = body.messages?.at(-1)?.content ?? [];
  const texts = typeof content === "string" ? [content] : content.map((block) => block.text);
  return texts.some((text) => text?.trim().startsWith(PROMPT_MARK));
};

/** True for the server's request for a chat title, answered through StructuredOutput. */
const asksForTitle = (body: MessagesRequest) => {
  const content = body.messages?.at(-1)?.content ?? [];
  return (
    body.tools?.some((tool) => tool.name === "StructuredOutput") === true &&
    (typeof content === "string" || content.every((block) => block.type !== "tool_result"))
  );
};

interface Gateway {
  readonly url: string;
  /** Resolves once a turn's request is open at the gateway. */
  readonly turnOpen: () => Promise<void>;
  /**
   * Sends the open turn a thinking block, as a model with extended thinking opens its reply,
   * a few characters per delta, `delayMs` apart. Call it before `stream`.
   */
  readonly think: (text: string, delayMs?: number) => Promise<void>;
  /** Streams `text` to the open turn, a few characters per delta, `delayMs` apart. */
  readonly stream: (text: string, delayMs?: number) => Promise<void>;
  /** Ends the open turn's reply, which ends the turn unless a steer is waiting. */
  readonly finish: () => void;
  readonly close: () => Promise<void>;
}

/**
 * A stand-in for Anthropic's Messages API. A turn's request is held open and fed by `stream`
 * until `finish`. The next turn's request is held the same way. A request for a chat title gets
 * the title the chat already has, and anything else a short answer.
 */
const startGateway = async (): Promise<Gateway> => {
  type Send = (event: string, data: Record<string, unknown>) => void;
  /** The held turn. Its text block opens at the first text, after any thinking block. */
  let turn:
    | {
        think: (text: string) => void;
        endThinking: () => void;
        text: (text: string) => void;
        end: () => void;
      }
    | undefined;
  const textDelta = (text: string, index = 0) => ({
    type: "content_block_delta",
    index,
    delta: { type: "text_delta", text },
  });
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
      const end = (stopReason = "end_turn", index = 0) => {
        send("content_block_stop", { type: "content_block_stop", index });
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
      const startBlock = (index: number, content_block: Record<string, unknown>) =>
        send("content_block_start", { type: "content_block_start", index, content_block });
      if (isTurn) {
        let index = 0;
        let block: "thinking" | "text" | undefined;
        const openText = () => {
          if (block === "text") return;
          if (block === "thinking") turnRef.endThinking();
          startBlock(index, { type: "text", text: "" });
          block = "text";
        };
        const turnRef = {
          think: (text: string) => {
            if (block === undefined) {
              startBlock(index, { type: "thinking", thinking: "", signature: "" });
              block = "thinking";
            }
            send("content_block_delta", {
              type: "content_block_delta",
              index,
              delta: { type: "thinking_delta", thinking: text },
            });
          },
          endThinking: () => {
            send("content_block_delta", {
              type: "content_block_delta",
              index,
              delta: { type: "signature_delta", signature: "motion-fixture" },
            });
            send("content_block_stop", { type: "content_block_stop", index });
            index += 1;
            block = undefined;
          },
          text: (text: string) => {
            openText();
            send("content_block_delta", textDelta(text, index));
          },
          end: () => {
            turn = undefined;
            openText();
            end("end_turn", index);
          },
        };
        turn = turnRef;
        return;
      }
      startBlock(0, { type: "text", text: "" });
      send("content_block_delta", textDelta("ok"));
      end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The gateway did not bind");
  const open = () => waitFor("a turn's request at the gateway", () => turn, 120_000);
  return {
    url: `http://127.0.0.1:${address.port}`,
    turnOpen: async () => {
      await open();
    },
    think: async (text, delayMs = 10) => {
      const held = await open();
      for (let at = 0; at < text.length; at += 4) {
        held.think(text.slice(at, at + 4));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    },
    stream: async (text, delayMs = 10) => {
      const held = await open();
      for (let at = 0; at < text.length; at += 4) {
        held.text(text.slice(at, at + 4));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    },
    finish: () => turn?.end(),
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
  if (cliStartMs > 0) {
    // A `claude` ahead of the real one on PATH that waits before a session starts. Probes such as
    // --version run at once.
    const bin = NodePath.join(out, "slow-claude");
    const real = NodeChildProcess.execFileSync("which", ["claude"], { encoding: "utf8" }).trim();
    NodeFS.mkdirSync(bin, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(bin, "claude"),
      `#!/bin/sh\ncase "$*" in *stream-json*) sleep ${cliStartMs / 1000} ;; esac\nexec "${real}" "$@"\n`,
      { mode: 0o755 },
    );
    env.PATH = `${bin}${NodePath.delimiter}${env.PATH ?? ""}`;
  }
  return { ...env, ANTHROPIC_AUTH_TOKEN: "motion-fixture" };
};

/**
 * Installs `window.__motion` in the page. `start()` records a frame after every paint until
 * `stop()` returns them. The page script is plain text because this package has no DOM types.
 */
const SAMPLER = String.raw`
(() => {
  const ACTIONS = ["Send message", "Sending", "Steer", "Stop generation", "Connecting"];
  const POPUPS =
    '[data-slot$="-popup"], [data-slot$="-backdrop"], [data-slot="dialog-panel"], [role="dialog"], [role="menu"], [role="listbox"]';
  const form = () => document.querySelector('[data-chat-composer-form="true"]');
  /** An element's opacity as painted: its own times every ancestor's. */
  const paintedOpacity = (element) => {
    let opacity = 1;
    for (let node = element; node instanceof Element; node = node.parentElement) {
      opacity *= Number(getComputedStyle(node).opacity);
    }
    return Math.round(opacity * 100) / 100;
  };
  // The timeline's scroller, even when a short chat does not overflow it.
  const scrollerOf = (row) => row.closest(".chat-timeline-scroller");
  const action = (root) => {
    const button = Array.from(root.querySelectorAll("button")).find((candidate) =>
      ACTIONS.includes(candidate.getAttribute("aria-label") ?? ""),
    );
    if (!button) return null;
    const icon = button.querySelector('[role="status"]') ? "spinner" : "glyph";
    return [button.getAttribute("aria-label"), button.disabled ? "disabled" : "enabled", icon, paintedOpacity(button)].join("|");
  };
  const picker = (root) => {
    const button = root.querySelector('button[aria-label="Change model and reasoning"]');
    return button ? [button.disabled ? "disabled" : "enabled", paintedOpacity(button)].join("|") : null;
  };
  const sample = () => {
    const root = form();
    const all = Array.from(document.querySelectorAll("[data-timeline-row-id]"));
    const scroller = all.length > 0 ? scrollerOf(all[all.length - 1]) : null;
    const composerBox = root ? root.getBoundingClientRect() : null;
    const view = scroller ? scroller.getBoundingClientRect() : null;
    const rows = [];
    for (const row of all) {
      const rect = row.getBoundingClientRect();
      if (rect.height === 0 || !view || rect.bottom < view.top || rect.top > view.bottom) continue;
      rows.push({
        id: row.getAttribute("data-timeline-row-id"),
        kind: row.getAttribute("data-timeline-row-kind"),
        role: row.getAttribute("data-message-role"),
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
        // A row's entrance animates the element inside it.
        opacity: paintedOpacity(row.firstElementChild ?? row),
      });
    }
    const popups = [];
    for (const popup of document.querySelectorAll(POPUPS)) {
      const rect = popup.getBoundingClientRect();
      const style = getComputedStyle(popup);
      popups.push({
        slot: popup.getAttribute("data-slot") ?? popup.getAttribute("role"),
        opacity: paintedOpacity(popup),
        transform: style.transform === "none" ? "" : style.transform,
        scale: style.scale === "none" ? "" : style.scale,
        translate: style.translate === "none" ? "" : style.translate,
        top: Math.round(rect.top),
        height: Math.round(rect.height),
      });
    }
    return {
      t: Math.round(performance.now() * 10) / 10,
      path: location.pathname,
      action: root ? action(root) : null,
      picker: root ? picker(root) : null,
      composerTop: composerBox ? Math.round(composerBox.top) : null,
      composerHeight: composerBox ? Math.round(composerBox.height) : null,
      scrollTop: scroller ? Math.round(scroller.scrollTop) : null,
      scrollHeight: scroller ? scroller.scrollHeight : null,
      rows,
      popups,
    };
  };
  let frames = [];
  let running = false;
  // An animation frame callback runs before that frame's layout, so a read there can see state
  // that is never painted. A task posted from one runs after the frame paints.
  const afterPaint = new MessageChannel();
  afterPaint.port1.onmessage = () => {
    if (!running) return;
    frames.push(sample());
    requestAnimationFrame(tick);
  };
  const tick = () => {
    if (running) afterPaint.port2.postMessage(null);
  };
  window.__motion = {
    sample,
    start: () => {
      frames = [];
      running = true;
      requestAnimationFrame(tick);
    },
    stop: () => {
      running = false;
      return frames;
    },
  };
})();
`;

interface RowFrame {
  readonly id: string | null;
  readonly kind: string | null;
  readonly role: string | null;
  readonly top: number;
  readonly bottom: number;
  readonly opacity: number;
}
interface PopupFrame {
  readonly slot: string | null;
  readonly opacity: number;
  readonly transform: string;
  readonly scale: string;
  readonly translate: string;
  readonly top: number;
  readonly height: number;
}
interface Frame {
  readonly t: number;
  readonly path: string;
  readonly action: string | null;
  readonly picker: string | null;
  readonly composerTop: number | null;
  readonly composerHeight: number | null;
  readonly scrollTop: number | null;
  readonly scrollHeight: number | null;
  readonly rows: ReadonlyArray<RowFrame>;
  readonly popups: ReadonlyArray<PopupFrame>;
}

/** One value held over consecutive frames. */
interface Run<Value> {
  readonly value: Value;
  /** From this run's first frame to the next run's first frame. 0 for the last run. */
  readonly ms: number;
  readonly frames: number;
}

/** Collapses a per-frame value into the runs it was held for. */
const runsOf = <Value>(frames: ReadonlyArray<Frame>, read: (frame: Frame) => Value) => {
  const runs: { value: Value; start: number; frames: number }[] = [];
  for (const frame of frames) {
    const value = read(frame);
    const last = runs.at(-1);
    if (last && last.value === value) last.frames += 1;
    else runs.push({ value, start: frame.t, frames: 1 });
  }
  return runs.map(
    (run, index): Run<Value> => ({
      value: run.value,
      ms: Math.round((runs[index + 1]?.start ?? run.start) - run.start),
      frames: run.frames,
    }),
  );
};

/** The runs between the first and the last that lasted under `ms`: states that only blinked. */
const blinks = <Value>(runs: ReadonlyArray<Run<Value>>, ms: number) =>
  runs.slice(1, -1).filter((run) => run.ms < ms);

/** How a number moved over the frames it was present in. */
interface Travel {
  readonly from: number | null;
  readonly to: number | null;
  /** Frames in which the value differed from the frame before. */
  readonly steps: number;
  /** The largest change between two frames. */
  readonly largestStep: number;
  /** Times the value turned around by more than 2px. */
  readonly reversals: number;
  /** The furthest the value went past where it ended up, in the direction it first moved. */
  readonly overshoot: number;
}

const travelOf = (values: ReadonlyArray<number | null>): Travel => {
  const present = values.filter((value): value is number => value !== null);
  let steps = 0;
  let largestStep = 0;
  let reversals = 0;
  let direction = 0;
  let turnedAt = present[0] ?? 0;
  for (let index = 1; index < present.length; index++) {
    const delta = (present[index] ?? 0) - (present[index - 1] ?? 0);
    if (delta === 0) continue;
    steps += 1;
    largestStep = Math.max(largestStep, Math.abs(delta));
    const sign = Math.sign(delta);
    if (direction !== 0 && sign !== direction) {
      // A turn counts once the value has come back more than 2px from where it turned.
      if (Math.abs((present[index] ?? 0) - turnedAt) > 2) {
        reversals += 1;
        direction = sign;
        turnedAt = present[index - 1] ?? 0;
      }
    } else {
      direction = sign;
      turnedAt = present[index] ?? 0;
    }
  }
  const from = present[0] ?? null;
  const to = present.at(-1) ?? null;
  const extreme =
    from === null || to === null
      ? 0
      : to <= from
        ? to - Math.min(...present)
        : Math.max(...present) - to;
  return { from, to, steps, largestStep, reversals, overshoot: Math.max(0, extreme) };
};

/** Frame-to-frame times: how often the page missed a 60 Hz frame while recording. */
const cadenceOf = (frames: ReadonlyArray<Frame>) => {
  const gaps = frames.slice(1).map((frame, index) => frame.t - (frames[index]?.t ?? frame.t));
  const sorted = gaps.toSorted((a, b) => a - b);
  return {
    frames: frames.length,
    medianMs: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0),
    p95Ms: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
    worstMs: Math.round(sorted.at(-1) ?? 0),
    over34Ms: gaps.filter((gap) => gap > 34).length,
  };
};

const rowTop = (frame: Frame, match: (row: RowFrame) => boolean) =>
  frame.rows.findLast(match)?.top ?? null;

await runE2e(out, async (run) => {
  if (NodeChildProcess.spawnSync("claude", ["--version"]).status !== 0)
    throw new Error("`claude` is not on PATH. This run needs Claude Code to carry the replies.");
  await seedChats();
  const gateway = await startGateway();
  run.defer(gateway.close);
  const app = await run.startDevApp({ home, env: serverEnv(gateway.url) });
  const browser = await run.launchChromium();
  const viewport = { width: 1440, height: 900 };
  const context = await browser.newContext({
    viewport,
    ...(flags.video ? { recordVideo: { dir: NodePath.join(out, "video"), size: viewport } } : {}),
  });
  run.defer(() => context.close());
  const page = await context.newPage();
  // The recording starts with the page. Each scenario's place in it, for cutting clips.
  const videoStartedAt = Date.now();
  const videoMarks: { name: string; fromMs: number; toMs: number }[] = [];
  let sampledFromMs = 0;
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const step = run.screenshotSteps(page);
  NodeFS.mkdirSync(NodePath.join(out, "frames"), { recursive: true });

  const composer = page
    .locator('[data-chat-composer-form="true"] [contenteditable="true"]')
    .first();
  const stop = page.getByRole("button", { name: "Stop generation" });
  const wants = (name: string) => flags.only === undefined || flags.only === name;
  const start = () => {
    sampledFromMs = Date.now() - videoStartedAt;
    return page.evaluate("window.__motion.start()");
  };
  /** Stops the sampler and saves the scenario's frames. */
  const record = async (name: string) => {
    const frames = (await page.evaluate("window.__motion.stop()")) as Frame[];
    videoMarks.push({ name, fromMs: sampledFromMs, toMs: Date.now() - videoStartedAt });
    if (flags.video)
      NodeFS.writeFileSync(
        NodePath.join(out, "video-marks.json"),
        `${JSON.stringify(videoMarks, null, 2)}\n`,
      );
    NodeFS.writeFileSync(
      NodePath.join(out, "frames", `${name}.json`),
      `${JSON.stringify(frames, null, 1)}\n`,
    );
    return frames;
  };
  /** Types a prompt and returns its text, which is also what the sent bubble shows. */
  const typePrompt = async (label: string) => {
    const prompt = `${PROMPT_MARK} ${label}`;
    await composer.click();
    await page.keyboard.type(prompt);
    return prompt;
  };
  const sentRow = (prompt: string) =>
    page.locator('[data-message-role="user"]').filter({ hasText: prompt }).last();
  /** How long each send waited for the server before Stop showed, by scenario. */
  const sendAckMs: Record<string, number> = {};
  /** Clicks Send, waits for Stop, and records how long the composer waited in between. */
  const sendAndTime = async (name: string) => {
    await start();
    await page.getByRole("button", { name: "Send message" }).click();
    await stop.waitFor({ timeout: 120_000 });
    const frames = await record(`${name}-send`);
    const waiting = runsOf(frames, (frame) => frame.action?.split("|")[0] ?? null).filter(
      (run) => run.value === "Sending",
    );
    sendAckMs[name] = waiting.reduce((sum, run) => sum + run.ms, 0);
  };
  /** Ends the running turn and waits until the composer is idle again. */
  const endTurn = async () => {
    gateway.finish();
    await stop.waitFor({ state: "detached", timeout: 120_000 });
    await page.waitForTimeout(800);
  };

  await step("opened-chat", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2_000 })
      .catch(() => {});
    await page.getByText(THREAD_TITLE, { exact: true }).first().click({ timeout: 30_000 });
    await page.locator(`[data-message-id="assistant-${TURNS}"]`).waitFor({ timeout: 30_000 });
    await composer.waitFor({ timeout: 30_000 });
    await page.evaluate(SAMPLER);
    await page.waitForTimeout(1_000);
  });

  if (wants("send")) {
    let frames: Frame[] = [];
    let prompt = "";
    await step("send", async (page) => {
      // A message can't be sent while the project's first import runs, so wait for the button.
      prompt = await typePrompt("first question");
      const send = page.getByRole("button", { name: "Send message" });
      await waitFor("the send button to enable", async () =>
        (await send.isEnabled()) ? true : undefined,
      );
      await start();
      await send.click();
      await stop.waitFor({ timeout: 120_000 });
      await page.waitForTimeout(900);
      frames = await record("send");
    });
    const sentAt = frames.findIndex((frame) => frame.action !== frames[0]?.action);
    const after = frames.slice(Math.max(0, sentAt - 1));
    const actionRuns = runsOf(after, (frame) => frame.action);
    const pickerRuns = runsOf(after, (frame) => frame.picker);
    const sentId = await sentRow(prompt).getAttribute("data-timeline-row-id");
    const sentTravel = travelOf(after.map((frame) => rowTop(frame, (row) => row.id === sentId)));
    run.check(
      "sending shows no send button state for under 250 ms",
      blinks(actionRuns, 250).length === 0,
      { actionRuns },
    );
    run.check(
      "sending never dims the model picker for under 250 ms",
      blinks(pickerRuns, 250).length === 0,
      { pickerRuns },
    );
    run.check(
      "the sent message moves into place without turning back",
      sentTravel.reversals === 0,
      { sentTravel, cadence: cadenceOf(after) },
    );

    let ending: Frame[] = [];
    await step("quick-reply", async (page) => {
      await gateway.turnOpen();
      await start();
      await gateway.stream("Yes, it still fits.", 5);
      gateway.finish();
      await stop.waitFor({ state: "detached", timeout: 120_000 });
      await page.waitForTimeout(1_200);
      ending = await record("quick-reply");
    });
    const sentAtEnd = travelOf(ending.map((frame) => rowTop(frame, (row) => row.id === sentId)));
    const endActionRuns = runsOf(ending, (frame) => frame.action);
    // The turn has ended once Stop is gone. From a few frames before that, nothing may move.
    const endedAt = ending.findIndex((frame) => !frame.action?.startsWith("Stop generation"));
    const aroundEnd = ending.slice(Math.max(0, endedAt - 3));
    const sentAroundEnd = travelOf(
      aroundEnd.map((frame) => rowTop(frame, (row) => row.id === sentId)),
    );
    const replyAroundEnd = travelOf(
      aroundEnd.map((frame) => rowTop(frame, (row) => row.role === "assistant")),
    );
    run.check("a quick reply moves the sent message one way only", sentAtEnd.reversals === 0, {
      sentAtEnd,
      endActionRuns,
      cadence: cadenceOf(ending),
    });
    run.check(
      "nothing moves when a quick reply's turn ends",
      endedAt > 0 && sentAroundEnd.steps === 0 && replyAroundEnd.steps === 0,
      { sentAroundEnd, replyAroundEnd },
    );
    // The reply's row: the last assistant row, from the first frame it is in.
    const replyOpacity = runsOf(
      ending.filter((frame) => frame.rows.at(-1)?.role === "assistant"),
      (frame) => frame.rows.at(-1)?.opacity ?? null,
    );
    const fadeMs = replyOpacity.slice(0, -1).reduce((sum, run) => sum + run.ms, 0);
    run.check(
      "a reply fades in when it first appears",
      (replyOpacity[0]?.value ?? 1) < 1 && replyOpacity.at(-1)?.value === 1 && fadeMs <= 300,
      { fadeMs, replyOpacity: replyOpacity.slice(0, 16) },
    );
    run.check(
      "the turn ending shows no send button state for under 250 ms",
      blinks(endActionRuns, 250).length === 0,
      { endActionRuns },
    );
  }

  if (wants("long-stream")) {
    let streaming: Frame[] = [];
    let ending: Frame[] = [];
    let prompt = "";
    await step("long-stream", async (page) => {
      prompt = await typePrompt("long answer please");
      await sendAndTime("long-stream");
      await gateway.turnOpen();
      await page.waitForTimeout(600);
      await start();
      await gateway.stream(LONG_REPLY, 8);
      await page.waitForTimeout(400);
      streaming = await record("long-stream");
    });
    await step("long-stream-ended", async (page) => {
      await start();
      gateway.finish();
      await stop.waitFor({ state: "detached", timeout: 120_000 });
      await page.waitForTimeout(1_200);
      ending = await record("long-stream-ended");
    });
    const scroll = travelOf(streaming.map((frame) => frame.scrollTop));
    const sentId = await sentRow(prompt).getAttribute("data-timeline-row-id");
    const lastText = (frame: Frame) => rowTop(frame, (row) => row.role === "assistant");
    const endTravel = travelOf(ending.map(lastText));
    // In some runs the server stamps a reply earlier than its prompt. The reply then renders
    // above the prompt, and the checks below fail for that reason.
    const order = ending.at(-1)?.rows.map((row) => row.id) ?? [];
    const replyId = await page
      .locator('[data-message-role="assistant"]')
      .filter({ hasText: "Paragraph 14 of answer 99" })
      .last()
      .getAttribute("data-timeline-row-id");
    run.check(
      "the long reply renders below its prompt",
      !order.includes(sentId) || order.indexOf(replyId) > order.indexOf(sentId),
      { order, sentId, replyId },
    );
    run.check("a long reply scrolls one way while it streams", scroll.reversals === 0, {
      scroll,
      cadence: cadenceOf(streaming),
      sentTravel: travelOf(streaming.map((frame) => rowTop(frame, (row) => row.id === sentId))),
    });
    run.check("a long reply's text stays put when its turn ends", endTravel.steps === 0, {
      endTravel,
      cadence: cadenceOf(ending),
    });
  }

  if (wants("steer")) {
    let frames: Frame[] = [];
    let steer = "";
    await step("steer", async (page) => {
      await typePrompt("start a turn to steer");
      await sendAndTime("steer");
      await gateway.turnOpen();
      await gateway.stream(`${paragraph(98, 1)}\n\n${paragraph(98, 2)}`, 5);
      await page.waitForTimeout(600);
      steer = await typePrompt("steer it this way");
      const send = page.getByRole("button", { name: "Steer" });
      await send.waitFor({ timeout: 10_000 });
      await start();
      await send.click();
      await sentRow(steer).waitFor({ timeout: 30_000 });
      await page.waitForTimeout(1_200);
      frames = await record("steer");
    });
    const steerId = await sentRow(steer).getAttribute("data-timeline-row-id");
    const steerTravel = travelOf(frames.map((frame) => rowTop(frame, (row) => row.id === steerId)));
    const actionRuns = runsOf(frames, (frame) => frame.action);
    run.check("a steer moves into place without turning back", steerTravel.reversals === 0, {
      steerTravel,
      actionRuns,
      cadence: cadenceOf(frames),
    });
    run.check(
      "steering shows no send button state for under 250 ms",
      blinks(actionRuns, 250).length === 0,
      { actionRuns },
    );
    await step("steer-ended", async () => {
      // The steer is a second request once the first reply ends.
      gateway.finish();
      await gateway.turnOpen().catch(() => {});
      await gateway.stream("Steered.", 5).catch(() => {});
      await endTurn();
    });
  }

  if (wants("thread-switch")) {
    let away: Frame[] = [];
    let back: Frame[] = [];
    await step("thread-switch-away", async (page) => {
      await start();
      await page.getByText(OTHER_THREAD_TITLE, { exact: true }).first().click();
      await page.locator('[data-message-id="other-assistant-6"]').waitFor({ timeout: 30_000 });
      await page.waitForTimeout(600);
      away = await record("thread-switch-away");
    });
    await step("thread-switch-back", async (page) => {
      await start();
      await page.getByText(THREAD_TITLE, { exact: true }).first().click();
      await page.locator(`[data-message-id="assistant-${TURNS}"]`).waitFor({ timeout: 30_000 });
      await page.waitForTimeout(600);
      back = await record("thread-switch-back");
    });
    for (const [name, frames] of [
      ["to another chat", away],
      ["back to the first chat", back],
    ] as const) {
      const switchedAt = frames.findIndex((frame) => frame.path !== frames[0]?.path);
      const after = frames.slice(Math.max(0, switchedAt));
      const blank = after.filter((frame) => frame.rows.length === 0).length;
      const lastRow = travelOf(after.map((frame) => frame.rows.at(-1)?.bottom ?? null));
      run.check(
        `switching ${name} paints rows within 2 frames and holds them still`,
        // Positions are whole pixels here, so a 1px step is rounding, not movement.
        blank <= 2 && lastRow.largestStep <= 1,
        { blankFrames: blank, lastRow, cadence: cadenceOf(after) },
      );
    }
  }

  if (wants("popups")) {
    /**
     * Opens a popup with `open`, waits for `ready`, closes it with Escape, and reports how each
     * popup element that showed came and went: the time from its first frame to full opacity,
     * and from its last full frame to its last frame. 0 means it appeared or vanished in a frame.
     */
    const popup = async (name: string, ready: string, open: (page: Page) => Promise<unknown>) => {
      let frames: Frame[] = [];
      await step(`popup-${name}`, async (page) => {
        await start();
        await open(page);
        await page.locator(ready).first().waitFor({ timeout: 10_000 });
        await page.waitForTimeout(500);
        await page.keyboard.press("Escape");
        await page.locator(ready).first().waitFor({ state: "detached", timeout: 10_000 });
        await page.waitForTimeout(300);
        frames = await record(`popup-${name}`);
      });
      const slots = [
        ...new Set(frames.flatMap((frame) => frame.popups.map((popup) => popup.slot))),
      ];
      const motion = slots.map((slot) => {
        const shown = frames.map((frame) => frame.popups.find((popup) => popup.slot === slot));
        const first = shown.findIndex((found) => found !== undefined);
        const last = shown.findLastIndex((found) => found !== undefined);
        const settled = shown.findIndex(
          (found) => found?.opacity === 1 && (found.scale === "" || found.scale === "1"),
        );
        const lastSettled = shown.findLastIndex(
          (found) => found?.opacity === 1 && (found.scale === "" || found.scale === "1"),
        );
        const at = (index: number) => frames[index]?.t ?? 0;
        return {
          slot,
          enterMs: settled < 0 ? null : Math.round(at(settled) - at(first)),
          exitMs: lastSettled < 0 ? null : Math.round(at(last) - at(lastSettled)),
          framesShown: last - first + 1,
        };
      });
      // Backdrops and hover tooltips are reported, not checked.
      const eased = motion.filter(
        (entry) => !entry.slot?.endsWith("-backdrop") && entry.slot !== "tooltip-popup",
      );
      run.check(
        `the ${name} eases in and out`,
        eased.length > 0 &&
          eased.every((entry) => (entry.enterMs ?? 0) > 0 && (entry.exitMs ?? 0) > 0),
        { motion, cadence: cadenceOf(frames) },
      );
    };
    await popup("model-picker", '[data-slot="menu-popup"]', (page) =>
      page.getByRole("button", { name: "Change model and reasoning" }).click(),
    );
    await popup("add-project-dialog", '[role="dialog"]', (page) =>
      page.getByRole("button", { name: "Add project" }).first().click(),
    );
    await popup("settings", '[role="dialog"][aria-label="Settings"]', (page) =>
      page.getByRole("button", { name: "Settings", exact: true }).first().click(),
    );
  }

  // Last: the fixture names every new chat THREAD_TITLE, so the scenarios that open the seeded
  // chat by its title must run first.
  if (wants("new-thread")) {
    let frames: Frame[] = [];
    await step("new-thread", async (page) => {
      await page.getByTestId("new-thread-button").first().click({ force: true });
      await page.waitForURL(/\/draft\//, { timeout: 30_000 });
      await composer.waitFor({ timeout: 30_000 });
      await page.waitForTimeout(800);
      await typePrompt("a question in a new chat");
      const send = page.getByRole("button", { name: "Send message" });
      await waitFor("the send button to enable", async () =>
        (await send.isEnabled()) ? true : undefined,
      );
      await start();
      await send.click();
      await gateway.turnOpen();
      // The model thinks before it writes, long enough for the Thinking row to settle in.
      await page.waitForTimeout(2_000);
      await gateway.think(THINKING, 15);
      await gateway.stream(NEW_THREAD_REPLY, 15);
      await page.waitForTimeout(300);
      gateway.finish();
      await stop.waitFor({ state: "detached", timeout: 120_000 });
      await page.waitForTimeout(1_200);
      frames = await record("new-thread");
    });
    // From the first frame the sent message shows to the first frame of the reply. The draft
    // view hands the chat over to the thread's own view in this stretch.
    const sentAt = frames.findIndex((frame) => frame.rows.some((row) => row.role === "user"));
    const replyAt = frames.findIndex((frame) => frame.rows.some((row) => row.role === "assistant"));
    const thinking = frames.slice(Math.max(0, sentAt), replyAt < 0 ? undefined : replyAt);
    const handedOver = thinking.some((frame) => frame.path !== thinking[0]?.path);
    const workingRow = (frame: Frame) => frame.rows.find((row) => row.kind === "working");
    const withoutWorking = thinking.filter((frame) => workingRow(frame) === undefined).length;
    const workingHeights = [
      ...new Set(
        thinking.map((frame) => (workingRow(frame)?.bottom ?? 0) - (workingRow(frame)?.top ?? 0)),
      ),
    ];
    // Once Sending shows, the button turns into Stop with nothing in between.
    const actionRuns = runsOf(
      thinking.slice(thinking.findIndex((frame) => frame.action?.startsWith("Sending"))),
      (frame) => frame.action?.split("|")[0] ?? null,
    );
    const sentTravel = travelOf(
      frames.slice(Math.max(0, sentAt)).map((frame) => rowTop(frame, (row) => row.role === "user")),
    );
    const firstReply = frames[replyAt]?.rows.find((row) => row.role === "assistant");
    run.check("the new chat hands over to its own page before the reply", handedOver, {
      paths: [...new Set(thinking.map((frame) => frame.path))],
    });
    run.check(
      "the Working row stays on screen, at one height, until the reply",
      thinking.length > 0 && withoutWorking === 0 && workingHeights.length === 1,
      { frames: thinking.length, withoutWorking, workingHeights },
    );
    run.check(
      "the send button turns into Stop without showing Send again",
      actionRuns.map((run) => run.value).join(">") === "Sending>Stop generation",
      { actionRuns },
    );
    run.check("the first message stays where it first showed", sentTravel.steps === 0, {
      sentTravel,
    });
    run.check(
      "the first reply shows in the Thinking line's place without a blank frame",
      firstReply !== undefined && firstReply.opacity >= 0.5,
      { firstReply, cadence: cadenceOf(frames) },
    );
  }

  console.log("Send acknowledgement times (ms):", sendAckMs);
  NodeFS.writeFileSync(
    NodePath.join(out, "send-ack-ms.json"),
    `${JSON.stringify(sendAckMs, null, 2)}\n`,
  );
  run.check("the page logged no errors", pageErrors.length === 0, { pageErrors });
});
