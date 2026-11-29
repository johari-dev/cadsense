// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check of a CAD review through the app's own turn handling: the orchestration engine,
 * the provider adapters, and their CAD tools, with headless Chromium rendering and no window. Unlike
 * cad-mcp-review-e2e.ts, the agent runs inside Cadsense the way it does for a user, so this covers
 * what only the app does, such as the cad_checks follow-up (see "The follow-up" in
 * src/cad/CadChecks.md).
 *
 * It copies a data directory that already holds one synced CAD project (an e2e run's `home`, or
 * .cadsense/gap/seed-home), starts the backend on the copy, opens a chat on that project, sends one
 * turn, waits for it to end, and keeps under --out:
 *
 *   server.log         backend logs, including "CAD follow-up sent" and backstop publications
 *   thread.json        the chat's messages and activities
 *   final-message.md   the last assistant message
 *   report/            the HTML report, comments.json, and inspection images
 *   summary.json       model, duration, turn state, comments, targets, follow-ups, backstop comments,
 *                      and context cost (first and largest request, tokens processed over the turn)
 *
 *   node apps/server/scripts/cad-app-review-e2e.ts --home .cadsense/gap/seed-home \
 *     --provider codex --model gpt-6-luna --effort medium --prompt-file prompt.md --out <dir> \
 *     [--codex-home <dir>] [--timeout-minutes 40]
 *
 * For a local CAD file, pass --folder <dir> --file <path in it> instead of --home. The folder is
 * copied to <out>/folder, a fresh data directory gets a local CAD project for it, and the review
 * starts once the import finishes.
 *
 * --workspace <new dir> (with --home) points the copied project at its own empty workspace, so
 * parallel runs never share one, and a directory outside any git repo keeps repo CLAUDE.md and
 * AGENTS.md files away from the agent. --brief <file> copies a design brief into the workspace as
 * DESIGN.md (and into <out>/brief.md); it needs --workspace or --folder.
 *
 * --then-prompt-file <file> sends a second message in the same chat once the first turn ends. Before
 * it, --save-proposal saves the design brief proposal the first turn made (it fails when there is
 * none; <out>/brief-after-save.md holds the result), or --then-brief <file> replaces DESIGN.md the
 * way an edit in the app would. Either checks that a brief change reaches a running chat:
 * summary.json lists both turns and final-message.md is the second reply. --restart-between-turns
 * also stops the provider session before the second message, so that message resumes it (a Claude
 * session restart, a Codex thread/resume). The resumed session's instructions should then hold the
 * changed brief and the second turn should carry no update block; read the logged requests.
 *
 * --codex-home sets the Codex instance's CODEX_HOME, for a model provider configured there. The web
 * app must be built first (`pnpm --filter @cadsense/web build`) because Chromium loads its render
 * page.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CAD_BRIEF_PROPOSED_ACTIVITY,
  CadBriefProposalCard,
  CommandId,
  hasCadSource,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationThread,
} from "@cadsense/contracts";
import { createModelSelection } from "@cadsense/shared/model";
import * as NetService from "@cadsense/shared/Net";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpServer } from "effect/unstable/http";

import { makeCadMcpRenderHost } from "../src/cadMcp/CadMcpRenderHost.ts";
import { writeCadMcpReport } from "../src/cadMcp/CadMcpReport.ts";
import { CadViewing } from "../src/cad/CadViewing.ts";
import { resolveServerConfig } from "../src/cli/config.ts";
import { LocalCadProjects } from "../src/localCad/LocalCadProjects.ts";
import * as ServerConfig from "../src/config.ts";
import { OrchestrationEngineService } from "../src/orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import { BACKSTOP_NOTE } from "../src/provider/CadCheckBackstop.ts";
import { makeServerLayer } from "../src/server.ts";
import { ServerRuntimeStartup } from "../src/serverRuntimeStartup.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    home: { type: "string" },
    folder: { type: "string" },
    file: { type: "string" },
    provider: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    "prompt-file": { type: "string" },
    out: { type: "string" },
    "codex-home": { type: "string" },
    "timeout-minutes": { type: "string" },
    workspace: { type: "string" },
    brief: { type: "string" },
    "then-prompt-file": { type: "string" },
    "save-proposal": { type: "boolean" },
    "then-brief": { type: "string" },
    "restart-between-turns": { type: "boolean" },
  },
});
const provider = values.provider;
if (
  (provider !== "codex" && provider !== "claudeAgent") ||
  !values.home === !(values.folder && values.file) ||
  !values.model ||
  !values["prompt-file"] ||
  !values.out
)
  throw new Error(
    "Usage: --home <data dir> [--workspace <new dir>] | --folder <dir> --file <path in it>, --provider codex|claudeAgent --model <id> --prompt-file <file> --out <dir> [--brief <file>] [--then-prompt-file <file> [--save-proposal | --then-brief <file>] [--restart-between-turns]] [--effort <level>] [--codex-home <dir>] [--timeout-minutes <n>]",
  );
