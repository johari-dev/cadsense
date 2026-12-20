// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import wire from "../testFixtures/codexMultiAgentWire.json" with { type: "json" };
import { makeCodexSessionRuntime } from "./CodexSessionRuntime.ts";
import { cadToolDefinitions, type CadProviderTools } from "../CadProviderTools.ts";
import { CAD_REVIEW_INSTRUCTIONS } from "../CadReviewInstructions.ts";
import { cadDesignBriefReader, readCadDesignBrief } from "../../cad/CadDesignBrief.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeResponses = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.Struct({
        success: Schema.Boolean,
        contentItems: Schema.Array(
          Schema.Struct({
            type: Schema.String,
            imageUrl: Schema.optionalKey(Schema.String),
            text: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    }),
  ),
);
const decodeStart = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      params: Schema.Struct({
        developerInstructions: Schema.String,
        dynamicTools: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            description: Schema.String,
            inputSchema: Schema.Unknown,
          }),
        ),
      }),
    }),
  ),
);
const decodeTurnStart = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.String,
      params: Schema.Struct({
        input: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
          ),
        ),
      }),
    }),
  ),
);
it.effect.each([
  { attached: true, registered: false },
  { attached: false, registered: true },
  { attached: true, registered: true },
])("preserves native CAD registration across resume %j", ({ attached, registered }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cadsense-cad-resume-" });
    const scriptPath = NodePath.join(cwd, "script.json");
    const designBrief = "The elevator motor rides on the moving stage by design.";
    yield* fs.writeFileString(NodePath.join(cwd, "DESIGN.md"), designBrief);
    yield* fs.writeFileString(
      scriptPath,
      encodeJson({
        rootThreadId: wire.rootThreadId,
        notifications: [],
        holdTurnOpen: true,
        recordRequests: true,
        recordStartRequests: true,
        recordTurnRequests: true,
      }),
    );
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtime = yield* makeCodexSessionRuntime({
      threadId: ThreadId.make("cad-resume"),
      binaryPath: process.execPath,
      cwd,
      runtimeMode: "full-access",
      resumeCursor: { threadId: wire.rootThreadId, cadTools: registered },
      ...(attached
        ? {
            designBrief: readCadDesignBrief(cwd).pipe(Effect.provide(NodeServices.layer)),
            cad: {
              close: Effect.void,
              invoke: () => Effect.succeed({ result: {} }),
              followUp: () => Effect.succeed(null),
              end: () => Effect.void,
            },
            cadReviewLearnings: Effect.succeed([{ text: "Vent holes are intentional." }]),
          }
        : {}),
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          spawner.spawn(
            ChildProcess.make(
              process.execPath,
              [NodePath.join(import.meta.dirname, "../testFixtures/codexCollabMockPeer.mjs")],
              {
                cwd,
                env: { ...process.env, CADSENSE_CODEX_COLLAB_SCRIPT: scriptPath },
                forceKillAfter: "1 second",
              },
            ),
          ),
        ),
      ),
    );
    const session = yield* runtime.start();
    assert.deepEqual(session.resumeCursor, { threadId: wire.rootThreadId, cadTools: registered });
    if (attached && !registered) {
      const warnings = yield* runtime.events.pipe(
        Stream.filter((event) => event.method === "session/cad-unavailable"),
        Stream.take(1),
        Stream.runCollect,
      );
      assert.include(warnings[0]!.message, "Your existing conversation is unchanged");
    }
    const turn = yield* runtime.sendTurn({
      input: "Continue the conversation",
      interactionMode: "default",
    });
    assert.deepEqual(turn.resumeCursor, session.resumeCursor);
    const requests = yield* fs.readFileString(`${scriptPath}.requests`);
    assert.include(requests, '"method":"thread/resume"');
    assert.notInclude(requests, '"method":"thread/start"');
    // Codex replaces turn/start's collaborationMode developer_instructions with its own mode text,
    // so the guidance has to travel with the thread itself.
    const resume = requests.split("\n").find((line) => line.includes('"method":"thread/resume"'))!;
    assert.strictEqual(resume.includes("## Local CAD tools"), attached && registered);
    assert.strictEqual(resume.includes("- Vent holes are intentional."), attached && registered);
    assert.strictEqual(requests.includes("## Local CAD tools"), attached && registered);
    assert.strictEqual(
      requests.includes(encodeJson(CAD_REVIEW_INSTRUCTIONS).slice(1, -1)),
      attached && registered,
    );
    assert.strictEqual(
      requests.includes(`Project design brief (DESIGN.md)`) && requests.includes(designBrief),
      attached && registered,
    );
    assert.strictEqual(requests.includes("- Vent holes are intentional."), attached && registered);
    // Codex keeps the instructions a thread first started with, so the first turn after a resume
    // carries the whole current guidance, ahead of the prompt.
    const turnStart = decodeTurnStart(
      requests.split("\n").find((line) => line.includes('"method":"turn/start"'))!,
    );
    const input = (turnStart.params.input ?? []).map((item) => item.text ?? "");
    if (attached && registered) {
      assert.strictEqual(input.length, 2);
      assert.include(input[0], "Current CAD guidance");
      assert.include(input[0], designBrief);
      assert.include(input[0], "- Vent holes are intentional.");
    } else assert.deepEqual(input, ["Continue the conversation"]);
    yield* runtime.close;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
// A running thread must see DESIGN.md and learning edits. Ways it can fail: the update never
// reaches the model (instructions only), it repeats on every turn, it replaces or reorders the
// user's prompt, a turn Codex rejected still counts as delivered, or two racing sends both carry
// it or both skip it. A brief that cannot be read is reported as removed. Compaction drops the
// block and nothing sends it again.
it.effect("sends changed CAD guidance once, as its own item before the next turn's prompt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cadsense-cad-guidance-" });
    const scriptPath = NodePath.join(cwd, "script.json");
    const writeBrief = (text: string) => fs.writeFileString(NodePath.join(cwd, "DESIGN.md"), text);
    yield* writeBrief("Brief A: the shooter hood is fixed.");
    yield* fs.writeFileString(
      scriptPath,
      encodeJson({
        rootThreadId: wire.rootThreadId,
        notifications: [],
        recordStartRequests: true,
        recordTurnRequests: true,
        failTurnStartAt: 3,
        // The eighth turn/start ("turn 6") compacts the thread.
        turnNotifications: {
          7: [
            {
              method: "thread/compacted",
              params: { threadId: wire.rootThreadId, turnId: wire.responses.turnStart.turn.id },
            },
          ],
        },
      }),
    );
    let learnings: ReadonlyArray<{ readonly text: string }> = [];
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtime = yield* makeCodexSessionRuntime({
      threadId: ThreadId.make("cad-guidance"),
      binaryPath: process.execPath,
      cwd,
      runtimeMode: "full-access",
      designBrief: cadDesignBriefReader(cwd).pipe(Effect.provide(NodeServices.layer)),
      cadReviewLearnings: Effect.sync(() => learnings),
      cad: {
        close: Effect.void,
        invoke: () => Effect.succeed({ result: {} }),
        followUp: () => Effect.succeed(null),
        end: () => Effect.void,
      },
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          spawner.spawn(
            ChildProcess.make(
              process.execPath,
              [NodePath.join(import.meta.dirname, "../testFixtures/codexCollabMockPeer.mjs")],
              {
                cwd,
                env: { ...process.env, CADSENSE_CODEX_COLLAB_SCRIPT: scriptPath },
                forceKillAfter: "1 second",
              },
            ),
          ),
        ),
      ),
    );
    yield* runtime.start();
    const send = (input: string) => runtime.sendTurn({ input, interactionMode: "default" });
    const turnInputs = Effect.map(fs.readFileString(`${scriptPath}.requests`), (text) =>
      text
        .split("\n")
        .filter((line) => line.includes('"method":"turn/start"'))
        .map((line) => (decodeTurnStart(line).params.input ?? []).map((item) => item.text ?? "")),
    );

    yield* send("turn 0");
    yield* writeBrief("Brief B: the 84T belt is a stand-in.");
    learnings = [{ text: "Vent holes are intentional." }];
    yield* send("turn 1");
    yield* send("turn 2");
    yield* writeBrief("Brief C: the intake is not modeled yet.");
    const failed = yield* Effect.flip(send("turn 3"));
    assert.isDefined(failed);
    yield* send("turn 4");
    yield* writeBrief("Brief D: the climber hooks are off limits.");
    yield* Effect.all([send("turn 5a"), send("turn 5b")], { concurrency: "unbounded" });
    // A brief that cannot be read is not a brief the student removed.
    yield* fs.remove(NodePath.join(cwd, "DESIGN.md"));
    yield* fs.makeDirectory(NodePath.join(cwd, "DESIGN.md"));
    const compacted = yield* runtime.events.pipe(
      Stream.filter((event) => event.method === "thread/compacted"),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* send("turn 6");
    yield* Fiber.join(compacted);
    yield* fs.remove(NodePath.join(cwd, "DESIGN.md"), { recursive: true });
    yield* writeBrief("Brief D: the climber hooks are off limits.");
    yield* send("turn 7");
    yield* send("turn 8");

    const inputs = yield* turnInputs;
    assert.deepEqual(inputs[0], ["turn 0"]);
    assert.strictEqual(inputs[1]!.length, 2);
    assert.include(inputs[1]![0], "CAD guidance changed");
    assert.include(inputs[1]![0], "Brief B: the 84T belt is a stand-in.");
    assert.include(inputs[1]![0], "- Vent holes are intentional.");
    assert.strictEqual(inputs[1]![1], "turn 1");
    assert.deepEqual(inputs[2], ["turn 2"]);
    // Codex rejected turn 3, so turn 4 carries the same change again, without the unchanged learnings.
    assert.include(inputs[3]![0], "Brief C");
    assert.include(inputs[4]![0], "Brief C");
    assert.notInclude(inputs[4]![0], "Vent holes");
    assert.strictEqual(inputs[4]![1], "turn 4");
    const racing = inputs.slice(5, 7);
    assert.strictEqual(racing.length, 2);
    assert.strictEqual(racing.filter((items) => items[0]!.includes("Brief D")).length, 1);
    assert.sameMembers(
      racing.map((items) => items.at(-1)),
      ["turn 5a", "turn 5b"],
    );
    assert.deepEqual(inputs[7], ["turn 6"]);
    // Compaction may drop an earlier block while the thread keeps its first instructions, so the
    // turn after it carries the whole current guidance, once.
    assert.strictEqual(inputs[8]!.length, 2);
    assert.include(inputs[8]![0], "Current CAD guidance");
    assert.include(inputs[8]![0], "Brief D: the climber hooks are off limits.");
    assert.include(inputs[8]![0], "- Vent holes are intentional.");
    assert.deepEqual(inputs[9], ["turn 8"]);
    yield* runtime.close;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
it.effect(
  "delivers native images from two trusted concurrent Codex children without sharing identities",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cadsense-codex-cad-" });
      const scriptPath = NodePath.join(cwd, "script.json");
      const parentTurnId = wire.responses.turnStart.turn.id;
      const childTurns = wire.notifications.filter(
        (event) => event.method === "turn/started" && event.params.threadId !== wire.rootThreadId,
      );
      const notifications = wire.notifications.filter(
        (event) =>
          (event.method === "thread/started" && event.params.thread?.id !== wire.rootThreadId) ||
          childTurns.includes(event) ||
          event.params.item?.type === "collabAgentToolCall" ||
          event.params.item?.type === "subAgentActivity",
      );
      yield* fs.writeFileString(
        scriptPath,
        encodeJson({
          rootThreadId: wire.rootThreadId,
          notifications,
          turnIds: [parentTurnId],
          holdTurnOpen: true,
          completeTurnOnServerResponse: true,
          completeAfterResponses: childTurns.length,
          recordRequests: true,
          recordStartRequests: true,
          serverRequests: childTurns.map((event, index) => ({
            id: `cad-call-${index}`,
            method: "item/tool/call",
            params: {
              threadId: event.params.threadId,
              turnId: event.params.turn?.id,
              callId: `cad-call-${index}`,
              tool: "cad_capture",
              arguments: { expectedRevision: 0, childKey: "forged" },
            },
          })),
        }),
      );
      const calls: { childKey: string | null; turnId: string }[] = [];
      const cad: CadProviderTools = {
        close: Effect.void,
        invoke: (childKey, turnId) =>
          Effect.sync(() => {
            calls.push({ childKey, turnId });
            return { result: { revision: 0 }, png: new Uint8Array([1, 2, 3]) };
          }),
        followUp: () => Effect.succeed(null),
        end: () => Effect.void,
      };
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const runtime = yield* makeCodexSessionRuntime({
        threadId: ThreadId.make("cad-native"),
        binaryPath: process.execPath,
        cwd,
        runtimeMode: "full-access",
        cad,
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            spawner.spawn(
              ChildProcess.make(
                process.execPath,
                [NodePath.join(import.meta.dirname, "../testFixtures/codexCollabMockPeer.mjs")],
                {
                  cwd,
                  env: { ...process.env, CADSENSE_CODEX_COLLAB_SCRIPT: scriptPath },
                  forceKillAfter: "1 second",
                },
              ),
            ),
          ),
        ),
      );
      yield* runtime.start();
      const complete = yield* runtime.events.pipe(
        Stream.filter((event) => event.method === "turn/completed"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* runtime.sendTurn({ input: "look at CAD" });
      yield* Fiber.join(complete);
      assert.isAtLeast(calls.length, 2, yield* fs.readFileString(`${scriptPath}.responses`));
      assert.deepEqual(
        new Set(calls.map((call) => call.childKey)),
        new Set(wire.childThreadIds.map((id) => `codex:${id}`)),
      );
      assert.isTrue(calls.every((call) => call.turnId === parentTurnId));
      const responses = (yield* fs.readFileString(`${scriptPath}.responses`))
        .trim()
        .split("\n")
        .map((line) => decodeResponses(line));
      assert.lengthOf(responses, 2);
      for (const response of responses) {
        assert.isTrue(response.result.success);
        assert.equal(response.result.contentItems[1]?.imageUrl, "data:image/png;base64,AQID");
      }
      const start = decodeStart(
        (yield* fs.readFileString(`${scriptPath}.requests`)).split("\n")[0]!,
      );
      assert.include(start.params.developerInstructions, "## Local CAD tools");
      for (const tool of start.params.dynamicTools) {
        const definition = cadToolDefinitions.find((item) => item.name === tool.name)!;
        assert.deepEqual(tool.inputSchema, definition.inputSchema);
        assert.equal(tool.description, definition.description);
      }
      assert.deepEqual(
        start.params.dynamicTools.map((tool) => tool.name),
        [
          "cad_comments_list",
          "cad_comment_locate",
          "cad_comment_inspect",
          "cad_comments_publish",
          "cad_context",
          "cad_hierarchy",
          "cad_checks",
          "cad_diff",
          "cad_measure",
          "cad_find_parts",
          "cad_drive_options",
          "cad_update_view",
          "cad_capture",
          "cad_part_drawing",
          "cad_featurescript_preview",
          "cad_brief_propose",
          "cad_plate_dxf",
        ],
      );
      yield* runtime.close;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
