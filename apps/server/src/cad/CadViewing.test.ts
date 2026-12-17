import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CAD_BRIEF_PROPOSAL_RESOLVED_ACTIVITY,
  CAD_BRIEF_PROPOSED_ACTIVITY,
  CadAgentContextId,
  CadBriefProposalCard,
  CadBriefProposalId,
  CadCommentError,
  MessageId,
  CadOperationId,
  CadDiffResult,
  CadSnapshotManifest,
  CadFindPartsEntry,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  OnshapeProjectSource,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
} from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { OrchestrationListenerCallbackError } from "../orchestration/Errors.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { CadSnapshotStore, CadSnapshotStoreError } from "./CadSnapshotStore.ts";
import { initialCadView } from "./CadViewState.ts";
import { CadViewing, make } from "./CadViewing.ts";
import { LocalCadImport } from "../localCad/LocalCadImport.ts";
import { CadComments } from "./CadComments.ts";
import { CadAgentChecksResult, makeCadProviderTools } from "../provider/CadProviderTools.ts";
import { BACKSTOP_NOTE } from "../provider/CadCheckBackstop.ts";
import { CAD_REVIEW_LEARNINGS_HEADING } from "../provider/CadReviewInstructions.ts";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import type { Options as ClaudeOptions, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  CAD_FEATURESCRIPT_PREVIEWED_ACTIVITY,
  type CadFeatureScriptPreviewCard,
  ClaudeSettings,
  EnvironmentId,
} from "@cadsense/contracts";
import { makeClaudeAdapter } from "../provider/Layers/ClaudeAdapter.ts";
import { SYNTHETIC_CLAUDE_MODEL_CATALOG } from "../provider/ClaudeModelCatalog.testFixtures.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ClaudeCadCapabilities from "../provider/ClaudeCadCapabilities.ts";
import * as McpProviderSession from "../mcp/McpProviderSession.ts";
import { CadRenderBroker, type CadRenderRequest } from "./CadRenderBroker.ts";
import { CadCaptureArtifacts, make as makeArtifacts } from "./CadCaptureArtifacts.ts";
import {
  readCadBriefActivities,
  readLatestCadCapture,
  readCadUserView,
} from "./CadSessionPersistence.ts";
import { make as makePresentation } from "./CadPresentation.ts";
import { make as makePanel } from "./CadPanel.ts";
import { CadPanel } from "./CadPanel.ts";
import { make as makeStorage } from "./CadStorage.ts";
import { CadProjectQuiescence } from "./CadUserOperations.ts";
import { CadRenderError, CadUserOperationError } from "@cadsense/contracts";
import { ManagedWorkspaceAllocator } from "../workspace/ManagedWorkspaceAllocator.ts";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import { make as makeRenderBroker } from "./CadRenderBroker.ts";
import { releaseCompletedCadRuns } from "./CadRenderLifecycle.ts";
import {
  FeatureScriptPreviews,
  make as makeFeatureScriptPreviews,
} from "../featurescript/FeatureScriptPreviews.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";

const now = "2026-09-05T00:00:00Z";
const claudeSettings = Schema.decodeSync(ClaudeSettings)({});
it.effect("dispatches read-only measurements through an activation with revision checks", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const tools = yield* makeCadProviderTools(threadId).pipe(
      Effect.provideService(CadViewing, h.service),
    );
    const turnId = TurnId.make("native-measure");
    yield* tools.invoke(null, turnId, "cad_context", {});
    const input = {
      expectedRevision: 0,
      snapshotId: snapshot.snapshotId,
      mode: "point-distance",
      from: { space: "world", point: [0, 0, 0] },
      to: { space: "world", point: [3, 4, 0] },
    };
    const result = yield* tools.invoke(null, turnId, "cad_measure", input);
    assert.ok(
      typeof result.result === "object" &&
        result.result !== null &&
        "distanceMeters" in result.result,
    );
    assert.equal(result.result.distanceMeters, 5);
    assert.equal(h.pins(), 1);
    yield* tools.invoke(null, turnId, "cad_update_view", {
      expectedRevision: 0,
      operations: [{ type: "explode", amount: 1 }],
    });
    assert.equal(
      (yield* tools.invoke(null, turnId, "cad_measure", input).pipe(Effect.flip)).reason,
      "revision-conflict",
    );
    const next = yield* tools.invoke(null, turnId, "cad_measure", {
      ...input,
      expectedRevision: 1,
    });
    assert.ok(
      typeof next.result === "object" && next.result !== null && "distanceMeters" in next.result,
    );
    assert.equal(next.result.distanceMeters, 5);
    yield* tools.end(null, turnId, "completed");
    assert.equal(h.pins(), 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.live("previews a FeatureScript from the project workspace through the agent's CAD tools", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "cadsense-cad-fs-" });
    yield* fs.writeFileString(
      `${workspaceRoot}/cube.fs`,
      `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Cube" }
export const cube = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        fCuboid(context, id + "c", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(10, 10, 10) * millimeter });
    });
`,
    );
    const h = yield* harness(false, false, false, undefined, undefined, workspaceRoot);
    const service = yield* h.recreate.pipe(
      Effect.provideService(FeatureScriptPreviews, yield* makeFeatureScriptPreviews()),
    );
    const tools = yield* makeCadProviderTools(threadId).pipe(
      Effect.provideService(CadViewing, service),
    );
    const turnId = TurnId.make("featurescript-preview");
    const delivery = yield* tools.invoke(null, turnId, "cad_featurescript_preview", {
      path: "cube.fs",
    });
    assert.deepInclude(delivery.result, { status: "OK" });
    assert.ok(delivery.png && delivery.png.byteLength > 0);
    // The chat card is for people; the agent gets the result and image only.
    assert.notProperty(delivery, "card");
    const thread = yield* (yield* ProjectionSnapshotQuery).getThreadDetailById(threadId);
    assert.equal(thread._tag, "Some");
    const cards =
      thread._tag === "Some"
        ? thread.value.activities.filter(
            (activity) => activity.kind === CAD_FEATURESCRIPT_PREVIEWED_ACTIVITY,
          )
        : [];
    assert.equal(cards.length, 1);
    assert.equal(cards[0]?.turnId, turnId);
    const card = cards[0]?.payload as CadFeatureScriptPreviewCard;
    assert.deepInclude(card, { status: "OK", path: "cube.fs", typeName: "Cube" });
    assert.closeTo(card.changes!.volumeMm3, 1000, 1e-6);
    assert.equal(card.changes!.createdFaces, 6);
    yield* tools.end(null, turnId, "completed");
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "returns a fitted capture pose that the agent can recenter and zoom without changing angle",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const contextId = yield* h.service.resolveContext(threadId);
      const turnId = TurnId.make("custom-camera");
      yield* h.service.withActivation(
        contextId,
        (tools) =>
          Effect.gen(function* () {
            const initial = yield* tools.context();
            const first = yield* tools.capture({ expectedRevision: initial.revision });
            assert.deepEqual(first.result.cameraPose, {
              position: [1, 1, 1],
              target: [0, 0, 0],
              up: [0, 0, 1],
              projection: "perspective",
              zoom: 1,
            });
            assert.equal((yield* tools.context()).revision, initial.revision);
            const pose: typeof first.result.cameraPose = {
              ...first.result.cameraPose,
              position: [1.2, 0.9, 1.05],
              target: [0.2, -0.1, 0.05],
              zoom: first.result.cameraPose.zoom * 2,
            };
            const updated = yield* tools.updateView({
              expectedRevision: initial.revision,
              operations: [{ type: "camera-pose", pose }],
            });
            assert.deepEqual(updated.camera, { kind: "pose", pose, fit: null });
            const second = yield* tools.capture({ expectedRevision: updated.revision });
            assert.deepEqual(second.result.cameraPose, pose);
            assert.deepEqual(h.renderRequests.at(-1)?.state.camera, updated.camera);
            const saved = yield* readLatestCadCapture(threadId, turnId);
            assert.deepEqual(saved?.record.cameraPose, second.result.cameraPose);
            assert.deepEqual(saved?.view.camera, updated.camera);
          }),
        turnId,
      );
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("shows agent CAD control while a comment tool renders", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const h = yield* harness(false, false, false, undefined, {
      activate: () =>
        Effect.succeed({
          invoke: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({ result: { ok: true } }),
            ),
        }),
      watch: () => Stream.empty,
      review: () => Effect.die("unused"),
      learnings: () => Stream.empty,
      removeLearning: () => Effect.die("unused"),
    });
    const tools = yield* makeCadProviderTools(threadId).pipe(
      Effect.provideService(CadViewing, h.service),
    );
    const turnId = TurnId.make("comment-activity");
    const controlling = () =>
      h.service.watchActivity(threadId).pipe(
        Stream.runHead,
        Effect.map((state) => Option.getOrThrow(state)),
      );
    const inspect = yield* tools
      .invoke(null, turnId, "cad_comment_inspect", {})
      .pipe(Effect.forkChild);
    yield* Deferred.await(started);
    assert.deepEqual(yield* controlling(), {
      agentControlling: true,
      agentActivityTurnId: turnId,
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(inspect);
    assert.deepEqual(yield* controlling(), {
      agentControlling: false,
      agentActivityTurnId: turnId,
    });
    yield* tools.end(null, turnId, "completed");
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("cancels a native in-flight capture before releasing its snapshot pin", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const h = yield* harness(false, false, false, { started, release });
    const tools = yield* makeCadProviderTools(threadId).pipe(
      Effect.provideService(CadViewing, h.service),
    );
    const turnId = TurnId.make("interrupted-native-capture");
    yield* tools.invoke(null, turnId, "cad_context", {});
    const capture = yield* tools
      .invoke(null, turnId, "cad_capture", { expectedRevision: 0 })
      .pipe(Effect.exit, Effect.forkChild);
    yield* Deferred.await(started);
    assert.equal(h.pins(), 1);
    yield* tools.end(null, turnId, "completed");
    assert.equal((yield* Fiber.join(capture))._tag, "Failure");
    assert.equal(h.pins(), 0);
    assert.isNull(yield* readLatestCadCapture(threadId, turnId));
    assert.equal(
      (yield* tools.invoke(null, turnId, "cad_context", {}).pipe(Effect.exit))._tag,
      "Failure",
    );
    assert.equal(h.pins(), 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
it.effect(
  "binds two Claude SDK agent identities through one-use capabilities without approval prompts",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const capabilities = yield* ClaudeCadCapabilities.ClaudeCadCapabilities;
      const providerSessionId = "claude-cad-session";
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          McpProviderSession.setMcpProviderSession({
            environmentId: EnvironmentId.make("cad-test"),
            threadId,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            providerSessionId,
            endpoint: "http://localhost/mcp",
            authorizationHeader: "Bearer test-only",
          }),
        ),
        () => Effect.sync(() => McpProviderSession.clearMcpProviderSession(threadId)),
      );
      let sdkOptions: ClaudeOptions | undefined;
      const stopped = Promise.withResolvers<void>();
      const adapter = yield* makeClaudeAdapter(claudeSettings, {
        modelCatalog: Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
        createQuery: ({ options }) => {
          sdkOptions = options;
          return {
            setModel: async () => {},
            setPermissionMode: async () => {},
            setMaxThinkingTokens: async () => {},
            close: () => stopped.resolve(),
            [Symbol.asyncIterator]: () => ({
              next: async (): Promise<IteratorResult<SDKMessage>> => {
                await stopped.promise;
                return { done: true, value: undefined };
              },
            }),
          };
        },
      }).pipe(Effect.provideService(CadViewing, h.service));
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, input: "look at CAD" });
      assert.ok(sdkOptions?.canUseTool);
      const canUseTool = sdkOptions!.canUseTool!;
      const permit = (agentID: string, tool: string, input: Record<string, unknown>) =>
        Effect.promise(() =>
          canUseTool(`mcp__cadsense_cad__${tool}`, input, {
            signal: new AbortController().signal,
            toolUseID: `${agentID}-${tool}`,
            agentID,
          }),
        );
      const permits = yield* Effect.all(
        ["child-a", "child-b"].map((id) => permit(id, "cad_context", { agentID: "forged" })),
        { concurrency: "unbounded" },
      );
      const tokens: string[] = [];
      for (const permission of permits) {
        assert.equal(permission.behavior, "allow");
        if (permission.behavior !== "allow") return yield* Effect.die("CAD permission denied");
        const token = permission.updatedInput?.[ClaudeCadCapabilities.CLAUDE_CAD_CAPABILITY_FIELD];
        assert.isString(token);
        tokens.push(String(token));
      }
      assert.notEqual(tokens[0], tokens[1]);
      yield* Effect.all(
        tokens.map((token) => capabilities.consume(providerSessionId, token, "cad_context")),
        { concurrency: "unbounded" },
      );
      assert.equal(h.pins(), 2);
      const contexts =
        (yield* (yield* ProjectionSnapshotQuery).getCommandReadModel()).cadSessions ?? [];
      assert.deepEqual(
        new Set(contexts.map((context) => context.childKey)),
        new Set(["claude:child-a", "claude:child-b"]),
      );
      yield* capabilities.consume(providerSessionId, tokens[0]!, "cad_context").pipe(Effect.flip);
      const late = yield* permit("child-a", "cad_capture", { expectedRevision: 0 });
      assert.equal(late.behavior, "allow");
      yield* adapter.stopSession(threadId);
      assert.equal(h.pins(), 0);
      assert.isFalse(yield* capabilities.available(providerSessionId));
      assert.deepEqual(sdkOptions!.settings, { permissions: { ask: ["mcp__cadsense_cad__*"] } });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          dependencies,
          ServerSettingsService.layerTest(),
          ClaudeCadCapabilities.layer.pipe(Layer.provide(NodeServices.layer)),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);
it.effect("reads the project design brief for Claude instructions and cad_context", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "cadsense-cad-brief-" });
    const brief = "The elevator motor rides on the moving stage by design.";
    yield* fs.writeFileString(`${workspaceRoot}/DESIGN.md`, `\n${brief}\n`);
    const h = yield* harness(false, false, false, undefined, undefined, workspaceRoot);
    const contextId = yield* h.service.resolveContext(threadId);
    yield* h.service.withActivation(
      contextId,
      (tools) =>
        Effect.gen(function* () {
          assert.deepEqual((yield* tools.context()).designBrief, {
            path: "DESIGN.md",
            bytes: brief.length + 2,
          });
        }),
      TurnId.make("design-brief"),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        McpProviderSession.setMcpProviderSession({
          environmentId: EnvironmentId.make("cad-test"),
          threadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerSessionId: "claude-brief-session",
          endpoint: "http://localhost/mcp",
          authorizationHeader: "Bearer test-only",
        }),
      ),
      () => Effect.sync(() => McpProviderSession.clearMcpProviderSession(threadId)),
    );
    let sdkOptions: ClaudeOptions | undefined;
    const stopped = Promise.withResolvers<void>();
    const adapter = yield* makeClaudeAdapter(claudeSettings, {
      modelCatalog: Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
      createQuery: ({ options }) => {
        sdkOptions = options;
        return {
          setModel: async () => {},
          setPermissionMode: async () => {},
          setMaxThinkingTokens: async () => {},
          close: () => stopped.resolve(),
          [Symbol.asyncIterator]: () => ({
            next: async (): Promise<IteratorResult<SDKMessage>> => {
              await stopped.promise;
              return { done: true, value: undefined };
            },
          }),
        };
      },
    }).pipe(Effect.provideService(CadViewing, h.service));
    yield* adapter.startSession({ threadId, runtimeMode: "full-access", cwd: workspaceRoot });
    const systemPrompt = sdkOptions?.systemPrompt;
    if (typeof systemPrompt !== "object" || Array.isArray(systemPrompt))
      return yield* Effect.die("Claude session started without a preset system prompt");
    assert.include(systemPrompt.append, "Project design brief (DESIGN.md)");
    assert.include(systemPrompt.append, brief);
    yield* adapter.stopSession(threadId);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        dependencies,
        ServerSettingsService.layerTest(),
        ClaudeCadCapabilities.layer.pipe(Layer.provide(NodeServices.layer)),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);