if (values.workspace && !values.home) throw new Error("--workspace needs --home.");
if (values.brief && !values.workspace && !values.folder)
  throw new Error("--brief needs --workspace or --folder.");
if (
  (values["save-proposal"] || values["then-brief"] || values["restart-between-turns"]) &&
  !values["then-prompt-file"]
)
  throw new Error(
    "--save-proposal, --then-brief, and --restart-between-turns need --then-prompt-file.",
  );
if (values["then-brief"] && !values.brief) throw new Error("--then-brief needs --brief.");

const out = NodePath.resolve(values.out);
if (NodeFS.existsSync(out)) throw new Error(`${out} already exists. Use a fresh --out directory.`);
const home = NodePath.join(out, "home");
const folder = values.folder ? NodePath.join(out, "folder") : undefined;
NodeFS.mkdirSync(out, { recursive: true });
if (values.home) {
  NodeFS.cpSync(NodePath.resolve(values.home), home, { recursive: true });
  NodeFS.rmSync(NodePath.join(home, "reports"), { recursive: true, force: true });
} else {
  NodeFS.mkdirSync(home);
  NodeFS.cpSync(NodePath.resolve(values.folder!), folder!, { recursive: true });
}
const workspace = values.workspace ? NodePath.resolve(values.workspace) : folder;
if (values.workspace) {
  if (NodeFS.existsSync(workspace!)) throw new Error(`${workspace} already exists.`);
  NodeFS.mkdirSync(workspace!, { recursive: true });
  // The copied database still names the source's workspace; repoint its one project here.
  const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata", "state.sqlite"));
  const roots = db.prepare("select workspace_root from projection_projects").all();
  const from = roots[0]?.workspace_root;
  if (roots.length !== 1 || typeof from !== "string")
    throw new Error(`--workspace expects one project in the home, found ${roots.length}.`);
  db.prepare("update projection_projects set workspace_root = ?").run(workspace!);
  db.prepare("update orchestration_events set payload_json = replace(payload_json, ?, ?)").run(
    from,
    workspace!,
  );
  db.close();
}
if (values.brief) {
  NodeFS.copyFileSync(NodePath.resolve(values.brief), NodePath.join(workspace!, "DESIGN.md"));
  NodeFS.copyFileSync(NodePath.resolve(values.brief), NodePath.join(out, "brief.md"));
}
/** settings.json as this script edits it: the Codex provider entry. Every other key is kept as is. */
interface SettingsFile {
  providers?: { codex?: Record<string, unknown>; [kind: string]: unknown };
  [key: string]: unknown;
}
if (values["codex-home"]) {
  const settingsPath = NodePath.join(home, "userdata", "settings.json");
  const settings: SettingsFile = NodeFS.existsSync(settingsPath)
    ? (JSON.parse(NodeFS.readFileSync(settingsPath, "utf8")) as SettingsFile)
    : {};
  settings.providers = {
    ...settings.providers,
    codex: { ...settings.providers?.codex, homePath: NodePath.resolve(values["codex-home"]) },
  };
  NodeFS.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
}
const prompt = NodeFS.readFileSync(values["prompt-file"], "utf8").trim();
NodeFS.writeFileSync(NodePath.join(out, "prompt.md"), `${prompt}\n`);
const timeoutMs = Number(values["timeout-minutes"] ?? 40) * 60_000;

// Backend logs go to server.log, which the summary reads for follow-ups and backstop publications.
const logFile = NodeFS.openSync(NodePath.join(out, "server.log"), "a");
const writeLog = (...args: unknown[]) =>
  NodeFS.writeSync(logFile, `${NodeUtil.stripVTControlCharacters(NodeUtil.format(...args))}\n`);
console.log = console.info = console.debug = console.warn = console.error = writeLog;

const decodeBriefProposal = Schema.decodeUnknownEffect(CadBriefProposalCard);
const decodeContextUsage = Schema.decodeUnknownOption(
  Schema.Struct({
    usedTokens: Schema.Number,
    totalProcessedTokens: Schema.optionalKey(Schema.Number),
  }),
);

