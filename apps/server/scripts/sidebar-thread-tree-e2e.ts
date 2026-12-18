// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check of the sidebar's thread tree lines. Seeds three local CAD projects with chats
 * into a fresh data directory, starts the dev server and web app on it, and measures the lines in
 * headless Chromium:
 *
 *   - each project's line runs down from its thumbnail's center
 *   - a chat's status dot sits on that line, in a gap the line leaves for it
 *   - the line runs unbroken between rows and ends in an elbow on the last row
 *     (the "Show more" row when a project has more chats than the preview shows)
 *   - the line draws above a hovered or selected row's surface
 *   - no pixel where strokes meet (a tick, a seam between rows) is brighter than the line: the
 *     stroke is translucent, so two strokes on one pixel would paint a bright square
 *
 * Evidence goes under --out:
 *
 *   NN-*.png        the window after each step
 *   sidebar-*.png   the sidebar alone at 2x, for review
 *   dev.log         dev runner, server, and web output
 *   summary.json    the measured geometry and the checks
 *
 *   node apps/server/scripts/sidebar-thread-tree-e2e.ts --out .cadsense/sidebar-tree/run
 *
 * No provider account is used: chats with a finished turn, marked unread, show the "Completed" dot.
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
import { parseE2eArgs, repo, runE2e, waitFor } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const home = NodePath.join(out, "home");

/**
 * Chats per project. `done` chats get one finished turn, and the run marks them unread through
 * the row's menu, so they show the Completed dot.
 */
const PROJECTS = [
  {
    title: "Swerve module",
    chats: [
      // The sidebar lists newest first, so this one is the list's last row.
      { title: "Module Swap Bolt Access", done: true },
      { title: "CANcoder Cable Routing", done: false },
      { title: "MK4c Module Swap Clearance", done: true },
      { title: "Module gearing and free speed", done: false },
    ],
  },
  {
    title: "End effector",
    // One more than the default preview of 6, so the list ends in a "Show more" row.
    chats: [
      "Identify Mirror-Cut Plates",
      "Durability Review",
      "Plate Fabrication Methods",
      "Check Coral CANrange Clearance",
      "Wrist Hard Stop Placement",
      "Coral Roller Compression",
      "Beam Break Mounting",
    ].map((title) => ({ title, done: false })),
  },
  {
    title: "Flywheel shooter",
    chats: [
      { title: "Flywheel Stack Moment of Inertia", done: false },
      { title: "Flywheel shaft and hood clearance", done: false },
    ],
  },
] as const;
/** The chat the run opens, so the sidebar shows a selected row. */
const OPEN_CHAT = "Flywheel shaft and hood clearance";

