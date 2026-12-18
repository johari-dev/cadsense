// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check that the chat minimap previews the right turn and jumps to it. Seeds a finished
 * chat into a fresh data directory, starts the dev server and web app on it, and drives headless
 * Chromium over the minimap on the chat's left edge.
 *
 * Each turn has a user message and two assistant messages: a short commentary message, then the
 * final reply. Both texts carry runs of spaces and newlines. A preview must show the user message
 * and the final reply, whitespace collapsed, and never the commentary.
 *
 *   node apps/server/scripts/chat-minimap-e2e.ts --out .cadsense/e2e/chat-minimap-$(date +%s)
 *
 * The chat opens on its latest turns, which may leave out the oldest seeded turn, so each check
 * names its turn by the "Question N" its preview shows. Checks, in the order they run:
 *   - the minimap has a strip for each loaded user message, in order: strip k previews turn
 *     first + k
 *   - hovering a strip opens the same preview the keyboard opens for it
 *   - for the first, a middle, and the next-to-last strip, chosen with the arrow keys, the preview
 *     shows that turn's user message and final reply, and Enter scrolls that user message to the
 *     top of the chat once the scroll settles
 *   - the page logged no errors
 *
 * No provider account is used. Evidence under --out: NN-*.png after each step,
 * preview-strip-K.png with each keyboard preview open, dev.log, and summary.json.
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
import { parseE2eArgs, repo, runE2e } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const home = NodePath.join(out, "home");
const THREAD_TITLE = "Minimap fixture";
/** Under the 10 user turns a chat loads on open. */
const TURNS = 9;

const userText = (turn: number) =>
  `Question ${turn}:  does the\n  roller   still clear the bumper?`;
const commentaryText = (turn: number) => `Commentary ${turn}: checking the clearance now.`;
/** Taller than the chat, so a jump can bring any turn but the last to the top. */
const finalText = (turn: number) =>
  `Answer ${turn}.\n\nThe roller   clears the bumper by ${turn} mm.\n- Belt path checked\n\n` +
  `${"The side plates keep the roller square to the frame, and the belt tension holds. ".repeat(40)}\n`;
/** What the preview shows: the text with every whitespace run collapsed to one space. */
const compact = (text: string) => text.replace(/\s+/g, " ").trim();