const run = Effect.gen(function* () {
  const http = yield* HttpServer.HttpServer;
  const startup = yield* ServerRuntimeStartup;
  const engine = yield* OrchestrationEngineService;
  const query = yield* ProjectionSnapshotQuery;
  const uuid = (yield* Crypto.Crypto).randomUUIDv4.pipe(Effect.orDie);
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  yield* startup.awaitCommandReady;
  if (http.address._tag !== "TcpAddress") return yield* Effect.die("Needs a TCP address.");
  const renderHost = yield* makeCadMcpRenderHost(`http://127.0.0.1:${http.address.port}`);
  yield* renderHost.ensure;

  if (folder) {
    const { projectId } = yield* (yield* LocalCadProjects).create({
      projectId: ProjectId.make(yield* uuid),
      title: NodePath.basename(NodePath.resolve(values.folder!)),
      workspaceRoot: folder,
      filePath: values.file!,
    });
    // The import runs as a CAD operation. It has finished once the project has none.
    for (;;) {
      yield* Effect.sleep("2 seconds");
      const cad = Option.getOrUndefined(yield* query.getProjectShellById(projectId))?.cad;
      if (cad && !cad.operation) {
        if (!cad.roots.some((root) => root.current))
          return yield* Effect.die(`The import failed: ${cad.lastOutcome?.reason ?? "no reason"}`);
        break;
      }
    }
  }
  const projects = (yield* query.getCommandReadModel()).projects.filter(
    (project) => project.deletedAt === null && hasCadSource(project),
  );
  const project = projects[0];
  if (projects.length !== 1 || !project)
    return yield* Effect.die(`Expected one CAD project, found ${projects.length}.`);
  const modelSelection = createModelSelection(
    ProviderInstanceId.make(provider),
    values.model!,
    values.effort ? [{ id: "effort", value: values.effort }] : null,
  );
  const threadId = ThreadId.make(yield* uuid);
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make(yield* uuid),
    threadId,
    projectId: project.id,
    title: "App review e2e",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: yield* now,
  });
  /** Sends one message and waits for its turn to end: its final state, or "timeout". */
  const runTurn = Effect.fn(function* (text: string) {
    const turnStartedAt = yield* Clock.currentTimeMillis;
    const previousTurnId = Option.getOrUndefined(yield* query.getThreadShellById(threadId))
      ?.latestTurn?.turnId;
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(yield* uuid),
      threadId,
      message: { messageId: MessageId.make(yield* uuid), role: "user", text, attachments: [] },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: yield* now,
    });
    // The turn has ended once a new latest turn has started and left "running".
    let turnState = "timeout";
    while ((yield* Clock.currentTimeMillis) - turnStartedAt < timeoutMs) {
      yield* Effect.sleep("3 seconds");
      const turn = Option.getOrUndefined(yield* query.getThreadShellById(threadId))?.latestTurn;
      if (turn?.startedAt && turn.turnId !== previousTurnId && turn.state !== "running") {
        turnState = turn.state;
        break;
      }
    }
    return {
      state: turnState,
      durationSeconds: Math.round(((yield* Clock.currentTimeMillis) - turnStartedAt) / 1000),
    };
  });
  const turns = [yield* runTurn(prompt)];
  let savedProposal: CadBriefProposalCard | null = null;
  if (values["then-prompt-file"] && turns[0]!.state === "completed") {
    if (values["save-proposal"]) {
      const proposed = Option.getOrUndefined(
        yield* query.getThreadDetailById(threadId),
      )?.activities.findLast((activity) => activity.kind === CAD_BRIEF_PROPOSED_ACTIVITY);
      if (!proposed) return yield* Effect.die("--save-proposal: the first turn proposed nothing.");
      savedProposal = yield* decodeBriefProposal(proposed.payload);
      const saved = yield* (yield* CadViewing).resolveBriefProposal({
        threadId,
        proposalId: savedProposal.proposalId,
        decision: "save",
      });
      NodeFS.writeFileSync(NodePath.join(out, "brief-after-save.md"), saved.contents ?? "");
    }
    if (values["then-brief"])
      NodeFS.copyFileSync(
        NodePath.resolve(values["then-brief"]),
        NodePath.join(workspace!, "DESIGN.md"),
      );
    if (values["restart-between-turns"]) {
      yield* engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make(yield* uuid),
        threadId,
        createdAt: yield* now,
      });
      // The next message starts a new provider session once this one reports stopped.
      for (let waited = 0; ; waited += 1) {
        const status = Option.getOrUndefined(yield* query.getThreadShellById(threadId))?.session
          ?.status;
        if (status === "stopped") break;
        if (waited >= 60)
          return yield* Effect.die(`--restart-between-turns: the session is still ${status}.`);
        yield* Effect.sleep("1 second");
      }
    }
    turns.push(
      yield* runTurn(
        NodeFS.readFileSync(NodePath.resolve(values["then-prompt-file"]), "utf8").trim(),
      ),
    );
  }
  const state = turns.at(-1)!.state;
  const durationSeconds = turns.reduce((sum, turn) => sum + turn.durationSeconds, 0);

  const thread: OrchestrationThread | undefined = Option.getOrUndefined(
    yield* query.getThreadDetailById(threadId),
  );
  NodeFS.writeFileSync(
    NodePath.join(out, "thread.json"),
    `${JSON.stringify({ messages: thread?.messages, activities: thread?.activities }, null, 2)}\n`,
  );
  const assistant = (thread?.messages ?? []).filter((message) => message.role === "assistant");
  NodeFS.writeFileSync(NodePath.join(out, "final-message.md"), `${assistant.at(-1)?.text ?? ""}\n`);
  yield* writeCadMcpReport({
    threadId,
    directory: NodePath.join(out, "report"),
    title: project.title,
    sourceUrl: "",
  });

  const comments = JSON.parse(
    NodeFS.readFileSync(NodePath.join(out, "report", "comments.json"), "utf8"),
  ) as Array<{ body: string; targets: Array<{ kind: string }> }>;
  const log = NodeFS.readFileSync(NodePath.join(out, "server.log"), "utf8");
  const tools: Record<string, number> = {};
  for (const activity of thread?.activities ?? [])
    if (activity.kind === "tool.completed")
      tools[activity.summary] = (tools[activity.summary] ?? 0) + 1;
  const targets = comments.flatMap((comment) => comment.targets);
  // Context-window updates track the model's context. Claude also replays the last request's usage
  // when a turn completes, so the cost comes from the cumulative totalProcessedTokens, not a sum.
  // Adapters leave it out while it still equals usedTokens.
  const usage = (thread?.activities ?? []).flatMap((activity) =>
    activity.kind === "context-window.updated"
      ? Option.toArray(decodeContextUsage(activity.payload))
      : [],
  );
  const summary = {
    provider,
    model: values.model,
    effort: values.effort ?? "default",
    designBrief: values.brief
      ? { file: NodePath.basename(values.brief), bytes: NodeFS.statSync(values.brief).size }
      : null,
    turnState: state,
    durationSeconds,
    turns,
    restartedBetweenTurns: values["restart-between-turns"] ?? false,
    savedProposal,
    assistantMessages: assistant.length,
    toolCalls: tools,
    // Offered by the CAD tools, minus those Codex dropped for a Stop or a turn the user sent.
    followUps: log.split("CAD follow-up sent").length - log.split("CAD follow-up dropped").length,
    comments: comments.length,
    backstopComments: comments.filter((comment) => comment.body.includes(BACKSTOP_NOTE)).length,
    pointTargets: targets.filter((target) => target.kind === "point").length,
    partTargets: targets.filter((target) => target.kind === "part").length,
    context: {
      firstRequestTokens: usage[0]?.usedTokens ?? 0,
      peakTokens: Math.max(0, ...usage.map((entry) => entry.usedTokens)),
      processedTokens: Math.max(
        0,
        ...usage.map((entry) => entry.totalProcessedTokens ?? entry.usedTokens),
      ),
    },
  };
  NodeFS.writeFileSync(NodePath.join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
});