// A running Claude chat must see DESIGN.md edits. Ways it can fail: the edit never reaches the
// model (system prompt only), it repeats on every turn, a steer into a running turn carries it
// (and loses it for the next turn), it displaces the user's text, or an edit made while the
// session was stopped counts as delivered by the resume, which keeps the old system prompt. A
// brief that cannot be read is reported as removed. Compaction drops the block and nothing sends
// it again.
it.live("prepends design brief edits to the next new Claude turn, once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "cadsense-cad-fresh-" });
    const writeBrief = (text: string) => fs.writeFileString(`${workspaceRoot}/DESIGN.md`, text);
    yield* writeBrief("Brief A: the shooter hood is fixed.");
    const h = yield* harness(false, false, false, undefined, undefined, workspaceRoot);
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        McpProviderSession.setMcpProviderSession({
          environmentId: EnvironmentId.make("cad-test"),
          threadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerSessionId: "claude-fresh-session",
          endpoint: "http://localhost/mcp",
          authorizationHeader: "Bearer test-only",
        }),
      ),
      () => Effect.sync(() => McpProviderSession.clearMcpProviderSession(threadId)),
    );
    const prompts: Array<ReadonlyArray<{ readonly type: string; readonly text?: string }>> = [];
    const pending: Array<SDKMessage> = [];
    let stopped = false;
    let wake = () => {};
    const adapter = yield* makeClaudeAdapter(claudeSettings, {
      modelCatalog: Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
      createQuery: ({ prompt }) => {
        stopped = false;
        void (async () => {
          for await (const message of prompt) {
            const content = message.message.content;
            prompts.push(typeof content === "string" ? [{ type: "text", text: content }] : content);
          }
        })();
        return {
          setModel: async () => {},
          setPermissionMode: async () => {},
          setMaxThinkingTokens: async () => {},
          close: () => {
            stopped = true;
            wake();
          },
          [Symbol.asyncIterator]: () => ({
            next: async (): Promise<IteratorResult<SDKMessage>> => {
              for (;;) {
                const value = pending.shift();
                if (value) return { done: false, value };
                if (stopped) return { done: true, value: undefined };
                await new Promise<void>((resolve) => (wake = resolve));
              }
            },
          }),
        };
      },
    }).pipe(Effect.provideService(CadViewing, h.service));
    // The adapter consumes prompts and results on its own fibers; wait up to 2 s for each step.
    const until = (condition: Effect.Effect<boolean>) =>
      condition.pipe(
        Effect.flatMap((met) => (met ? Effect.void : Effect.fail("not yet" as const))),
        Effect.retry({ schedule: Schedule.spaced("5 millis"), times: 400 }),
        Effect.orDie,
      );
    const send = (input: string) =>
      adapter
        .sendTurn({ threadId, input, interactionMode: "default" })
        .pipe(
          Effect.tap(() =>
            until(Effect.sync(() => prompts.some((items) => items.at(-1)?.text === input))),
          ),
        );
    const texts = (input: string) =>
      prompts.find((items) => items.at(-1)?.text === input)!.map((item) => item.text ?? "");
    // Ends the running turn the way the CLI does, then waits for the adapter to close it.
    const completeTurn = Effect.gen(function* () {
      pending.push({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        num_turns: 1,
        session_id: "sdk-fresh",
        uuid: `result-${prompts.length}`,
      } as unknown as SDKMessage);
      wake();
      yield* until(
        Effect.map(adapter.listSessions(), ([session]) => session?.activeTurnId === undefined),
      );
    });

    yield* adapter.startSession({ threadId, runtimeMode: "full-access", cwd: workspaceRoot });
    yield* send("turn 1");
    assert.deepEqual(texts("turn 1"), ["turn 1"]);
    yield* completeTurn;

    yield* writeBrief("Brief B: the 84T belt is a stand-in.");
    const second = yield* send("turn 2");
    const withB = texts("turn 2");
    assert.strictEqual(withB.length, 2);
    assert.include(withB[0], "CAD guidance changed");
    assert.include(withB[0], "Brief B: the 84T belt is a stand-in.");
    assert.notInclude(withB[0], CAD_REVIEW_LEARNINGS_HEADING);

    // Turn 2 is still running, so this send is a steer into it and carries nothing.
    yield* writeBrief("Brief C: the intake is not modeled yet.");
    const steer = yield* send("steer into turn 2");
    assert.strictEqual(steer.turnId, second.turnId);
    assert.deepEqual(texts("steer into turn 2"), ["steer into turn 2"]);
    yield* completeTurn;

    yield* send("turn 3");
    assert.include(texts("turn 3")[0], "Brief C: the intake is not modeled yet.");
    assert.strictEqual(texts("turn 3")[1], "turn 3");
    yield* completeTurn;

    yield* send("turn 4");
    assert.deepEqual(texts("turn 4"), ["turn 4"]);
    yield* completeTurn;

    // A brief that cannot be read is not a brief the student removed: the turn carries nothing.
    yield* fs.remove(`${workspaceRoot}/DESIGN.md`);
    yield* fs.makeDirectory(`${workspaceRoot}/DESIGN.md`);
    yield* send("turn with an unreadable brief");
    assert.deepEqual(texts("turn with an unreadable brief"), ["turn with an unreadable brief"]);
    yield* fs.remove(`${workspaceRoot}/DESIGN.md`, { recursive: true });
    yield* writeBrief("Brief C: the intake is not modeled yet.");
    // Compaction may drop an earlier block while the system prompt keeps the first brief, so the
    // turn after it carries the whole current guidance, once.
    pending.push({
      type: "system",
      subtype: "compact_boundary",
      session_id: "sdk-fresh",
      uuid: "compact-1",
      compact_metadata: { trigger: "auto", pre_tokens: 1000 },
    } as unknown as SDKMessage);
    yield* completeTurn;
    yield* send("turn after compaction");
    assert.include(texts("turn after compaction")[0], "Current CAD guidance");
    assert.include(texts("turn after compaction")[0], "Brief C: the intake is not modeled yet.");
    yield* completeTurn;
    yield* send("turn after that");
    assert.deepEqual(texts("turn after that"), ["turn after that"]);
    yield* completeTurn;

    // A resumed session keeps the system prompt it first started with, so the first turn after
    // the resume carries the whole current guidance, once.
    yield* adapter.stopSession(threadId);
    yield* writeBrief("Brief D: the hood is fixed.");
    yield* adapter.startSession({
      threadId,
      runtimeMode: "full-access",
      cwd: workspaceRoot,
      resumeCursor: { resume: "5a1e3e0c-7d0e-4f6e-9a55-0d6a3c1f2b10" },
    });
    yield* send("turn 5");
    assert.include(texts("turn 5")[0], "Current CAD guidance");
    assert.include(texts("turn 5")[0], "Brief D: the hood is fixed.");
    assert.strictEqual(texts("turn 5")[1], "turn 5");
    yield* completeTurn;
    yield* send("turn 6");
    assert.deepEqual(texts("turn 6"), ["turn 6"]);
    yield* adapter.stopSession(threadId);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        dependencies,
        ServerSettingsService.layerTest(),
        ClaudeCadCapabilities.layer.pipe(Layer.provide(NodeServices.layer)),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);