/** Writes one project and a finished chat into the state database the dev server opens. */
const seedChat = async () => {
  // The sidebar lists only projects with CAD, so the chat lives in a local CAD project.
  const workspace = NodePath.join(out, "intake");
  NodeFS.mkdirSync(workspace, { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp"),
    NodePath.join(workspace, "intake.step"),
  );
  const layer = OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    // The dev runner's --home-dir is an explicit base dir, whose state lives under userdata/.
    Layer.provide(makeSqlitePersistenceLive(NodePath.join(home, "userdata", "state.sqlite"))),
    Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "chat-minimap-seed-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  let clock = Date.parse("2026-11-01T12:00:00.000Z");
  const at = () => new Date((clock += 1000)).toISOString();
  let commands = 0;
  const dispatch = (command: OrchestrationCommand) => runtime.runPromise(engine.dispatch(command));
  const commandId = () => CommandId.make(`seed-${++commands}`);
  const projectId = ProjectId.make("minimap-project");
  const threadId = ThreadId.make("thread");
  const modelSelection = { instanceId: ProviderInstanceId.make("claude"), model: "claude-haiku" };

  await dispatch({
    type: "project.local-cad.create",
    commandId: commandId(),
    projectId,
    title: "Minimap project",
    workspaceRoot: workspace,
    defaultModelSelection: modelSelection,
    localCadSource: { filePath: "intake.step" },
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
  for (let turn = 1; turn <= TURNS; turn++) {
    const userMessageId = MessageId.make(`user-${turn}`);
    const turnId = TurnId.make(`turn-${turn}`);
    await dispatch({
      type: "thread.turn.start",
      commandId: commandId(),
      threadId,
      message: { messageId: userMessageId, role: "user", text: userText(turn), attachments: [] },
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
    for (const [suffix, text] of [
      ["commentary", commentaryText(turn)],
      ["final", finalText(turn)],
    ] as const) {
      const messageId = MessageId.make(`assistant-${suffix}-${turn}`);
      await dispatch({
        type: "thread.message.assistant.delta",
        commandId: commandId(),
        threadId,
        messageId,
        delta: text,
        turnId,
        createdAt: at(),
      });
      await dispatch({
        type: "thread.message.assistant.complete",
        commandId: commandId(),
        threadId,
        messageId,
        turnId,
        createdAt: at(),
      });
    }
    await dispatch({
      type: "thread.turn.lifecycle.settle",
      commandId: commandId(),
      threadId,
      turnId,
    });
  }
  await runtime.dispose();
};

/**
 * A page expression that waits until the chat's scroll stops moving for 10 frames, then returns
 * the distance from the message's top to the scroller's top, or null when the message is not
 * rendered. Plain text because this package has no DOM types.
 */
const settledRowTop = (messageId: string) => `new Promise((resolve) => {
  let el = document.querySelector('[data-timeline-row-id]');
  while (el && !(el.scrollHeight > el.clientHeight
    && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
  let last = -1, still = 0;
  const tick = () => {
    const now = el ? el.scrollTop : 0;
    still = now === last ? still + 1 : 0;
    last = now;
    if (still < 10) return requestAnimationFrame(tick);
    const row = document.querySelector('[data-message-id="${messageId}"]');
    resolve(row && el ? Math.round(row.getBoundingClientRect().top - el.getBoundingClientRect().top) : null);
  };
  requestAnimationFrame(tick);
})`;

await runE2e(out, async (run) => {
  await seedChat();
  const app = await run.startDevApp({ home });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  run.defer(() => context.close());
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const step = run.screenshotSteps(page);

  const minimap = page.getByTestId("timeline-minimap");
  const rail = minimap.getByRole("button");
  const preview = minimap.locator("[data-minimap-preview]");
  const readPreview = async () => {
    await preview.waitFor({ timeout: 5_000 });
    const spans = preview.locator(":scope > span > span");
    return {
      user: (await spans.nth(0).textContent()) ?? "",
      assistant:
        (await spans
          .nth(1)
          .textContent()
          .catch(() => null)) ?? "",
    };
  };
  const expected = (turn: number) => ({
    user: compact(userText(turn)),
    assistant: compact(finalText(turn)),
  });

  await step("opened-chat", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2_000 })
      .catch(() => {});
    await page.getByText(THREAD_TITLE, { exact: true }).first().click({ timeout: 30_000 });
    await page.locator(`[data-message-id="assistant-final-${TURNS}"]`).waitFor({
      timeout: 30_000,
    });
    await minimap.waitFor({ state: "visible", timeout: 10_000 });
  });
  const strips = await minimap.locator("[data-minimap-strip]").count();
  /** The turn a preview belongs to, from its "Question N" user text. */
  const turnOf = (shown: { user: string }) => Number(/^Question (\d+):/.exec(shown.user)?.[1]);
  const matches = (shown: { user: string; assistant: string }) =>
    JSON.stringify(shown) === JSON.stringify(expected(turnOf(shown)));

  // Keyboard: focus opens a preview, Home moves to the first strip, ArrowDown one strip down.
  const keyboardPreview = async (strip: number) => {
    await rail.focus();
    await page.keyboard.press("Home");
    for (let i = 0; i < strip; i++) await page.keyboard.press("ArrowDown");
    return readPreview();
  };

  const first = await keyboardPreview(0);
  const firstTurn = turnOf(first);
  const last = await keyboardPreview(strips - 1);
  await rail.blur();
  run.check(
    "the minimap has a strip per loaded user message, in turn order",
    strips >= 5 && turnOf(last) === TURNS && turnOf(last) - firstTurn === strips - 1,
    { strips, seededTurns: TURNS, firstTurn, lastTurn: turnOf(last) },
  );

  const HOVER_STRIP = 3;
  let hovered = { user: "", assistant: "" };
  await step(`hovered-strip-${HOVER_STRIP}`, async () => {
    const box = await rail.boundingBox();
    if (!box) throw new Error("The minimap rail has no box");
    await page.mouse.move(box.x + 6, box.y + (box.height * HOVER_STRIP) / (strips - 1));
    hovered = await readPreview();
    return hovered;
  });
  run.check(
    "hovering a strip opens that turn's preview",
    matches(hovered) && turnOf(hovered) === firstTurn + HOVER_STRIP,
    { shown: hovered, expectedTurn: firstTurn + HOVER_STRIP },
  );
  await page.mouse.move(900, 450);

  // Up from the end to the first strip, then down twice. The last strip is skipped: the list ends
  // below it, so it cannot reach the top.
  for (const strip of [0, Math.floor(strips / 2), strips - 2]) {
    let result: { shown: { user: string; assistant: string }; rowTop: number | null } = {
      shown: { user: "", assistant: "" },
      rowTop: null,
    };
    await step(`jumped-from-strip-${strip}`, async () => {
      const shown = await keyboardPreview(strip);
      await page.screenshot({ path: NodePath.join(out, `preview-strip-${strip}.png`) });
      await page.keyboard.press("Enter");
      await rail.blur();
      const rowTop = (await page.evaluate(settledRowTop(`user-${turnOf(shown)}`))) as number | null;
      result = { shown, rowTop };
      return result;
    });
    const turn = firstTurn + strip;
    run.check(
      `strip ${strip}: the preview shows turn ${turn}'s user message and final reply`,
      matches(result.shown) && turnOf(result.shown) === turn,
      { shown: result.shown, expected: expected(turn) },
    );
    run.check(
      `strip ${strip}: Enter scrolls turn ${turn}'s user message to the top`,
      result.rowTop !== null && result.rowTop >= 0 && result.rowTop <= 160,
      { rowTop: result.rowTop },
    );
  }

  run.check("the page logged no errors", pageErrors.length === 0, { pageErrors });
});