const main = Effect.gen(function* () {
  const resolved = yield* resolveServerConfig(
    {
      port: Option.some(0),
      baseDir: Option.some(home),
      cwd: Option.none(),
      devUrl: Option.none(),
      bootstrapFd: Option.none(),
      autoBootstrapProjectFromCwd: Option.some(false),
      logWebSocketEvents: Option.none(),
    },
    Option.none(),
  );
  const staticDir = resolved.staticDir ?? (yield* ServerConfig.resolveStaticDir());
  if (!staticDir)
    return yield* Effect.die("Build the web app first: pnpm --filter @cadsense/web build");
  const config: ServerConfig.ServerConfig["Service"] = {
    ...resolved,
    port: 0,
    devUrl: undefined,
    staticDir,
    desktopBootstrapToken: yield* (yield* Crypto.Crypto).randomUUIDv4,
    autoBootstrapProjectFromCwd: false,
  };
  // The backend lives for the run and shuts down, provider sessions included, when it ends.
  yield* run.pipe(
    Effect.provide(makeServerLayer.pipe(Layer.provideMerge(ServerConfig.layer(config)))),
    Effect.scoped,
  );
});

main.pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer)),
  Effect.ensuring(Effect.sync(() => process.exit(0))),
  NodeRuntime.runMain,
);