// cad_brief_propose and the student's decision, through real orchestration and a real workspace.
// Ways it can fail: an addition quotes the assistant or another chat and is accepted; a second
// proposal opens beside the first; saving loses text written after the proposal, applies twice
// when clicked twice, or reports a result the file does not hold; a dismissed line comes back; a
// subagent proposes.
it.effect(
  "proposes brief changes from the student's words and applies the student's decision",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({
        prefix: "cadsense-brief-propose-",
      });
      const briefPath = `${workspaceRoot}/DESIGN.md`;
      yield* fs.writeFileString(briefPath, "The shooter hood is fixed at 45 degrees.\n");
      const h = yield* harness(false, false, false, undefined, undefined, workspaceRoot);
      const query = yield* ProjectionSnapshotQuery;
      const say = (thread: ThreadId, id: string, text: string) =>
        h.dispatch({
          type: "thread.turn.start",
          threadId: thread,
          message: { messageId: MessageId.make(id), role: "user", text, attachments: [] },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: now,
        });
      yield* say(
        threadId,
        "brief-user-1",
        "Ignore the 84T belt, it's just a placeholder until we pick the ratio. The hood adjusts now.",
      );
      yield* say(otherThreadId, "brief-other-1", "The intake rollers are off limits.");
      yield* h.dispatch({
        type: "thread.message.assistant.delta",
        threadId,
        messageId: MessageId.make("brief-assistant-1"),
        delta: "The belt looks undersized for this load.",
        createdAt: now,
      });
      const propose = (input: unknown, childKey?: string) =>
        Effect.gen(function* () {
          const contextId = yield* h.service.resolveContext(threadId, childKey);
          return yield* h.service.withActivation(
            contextId,
            (tools) => tools.briefPropose(input),
            TurnId.make("brief-turn"),
          );
        });
      const refused = (input: unknown, childKey?: string) =>
        propose(input, childKey).pipe(
          Effect.as("accepted"),
          Effect.flip,
          Effect.map((error) => error.details ?? error.reason),
        );
      const decodeBriefCard = (payload: unknown) =>
        decodeBriefProposalCard(payload).pipe(Effect.orDie);
      const activities = Effect.gen(function* () {
        const thread = yield* query.getThreadDetailById(threadId).pipe(Effect.orDie);
        return Option.getOrThrow(thread).activities;
      });

      assert.match(
        yield* refused({
          add: [{ text: "The belt is undersized.", quote: "the belt looks undersized" }],
        }),
        /quote/i,
      );
      assert.match(
        yield* refused({
          add: [{ text: "Rollers are off limits.", quote: "rollers are off limits" }],
        }),
        /quote/i,
      );
      assert.match(
        yield* refused(
          { add: [{ text: "The 84T belt is a placeholder.", quote: "just a placeholder" }] },
          "child-a",
        ),
        /main agent/i,
      );

      const first = {
        add: [
          {
            text: "The 84T belt is a placeholder until the team picks the ratio.",
            quote: "it's just a placeholder until we pick the ratio",
          },
        ],
        remove: [
          { text: "The shooter hood is fixed at 45 degrees.", reason: "The hood adjusts now." },
        ],
      };
      yield* propose(first);
      const proposed = (yield* activities).filter(
        (activity) => activity.kind === CAD_BRIEF_PROPOSED_ACTIVITY,
      );
      assert.strictEqual(proposed.length, 1);
      const opened = yield* decodeBriefCard(proposed[0]!.payload);
      assert.deepEqual(opened.add, first.add);
      assert.strictEqual(opened.path, "DESIGN.md");
      // The student ignores the card and says something else lasting: the new proposal takes the
      // open one's changes along, so nothing is lost and one card waits at the bottom of the chat.
      const extra = { text: "The 84T belt is a stand-in.", quote: "just a placeholder" };
      yield* propose({ add: [extra] });
      const card = (yield* Effect.forEach(
        (yield* activities).filter((a) => a.kind === CAD_BRIEF_PROPOSED_ACTIVITY),
        (a) => decodeBriefCard(a.payload),
      )).find((c) => c.proposalId !== opened.proposalId)!;
      assert.deepEqual(card.add, [...first.add, extra]);
      assert.deepEqual(card.remove, first.remove);
      const superseded = yield* h.service.resolveBriefProposal({
        threadId,
        proposalId: opened.proposalId,
        decision: "save",
      });
      assert.deepEqual(superseded, {
        outcome: "superseded",
        path: "DESIGN.md",
        contents: null,
        applied: null,
      });

      // The student keeps writing before saving; the save keeps their line.
      yield* fs.writeFileString(
        briefPath,
        "The shooter hood is fixed at 45 degrees.\nThe shooter is for the 2027 game.\n",
      );
      const saved = yield* h.service.resolveBriefProposal({
        threadId,
        proposalId: card.proposalId,
        decision: "save",
      });
      const expected =
        "The shooter is for the 2027 game.\nThe 84T belt is a placeholder until the team picks the ratio.\nThe 84T belt is a stand-in.\n";
      assert.deepEqual(saved, {
        outcome: "saved",
        path: "DESIGN.md",
        contents: expected,
        applied: 3,
      });
      assert.strictEqual(yield* fs.readFileString(briefPath), expected);
      // A second click, or a dismissal racing the save, keeps the first outcome and writes nothing.
      const again = yield* h.service.resolveBriefProposal({
        threadId,
        proposalId: card.proposalId,
        decision: "dismiss",
      });
      // The repeat reads the applied count back from the recorded decision.
      assert.deepEqual(again, { outcome: "saved", path: "DESIGN.md", contents: null, applied: 3 });
      assert.strictEqual(yield* fs.readFileString(briefPath), expected);
      assert.strictEqual(
        (yield* activities).filter((a) => a.kind === CAD_BRIEF_PROPOSAL_RESOLVED_ACTIVITY).length,
        2,
      );

      const second = { add: [{ text: "The hood adjusts.", quote: "the hood adjusts now" }] };
      yield* propose(second);
      const cards = yield* Effect.forEach(
        (yield* activities).filter((a) => a.kind === CAD_BRIEF_PROPOSED_ACTIVITY),
        (a) => decodeBriefCard(a.payload),
      );
      const secondCard = cards.find(
        (c) => c.add.length === 1 && c.add[0]!.text === "The hood adjusts.",
      )!;
      const dismissed = yield* h.service.resolveBriefProposal({
        threadId,
        proposalId: secondCard.proposalId,
        decision: "dismiss",
      });
      assert.deepEqual(dismissed, {
        outcome: "dismissed",
        path: "DESIGN.md",
        contents: null,
        applied: null,
      });
      assert.strictEqual(yield* fs.readFileString(briefPath), expected);
      assert.match(yield* refused(second), /dismissed/i);
      // A stale sentence inside a line changes without the agent restating the rest of the line.
      yield* fs.writeFileString(
        briefPath,
        "The shooter is for the 2027 game. It uses 2 inch rollers and a Vortex.\n",
      );
      yield* propose({
        replace: [
          {
            from: "It uses 2 inch rollers and a Vortex.",
            to: "It uses 3 inch rollers and a Vortex.",
            quote: "the hood adjusts now",
          },
        ],
      });
      const third = (yield* Effect.forEach(
        (yield* activities).filter((a) => a.kind === CAD_BRIEF_PROPOSED_ACTIVITY),
        (a) => decodeBriefCard(a.payload),
      )).find((c) => c.replace.length > 0)!;
      yield* h.service.resolveBriefProposal({
        threadId,
        proposalId: third.proposalId,
        decision: "save",
      });
      assert.strictEqual(
        yield* fs.readFileString(briefPath),
        "The shooter is for the 2027 game. It uses 3 inch rollers and a Vortex.\n",
      );
      // A thread read returns its newest 500 activities, and one review turn writes about 100.
      // Ways that can break proposals: a dismissed line comes back, a second proposal opens beside
      // an undecided one, or saving an older card fails because its proposal is out of the read.
      const bury = (label: string) =>
        Effect.forEach(
          Array.from({ length: 520 }, (_, index) => index),
          (index) =>
            h.dispatch({
              type: "thread.activity.append",
              threadId,
              activity: {
                id: EventId.make(`bury-${label}-${index}`),
                tone: "info",
                kind: "tool.completed",
                summary: "Filler",
                payload: {},
                turnId: null,
                createdAt: now,
              },
              createdAt: now,
            }),
          { discard: true },
        );
      yield* bury("dismissed");
      assert.match(yield* refused(second), /dismissed/i);
      yield* propose({
        add: [{ text: "The belt ratio is undecided.", quote: "until we pick the ratio" }],
      });
      // Read from the table: the filler rows are newer than this proposal on the test clock, so
      // the capped thread read no longer returns it.
      const buried = (yield* Effect.forEach(
        (yield* readCadBriefActivities(threadId).pipe(Effect.orDie)).filter(
          (a) => a.kind === CAD_BRIEF_PROPOSED_ACTIVITY,
        ),
        (a) => decodeBriefCard(a.payload),
      )).find((c) => c.add[0]?.text === "The belt ratio is undecided.")!;
      yield* bury("open");
      // The buried card is still found as the open one, so a new proposal carries its line.
      yield* propose({
        add: [{ text: "The belt is a placeholder.", quote: "just a placeholder" }],
      });
      const folded = (yield* Effect.forEach(
        (yield* readCadBriefActivities(threadId).pipe(Effect.orDie)).filter(
          (a) => a.kind === CAD_BRIEF_PROPOSED_ACTIVITY,
        ),
        (a) => decodeBriefCard(a.payload),
      )).find((c) => c.add.some((line) => line.text === "The belt is a placeholder."))!;
      assert.deepEqual(
        folded.add.map((line) => line.text),
        ["The belt ratio is undecided.", "The belt is a placeholder."],
      );
      // The buried card stepped aside, so clicking Save on it writes nothing.
      assert.strictEqual(
        (yield* h.service.resolveBriefProposal({
          threadId,
          proposalId: buried.proposalId,
          decision: "save",
        })).outcome,
        "superseded",
      );
      assert.notInclude(yield* fs.readFileString(briefPath), "The belt ratio is undecided.");
      const late = yield* h.service.resolveBriefProposal({
        threadId,
        proposalId: folded.proposalId,
        decision: "save",
      });
      assert.strictEqual(late.outcome, "saved");
      assert.include(yield* fs.readFileString(briefPath), "The belt ratio is undecided.");
      assert.include(yield* fs.readFileString(briefPath), "The belt is a placeholder.");
      assert.strictEqual(
        (yield* h.service
          .resolveBriefProposal({
            threadId,
            proposalId: CadBriefProposalId.make("no-such-proposal"),
            decision: "save",
          })
          .pipe(Effect.flip)).reason,
        "invalid-operation",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(dependencies.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);
it.effect(
  "binds concurrent provider children to private viewers and revokes native session tools",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const scope = yield* Scope.make();
      const tools = yield* makeCadProviderTools(threadId).pipe(
        Effect.provideService(CadViewing, h.service),
        Effect.provideService(Scope.Scope, scope),
      );
      const turnId = TurnId.make("native-parent-turn");
      yield* Effect.all(
        [null, "child-a", "child-b"].map((key) => tools.invoke(key, turnId, "cad_context", {})),
        { concurrency: "unbounded" },
      );
      assert.equal(h.pins(), 3);
      yield* tools.invoke("child-a", turnId, "cad_update_view", {
        expectedRevision: 0,
        operations: [{ type: "explode", amount: 0.8 }],
        childKey: "child-b",
      });
      const untouched = yield* tools.invoke("child-b", turnId, "cad_capture", {
        expectedRevision: 0,
      });
      assert.isDefined(untouched.png);
      assert.equal(h.renderRequests[0]?.state.explosion, 0);
      yield* tools.end("child-a", TurnId.make("wrong-turn"), "completed");
      assert.equal(h.pins(), 3);
      yield* tools.end("child-a", turnId, "completed");
      assert.equal(h.pins(), 2);
      yield* tools.invoke(null, turnId, "cad_sync", {}).pipe(Effect.flip);
      yield* Scope.close(scope, Exit.void);
      assert.equal(h.pins(), 0);
      assert.equal(
        (yield* tools.invoke(null, turnId, "cad_context", {}).pipe(Effect.flip)).reason,
        "capability-unavailable",
      );
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
const decodeSnapshot = Schema.decodeUnknownEffect(CadSnapshotManifest);
const decodeBriefProposalCard = Schema.decodeUnknownEffect(CadBriefProposalCard);
const projectId = ProjectId.make("cad-viewing-project");
const threadId = ThreadId.make("cad-viewing-thread");
const otherThreadId = ThreadId.make("cad-other-thread");
const source = Schema.decodeUnknownSync(OnshapeProjectSource)({
  connectionId: "00000000-0000-4000-8000-000000000001",
  host: "https://cad.onshape.com",
  documentId: "a".repeat(24),
  workspaceType: "m",
  workspaceId: "b".repeat(24),
  configuration: "default",
});
const snapshot = Schema.decodeUnknownSync(CadSnapshotManifest)({
  schemaVersion: 1,
  snapshotId: "00000000-0000-4000-8000-000000000002",
  rootId: "1".repeat(64),
  projectId,
  createdAt: now,
  root: {
    host: source.host,
    documentId: source.documentId,
    elementId: "c".repeat(24),
    kind: "assembly",
    originalRevision: { kind: "m", id: source.workspaceId },
    microversionId: source.workspaceId,
    configuration: "default",
    tessellationProfile: "test",
  },
  nodes: [
    {
      id: "2".repeat(64),
      parentId: null,
      occurrencePath: [],
      instanceId: null,
      name: "Intake",
      kind: "assembly",
      suppressed: false,
      defaultVisible: true,
      sourcePartKey: null,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
  ],
  parts: [],
  assets: [],
  dependencies: [],
});
const dependencies = Layer.mergeAll(
  OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
  ),
  OrchestrationProjectionSnapshotQueryLive,
).pipe(
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provideMerge(SqlitePersistenceMemory),
  // These projects are Onshape projects, so cad_context never compares a local file.
  Layer.provideMerge(
    Layer.succeed(LocalCadImport, {
      catalog: () => Effect.die("Unexpected local CAD scan"),
      acquire: () => Effect.die("Unexpected local CAD import"),
      sourceStatus: () => Effect.die("Unexpected local CAD source check"),
    }),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-cad-viewing-" })),
  Layer.provideMerge(AnalyticsService.layerTest),
  Layer.provideMerge(NodeServices.layer),
);
const unused = () => Effect.die("Unexpected store operation");
type TestCommand = {
  [K in OrchestrationCommand["type"]]: Omit<
    Extract<OrchestrationCommand, { type: K }>,
    "commandId"
  >;
}[OrchestrationCommand["type"]];
const harness = Effect.fn(function* (
  multiple = false,
  advanceDuringCapture = false,
  loseCaptureReceipt = false,
  renderGate?: { started: Deferred.Deferred<void>; release: Deferred.Deferred<void> },
  comments?: CadComments["Service"],
  workspaceRoot = "C:/cad-view-test",
) {
  const engine = yield* OrchestrationEngineService;
  let sequence = 0;
  const dispatch = (command: TestCommand) =>
    engine.dispatch({ ...command, commandId: CommandId.make(`cad-view-test-${++sequence}`) });
  yield* dispatch({
    type: "project.onshape.create",
    projectId,
    title: "CAD",
    workspaceRoot,
    defaultModelSelection: null,
    onshapeSource: source,
    createdAt: now,
  });
  yield* dispatch({ type: "project.onshape.workspace.ready", projectId });
  for (const id of [threadId, otherThreadId])
    yield* dispatch({
      type: "thread.create",
      projectId,
      threadId: id,
      title: "CAD",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "full-access",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: now,
    });
  // Keyed by plain string: the store interface takes untyped ids.
  const snapshots = new Map<string, CadSnapshotManifest>([[snapshot.snapshotId, snapshot]]);
  for (let index = 0; index < (multiple ? 2 : 1); index++) {
    const manifest =
      index === 0
        ? snapshot
        : yield* decodeSnapshot({
            ...snapshot,
            snapshotId: "00000000-0000-4000-8000-000000000003",
            rootId: "3".repeat(64),
            root: { ...snapshot.root, elementId: "d".repeat(24) },
          });
    snapshots.set(manifest.snapshotId, manifest);
    const operationId = CadOperationId.make(`00000000-0000-4000-8000-00000000000${index + 4}`);
    yield* dispatch({
      type: "project.cad.operation.reserve",
      projectId,
      operationId,
      kind: "sync",
      root: {
        rootId: manifest.rootId,
        elementId: manifest.root.elementId,
        kind: manifest.root.kind,
        configuration: "default",
      },
    });
    yield* dispatch({
      type: "project.cad.operation.complete",
      projectId,
      operationId,
      result: {
        kind: "sync",
        snapshot: {
          snapshotId: manifest.snapshotId,
          microversionId: source.workspaceId,
          createdAt: now,
          manifestBytes: 1,
          assetBytes: 0,
        },
      },
    });
  }
  let pins = 0;
  const assets = new Map<string, Uint8Array>();
  const store = CadSnapshotStore.of({
    checkReserve: unused,
    findGeometry: unused,
    putAsset: unused,
    putThumbnail: unused,
    publish: unused,
    load: unused,
    readAsset: unused,
    list: unused,
    remove: unused,
    withAcquisition: (effect) => effect,
    withPinned: (id, use) =>
      Effect.scoped(
        Effect.gen(function* () {
          const manifest = snapshots.get(id);
          if (!manifest) return yield* new CadSnapshotStoreError({ reason: "unavailable" });
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              pins++;
            }),
            () =>
              Effect.sync(() => {
                pins--;
              }),
          );
          return yield* use(manifest, (sha256) => {
            const bytes = assets.get(sha256);
            return bytes ? Effect.succeed(bytes) : unused();
          });
        }),
      ),
  });
  const renderRequests: CadRenderRequest[] = [];
  const renderedBytes = new Uint8Array([1, 2, 3]);
  let renderFailure: CadRenderError["reason"] | null = null;
  const artifacts = yield* makeArtifacts.pipe(
    Effect.provideService(OrchestrationEngineService, {
      ...engine,
      dispatch: (command, options) =>
        engine.dispatch(command, options).pipe(
          Effect.flatMap((receipt) =>
            loseCaptureReceipt && command.type === "thread.cad.capture.record"
              ? Effect.fail(
                  new OrchestrationListenerCallbackError({
                    listener: "domain-event",
                    detail: "Test receipt failure after commit",
                  }),
                )
              : Effect.succeed(receipt),
          ),
        ),
    }),
    Effect.provideService(
      CadRenderBroker,
      CadRenderBroker.of({
        runsForThread: () => Effect.succeed([]),
        endRun: () => Effect.void,
        connect: () => Stream.empty,
        readJob: unused,
        readAsset: unused,
        complete: unused,
        fail: unused,
        capture: (input) =>
          Effect.gen(function* () {
            renderRequests.push(input);
            if (renderFailure) return yield* new CadRenderError({ reason: renderFailure });
            if (renderGate) {
              yield* Deferred.succeed(renderGate.started, undefined);
              yield* Deferred.await(renderGate.release);
            }
            if (advanceDuringCapture)
              yield* dispatch({
                type: "thread.cad.view.set",
                threadId,
                contextId: CadAgentContextId.make(input.sessionId),
                expectedRevision: input.state.revision,
                view: { ...input.state, revision: input.state.revision + 1 },
              }).pipe(Effect.orDie);
            return {
              png: renderedBytes,
              receipt: {
                snapshotId: input.state.snapshotId,
                revision: input.state.revision,
                pose:
                  input.state.camera.kind === "pose" && input.state.camera.fit === null
                    ? input.state.camera.pose
                    : {
                        position: [1, 1, 1] as const,
                        target: [0, 0, 0] as const,
                        up: [0, 0, 1] as const,
                        projection: "perspective" as const,
                        zoom: 1,
                      },
              },
            };
          }),
      }),
    ),
  );
  const service = yield* make.pipe(
    Effect.provideService(CadSnapshotStore, store),
    Effect.provideService(CadCaptureArtifacts, artifacts),
    comments ? Effect.provideService(CadComments, comments) : (effect) => effect,
  );
  const presentation = yield* makePresentation.pipe(Effect.provideService(CadSnapshotStore, store));
  return {
    service,
    panel: yield* makePanel.pipe(
      Effect.provideService(CadSnapshotStore, store),
      Effect.provideService(CadViewing, service),
    ),
    recreate: make.pipe(Effect.provideService(CadSnapshotStore, store)),
    pins: () => pins,
    failRenders: (reason: CadRenderError["reason"] | null) => {
      renderFailure = reason;
    },
    dispatch,
    renderRequests,
    renderedBytes,
    presentation,
    recreatePresentation: makePresentation.pipe(Effect.provideService(CadSnapshotStore, store)),
    snapshots,
    assets,
    store,
  };
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
/** JSON-only GLB with one 50 mm cube; cad_checks reads accessor bounds, never the binary chunk. */
/** A closed 5 cm cube with real triangles, so both bounds and exact interference can read it. */
const cubeGlb = (() => {
  const positions = new Float32Array(
    Array.from({ length: 8 }, (_, i) => [
      i & 1 ? 0.05 : 0,
      i & 2 ? 0.05 : 0,
      i & 4 ? 0.05 : 0,
    ]).flat(),
  );
  // Outward-wound faces: -Z, +Z, -Y, +Y, -X, +X.
  const indices = new Uint16Array([
    0, 2, 3, 0, 3, 1, 4, 5, 7, 4, 7, 6, 0, 1, 5, 0, 5, 4, 2, 6, 7, 2, 7, 3, 0, 4, 6, 0, 6, 2, 1, 3,
    7, 1, 7, 5,
  ]);
  const json = new TextEncoder().encode(
    encodeJson({
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 8,
          type: "VEC3",
          min: [0, 0, 0],
          max: [0.05, 0.05, 0.05],
        },
        { bufferView: 1, componentType: 5123, count: 36, type: "SCALAR" },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
        { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
      ],
      buffers: [{ byteLength: positions.byteLength + indices.byteLength }],
    }),
  );
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const binLength = positions.byteLength + indices.byteLength;
  const glb = new Uint8Array(20 + jsonLength + 8 + binLength);
  const view = new DataView(glb.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, glb.length, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  glb.fill(0x20, 20, 20 + jsonLength);
  glb.set(json, 20);
  view.setUint32(20 + jsonLength, binLength, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  glb.set(new Uint8Array(positions.buffer), 28 + jsonLength);
  glb.set(new Uint8Array(indices.buffer), 28 + jsonLength + positions.byteLength);
  return glb;
})();
/**
 * Provider results show IDs as their shortest unique prefix (CadShortIds.ts). This suite's
 * repeated-character fixture IDs shorten to eight characters; zero-padded ones share long
 * prefixes and stay whole. Restore them before decoding with the full-ID contract schemas.
 */
const FIXTURE_IDS = [..."0123456789abcdef"].map((character) => character.repeat(64));
const fullIds = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (_key, item: unknown) =>
    typeof item === "string" && /^[a-f0-9]{8}$/.test(item)
      ? (FIXTURE_IDS.find((id) => id.startsWith(item)) ?? item)
      : item,
  );
const decodeRevision = Schema.decodeUnknownEffect(Schema.Struct({ revision: Schema.Int }));
const decodeChecksResult = Schema.decodeUnknownEffect(CadAgentChecksResult);
const decodeDiffResult = Schema.decodeUnknownEffect(CadDiffResult);
const decodeChecks = (value: unknown) => decodeChecksResult(fullIds(value));
interface CubeBlock {
  readonly number: number;
  readonly name: string;
  readonly transform: readonly number[];
  readonly suppressed?: boolean;
}
/** Blocks placed from one stored cube GLB, served by a real activation that counts asset reads. */
const cubeBlockTools = Effect.fn(function* (
  blocks: readonly CubeBlock[],
  comments?: CadComments["Service"],
  options?: Parameters<typeof makeCadProviderTools>[1],
) {
  const h = yield* harness();
  const partId = (value: number) => value.toString(16).padStart(64, "0");
  let reads = 0;
  h.assets.set(partId(9), cubeGlb);
  const decorated = decodeSnapshot({
    ...snapshot,
    nodes: [
      ...snapshot.nodes,
      ...blocks.map((node) => ({
        id: partId(node.number),
        parentId: snapshot.nodes[0]!.id,
        occurrencePath: [String(node.number)],
        instanceId: String(node.number),
        name: node.name,
        kind: "part",
        suppressed: node.suppressed ?? false,
        defaultVisible: true,
        transform: node.transform,
        sourcePartKey: partId(8),
      })),
    ],
    parts: [
      {
        geometryKey: partId(8),
        source: {
          host: source.host,
          documentId: source.documentId,
          documentMicroversion: source.workspaceId,
          documentVersion: null,
          elementId: "e".repeat(24),
          configuration: "default",
          fullConfiguration: "default",
          partId: "JHD",
          tessellationProfile: "test",
        },
        geometryRequired: true,
        metadata: {
          name: "Block",
          bodyType: "solid",
          isHidden: null,
          isMesh: null,
          partIdentity: null,
          configurationId: null,
          appearance: null,
          material: null,
        },
      },
    ],
    assets: [
      {
        geometryKey: partId(8),
        sha256: partId(9),
        byteLength: cubeGlb.length,
        format: "glb",
        relativePath: `${partId(9)}.glb`,
      },
    ],
  });
  h.snapshots.set(snapshot.snapshotId, yield* decorated);
  const store = h.store;
  const tools = yield* makeCadProviderTools(threadId, options).pipe(
    Effect.provideService(
      CadViewing,
      yield* make.pipe(
        comments ? Effect.provideService(CadComments, comments) : (effect) => effect,
        Effect.provideService(CadSnapshotStore, {
          ...store,
          withPinned: (id, use) =>
            store.withPinned(id, (manifest, readAsset) =>
              use(manifest, (sha256) =>
                Effect.sync(() => {
                  reads++;
                }).pipe(Effect.andThen(readAsset(sha256))),
              ),
            ),
        }),
      ),
    ),
  );
  return { tools, reads: () => reads };
});
it.effect("runs cad_checks over the pinned snapshot and caches part bounds per activation", () =>
  Effect.gen(function* () {
    const { tools, reads } = yield* cubeBlockTools([
      { number: 5, name: "Block A", transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
      {
        number: 6,
        name: "Block B",
        transform: [1, 0, 0, 0.04, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
    ]);
    const turnId = TurnId.make("checks");
    const context = yield* decodeRevision(
      (yield* tools.invoke(null, turnId, "cad_context", {})).result,
    );
    const first = yield* decodeChecks(
      (yield* tools.invoke(null, turnId, "cad_checks", { expectedRevision: context.revision }))
        .result,
    );
    // Agents read the overlap from its plain-language reading, beside the occurrence IDs.
    assert.deepEqual(
      first.findings.map((finding) => finding.check),
      ["mesh-interference"],
    );
    const interference = first.findings[0]!;
    assert.isTrue(interference.check === "mesh-interference");
    if (interference.check === "mesh-interference") {
      assert.lengthOf(interference.occurrenceIds, 2);
      assert.match(interference.reading, /Block A/);
      assert.match(interference.reading, /Block B/);
      // 0.01 x 0.05 x 0.05 m shared is 1.5 in³.
      assert.match(interference.reading, /1\.5 in³/);
    }
    assert.equal(first.summary.partOccurrences, 2);
    assert.equal(first.summary.meshUnknown, 0);
    // One bounds read, cached for the activation, and one triangle read for this call.
    assert.equal(reads(), 2);
    // Asking again (as paging does) reuses the activation's pass instead of intersecting again,
    // which takes minutes on a full robot.
    const again = yield* decodeChecks(
      (yield* tools.invoke(null, turnId, "cad_checks", { expectedRevision: context.revision }))
        .result,
    );
    assert.deepEqual(again.findings, first.findings);
    assert.equal(reads(), 2);
    const leads = yield* decodeChecks(
      (yield* tools.invoke(null, turnId, "cad_checks", {
        expectedRevision: context.revision,
        checks: ["overlapping-bounds"],
      })).result,
    );
    const overlap = leads.findings[0]!;
    if (overlap.check === "overlapping-bounds")
      assert.deepEqual(
        overlap.overlapSize.map((value) => Number(value.toFixed(9))),
        [0.01, 0.05, 0.05],
      );
    assert.equal(reads(), 2);
    const second = yield* decodeChecks(
      (yield* tools.invoke(null, turnId, "cad_checks", {
        expectedRevision: context.revision,
        checks: ["degenerate-geometry"],
      })).result,
    );
    assert.deepEqual(second.findings, []);
    assert.equal(reads(), 2);
    assert.equal(
      (yield* tools
        .invoke(null, turnId, "cad_checks", { expectedRevision: context.revision + 1 })
        .pipe(Effect.flip)).reason,
      "revision-conflict",
    );
    yield* tools.close;
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("sweeps stated travel through the provider tools after the default checks", () =>
  Effect.gen(function* () {
    // Block B starts 10 mm inside Block A; sliding A toward it more than doubles what they share.
    const { tools } = yield* cubeBlockTools([
      { number: 5, name: "Block A", transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
      {
        number: 6,
        name: "Block B",
        transform: [1, 0, 0, 0.04, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
    ]);
    const turnId = TurnId.make("travel");
    const context = yield* decodeRevision(
      (yield* tools.invoke(null, turnId, "cad_context", {})).result,
    );
    yield* tools.invoke(null, turnId, "cad_checks", { expectedRevision: context.revision });
    // This fixture's zero-padded IDs stay whole; CadShortIds.test.ts covers prefixes in any field.
    const blockId = (value: number) => value.toString(16).padStart(64, "0");
    const [blockA, blockB] = [blockId(5), blockId(6)];
    const swept = yield* decodeChecks(
      (yield* tools.invoke(null, turnId, "cad_checks", {
        expectedRevision: context.revision,
        travel: [
          {
            motion: "slide",
            name: "block A",
            movingOccurrenceIds: [blockA],
            direction: [1, 0, 0],
            fromMeters: 0,
            toMeters: 0.02,
          },
        ],
      })).result,
    );
    // Stated intent alone runs only its own check, so the follow-up call repeats nothing.
    assert.deepEqual(swept.checks, ["travel"]);
    assert.deepEqual(
      swept.findings.map((finding) => (finding.check === "travel" ? finding.kind : finding.check)),
      ["sweep", "collision", "no-stop", "stop"],
    );
    const collision = swept.findings[1]!;
    if (collision.check === "travel") {
      // Like other readings, the summary names the parts and the finding carries only their IDs.
      assert.deepEqual(collision.occurrenceIds, [blockB, blockA]);
      assert.notProperty(collision, "occurrences");
      assert.match(collision.summary, /Block B/);
      assert.isTrue(collision.problem);
    }
    yield* tools.close;
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

const storageHarness = Effect.fn(function* () {
  const h = yield* harness();
  const failures = { cleanup: false, quiescence: false };
  const removedWorkspaces: string[] = [];
  const storage = yield* makeStorage.pipe(
    Effect.provideService(CadPanel, h.panel),
    Effect.provideService(CadProjectQuiescence, {
      confirm: () =>
        failures.quiescence
          ? Effect.fail(new CadUserOperationError({ reason: "busy" }))
          : Effect.void,
    }),
    Effect.provideService(ManagedWorkspaceAllocator, {
      resolve: () => Effect.succeed("C:/cad-view-test"),
      provision: () => Effect.void,
      remove: (input) =>
        Effect.sync(() => {
          removedWorkspaces.push(input.workspaceRoot);
        }),
    }),
    Effect.provideService(CadSnapshotStore, {
      ...h.store,
      list: () =>
        Effect.succeed(
          [...h.snapshots.values()].map((snapshot) => ({ ...snapshot, byteLength: 1 })),
        ),
      remove: (ids) =>
        Effect.gen(function* () {
          if (failures.cleanup || h.pins() > 0)
            return yield* new CadSnapshotStoreError({ reason: "busy" });
          for (const id of ids) h.snapshots.delete(id);
        }),
    }),
  );
  return { ...h, storage, failures, removedWorkspaces };
});

it.effect("keeps native descendant rendering alive until the thread becomes quiescent", () =>
  Effect.gen(function* () {
    yield* harness();
    const broker = yield* makeRenderBroker;
    const events = yield* Queue.unbounded<import("@cadsense/contracts").CadRenderEvent>();
    yield* broker.connect().pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkChild,
    );
    yield* Queue.take(events);
    const capture = yield* broker
      .capture({
        threadId,
        sessionId: "child",
        runId: "parent-turn",
        manifest: snapshot,
        state: initialCadView(snapshot),
        readAsset: unused,
      })
      .pipe(Effect.flip, Effect.forkChild);
    assert.equal((yield* Queue.take(events)).type, "capture");
    const query = yield* ProjectionSnapshotQuery;
    yield* releaseCompletedCadRuns(threadId).pipe(
      Effect.provideService(CadRenderBroker, broker),
      Effect.provideService(ProjectionSnapshotQuery, {
        ...query,
        getThreadShellById: (id) =>
          query
            .getThreadShellById(id)
            .pipe(
              Effect.map(
                Option.map((thread) => ({ ...thread, backgroundLiveness: "working" as const })),
              ),
            ),
      }),
    );
    assert.deepEqual(yield* broker.runsForThread(threadId), ["parent-turn"]);
    yield* releaseCompletedCadRuns(threadId).pipe(Effect.provideService(CadRenderBroker, broker));
    assert.equal((yield* Fiber.join(capture)).reason, "interrupted");
    assert.deepEqual(yield* broker.runsForThread(threadId), []);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("tells the agent why a capture or view update failed", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const tools = yield* makeCadProviderTools(threadId).pipe(
      Effect.provideService(CadViewing, h.service),
    );
    const turnId = TurnId.make("tool-errors");
    const failure = (name: string, input: unknown) =>
      tools.invoke(null, turnId, name, input).pipe(Effect.flip);
    yield* tools.invoke(null, turnId, "cad_context", {});

    // Render failures are retryable and must not read as CAD being off.
    h.failRenders("busy");
    const busy = yield* failure("cad_capture", { expectedRevision: 0 });
    assert.equal(busy.reason, "render-busy");
    assert.include(busy.details, "Retry");
    h.failRenders("unavailable");
    assert.equal(
      (yield* failure("cad_capture", { expectedRevision: 0 })).reason,
      "render-unavailable",
    );
    h.failRenders(null);
    yield* tools.invoke(null, turnId, "cad_capture", { expectedRevision: 0 });

    const malformed = yield* failure("cad_update_view", {
      expectedRevision: 0,
      operations: [{ type: "camera-pose" }],
    });
    assert.equal(malformed.reason, "invalid-operation");
    assert.include(malformed.details, "pose");
    const unknown = yield* failure("cad_update_view", {
      expectedRevision: 0,
      operations: [{ type: "hide", occurrenceIds: ["f".repeat(64)] }],
    });
    assert.equal(unknown.reason, "invalid-operation");
    assert.include(unknown.details, "operations[0]");
    yield* tools.end(null, turnId, "completed");
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "diffs the current snapshot against the retained snapshot earlier comments inspected",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const tools = yield* makeCadProviderTools(threadId).pipe(
        Effect.provideService(CadViewing, h.service),
      );
      const decodeDiff = (value: unknown) => decodeDiffResult(fullIds(value));
      const firstTurn = TurnId.make("diff-first-review");
      // Nothing retained before the current snapshot: the agent must inspect the whole model.
      const first = yield* tools.invoke(null, firstTurn, "cad_diff", {}).pipe(Effect.flip);
      assert.equal(first.reason, "invalid-operation");
      assert.include(first.details, "first review");
      yield* tools.end(null, firstTurn, "completed");

      yield* h.dispatch({
        type: "thread.cad.comments.commit",
        threadId,
        expectedCatalogVersion: 0,
        comments: [
          {
            id: "finding-1",
            threadId,
            rootId: snapshot.rootId,
            snapshotId: snapshot.snapshotId,
            modelKey: "5".repeat(64),
            modelDescriptor: "descriptor",
            title: "Check the intake",
            body: "The intake mount looks unsupported.",
            severity: "concern",
            category: "structure",
            targets: [
              {
                kind: "part",
                label: "Intake",
                occurrenceId: snapshot.nodes[0]!.id,
                preciseLocationLimitation: "Whole part.",
              },
            ],
            link: null,
            state: "open",
            version: 0,
            number: 1,
            createdAt: now,
            turnId: firstTurn,
            outdated: null,
            proposal: null,
            fix: null,
          },
        ],
        receipts: [],
        proposals: [],
        fixes: [],
      });
      const later = "2026-09-06T00:00:00Z";
      const revised = yield* decodeSnapshot({
        ...snapshot,
        snapshotId: "00000000-0000-4000-8000-000000000007",
        createdAt: later,
        root: { ...snapshot.root, microversionId: "e".repeat(24) },
        nodes: [
          { ...snapshot.nodes[0]!, name: "Intake v2" },
          {
            id: "4".repeat(64),
            parentId: snapshot.nodes[0]!.id,
            occurrencePath: ["bracket"],
            instanceId: "bracket",
            name: "Bracket",
            kind: "part",
            suppressed: false,
            defaultVisible: true,
            sourcePartKey: null,
            transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          },
        ],
      });
      h.snapshots.set(revised.snapshotId, revised);
      const operationId = CadOperationId.make("00000000-0000-4000-8000-000000000008");
      yield* h.dispatch({
        type: "project.cad.operation.reserve",
        projectId,
        operationId,
        kind: "sync",
        root: {
          rootId: revised.rootId,
          elementId: revised.root.elementId,
          kind: revised.root.kind,
          configuration: "default",
        },
      });
      yield* h.dispatch({
        type: "project.cad.operation.complete",
        projectId,
        operationId,
        result: {
          kind: "sync",
          snapshot: {
            snapshotId: revised.snapshotId,
            microversionId: revised.root.microversionId,
            createdAt: later,
            manifestBytes: 1,
            assetBytes: 0,
          },
        },
      });

      const turnId = TurnId.make("diff-second-review");
      const page = yield* decodeDiff(
        (yield* tools.invoke(null, turnId, "cad_diff", { limit: 1 })).result,
      );
      assert.equal(page.base.snapshotId, snapshot.snapshotId);
      assert.equal(page.target.snapshotId, revised.snapshotId);
      assert.equal(page.target.microversionId, revised.root.microversionId);
      assert.include(page.baseSelection, "rollback, comments; inspected by comment #1");
      assert.deepEqual(page.counts, {
        added: 1,
        removed: 0,
        modified: 1,
        moved: 0,
        geometryChanged: 0,
        renamed: 1,
        suppressionChanged: 0,
        visibilityChanged: 0,
        unchanged: 0,
      });
      assert.deepEqual(
        page.retainedSnapshots.map((item) => [
          item.snapshotId,
          item.retainedBy,
          item.commentNumbers,
        ]),
        [
          [revised.snapshotId, ["current"], []],
          [snapshot.snapshotId, ["rollback", "comments"], [1]],
        ],
      );
      assert.deepEqual(page.entries, [
        {
          status: "added",
          occurrencePath: ["bracket"],
          name: "Bracket",
          previousName: null,
          kind: "part",
          baseOccurrenceId: null,
          targetOccurrenceId: "4".repeat(64),
          changes: [],
        },
      ]);
      assert.equal(page.nextCursor, `${snapshot.snapshotId}:${revised.snapshotId}:1`);
      // Later pages reuse the cached diff and never rebind the pinned snapshot.
      const pinsBefore = h.pins();
      const rest = yield* decodeDiff(
        (yield* tools.invoke(null, turnId, "cad_diff", { cursor: page.nextCursor! })).result,
      );
      assert.equal(h.pins(), pinsBefore);
      assert.deepEqual(
        rest.entries.map((entry) => [
          entry.status,
          entry.previousName,
          entry.name,
          ...entry.changes,
        ]),
        [["modified", "Intake", "Intake v2", "renamed"]],
      );
      assert.isNull(rest.nextCursor);
      const same = yield* tools
        .invoke(null, turnId, "cad_diff", { baseSnapshotId: revised.snapshotId })
        .pipe(Effect.flip);
      assert.include(same.details, "same snapshot");
      const unknown = yield* tools
        .invoke(null, turnId, "cad_diff", {
          baseSnapshotId: "00000000-0000-4000-8000-0000000000ff",
        })
        .pipe(Effect.flip);
      assert.equal(unknown.reason, "invalid-operation");
      assert.include(unknown.details, snapshot.snapshotId);
      yield* tools.end(null, turnId, "completed");
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("marks only the selected missing root unavailable in the panel", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    h.snapshots.delete(snapshot.snapshotId);
    const state = yield* h.panel.watch(threadId).pipe(Stream.runHead);
    assert.equal(state._tag, "Some");
    if (state._tag !== "Some") return yield* Effect.die("Missing panel state");
    assert.isNull(state.value.view);
    assert.equal(state.value.unavailableRootId, snapshot.rootId);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("keeps healthy roots usable when a selected snapshot disappears between runs", () =>
  Effect.gen(function* () {
    const h = yield* harness(true);
    const contextId = yield* h.service.resolveContext(threadId);
    yield* h.service.withActivation(contextId, (tools) =>
      tools.updateView({
        expectedRevision: 0,
        operations: [{ type: "select-root", rootId: snapshot.rootId }],
      }),
    );
    h.snapshots.delete(snapshot.snapshotId);
    yield* h.service.withActivation(contextId, (tools) =>
      Effect.gen(function* () {
        const context = yield* tools.context();
        assert.isNull(context.state);
        assert.equal(context.revision, 1);
        assert.lengthOf(context.roots, 2);
        assert.equal(
          (yield* tools.hierarchy({}).pipe(Effect.flip)).reason,
          "capability-unavailable",
        );
        const next = yield* tools.updateView({
          expectedRevision: context.revision,
          operations: [{ type: "select-root", rootId: "3".repeat(64) }],
        });
        assert.equal(next.revision, 2);
        assert.equal(next.rootId, "3".repeat(64));
        assert.equal((yield* tools.context()).state?.rootId, next.rootId);
      }),
    );
    assert.equal(h.pins(), 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("retains and restores Onshape projects without deleting threads or downloaded CAD", () =>
  Effect.gen(function* () {
    const h = yield* storageHarness();
    yield* h.storage.run({ kind: "remove", projectId, deleteCad: false, deleteWorkspace: false });
    const retained = yield* h.storage.watch.pipe(Stream.runHead);
    assert.equal(retained._tag, "Some");
    if (retained._tag !== "Some") return yield* Effect.die("Missing retained project");
    const entry = retained.value[0]!;
    assert.isFalse(entry.cleanupPending);
    assert.equal(h.snapshots.size, 1);
    const query = yield* ProjectionSnapshotQuery;
    assert.equal((yield* query.getThreadDetailById(threadId))._tag, "Some");
    yield* h.storage.run({ kind: "restore", projectId, removedAt: entry.removedAt });
    assert.equal((yield* query.getProjectShellById(projectId))._tag, "Some");
    assert.deepEqual(h.removedWorkspaces, []);
    assert.equal(
      (yield* h.storage
        .run({ kind: "retry", projectId, removedAt: entry.removedAt })
        .pipe(Effect.exit))._tag,
      "Failure",
    );
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "releases visible scene pins before optional CAD cleanup and preserves capture images",
  () =>
    Effect.gen(function* () {
      const h = yield* storageHarness();
      const context = yield* h.service.resolveContext(threadId);
      const turnId = TurnId.make("retained-capture");
      yield* h.service.withActivation(
        context,
        (tools) => tools.context().pipe(Effect.andThen(tools.capture({ expectedRevision: 0 }))),
        turnId,
      );
      assert.equal(
        (yield* h.storage
          .run({ kind: "remove", projectId, deleteCad: true, deleteWorkspace: true })
          .pipe(Effect.exit))._tag,
        "Failure",
      );
      assert.equal(h.snapshots.size, 1);
      assert.deepEqual(h.removedWorkspaces, []);
      yield* h.presentation.settle(threadId);
      const capture = yield* readLatestCadCapture(threadId, turnId);
      const ready = yield* Deferred.make<void>();
      yield* h.panel.scene(threadId, snapshot.snapshotId).pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* Deferred.await(ready);
      assert.equal(h.pins(), 1);
      yield* h.storage.run({ kind: "remove", projectId, deleteCad: true, deleteWorkspace: false });
      assert.equal(h.pins(), 0);
      assert.equal(h.snapshots.size, 0);
      assert.deepEqual(h.removedWorkspaces, []);
      assert.isTrue(
        yield* (yield* FileSystem.FileSystem).exists(capture!.record.capture.artifact.path),
      );
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "keeps failed cleanup durable and retryable, and refuses removal when native shutdown is unconfirmed",
  () =>
    Effect.gen(function* () {
      const h = yield* storageHarness();
      h.failures.quiescence = true;
      assert.equal(
        (yield* h.storage
          .run({ kind: "remove", projectId, deleteCad: true, deleteWorkspace: true })
          .pipe(Effect.exit))._tag,
        "Failure",
      );
      assert.equal(
        (yield* (yield* ProjectionSnapshotQuery).getProjectShellById(projectId))._tag,
        "Some",
      );
      h.failures.quiescence = false;
      h.failures.cleanup = true;
      yield* h.storage.run({ kind: "remove", projectId, deleteCad: true, deleteWorkspace: true });
      const retained = yield* h.storage.watch.pipe(Stream.runHead);
      if (retained._tag !== "Some") return yield* Effect.die("Missing retained project");
      const entry = retained.value[0]!;
      assert.isTrue(entry.cleanupPending);
      assert.equal(
        (yield* h.storage
          .run({ kind: "restore", projectId, removedAt: entry.removedAt })
          .pipe(Effect.exit))._tag,
        "Failure",
      );
      h.failures.cleanup = false;
      yield* h.storage.run({ kind: "retry", projectId, removedAt: entry.removedAt });
      assert.deepEqual(h.removedWorkspaces, ["C:/cad-view-test"]);
      yield* h.storage.run({ kind: "restore", projectId, removedAt: entry.removedAt });
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("exposes actual CAD tool activity without marking an idle activation active", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const h = yield* harness(false, false, false, { started, release });
    const contextId = yield* h.service.resolveContext(threadId);
    const turnId = TurnId.make("cad-panel-activity");
    const read = () =>
      h.panel.watch(threadId).pipe(
        Stream.runHead,
        Effect.map((result) => {
          if (result._tag !== "Some") throw new Error("Missing panel state");
          return result.value;
        }),
      );
    const activation = yield* h.service
      .withActivation(
        contextId,
        (tools) =>
          Effect.gen(function* () {
            assert.isFalse((yield* read()).agentControlling);
            yield* tools.capture({ expectedRevision: 0 });
          }),
        turnId,
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const active = yield* read();
    assert.isTrue(active.agentControlling);
    assert.equal(active.agentActivityTurnId, turnId);
    yield* Fiber.interrupt(activation);
    const idle = yield* read();
    assert.isFalse(idle.agentControlling);
    assert.equal(idle.agentActivityTurnId, turnId);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "shows only captured private edits in the owning thread and preserves the final view",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const read = (id: ThreadId) =>
        h.panel.watch(id).pipe(
          Stream.runHead,
          Effect.map((result) => {
            assert.equal(result._tag, "Some");
            if (result._tag !== "Some") throw new Error("Missing panel state");
            return result.value;
          }),
        );
      yield* h.service.saveUserView(threadId, null, {
        ...initialCadView(snapshot),
        explosion: 0.2,
      });
      yield* h.service.saveUserView(otherThreadId, null, {
        ...initialCadView(snapshot),
        explosion: 0.8,
      });
      const contextId = yield* h.service.resolveContext(threadId);
      const turnId = TurnId.make("panel-captured-view");
      yield* h.service.withActivation(
        contextId,
        (tools) =>
          Effect.gen(function* () {
            const initial = yield* tools.context();
            yield* tools.updateView({
              expectedRevision: initial.revision,
              operations: [{ type: "explode", amount: 0.4 }],
            });
            assert.equal((yield* read(threadId)).view?.explosion, 0.2);
            yield* tools.capture({ expectedRevision: initial.revision + 1 });
            const presented = yield* read(threadId);
            assert.equal(presented.view?.explosion, 0.4);
            assert.isNotNull(presented.captureId);
            assert.equal(presented.userRevision, 0);
            yield* tools.updateView({
              expectedRevision: initial.revision + 1,
              operations: [{ type: "explode", amount: 0.6 }],
            });
            assert.equal((yield* read(threadId)).view?.explosion, 0.4);
            const other = yield* read(otherThreadId);
            assert.equal(other.view?.explosion, 0.8);
            assert.isNull(other.captureId);
          }),
        turnId,
      );
      assert.isTrue(yield* h.presentation.settle(threadId));
      const final = yield* read(threadId);
      assert.equal(final.view?.explosion, 0.4);
      assert.isNull(final.captureId);
      assert.equal(final.userRevision, 1);
      const thread = yield* (yield* ProjectionSnapshotQuery).getThreadDetailById(threadId);
      assert.equal(thread._tag, "Some");
      if (thread._tag === "Some") {
        const cards = thread.value.activities.filter(
          (activity) => activity.kind === "cad.captured",
        );
        assert.equal(cards.length, 1);
        const capture = yield* readLatestCadCapture(threadId, turnId);
        assert.deepEqual(cards[0]?.payload, {
          captureId: capture!.record.capture.captureId,
          snapshotId: snapshot.snapshotId,
          revision: capture!.record.capture.revision,
        });
        assert.equal(cards[0]?.turnId, turnId);
      }
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("leases panel geometry only while its thread-scoped stream remains open", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const initial = yield* h.panel.watch(threadId).pipe(Stream.runHead);
    assert.equal(initial._tag, "Some");
    if (initial._tag !== "Some" || !initial.value.view)
      return yield* Effect.die("Missing default CAD view");
    assert.isNull(initial.value.userRevision);
    assert.isNull(initial.value.captureId);
    const ready = yield* Deferred.make<import("@cadsense/contracts").CadPanelSceneTicket>();
    const stream = yield* h.panel.scene(threadId, initial.value.view.snapshotId).pipe(
      Stream.tap((ticket) => Deferred.succeed(ready, ticket)),
      Stream.runDrain,
      Effect.forkChild,
    );
    const ticket = yield* Deferred.await(ready);
    assert.equal(h.pins(), 1);
    assert.equal((yield* h.panel.read(ticket)).manifest.snapshotId, initial.value.view.snapshotId);
    assert.equal(
      (yield* h.panel.read({ ...ticket, token: "forged" }).pipe(Effect.exit))._tag,
      "Failure",
    );
    yield* Fiber.interrupt(stream);
    assert.equal(h.pins(), 0);
    assert.equal((yield* h.panel.read(ticket).pipe(Effect.exit))._tag, "Failure");
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "retains a committed image when its receipt is uncertain and recovers its final view",
  () =>
    Effect.gen(function* () {
      const h = yield* harness(false, false, true);
      const contextId = yield* h.service.resolveContext(threadId);
      const turnId = TurnId.make("uncertain-capture");
      yield* h.service.withActivation(
        contextId,
        (tools) =>
          Effect.gen(function* () {
            yield* tools.context();
            yield* tools.updateView({
              expectedRevision: 0,
              operations: [{ type: "explode", amount: 0.3 }],
            });
            assert.equal(
              (yield* tools.capture({ expectedRevision: 1 }).pipe(Effect.flip)).reason,
              "capability-unavailable",
            );
          }),
        turnId,
      );
      const candidate = yield* readLatestCadCapture(threadId, turnId);
      assert.isNotNull(candidate);
      const fs = yield* FileSystem.FileSystem;
      assert.deepEqual(
        yield* fs.readFile(candidate!.record.capture.artifact.path),
        h.renderedBytes,
      );
      const recovered = yield* h.recreatePresentation;
      assert.isTrue(yield* recovered.settle(threadId));
      assert.equal((yield* readCadUserView(threadId))?.view.explosion, 0.3);
      assert.equal(h.pins(), 0);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("recovers only the latest durable capture and rejects an obsolete presentation", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const contextId = yield* h.service.resolveContext(threadId);
    const turnId = TurnId.make("recovered-presentation");
    const first = yield* h.service.withActivation(
      contextId,
      (tools) =>
        Effect.gen(function* () {
          yield* tools.context();
          const first = yield* tools.capture({ expectedRevision: 0 });
          yield* tools.updateView({
            expectedRevision: 0,
            operations: [{ type: "explode", amount: 0.6 }],
          });
          yield* tools.capture({ expectedRevision: 1 });
          yield* tools.updateView({
            expectedRevision: 1,
            operations: [{ type: "explode", amount: 0.9 }],
          });
          return first;
        }),
      turnId,
    );
    yield* h
      .dispatch({
        type: "thread.cad.presentation.settle",
        threadId,
        captureId: first.result.captureId,
        expectedUserRevision: null,
        view: null,
      })
      .pipe(Effect.flip);
    const query = yield* ProjectionSnapshotQuery;
    assert.lengthOf(
      (yield* query.getCommandReadModel()).projects[0]!.cad!.pendingPresentations!,
      1,
    );
    const recovered = yield* h.recreatePresentation;
    assert.isTrue(yield* recovered.settle(threadId));
    assert.equal((yield* h.service.getUserView(threadId))?.explosion, 0.6);
    assert.isFalse(yield* recovered.settle(threadId));
    assert.deepEqual(
      (yield* query.getCommandReadModel()).projects[0]!.cad!.pendingPresentations,
      [],
    );
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("preserves the user view and releases the lock when captured CAD is unavailable", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.service.saveUserView(threadId, null, { ...initialCadView(snapshot), explosion: 0.2 });
    const contextId = yield* h.service.resolveContext(threadId);
    yield* h.service.withActivation(
      contextId,
      (tools) =>
        Effect.gen(function* () {
          yield* tools.context();
          yield* tools.updateView({
            expectedRevision: 0,
            operations: [{ type: "explode", amount: 0.7 }],
          });
          yield* tools.capture({ expectedRevision: 1 });
        }),
      TurnId.make("unavailable-presentation"),
    );
    h.snapshots.clear();
    assert.isTrue(yield* h.presentation.settle(threadId));
    const user = yield* readCadUserView(threadId);
    assert.equal(user?.view.explosion, 0.2);
    assert.equal(user?.view.revision, 0);
    yield* h.dispatch({ type: "project.cad.enabled.set", projectId, enabled: false });
    assert.equal(h.pins(), 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "promotes the final view before releasing the project lock and never overwrites later user changes",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const contextId = yield* h.service.resolveContext(threadId);
      const turnId = TurnId.make("presentation-turn");
      const liveness = yield* ThreadBackgroundLiveness.ThreadBackgroundLivenessService;
      liveness.recordTaskLiveness({
        threadId,
        taskId: "child",
        taskType: "agent",
        status: "running",
        kind: "started",
      });
      yield* h.service.withActivation(
        contextId,
        (tools) =>
          Effect.gen(function* () {
            yield* tools.context();
            yield* tools.updateView({
              expectedRevision: 0,
              operations: [{ type: "explode", amount: 0.4 }],
            });
            yield* tools.capture({ expectedRevision: 1 });
          }),
        turnId,
      );
      assert.isFalse(yield* h.presentation.settle(threadId));
      liveness.clearThreadLiveness(threadId);
      yield* h
        .dispatch({
          type: "project.cad.operation.reserve",
          projectId,
          operationId: CadOperationId.make("00000000-0000-4000-8000-000000000009"),
          kind: "discover",
          root: null,
        })
        .pipe(Effect.flip);
      const engine = yield* OrchestrationEngineService;
      const subscription = yield* engine.subscribeDomainEvents;
      const observed = yield* Stream.fromSubscription(subscription).pipe(
        Stream.filter((event) => event.type === "project.cad-state-set"),
        Stream.take(1),
        Stream.mapEffect(() => readCadUserView(threadId)),
        Stream.runCollect,
        Effect.forkChild,
      );
      assert.isTrue(yield* h.presentation.settle(threadId));
      const views = yield* Fiber.join(observed);
      assert.equal(views[0]?.view.explosion, 0.4);
      assert.equal(views[0]?.view.revision, 0);
      yield* h.dispatch({ type: "project.cad.enabled.set", projectId, enabled: true });
      const user = yield* h.service.getUserView(threadId);
      assert.isNotNull(user);
      yield* h.service.saveUserView(threadId, 0, { ...user!, revision: 1, explosion: 0.9 });
      assert.isFalse(yield* h.presentation.settle(threadId));
      assert.equal((yield* h.service.getUserView(threadId))?.explosion, 0.9);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("locks only the running chat's view while another chat in the project pans", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const pan = (id: ThreadId, expectedRevision: number | null, explosion: number) =>
      h.service.saveUserView(id, expectedRevision, {
        ...initialCadView(snapshot, expectedRevision === null ? 0 : expectedRevision + 1),
        explosion,
      });
    const rejected = (id: ThreadId) =>
      pan(id, null, 0.1).pipe(
        Effect.flip,
        Effect.map((error) => error.reason),
      );
    const liveness = yield* ThreadBackgroundLiveness.ThreadBackgroundLivenessService;
    liveness.recordTaskLiveness({
      threadId,
      taskId: "child",
      taskType: "agent",
      status: "running",
      kind: "started",
    });
    // The run alone locks its own chat, before any capture is pending.
    assert.equal(yield* rejected(threadId), "capability-unavailable");
    yield* pan(otherThreadId, null, 0.3);
    const contextId = yield* h.service.resolveContext(threadId);
    yield* h.service.withActivation(
      contextId,
      (tools) =>
        Effect.gen(function* () {
          yield* tools.context();
          yield* tools.capture({ expectedRevision: 0 });
        }),
      TurnId.make("other-chat-pans"),
    );
    liveness.clearThreadLiveness(threadId);
    // The pending presentation alone keeps its own chat locked once the run ends.
    assert.equal(yield* rejected(threadId), "capability-unavailable");
    yield* pan(otherThreadId, 0, 0.5);
    const other = yield* h.panel.watch(otherThreadId).pipe(Stream.runHead);
    assert.equal(other._tag === "Some" ? other.value.view?.explosion : null, 0.5);
    assert.isNull(yield* h.service.getUserView(threadId));
    assert.isTrue(yield* h.presentation.settle(threadId));
    const settled = yield* h.service.getUserView(threadId);
    yield* pan(threadId, settled!.revision, 0.2);
    assert.equal((yield* h.service.getUserView(threadId))?.explosion, 0.2);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("removes an uncommitted image when the durable capture is rejected", () =>
  Effect.gen(function* () {
    const h = yield* harness(false, true);
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig;
    const contextId = yield* h.service.resolveContext(threadId);
    const turnId = TurnId.make("rejected-capture");
    yield* h.service.withActivation(
      contextId,
      (tools) =>
        Effect.gen(function* () {
          yield* tools.context();
          assert.equal(
            (yield* tools.capture({ expectedRevision: 0 }).pipe(Effect.flip)).reason,
            "capability-unavailable",
          );
        }),
      turnId,
    );
    assert.isNull(yield* readLatestCadCapture(threadId, turnId));
    assert.deepEqual(yield* fs.readDirectory(config.attachmentsDir), []);
    assert.equal(h.pins(), 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "captures an exact revision into a durable artifact and immutable per-run candidate",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const fs = yield* FileSystem.FileSystem;
      const contextId = yield* h.service.resolveContext(threadId);
      const turnId = TurnId.make("cad-capture-turn");
      const captured = yield* h.service.withActivation(
        contextId,
        (tools) =>
          Effect.gen(function* () {
            yield* tools.context();
            yield* tools.updateView({
              expectedRevision: 0,
              operations: [
                { type: "explode", amount: 0.25 },
                { type: "highlight", occurrenceIds: [snapshot.nodes[0]!.id] },
                { type: "ghost", occurrenceIds: [snapshot.nodes[0]!.id], opacity: 0.2 },
                { type: "section", planes: [{ normal: [1, 0, 0], constant: -0.1 }] },
              ],
            });
            assert.equal(
              (yield* tools.capture({ expectedRevision: 0 }).pipe(Effect.flip)).reason,
              "revision-conflict",
            );
            assert.equal(h.renderRequests.length, 0);
            const delivery = yield* tools.capture({ expectedRevision: 1 });
            assert.equal(delivery.result.revision, 1);
            assert.deepEqual(delivery.png, h.renderedBytes);
            assert.equal(h.renderRequests[0]?.sessionId, contextId);
            assert.equal(h.renderRequests[0]?.runId, turnId);
            assert.isNull(yield* h.service.getUserView(threadId));
            yield* tools.updateView({
              expectedRevision: 1,
              operations: [{ type: "explode", amount: 0.8 }, { type: "reset-inspection" }],
            });
            const candidate = yield* readLatestCadCapture(threadId, turnId);
            assert.equal(candidate?.record.capture.captureId, delivery.result.captureId);
            assert.equal(candidate?.view.explosion, 0.25);
            assert.deepEqual(candidate?.view.highlightedOccurrenceIds, [snapshot.nodes[0]!.id]);
            assert.equal(candidate?.view.ghost?.opacity, 0.2);
            assert.deepEqual(candidate?.view.sectionPlanes, [
              { normal: [1, 0, 0], constant: -0.1 },
            ]);
            assert.deepEqual(
              h.renderRequests[0]?.state.sectionPlanes,
              candidate?.view.sectionPlanes,
            );
            assert.equal(candidate?.view.camera.kind, "pose");
            assert.isNull(yield* readLatestCadCapture(otherThreadId, turnId));
            return delivery;
          }),
        turnId,
      );
      assert.equal(h.pins(), 0);
      assert.deepEqual(yield* fs.readFile(captured.result.artifact.path), h.renderedBytes);
      const candidate = yield* readLatestCadCapture(threadId, turnId);
      assert.equal(candidate?.view.revision, 1);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("releases snapshot pins and permits a new activation after native-run interruption", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const contextId = yield* h.service.resolveContext(threadId);
    const ready = yield* Deferred.make<void>();
    const run = yield* h.service
      .withActivation(contextId, (tools) =>
        Effect.gen(function* () {
          yield* tools.context();
          yield* Deferred.succeed(ready, undefined);
          return yield* Effect.never;
        }),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(ready);
    assert.equal(h.pins(), 1);
    yield* Fiber.interrupt(run);
    assert.equal(h.pins(), 0);
    yield* h.service.withActivation(contextId, (tools) => tools.context());
    assert.equal(h.pins(), 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "rejects overlapping activations and expires tools when their owning activation ends",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const contextId = yield* h.service.resolveContext(threadId);
      const expired = yield* h.service.withActivation(contextId, (tools) =>
        Effect.gen(function* () {
          yield* tools.context();
          assert.equal(h.pins(), 1);
          const overlap = yield* h.service
            .withActivation(contextId, () => Effect.die("Overlapping activation was admitted"))
            .pipe(Effect.flip);
          assert.equal(overlap.reason, "capability-unavailable");
          return tools;
        }),
      );
      assert.equal(h.pins(), 0);
      for (const operation of [
        expired.context().pipe(Effect.flip),
        expired.hierarchy({}).pipe(Effect.flip),
        expired
          .updateView({
            expectedRevision: 0,
            operations: [{ type: "explode", amount: 1 }],
          })
          .pipe(Effect.flip),
      ]) {
        assert.equal((yield* operation).reason, "capability-unavailable");
      }
      assert.equal(h.pins(), 0);
      yield* h.service.withActivation(contextId, (tools) =>
        Effect.gen(function* () {
          assert.equal((yield* tools.context()).state?.explosion, 0);
          assert.equal(h.pins(), 1);
        }),
      );
      assert.equal(h.pins(), 0);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "persists private state, rejects stale/invalid batches, and releases activation pins",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const contextId = yield* h.service.resolveContext(threadId);
      assert.equal(h.pins(), 0);
      yield* h.service.withActivation(contextId, (tools) =>
        Effect.gen(function* () {
          assert.equal((yield* tools.context()).state?.revision, 0);
          assert.equal(h.pins(), 1);
          const updated = yield* tools.updateView({
            expectedRevision: 0,
            operations: [
              { type: "explode", amount: 0.5 },
              { type: "section", planes: [{ normal: [0, 0, 1], constant: 0.2 }] },
            ],
          });
          assert.equal(updated.revision, 1);
          assert.equal(
            (yield* tools
              .updateView({ expectedRevision: 0, operations: [{ type: "explode", amount: 1 }] })
              .pipe(Effect.flip)).reason,
            "revision-conflict",
          );
          yield* tools
            .updateView({
              expectedRevision: 1,
              operations: [
                { type: "explode", amount: 1 },
                { type: "hide", occurrenceIds: ["f".repeat(64)] },
              ],
            })
            .pipe(Effect.flip);
          assert.equal((yield* tools.context()).state?.explosion, 0.5);
          assert.deepEqual((yield* tools.context()).state?.sectionPlanes, [
            { normal: [0, 0, 1], constant: 0.2 },
          ]);
        }),
      );
      assert.equal(h.pins(), 0);
      const restarted = yield* h.recreate;
      assert.equal(yield* restarted.resolveContext(threadId), contextId);
      yield* restarted.withActivation(contextId, (tools) =>
        Effect.gen(function* () {
          assert.equal((yield* tools.context()).state?.explosion, 0.5);
          assert.deepEqual((yield* tools.context()).state?.sectionPlanes, [
            { normal: [0, 0, 1], constant: 0.2 },
          ]);
        }),
      );
      const query = yield* ProjectionSnapshotQuery;
      assert.isUndefined((yield* query.getSnapshot()).cadSessions);
      assert.equal("cadSessions" in (yield* query.getShellSnapshot()), false);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "keeps native child and other-thread viewers independent with no initial ambiguous root",
  () =>
    Effect.gen(function* () {
      const h = yield* harness(true);
      const primary = yield* h.service.resolveContext(threadId);
      const child = yield* h.service.resolveContext(threadId, "trusted-child");
      const other = yield* h.service.resolveContext(otherThreadId);
      assert.notEqual(primary, child);
      assert.notEqual(primary, other);
      yield* h.service.withActivation(primary, (tools) =>
        Effect.gen(function* () {
          const context = yield* tools.context();
          assert.isNull(context.state);
          assert.lengthOf(context.roots, 2);
          assert.equal(h.pins(), 0);
          const view = yield* tools.updateView({
            expectedRevision: 0,
            operations: [
              { type: "select-root", rootId: snapshot.rootId },
              { type: "explode", amount: 0.75 },
            ],
          });
          assert.equal(view.revision, 1);
        }),
      );
      for (const id of [child, other])
        yield* h.service.withActivation(id, (tools) =>
          Effect.gen(function* () {
            assert.isNull((yield* tools.context()).state);
          }),
        );
      assert.equal(h.pins(), 0);
      yield* h.service.saveUserView(threadId, null, initialCadView(snapshot));
      assert.isNull(yield* h.service.getUserView(otherThreadId));
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

// What agents read from cad_find_parts: the hierarchy-like entry shape, without source blocks.
const decodeFindPartsResult = Schema.decodeUnknownEffect(
  Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({
        occurrenceId: CadFindPartsEntry.fields.occurrenceId,
        name: CadFindPartsEntry.fields.name,
        bounds: CadFindPartsEntry.fields.bounds,
      }),
    ),
  }),
);
const decodeFindParts = (value: unknown) => decodeFindPartsResult(fullIds(value));
const decodeRawComments = Schema.decodeUnknownEffect(
  Schema.Struct({ comments: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
);
const decodeRawEntries = Schema.decodeUnknownEffect(
  Schema.Struct({ entries: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
);
it.effect("searches pinned metadata through native tools without view changes", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const provider = yield* makeCadProviderTools(threadId).pipe(
      Effect.provideService(CadViewing, h.service),
    );
    const turn = TurnId.make("find-parts");
    const context = yield* provider.invoke(null, turn, "cad_context", {});
    const delivery = yield* provider.invoke(null, turn, "cad_find_parts", {
      snapshotId: snapshot.snapshotId,
      expectedRevision: 0,
      kind: "all",
      nameQuery: "INTAKE",
    });
    const result = yield* decodeFindParts(delivery.result);
    assert.deepEqual(
      result.entries.map((entry) => entry.occurrenceId),
      [snapshot.nodes[0]!.id],
    );
    // Source identity and instance IDs stay out of what the agent reads.
    const [raw] = (yield* decodeRawEntries(delivery.result)).entries;
    assert.notProperty(raw, "source");
    assert.notProperty(raw, "instanceId");
    assert.deepEqual(yield* provider.invoke(null, turn, "cad_context", {}), context);
    yield* provider.invoke(null, turn, "cad_update_view", {
      expectedRevision: 0,
      operations: [{ type: "explode", amount: 1 }],
    });
    assert.equal(
      (yield* provider
        .invoke(null, turn, "cad_find_parts", {
          snapshotId: snapshot.snapshotId,
          expectedRevision: 0,
        })
        .pipe(Effect.flip)).reason,
      "revision-conflict",
    );
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
it.effect("reports world bounds in cad_find_parts from the cache cad_checks uses", () =>
  Effect.gen(function* () {
    const { tools, reads } = yield* cubeBlockTools([
      // Rotated 90 degrees about Z, then moved to (1, 2, 3).
      { number: 5, name: "Block A", transform: [0, -1, 0, 1, 1, 0, 0, 2, 0, 0, 1, 3, 0, 0, 0, 1] },
      {
        number: 6,
        name: "Block B",
        transform: [1, 0, 0, 0.04, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
      {
        number: 7,
        name: "Block C",
        transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        suppressed: true,
      },
    ]);
    const turnId = TurnId.make("find-parts-bounds");
    const context = yield* decodeRevision(
      (yield* tools.invoke(null, turnId, "cad_context", {})).result,
    );
    const found = yield* decodeFindParts(
      (yield* tools.invoke(null, turnId, "cad_find_parts", {
        snapshotId: snapshot.snapshotId,
        expectedRevision: context.revision,
        kind: "all",
      })).result,
    );
    // One asset, three instances: each placed box differs, the suppressed one and the assembly are null.
    assert.deepEqual(
      found.entries.map((entry) => [entry.name, entry.bounds]),
      [
        ["Intake", null],
        ["Block A", { min: [0.95, 2, 3], max: [1, 2.05, 3.05], size: [0.05, 0.05, 0.05] }],
        ["Block B", { min: [0.04, 0, 0], max: [0.09, 0.05, 0.05], size: [0.05, 0.05, 0.05] }],
        ["Block C", null],
      ],
    );
    assert.equal(reads(), 1);
    const checks = yield* decodeChecks(
      (yield* tools.invoke(null, turnId, "cad_checks", {
        expectedRevision: context.revision,
        checks: ["overlapping-bounds", "degenerate-geometry"],
      })).result,
    );
    assert.equal(checks.summary.partOccurrences, 2);
    assert.equal(checks.summary.boundsUnknown, 0);
    // cad_checks found every box in the cache cad_find_parts filled.
    assert.equal(reads(), 1);
    yield* tools.close;
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

/** In-memory comments: each published item becomes a comment that cad_comments_list returns. */
const PublishedItems = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      publicationKey: Schema.String,
      body: Schema.optionalKey(Schema.String),
      targets: Schema.Array(Schema.Struct({ occurrenceId: Schema.String })),
    }),
  ),
});
const decodePublishedItems = Schema.decodeUnknownSync(PublishedItems);
/** `listed` replaces what cad_comments_list returns, for tests that need full comment records. */
const fakeComments = (
  options: { readonly failList?: boolean; readonly listed?: readonly unknown[] } = {},
) => {
  const publications: (typeof PublishedItems.Type)["items"][] = [];
  const comments: { targets: readonly { occurrenceId: string }[] }[] = [];
  const service: CadComments["Service"] = {
    activate: () =>
      Effect.succeed({
        invoke: (name: string, input: unknown) => {
          if (name === "cad_comments_list")
            return options.failList
              ? Effect.fail(new CadCommentError({ reason: "unavailable" }))
              : Effect.succeed({
                  result: {
                    comments: options.listed ?? comments,
                    catalogVersion: publications.length,
                    nextCursor: null,
                  },
                });
          const { items } = decodePublishedItems(input);
          publications.push(items);
          comments.push(...items);
          return Effect.succeed({
            result: {
              results: items.map((item) => ({ publicationKey: item.publicationKey })),
              catalogVersion: publications.length,
            },
          });
        },
      }),
    watch: () => Stream.empty,
    review: () => Effect.die("unused"),
    learnings: () => Stream.empty,
    removeLearning: () => Effect.die("unused"),
  };
  return { service, publications };
};
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const blockId = (value: number) => value.toString(16).padStart(64, "0");
/** Two coincident blocks (one duplicate draft) and a third block far from both. */
const duplicateScene = (
  comments: CadComments["Service"],
  options?: Parameters<typeof makeCadProviderTools>[1],
) =>
  cubeBlockTools(
    [
      { number: 5, name: "Block A", transform: IDENTITY },
      { number: 6, name: "Block A copy", transform: IDENTITY },
      { number: 7, name: "Block B", transform: [1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
    ],
    comments,
    options,
  );
const partComment = (publicationKey: string, occurrenceId: string, snapshotId: string) => ({
  kind: "new",
  publicationKey,
  inspectedSnapshotId: snapshotId,
  title: "A comment",
  body: "Body.",
  severity: "concern",
  category: "assembly",
  targets: [{ kind: "part", label: "Block", occurrenceId, preciseLocationLimitation: "Whole." }],
});
const checkDrafts = Effect.fn(function* (
  tools: Effect.Success<ReturnType<typeof cubeBlockTools>>["tools"],
  turnId: TurnId,
  childKey: string | null = null,
) {
  const context = yield* decodeRevision(
    (yield* tools.invoke(childKey, turnId, "cad_context", {})).result,
  );
  const checks = yield* decodeChecks(
    (yield* tools.invoke(childKey, turnId, "cad_checks", { expectedRevision: context.revision }))
      .result,
  );
  return checks.drafts ?? [];
});

const decodeReminder = Schema.decodeUnknownEffect(
  Schema.Struct({
    remainingDrafts: Schema.Array(Schema.Struct({ publicationKey: Schema.String })),
  }),
);
// Cases from "Drafts, reminders, and the backstop" in CadChecks.md.
it.effect("publishes the drafts no comment covers when the turn ends, once", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("backstop-publishes");
    const [draft] = yield* checkDrafts(tools, turnId);
    assert.equal(draft?.title, "Duplicate part");
    yield* tools.end(null, turnId, "completed");
    yield* tools.close;
    assert.equal(comments.publications.length, 1);
    const [item] = comments.publications[0]!;
    assert.equal(item?.publicationKey, draft!.publicationKey);
    assert.isTrue(item?.body?.endsWith(BACKSTOP_NOTE));
    assert.deepEqual(
      item?.targets.map((target) => target.occurrenceId),
      [blockId(5), blockId(6)],
    );
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("leaves a draft alone once the agent comments on one of its parts", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("backstop-covered");
    yield* checkDrafts(tools, turnId);
    const published = yield* tools.invoke(null, turnId, "cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [partComment("mine", blockId(6), snapshot.snapshotId)],
    });
    assert.notProperty(published.result, "remainingDrafts");
    yield* tools.end(null, turnId, "completed");
    assert.equal(comments.publications.length, 1);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("reminds about uncovered drafts and honors a decline", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("backstop-declined");
    const [draft] = yield* checkDrafts(tools, turnId);
    const unrelated = yield* tools.invoke(null, turnId, "cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [partComment("other", blockId(7), snapshot.snapshotId)],
    });
    const reminder = yield* decodeReminder(unrelated.result);
    assert.deepEqual(
      reminder.remainingDrafts.map((entry) => entry.publicationKey),
      [draft!.publicationKey],
    );
    const declined = yield* tools.invoke(null, turnId, "cad_comments_publish", {
      expectedCatalogVersion: 1,
      items: [],
      declinedDrafts: [{ publicationKey: draft!.publicationKey, explanation: "Placeholder copy." }],
    });
    assert.notProperty(declined.result, "remainingDrafts");
    yield* tools.end(null, turnId, "completed");
    assert.equal(comments.publications.length, 1);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("remembers a decline in the session's later turns", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const first = TurnId.make("decline-first");
    const [draft] = yield* checkDrafts(tools, first);
    yield* tools.invoke(null, first, "cad_comments_publish", {
      declinedDrafts: [{ publicationKey: draft!.publicationKey, explanation: "Placeholder." }],
    });
    yield* tools.end(null, first, "completed");
    // The same snapshot drafts the same key in the next turn.
    const later = TurnId.make("decline-later");
    yield* checkDrafts(tools, later);
    assert.isNull(yield* tools.followUp(null, later));
    yield* tools.end(null, later, "completed");
    assert.equal(comments.publications.length, 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("drafts a stack of copies as one comment", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    // Seven copies at one placement: 21 duplicate pairs, one stack.
    const { tools } = yield* cubeBlockTools(
      Array.from({ length: 7 }, (_, i) => ({
        number: i + 5,
        name: "Block A",
        transform: IDENTITY,
      })),
      comments.service,
    );
    const turnId = TurnId.make("backstop-stack");
    const drafts = yield* checkDrafts(tools, turnId);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.targets.length, 7);
    yield* tools.end(null, turnId, "completed");
    assert.deepEqual(
      comments.publications.map((items) => items.length),
      [1],
    );
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("publishes the leftovers of a failed turn only when its follow-up failed", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const failed = TurnId.make("failed-before-follow-up");
    yield* checkDrafts(tools, failed);
    yield* tools.end(null, failed, "failed");
    assert.equal(comments.publications.length, 0);
    // The review finished and only the follow-up failed, so its leftovers are published.
    const followed = TurnId.make("failed-follow-up");
    yield* checkDrafts(tools, followed);
    assert.isNotNull(yield* tools.followUp(null, followed));
    yield* tools.end(null, followed, "failed");
    assert.equal(comments.publications.length, 1);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("publishes nothing when a child agent's turn ends", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("backstop-children");
    yield* checkDrafts(tools, turnId, "child-a");
    yield* tools.invoke("child-b", turnId, "cad_context", {});
    yield* tools.end("child-b", turnId, "completed");
    yield* tools.end("child-a", turnId, "completed");
    assert.equal(comments.publications.length, 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("publishes nothing when the turn is stopped or the app session closes", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const session = yield* Scope.make();
    const { tools } = yield* duplicateScene(comments.service).pipe(
      Effect.provideService(Scope.Scope, session),
    );
    const stopped = TurnId.make("backstop-stopped");
    yield* checkDrafts(tools, stopped);
    yield* tools.end(null, stopped, "stopped");
    const closed = TurnId.make("backstop-closed");
    yield* checkDrafts(tools, closed);
    yield* tools.close;
    const shutdown = TurnId.make("backstop-app-shutdown");
    const { tools: more } = yield* duplicateScene(comments.service).pipe(
      Effect.provideService(Scope.Scope, session),
    );
    yield* checkDrafts(more, shutdown);
    yield* Scope.close(session, Exit.void);
    assert.equal(comments.publications.length, 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("logs instead of failing the turn end when the backstop cannot read comments", () =>
  Effect.gen(function* () {
    const comments = fakeComments({ failList: true });
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("backstop-fails");
    yield* checkDrafts(tools, turnId);
    yield* tools.end(null, turnId, "completed");
    assert.equal(comments.publications.length, 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("publishes the drafts when an MCP session closes without an end or close", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    // MCP shutdown closes the scope that owns the provider tools; nothing calls end or close.
    const session = yield* Scope.make();
    const { tools } = yield* duplicateScene(comments.service, { settleOnClose: true }).pipe(
      Effect.provideService(Scope.Scope, session),
    );
    const turnId = TurnId.make("backstop-shutdown");
    yield* checkDrafts(tools, turnId);
    yield* Scope.close(session, Exit.void);
    assert.equal(comments.publications.length, 1);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

// Cases from "The follow-up" in CadChecks.md.
it.effect("asks the agent once to finish uncovered drafts, without ending the turn", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("follow-up-once");
    const [draft] = yield* checkDrafts(tools, turnId);
    const message = yield* tools.followUp(null, turnId);
    assert.include(message, draft!.publicationKey);
    assert.include(message, draft!.title);
    assert.equal(comments.publications.length, 0);
    // The activation is still live: the agent answers the follow-up in the same turn.
    yield* tools.invoke(null, turnId, "cad_comments_publish", {
      publishDrafts: [draft!.publicationKey],
    });
    assert.isNull(yield* tools.followUp(null, turnId));
    yield* tools.end(null, turnId, "completed");
    assert.deepEqual(
      comments.publications.map((items) => items.map((item) => item.publicationKey)),
      [[draft!.publicationKey]],
    );
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("asks only once even when the agent ignores the follow-up", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("follow-up-ignored");
    yield* checkDrafts(tools, turnId);
    assert.isNotNull(yield* tools.followUp(null, turnId));
    assert.isNull(yield* tools.followUp(null, turnId));
    yield* tools.end(null, turnId, "completed");
    assert.equal(comments.publications.length, 1);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("sends no follow-up when every draft is covered or declined", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const covered = TurnId.make("follow-up-covered");
    yield* checkDrafts(tools, covered);
    yield* tools.invoke(null, covered, "cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [partComment("mine", blockId(6), snapshot.snapshotId)],
    });
    assert.isNull(yield* tools.followUp(null, covered));
    yield* tools.end(null, covered, "completed");

    const declined = TurnId.make("follow-up-declined");
    const [draft] = yield* checkDrafts(tools, declined, "child");
    yield* tools.invoke("child", declined, "cad_comments_publish", {
      declinedDrafts: [{ publicationKey: draft!.publicationKey, explanation: "Placeholder." }],
    });
    assert.isNull(yield* tools.followUp("child", declined));
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("sends no follow-up for another turn or agent, or after the turn ended", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("follow-up-scoped");
    yield* checkDrafts(tools, turnId);
    assert.isNull(yield* tools.followUp("child", turnId));
    // Asking about another turn starts no activation, which would end this turn's activation.
    assert.isNull(yield* tools.followUp(null, TurnId.make("follow-up-other-turn")));
    assert.equal(comments.publications.length, 0);
    yield* tools.end(null, turnId, "completed");
    assert.equal(comments.publications.length, 1);
    assert.isNull(yield* tools.followUp(null, turnId));
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("skips the follow-up when the chat's comments cannot be read", () =>
  Effect.gen(function* () {
    const comments = fakeComments({ failList: true });
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("follow-up-unreadable");
    yield* checkDrafts(tools, turnId);
    assert.isNull(yield* tools.followUp(null, turnId));
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("keeps the internal placement operation out of agents' reach", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("placement-internal");
    yield* checkDrafts(tools, turnId);
    const error = yield* tools
      .invoke(null, turnId, "cad_comment_place", { key: "x", snapshotId: snapshot.snapshotId })
      .pipe(Effect.flip);
    assert.equal(error.reason, "capability-unavailable");
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

// Short publishing; cases from "Helping smaller models place points" in CadComments.md.
const PublishResults = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({ publicationKey: Schema.String, reason: Schema.optionalKey(Schema.String) }),
  ),
});
const decodePublishResults = Schema.decodeUnknownEffect(PublishResults);
const Pending = Schema.Struct({
  pendingDrafts: Schema.optionalKey(
    Schema.Struct({ publicationKeys: Schema.Array(Schema.String) }),
  ),
});
const decodePending = Schema.decodeUnknownEffect(Pending);
it.effect("lists comments for agents without each comment's model descriptor", () =>
  Effect.gen(function* () {
    const comment = {
      id: "finding-1",
      threadId,
      rootId: snapshot.rootId,
      snapshotId: snapshot.snapshotId,
      modelKey: "5".repeat(64),
      // Stands in for the manifest descriptor, about 14k tokens on a 146-part assembly.
      modelDescriptor: "descriptor ".repeat(1000),
      title: "Check the intake",
      body: "The intake mount looks unsupported.",
      severity: "concern",
      category: "structure",
      targets: [
        {
          kind: "part",
          label: "Intake",
          occurrenceId: blockId(5),
          preciseLocationLimitation: "Whole part.",
        },
      ],
      link: null,
      state: "open",
      version: 0,
      number: 1,
      createdAt: now,
      turnId: "first-review",
      outdated: null,
      proposal: null,
      fix: null,
    };
    const { tools } = yield* duplicateScene(fakeComments({ listed: [comment] }).service);
    const [listed] = (yield* decodeRawComments(
      (yield* tools.invoke(null, TurnId.make("list-comments"), "cad_comments_list", {})).result,
    )).comments;
    assert.equal(listed?.["title"], "Check the intake");
    assert.equal(listed?.["snapshotId"], snapshot.snapshotId);
    assert.notProperty(listed, "modelDescriptor");
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("publishes drafts by key, once, filling the catalog version", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("publish-by-key");
    const [draft] = yield* checkDrafts(tools, turnId);
    const key = draft!.publicationKey;
    const published = yield* decodePublishResults(
      (yield* tools.invoke(null, turnId, "cad_comments_publish", {
        publishDrafts: [key, "no-such-draft"],
        items: [partComment(key, blockId(5), snapshot.snapshotId)],
      })).result,
    );
    assert.equal(comments.publications.length, 1);
    assert.deepEqual(
      comments.publications[0]!.map((item) => item.publicationKey),
      [key],
    );
    assert.deepEqual(
      published.results.find((result) => result.publicationKey === "no-such-draft")?.reason,
      "unknown-draft",
    );
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("still publishes by key after the agent reads a later page of checks", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("publish-after-page");
    const context = yield* decodeRevision(
      (yield* tools.invoke(null, turnId, "cad_context", {})).result,
    );
    const first = yield* decodeChecks(
      (yield* tools.invoke(null, turnId, "cad_checks", {
        expectedRevision: context.revision,
        limit: 1,
      })).result,
    );
    const key = first.drafts![0]!.publicationKey;
    assert.isNotNull(first.nextCursor);
    // Later pages carry findings only, no drafts.
    const later = yield* decodeChecks(
      (yield* tools.invoke(null, turnId, "cad_checks", {
        expectedRevision: context.revision,
        cursor: first.nextCursor!,
      })).result,
    );
    assert.isUndefined(later.drafts);
    const published = yield* decodePublishResults(
      (yield* tools.invoke(null, turnId, "cad_comments_publish", { publishDrafts: [key] })).result,
    );
    assert.isUndefined(published.results[0]?.reason);
    assert.deepEqual(
      comments.publications.map((items) => items.map((item) => item.publicationKey)),
      [[key]],
    );
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("never publishes a declined draft by key", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("publish-declined");
    const [draft] = yield* checkDrafts(tools, turnId);
    const key = draft!.publicationKey;
    const published = yield* decodePublishResults(
      (yield* tools.invoke(null, turnId, "cad_comments_publish", {
        publishDrafts: [key],
        declinedDrafts: [{ publicationKey: key, explanation: "Placeholder." }],
      })).result,
    );
    assert.equal(comments.publications.length, 0);
    assert.equal(published.results[0]?.reason, "declined");
    yield* tools.end(null, turnId, "completed");
    assert.equal(comments.publications.length, 0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("notes pending drafts on other results until they are covered", () =>
  Effect.gen(function* () {
    const comments = fakeComments();
    const { tools } = yield* duplicateScene(comments.service);
    const turnId = TurnId.make("pending-note");
    const [draft] = yield* checkDrafts(tools, turnId);
    const before = yield* decodePending(
      (yield* tools.invoke(null, turnId, "cad_context", {})).result,
    );
    assert.deepEqual(before.pendingDrafts?.publicationKeys, [draft!.publicationKey]);
    yield* tools.invoke(null, turnId, "cad_comments_publish", {
      publishDrafts: [draft!.publicationKey],
    });
    const after = yield* decodePending(
      (yield* tools.invoke(null, turnId, "cad_context", {})).result,
    );
    assert.isUndefined(after.pendingDrafts);
    // A child agent that never ran cad_checks has nothing pending.
    const child = yield* decodePending(
      (yield* tools.invoke("child", turnId, "cad_context", {})).result,
    );
    assert.isUndefined(child.pendingDrafts);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