/** Writes the projects and chats through the orchestration engine, as chat-resize-e2e does. */
const seed = async () => {
  const layer = OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(makeSqlitePersistenceLive(NodePath.join(home, "userdata", "state.sqlite"))),
    Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "sidebar-tree-seed-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  let clock = Date.parse("2026-11-01T12:00:00.000Z");
  const at = () => new Date((clock += 1000)).toISOString();
  let commands = 0;
  const commandId = () => CommandId.make(`seed-${++commands}`);
  const dispatch = (command: OrchestrationCommand) => runtime.runPromise(engine.dispatch(command));
  const modelSelection = { instanceId: ProviderInstanceId.make("claude"), model: "claude-haiku" };
  const stepFixture = NodePath.join(repo, "apps/server/src/localCad/testFixtures/dm1-id-214.stp");

  for (const [projectIndex, project] of PROJECTS.entries()) {
    // The sidebar lists only projects with CAD. The file is never imported.
    const workspace = NodePath.join(out, "projects", `project-${projectIndex}`);
    NodeFS.mkdirSync(workspace, { recursive: true });
    NodeFS.copyFileSync(stepFixture, NodePath.join(workspace, "model.step"));
    const projectId = ProjectId.make(`project-${projectIndex}`);
    await dispatch({
      type: "project.local-cad.create",
      commandId: commandId(),
      projectId,
      title: project.title,
      workspaceRoot: workspace,
      defaultModelSelection: modelSelection,
      localCadSource: { filePath: "model.step" },
      createdAt: at(),
    });
    for (const [chatIndex, chat] of project.chats.entries()) {
      const prefix = `p${projectIndex}-c${chatIndex}-`;
      const threadId = ThreadId.make(`${prefix}thread`);
      await dispatch({
        type: "thread.create",
        commandId: commandId(),
        threadId,
        projectId,
        title: chat.title,
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: at(),
      });
      if (!chat.done) continue;
      const userMessageId = MessageId.make(`${prefix}user`);
      const assistantMessageId = MessageId.make(`${prefix}assistant`);
      const turnId = TurnId.make(`${prefix}turn`);
      await dispatch({
        type: "thread.turn.start",
        commandId: commandId(),
        threadId,
        message: { messageId: userMessageId, role: "user", text: "Check it.", attachments: [] },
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
      // The provider's session events are what record the thread's latest turn.
      const setSession = (status: "running" | "ready", activeTurnId: TurnId | null) =>
        dispatch({
          type: "thread.session.set",
          commandId: commandId(),
          threadId,
          session: {
            threadId,
            status,
            providerName: "claudeAgent",
            runtimeMode: "approval-required",
            activeTurnId,
            lastError: null,
            updatedAt: at(),
          },
          createdAt: at(),
        });
      await setSession("running", turnId);
      await dispatch({
        type: "thread.message.assistant.delta",
        commandId: commandId(),
        threadId,
        messageId: assistantMessageId,
        delta: "Looks fine.",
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
      await setSession("ready", null);
    }
  }
  await runtime.dispose();
};

/**
 * The brightest pixel (R + G + B) in a PNG, read back through a canvas. Plain text, as MEASURE.
 */
const BRIGHTEST = (png: Buffer) => String.raw`
(async () => {
  const image = new Image();
  image.src = "data:image/png;base64,${png.toString("base64")}";
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  let max = 0;
  for (let i = 0; i < data.length; i += 4) max = Math.max(max, data[i] + data[i + 1] + data[i + 2]);
  return max;
})()
`;

/**
 * Measures every project's tree in the page. Plain text because this package has no DOM types.
 * For each thread list: the thumbnail's center x, and per row its line x, whether it ends in an
 * elbow, its status dot's center x, its line's vertical extent, and its z-index.
 */
const MEASURE = String.raw`
(() => Array.from(document.querySelectorAll('[data-sidebar="menu-sub"]'))
  .filter((list) => list.querySelector("[data-thread-tree-item]"))
  .map((list) => {
    const item = list.parentElement;
    const tile = item.querySelector('[data-sidebar="menu-button"] > span[aria-hidden]');
    const tileRect = tile.getBoundingClientRect();
    const rows = Array.from(list.querySelectorAll(":scope > [data-thread-tree-item]")).map((row) => {
      const rect = row.getBoundingClientRect();
      const line = getComputedStyle(row, "::before");
      const tick = getComputedStyle(row, "::after");
      const dot = row.querySelector('[aria-label] > [class*="size-2"]');
      const dotRect = dot ? dot.getBoundingClientRect() : null;
      return {
        title: row.innerText.split("\n")[0],
        top: rect.top,
        lineX: rect.left + parseFloat(line.insetInlineStart) + parseFloat(line.borderLeftWidth) / 2,
        lineBottom: rect.bottom - parseFloat(line.bottom),
        elbow: line.borderBottomWidth === "1px",
        tick: tick.display !== "none",
        zIndex: line.zIndex,
        masked: line.maskImage !== "none",
        dotX: dotRect ? dotRect.left + dotRect.width / 2 : null,
      };
    });
    return {
      project: item.querySelector('[data-sidebar="menu-button"]').innerText.split("\n")[0],
      thumbX: tileRect.left + tileRect.width / 2,
      rows,
    };
  }))()
`;
type Tree = {
  project: string;
  thumbX: number;
  rows: {
    title: string;
    top: number;
    lineX: number;
    lineBottom: number;
    elbow: boolean;
    tick: boolean;
    zIndex: string;
    masked: boolean;
    dotX: number | null;
  }[];
};

await runE2e(out, async (run) => {
  await seed();
  const app = await run.startDevApp({ home });
  const browser = await run.launchChromium();
  const page = await browser.newPage({
    viewport: { width: 1280, height: 860 },
    deviceScaleFactor: 2,
    colorScheme: "dark",
  });
  const step = run.screenshotSteps(page);
  const sidebar = page.locator("[data-app-sidebar]").first();
  const shootSidebar = (name: string) =>
    sidebar.screenshot({ path: NodePath.join(out, `sidebar-${name}.png`) });

  await step("opened", async (page) => {
    await page.goto(app.url);
    await page.getByText(OPEN_CHAT, { exact: true }).click({ timeout: 60_000 });
    // Every project's list is open once all three trees have rows.
    return waitFor("three expanded thread lists", async () => {
      const trees = (await page.evaluate(MEASURE)) as Tree[];
      return trees.length === PROJECTS.length ? trees.map((tree) => tree.project) : undefined;
    });
  });
  for (const chat of PROJECTS.flatMap((project) => project.chats).filter((chat) => chat.done)) {
    await page.getByText(chat.title, { exact: true }).click({ button: "right" });
    // The browser's fallback context menu is a list of plain buttons, added last.
    await page.getByRole("button", { name: "Mark unread", exact: true }).last().click();
  }
  // The menu leaves focus on the last row, which would show its archive button in the shots.
  await page.evaluate("document.activeElement?.blur()");
  await page.mouse.move(1200, 800);
  await page.waitForTimeout(300);
  await shootSidebar("selected");

  const trees = (await page.evaluate(MEASURE)) as Tree[];
  run.check(
    "each project's line runs down from its thumbnail's center",
    trees.every((tree) => tree.rows.every((row) => Math.abs(row.lineX - tree.thumbX) <= 0.5)),
    {
      trees: trees.map(({ project, thumbX, rows }) => ({ project, thumbX, lineX: rows[0]?.lineX })),
    },
  );
  const dotted = trees.flatMap((tree) => tree.rows.filter((row) => row.dotX !== null));
  run.check(
    "status dots sit on the line, in a gap the line leaves for them",
    dotted.length === 2 &&
      dotted.every((row) => Math.abs((row.dotX ?? 0) - row.lineX) <= 0.5 && row.masked),
    { dotted },
  );
  run.check(
    "only rows without a status dot get a mask-free line",
    trees.every((tree) => tree.rows.every((row) => row.masked === (row.dotX !== null))),
  );
  run.check(
    "the line runs unbroken from each row to the next",
    trees.every((tree) =>
      tree.rows.slice(0, -1).every((row, index) => row.lineBottom >= tree.rows[index + 1]!.top),
    ),
    { gaps: trees.map((tree) => tree.rows.map((row) => [row.top, row.lineBottom])) },
  );
  run.check(
    "each list ends in an elbow on its last row, and only there",
    trees.every((tree) =>
      tree.rows.every((row, index) => row.elbow === (index === tree.rows.length - 1)),
    ),
    { last: trees.map((tree) => tree.rows.at(-1)?.title) },
  );
  run.check(
    "the End effector list ends at its Show more row",
    trees.find((tree) => tree.project === "End effector")?.rows.at(-1)?.title === "Show more",
  );
  run.check(
    "rows between the first and last branch off with a tick, unless a dot marks them",
    trees.every((tree) =>
      tree.rows.every(
        (row, index) => row.tick === (index < tree.rows.length - 1 && row.dotX === null),
      ),
    ),
  );
  run.check(
    "the line draws above the row surface",
    trees.every((tree) => tree.rows.every((row) => row.zIndex === "1")),
  );

  // A middle row with a tick and no dot: compare the junction and the seam above the row with a
  // stretch of plain line, in the rendered pixels. The mouse is away, so no row is hovered.
  const middle = trees.find((tree) => tree.project === "End effector")!.rows[2]!;
  const decoder = await browser.newPage();
  const brightest = async (clip: { x: number; y: number; width: number; height: number }) =>
    (await decoder.evaluate(BRIGHTEST(await page.screenshot({ clip })))) as number;
  const pixels = {
    line: await brightest({ x: middle.lineX - 2, y: middle.top + 4, width: 4, height: 8 }),
    junction: await brightest({ x: middle.lineX - 2, y: middle.top + 14, width: 16, height: 8 }),
    seam: await brightest({ x: middle.lineX - 2, y: middle.top - 4, width: 4, height: 8 }),
    background: await brightest({ x: middle.lineX + 4, y: middle.top + 4, width: 4, height: 8 }),
  };
  run.check(
    "no pixel where strokes meet is brighter than the line",
    pixels.line > pixels.background + 6 &&
      pixels.junction <= pixels.line + 3 &&
      pixels.seam <= pixels.line + 3,
    { row: middle.title, pixels },
  );
  await page.screenshot({
    path: NodePath.join(out, "junction.png"),
    clip: { x: middle.lineX - 8, y: middle.top - 8, width: 40, height: 40 },
  });

  await step("hovered", (page) =>
    page.getByText("Plate Fabrication Methods", { exact: true }).hover(),
  );
  await shootSidebar("hovered");
});
