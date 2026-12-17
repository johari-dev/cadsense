// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check of a CAD comment's suggested fix, from the agent's tools to the model on screen.
 * The backend runs inside this script (like cad-app-review-e2e.ts) so the script can call the CAD
 * tools a provider turn gets, and the web app is the dev runner's Vite (`dev:web`), proxied to it.
 *
 *   1. A local CAD project imports plate.step, written here by the local FeatureScript runtime: the
 *      corpus plate (100 x 60 x 10 mm) with a 16 mm hole whose wall is 3 mm from the right edge.
 *   2. Through CadViewing.withActivation, the same path CadProviderTools uses: cad_context and
 *      cad_hierarchy, two whole-part findings by cad_comments_publish, and real native
 *      FeatureScript previews with checks. A `fillet` (R4 mm on the plate's top left edge) becomes a
 *      one-option fix. Two `moveFace` runs on the hole (Translate it inward, or Offset its wall to
 *      shrink it) become a two-option fix with a question and tradeoffs. Before that, a
 *      `propose-fix` citing a run whose only check already passed is refused with
 *      checks-prove-nothing and attaches nothing. No provider runs, so the turn ids are made up.
 *   3. Headless Chromium opens the chat and reads it: the refused fix as a note that a fix was not
 *      attached (never "A finding was not published"), and no preview card listing zero changes.
 *      It opens the fillet comment and reads the fix card: the
 *      option title, the step as the dialog fields the server named, the check with its before and
 *      after readings. It presses "Preview on model", waits for the banner and its Current / With
 *      fix switch, and compares the CAD canvas before the preview, with the fix, and back on
 *      Current. Then, at each of WINDOW_WIDTHS, once the banner has stopped moving, it measures
 *      that the open comments card covers none of the banner, that the change's label is shown
 *      inside the viewport, and that with the toolbar's Section popover open, and then the parts
 *      list, the banner's Hide control can still be clicked (or the popover is drawn over it and
 *      can itself be used). It ends the preview from the banner's own Hide control.
 *   4. It opens the hole comment: both options (A, B) with the question and tradeoffs, option A's
 *      Move face step and checks, A previewed, then B chosen (its step, its checks, a canvas that
 *      differs from A's), and Hide from the card.
 *   5. With B still chosen, the tools replace that fix with a one-option fix. The card shows the
 *      new option, and Preview draws it.
 *
 *   node apps/server/scripts/cad-fix-e2e.ts --out .cadsense/e2e/cad-fix-$(date +%s)
 *
 * Evidence under --out:
 *
 *   NN-*.png        a screenshot after each step, one per window width among them
 *   canvas-*.png    the CAD canvas alone: before, with the fix, and on Current; for the hole,
 *                   before, option A, option B, and the fix that replaced them
 *   seed.json       what the tools returned: the findings, the preview runs, the refusal, the
 *                   fix receipts, and the fixes as stored
 *   replaced.json   the receipt of the one-option fix that replaced the hole's, and it as stored
 *   web.log         the dev runner's Vite output
 *   summary.json    the checks, with the pixel differences between the canvas shots
 *
 * Both CLIs get empty config folders under --out, so no account on this machine is read. Server
 * logs below warnings go to the trace file under <out>/home. Chromium comes from
 * CADSENSE_CHROMIUM_PATH or Playwright's browser cache and renders with SwiftShader.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type CadAgentContextId,
  type CadComment,
} from "@cadsense/contracts";
import { createModelSelection } from "@cadsense/shared/model";
import * as NetService from "@cadsense/shared/Net";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Page } from "playwright-core";

import { ordered } from "../../../packages/featurescript/src/geometry/Model.ts";
import { writeStep } from "../../../packages/featurescript/src/geometry/Step.ts";
import { FeatureScriptRuntime } from "../../../packages/featurescript/src/Runtime.ts";
import { CadViewing } from "../src/cad/CadViewing.ts";
import { resolveServerConfig } from "../src/cli/config.ts";
import * as ServerConfig from "../src/config.ts";
import { ServerEnvironment } from "../src/environment/ServerEnvironment.ts";
import { LocalCadProjects } from "../src/localCad/LocalCadProjects.ts";
import { OrchestrationEngineService } from "../src/orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeServerLayer } from "../src/server.ts";
import { ServerRuntimeStartup } from "../src/serverRuntimeStartup.ts";
import { isolatedCliEnv, parseE2eArgs, poll, repo, runE2e, waitFor } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const home = NodePath.join(out, "home");
const folder = NodePath.join(out, "plate-rig");
const stepName = "plate.step";
NodeFS.mkdirSync(folder, { recursive: true });

const THREAD_TITLE = "Fix preview e2e";
const FINDING_TITLE = "Sharp top edge on the plate";
const OPTION_TITLE = "Round the top edge, R4 mm";
// The plate's top edge at x = 0, rounded with Onshape's own fillet (see CadComments.test.ts). The
// edge at the other end is too near the hole: an R4 fillet there runs into it.
const FILLET = {
  entities:
    'qContainsPoint(qCreatedBy(makeId("Base"), EntityType.EDGE), vector(0, 30, 10) * millimeter)',
  radius: "4 * millimeter",
};
// The faces the fillet made, so the hole's wall (a cylinder too) never counts.
const ROUNDED = {
  label: "The top edge is rounded",
  measure:
    'size(evaluateQuery(context, qGeometry(qCreatedBy(makeId("Feature1"), EntityType.FACE), GeometryType.CYLINDER)))',
  atLeast: "1",
};

const FACES = "qOwnedByBody(qAllModifiableSolidBodies(), EntityType.FACE)";
/** The hole's wall, and the plate's right face (x = 100 mm), whose normal points out along +x. */
const HOLE_WALL = `qGeometry(${FACES}, GeometryType.CYLINDER)`;
const RIGHT_FACE = `qContainsPoint(${FACES}, vector(100, 30, 5) * millimeter)`;
const HOLE_TITLE = "Hole too close to the right edge";
const HOLE_QUESTION = "Can the mating part's hole move, or must this hole stay where it is?";
/** The finding as a check: 3 mm before either option. */
const EDGE_DISTANCE = {
  label: "Hole wall at least 6 mm from the right edge",
  measure: `evDistance(context, {"side0" : ${HOLE_WALL}, "side1" : ${RIGHT_FACE}}).distance`,
  atLeast: "6 * millimeter",
};
/** A guard: true before and after, so on its own it proves nothing. */
const ONE_SOLID = {
  label: "The plate is still one solid",
  measure:
    "size(evaluateQuery(context, qBodyType(qEverything(EntityType.BODY), BodyType.SOLID))) == 1",
};
/** Move face, Translate: the whole hole `mm` along the right face's normal, reversed to go inward. */
const translateHole = (mm: number) => ({
  moveFaces: HOLE_WALL,
  moveFaceType: "MoveFaceType.TRANSLATE",
  direction: RIGHT_FACE,
  translationDistance: `${mm} * millimeter`,
  oppositeDirection: "true",
});
const OPTION_A = {
  title: "Move the hole 5 mm away from the right edge",
  tradeoff: "Keeps the 16 mm hole, but the hole in the mating part has to move 5 mm too.",
  parameters: translateHole(5),
  reading: /3 mm\s*→\s*8 mm/,
};
// Move face, Offset: the wall 4 mm along its outward normal, which shrinks the hole to 8 mm.
const OPTION_B = {
  title: "Shrink the hole to 8 mm diameter",
  tradeoff: "The hole stays where the mating part expects it, but the bolt drops from M14 to M6.",
  parameters: {
    moveFaces: HOLE_WALL,
    moveFaceType: "MoveFaceType.OFFSET",
    offsetDistance: "4 * millimeter",
  },
  reading: /3 mm\s*→\s*7 mm/,
};
/** The one-option fix that later replaces A and B. */
const REPLACEMENT = {
  title: "Move the hole 8 mm away from the right edge",
  parameters: translateHole(8),
};
/** Window widths the banner must stay clear of the comments card at; the height stays 900. */
const WINDOW_WIDTHS = [1920, 1440, 1280, 1024] as const;
/** The share of pixels that must differ for two canvas shots to count as different pictures. */
const CHANGED_PIXELS = 0.002;
/**
 * The same for two shots of the hole, which is about 30 pixels across: a tenth of the share, and
 * still far above what one model drawn twice gives (0, see "With fix draws the fix again").
 */
const CHANGED_HOLE_PIXELS = 0.0002;

// The in-process server and the dev runner both read process.env, so isolate it once for both.
const env = isolatedCliEnv(out);
for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
Object.assign(process.env, env, { CADSENSE_TELEMETRY_ENABLED: "false" });
// A shell inside another dev app would point this run at that app's server, web or data.
for (const key of ["CADSENSE_PORT", "CADSENSE_HOME", "VITE_DEV_SERVER_URL", "PORT"])
  delete process.env[key];

/** A port nothing is listening on. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address !== null && typeof address !== "string" ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });

/** The fields of a cad_comments_publish result this script reads. */
const decodePublishResult = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        commentId: Schema.optionalKey(Schema.String),
        reason: Schema.optionalKey(Schema.String),
        details: Schema.optionalKey(Schema.String),
      }),
    ),
    catalogVersion: Schema.Int,
  }),
);

/**
 * Writes the model under review to `path` as STEP: the corpus plate (x 0..100, y 0..60, z 0..10 mm)
 * with a 16 mm through hole at x = 89, y = 30 mm, so its wall is 3 mm from the right edge. Made by
 * the local FeatureScript runtime, since the corpus has no part with a hole.
 */
const writeHoledPlate = async (path: string) => {
  const runtime = await FeatureScriptRuntime.withGeometry();
  const module = runtime.load(
    "holed-plate.fs",
    `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Holed plate" }
export const holedPlate = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        fCuboid(context, id + "plate", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(100, 60, 10) * millimeter });
        fCylinder(context, id + "tool", { "topCenter" : vector(89, 30, 12) * millimeter, "bottomCenter" : vector(89, 30, -2) * millimeter, "radius" : 8 * millimeter });
        opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "tool", EntityType.BODY), "targets" : qCreatedBy(id + "plate", EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });
    });
`,
  );
  const run = runtime.runFeatures([{ module, feature: "holedPlate" }]);
  const solids = run.geometry
    ? ordered(run.geometry, (entity) => entity.type === "BODY" && entity.bodyType === "SOLID")
    : [];
  if (!run.oc || solids.length !== 1)
    throw new Error(`The holed plate did not build: ${run.features[0]?.status}`);
  NodeFS.writeFileSync(
    path,
    writeStep(
      run.oc,
      solids.map((solid) => solid.shape),
    ),
  );
};

/** Starts Vite through the dev runner, proxying /api and /ws to `serverPort`; returns its URL. */
const startWeb = async (serverPort: number, defer: (cleanup: () => unknown) => void) => {
  const logPath = NodePath.join(out, "web.log");
  const fd = NodeFS.openSync(logPath, "a");
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      NodePath.join(repo, "scripts/dev-runner.ts"),
      "dev:web",
      "--port",
      String(serverPort),
      "--home-dir",
      home,
    ],
    // Its own process group, so stopping it stops Vite too.
    { cwd: repo, stdio: ["ignore", fd, fd], detached: true, env: process.env },
  );
  NodeFS.closeSync(fd);
  const pid = child.pid;
  if (pid === undefined) throw new Error("The dev runner did not start");
  const kill = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {}
  };
  const killOnExit = () => kill("SIGTERM");
  process.on("exit", killOnExit);
  defer(async () => {
    kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    kill("SIGKILL");
    process.off("exit", killOnExit);
  });
  const log = () => NodeFS.readFileSync(logPath, "utf8");
  const webPort = await waitFor("Vite's port", () => {
    if (child.exitCode !== null) throw new Error(`The dev runner exited. See ${logPath}`);
    return /webPort=(\d+)/.exec(log())?.[1];
  });
  const url = `http://localhost:${webPort}/`;
  await waitFor("Vite to answer", () =>
    fetch(url).then(
      (response) => (response.ok ? true : undefined),
      () => undefined,
    ),
  );
  return url;
};

/** The backend as `bin.ts` runs it in development, on `port` and the run's data directory. */
const startServer = async (port: number, webUrl: string) => {
  const platform = Layer.mergeAll(NodeServices.layer, NetService.layer);
  const config = await Effect.runPromise(
    Effect.gen(function* () {
      const resolved = yield* resolveServerConfig(
        {
          port: Option.some(port),
          baseDir: Option.some(home),
          cwd: Option.none(),
          devUrl: Option.some(new URL(webUrl)),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.some(false),
          logWebSocketEvents: Option.none(),
        },
        Option.some("Warn"),
      );
      return {
        ...resolved,
        port,
        autoBootstrapProjectFromCwd: false,
        // Like `vp run dev`: a loopback server with no desktop credential.
        desktopBootstrapToken: undefined,
      } satisfies ServerConfig.ServerConfig["Service"];
    }).pipe(Effect.provide(platform)),
  );
  return ManagedRuntime.make(
    makeServerLayer.pipe(
      Layer.provideMerge(ServerConfig.layer(config)),
      Layer.provideMerge(platform),
    ),
  );
};

/** The comment `commentId` as the app's read model holds it. */
const storedComment = (commentId: string) =>
  Effect.gen(function* () {
    const comments = (yield* (yield* ProjectionSnapshotQuery).getCommandReadModel()).cadComments;
    const stored: CadComment | undefined = comments?.find((comment) => comment.id === commentId);
    return stored;
  });

/**
 * What an agent does to suggest fixes, through the tools a provider turn gets: imports the plate
 * as a local CAD project, opens a chat, publishes two whole-part findings, previews native
 * features with checks, and attaches those runs as the findings' fixes. One propose-fix cites a
 * run whose only check already passed, which the server must refuse. The run for the fix that
 * later replaces the hole's (`replaceHoleFix`) is made here too.
 */
const seedFix = Effect.gen(function* () {
  yield* (yield* ServerRuntimeStartup).awaitCommandReady;
  const engine = yield* OrchestrationEngineService;
  const query = yield* ProjectionSnapshotQuery;
  const viewing = yield* CadViewing;
  const environmentId = yield* (yield* ServerEnvironment).getEnvironmentId;
  const uuid = (yield* Crypto.Crypto).randomUUIDv4.pipe(Effect.orDie);
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const { projectId } = yield* (yield* LocalCadProjects).create({
    projectId: ProjectId.make(yield* uuid),
    title: "Plate",
    workspaceRoot: folder,
    filePath: stepName,
  });
  // The import runs as a CAD operation. It has finished once the project has none.
  for (let waited = 0; ; waited++) {
    if (waited > 600) return yield* Effect.die("The import never finished");
    yield* Effect.sleep("500 millis");
    const cad = Option.getOrUndefined(yield* query.getProjectShellById(projectId))?.cad;
    if (cad && !cad.operation) {
      if (!cad.roots.some((root) => root.current))
        return yield* Effect.die(`The import failed: ${cad.lastOutcome?.reason ?? "no reason"}`);
      break;
    }
  }
  const threadId = ThreadId.make(yield* uuid);
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make(yield* uuid),
    threadId,
    projectId,
    title: THREAD_TITLE,
    modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5"),
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: yield* now,
  });

  const contextId = yield* viewing.resolveContext(threadId);
  const seeded = yield* viewing.withActivation(
    contextId,
    (tools) =>
      Effect.gen(function* () {
        const comments = tools.comments;
        if (!comments) return yield* Effect.die("The activation has no comment tools");
        const publish = (expectedCatalogVersion: number, items: readonly unknown[]) =>
          comments("cad_comments_publish", { expectedCatalogVersion, items }).pipe(
            Effect.map(({ result }) => decodePublishResult(result)),
          );
        /** A native feature previewed on the plate with `checks`; dies when it left no run. */
        const preview = (
          native: "fillet" | "moveFace",
          parameters: Readonly<Record<string, string>>,
          checks: readonly unknown[],
        ) =>
          Effect.gen(function* () {
            const { result } = yield* tools.featureScriptPreview({
              native,
              base: stepName,
              parameters,
              checks,
            });
            if (!result.runId)
              return yield* Effect.die(`The ${native} preview has no run: ${result.summary}`);
            return {
              runId: result.runId,
              status: result.status,
              checks: result.checks,
              changes: result.changes,
            };
          });
        const context = yield* tools.context();
        // The first part in the tree, top level first. A STEP file's parts can sit under a node.
        const top = yield* tools.hierarchy({});
        const snapshotId = top.snapshotId;
        let part = top.entries.find((entry) => entry.kind === "part");
        for (const parent of top.entries.filter((entry) => entry.hasChildren)) {
          if (part) break;
          part = (yield* tools.hierarchy({ parentOccurrenceId: parent.occurrenceId })).entries.find(
            (entry) => entry.kind === "part",
          );
        }
        if (!part) return yield* Effect.die(`The plate has no part: ${JSON.stringify(top)}`);
        const target = {
          kind: "part",
          label: part.name,
          occurrenceId: part.occurrenceId,
          preciseLocationLimitation: "The place was not picked in a capture.",
        };
        const findings = yield* publish(0, [
          {
            kind: "new",
            publicationKey: "sharp-edge",
            inspectedSnapshotId: snapshotId,
            title: FINDING_TITLE,
            body: "The top edge at the plate's left end is sharp where hands reach in.",
            severity: "nit",
            category: "manufacturing",
            targets: [target],
          },
          {
            kind: "new",
            publicationKey: "hole-edge-distance",
            inspectedSnapshotId: snapshotId,
            title: HOLE_TITLE,
            body: "The 16 mm hole's wall is 3 mm from the plate's right edge. That strip can tear out under load; leave at least 6 mm.",
            severity: "nit",
            category: "manufacturing",
            targets: [target],
          },
        ]);
        const [commentId, holeCommentId] = findings.results.map((result) => result.commentId);
        if (!commentId || !holeCommentId)
          return yield* Effect.die(`A finding was rejected: ${JSON.stringify(findings)}`);
        const version = findings.catalogVersion;

        const fillet = yield* preview("fillet", FILLET, [ROUNDED]);
        const optionA = yield* preview("moveFace", OPTION_A.parameters, [EDGE_DISTANCE, ONE_SOLID]);
        const optionB = yield* preview("moveFace", OPTION_B.parameters, [EDGE_DISTANCE, ONE_SOLID]);
        const replacement = yield* preview("moveFace", REPLACEMENT.parameters, [EDGE_DISTANCE]);
        // The same change as option A, checked only by the guard.
        const guardOnly = yield* preview("moveFace", OPTION_A.parameters, [ONE_SOLID]);

        const refusal = (yield* publish(version, [
          {
            kind: "propose-fix",
            publicationKey: "move-hole-unproven",
            inspectedSnapshotId: snapshotId,
            commentId: holeCommentId,
            options: [{ runId: guardOnly.runId, title: OPTION_A.title }],
          },
        ])).results[0];
        const fixAfterRefusal = (yield* storedComment(holeCommentId))?.fix ?? null;

        const fixes = yield* publish(version, [
          {
            kind: "propose-fix",
            publicationKey: "round-edge",
            inspectedSnapshotId: snapshotId,
            commentId,
            options: [{ runId: fillet.runId, title: OPTION_TITLE }],
          },
          {
            kind: "propose-fix",
            publicationKey: "move-or-shrink-hole",
            inspectedSnapshotId: snapshotId,
            commentId: holeCommentId,
            question: HOLE_QUESTION,
            options: [
              { runId: optionA.runId, title: OPTION_A.title, tradeoff: OPTION_A.tradeoff },
              { runId: optionB.runId, title: OPTION_B.title, tradeoff: OPTION_B.tradeoff },
            ],
          },
        ]);
        return {
          snapshotId,
          catalogVersion: version,
          contextRevision: context.revision,
          part: part.name,
          commentId,
          holeCommentId,
          previews: { fillet, optionA, optionB, replacement, guardOnly },
          refusal: refusal ?? null,
          fixAfterRefusal,
          fixResult: fixes.results[0] ?? null,
          holeFixResult: fixes.results[1] ?? null,
        };
      }),
    TurnId.make(yield* uuid),
  );
  return {
    ...seeded,
    environmentId,
    threadId,
    projectId,
    contextId,
    fix: (yield* storedComment(seeded.commentId))?.fix ?? null,
    holeFix: (yield* storedComment(seeded.holeCommentId))?.fix ?? null,
  };
});

/**
 * A later turn replaces the hole's two-option fix with one option, citing the run `seedFix` made
 * for it. Returns the tool's receipt and the fix as stored.
 */
const replaceHoleFix = (seed: {
  readonly contextId: CadAgentContextId;
  readonly snapshotId: string;
  readonly catalogVersion: number;
  readonly holeCommentId: string;
  readonly previews: { readonly replacement: { readonly runId: string } };
}) =>
  Effect.gen(function* () {
    const uuid = (yield* Crypto.Crypto).randomUUIDv4.pipe(Effect.orDie);
    const receipt = yield* (yield* CadViewing).withActivation(
      seed.contextId,
      (tools) =>
        Effect.gen(function* () {
          if (!tools.comments) return yield* Effect.die("The activation has no comment tools");
          const { result } = yield* tools.comments("cad_comments_publish", {
            expectedCatalogVersion: seed.catalogVersion,
            items: [
              {
                kind: "propose-fix",
                publicationKey: "move-hole-further",
                inspectedSnapshotId: seed.snapshotId,
                commentId: seed.holeCommentId,
                options: [{ runId: seed.previews.replacement.runId, title: REPLACEMENT.title }],
              },
            ],
          });
          return decodePublishResult(result).results[0] ?? null;
        }),
      TurnId.make(yield* uuid),
    );
    return { receipt, fix: (yield* storedComment(seed.holeCommentId))?.fix ?? null };
  });

/**
 * The share of pixels whose color moved by more than 24 (summed over RGB) between two PNG shots,
 * decoded in `page`; 1 when their sizes differ. A string, since this script type-checks without
 * the DOM library.
 */
const pixelDifference = async (page: Page, a: Buffer, b: Buffer) => {
  const share = await page.evaluate(`(async () => {
    const load = async (base64) => {
      const image = new Image();
      image.src = "data:image/png;base64," + base64;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, image.width, image.height);
    };
    const [x, y] = await Promise.all([load(${JSON.stringify(a.toString("base64"))}), load(${JSON.stringify(b.toString("base64"))})]);
    if (x.width !== y.width || x.height !== y.height) return 1;
    let changed = 0;
    for (let i = 0; i < x.data.length; i += 4) {
      const delta = Math.abs(x.data[i] - y.data[i]) + Math.abs(x.data[i + 1] - y.data[i + 1]) + Math.abs(x.data[i + 2] - y.data[i + 2]);
      if (delta > 24) changed++;
    }
    return changed / (x.width * x.height);
  })()`);
  if (typeof share !== "number") throw new Error(`The pixel comparison returned ${share}`);
  return share;
};

await runE2e(out, async (run) => {
  const serverPort = await freePort();
  const [webUrl] = await Promise.all([
    startWeb(serverPort, run.defer),
    writeHoledPlate(NodePath.join(folder, stepName)),
  ]);
  const runtime = await startServer(serverPort, webUrl);
  run.defer(() => runtime.dispose());

  const seed = await runtime.runPromise(seedFix);
  NodeFS.writeFileSync(NodePath.join(out, "seed.json"), `${JSON.stringify(seed, null, 2)}\n`);
  const option = seed.fix?.options[0];
  run.check("the server attached the fix through propose-fix", option !== undefined, {
    fixResult: seed.fixResult,
  });
  run.check(
    "a propose-fix whose only check already passed is refused, and attaches nothing",
    seed.refusal?.reason === "checks-prove-nothing" &&
      seed.refusal.commentId === undefined &&
      seed.fixAfterRefusal === null &&
      seed.previews.guardOnly.checks.every((check) => check.passed && check.passedBefore),
    {
      refusal: seed.refusal,
      fixAfterRefusal: seed.fixAfterRefusal,
      checks: seed.previews.guardOnly.checks,
    },
  );
  const [holeA, holeB] = seed.holeFix?.options ?? [];
  run.check(
    "the hole's fix holds two Move face options, a question, and a tradeoff for each",
    seed.holeFix?.options.length === 2 &&
      seed.holeFix.question === HOLE_QUESTION &&
      [holeA, holeB].every(
        (stored, index) =>
          stored?.steps[0]?.kind === "native" &&
          stored.steps[0].feature === "moveFace" &&
          stored.tradeoff === [OPTION_A, OPTION_B][index]!.tradeoff &&
          stored.model !== null &&
          stored.base?.revision != null,
      ),
    { holeFixResult: seed.holeFixResult, holeFix: seed.holeFix },
  );
  run.check(
    "each option's edge-distance check failed before and passes after, beside a guard that held",
    [holeA, holeB].every(
      (stored) =>
        stored?.checks.length === 2 &&
        stored.checks[0]!.label === EDGE_DISTANCE.label &&
        !stored.checks[0]!.passedBefore &&
        stored.checks.every((check) => check.passed) &&
        stored.checks[1]!.passedBefore,
    ),
    { a: holeA?.checks, b: holeB?.checks },
  );
  run.check(
    "the fix holds the native fillet step, a passing check, and a model",
    option?.steps[0]?.kind === "native" &&
      option.steps[0].feature === "fillet" &&
      option.checks.every((check) => check.passed) &&
      option.model !== null &&
      option.base?.revision != null,
    { option },
  );

  const browser = await run.launchChromium();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const step = run.screenshotSteps(page);
  const panel = page.getByRole("region", { name: "CAD panel" });
  const canvas = panel.locator("canvas").first();
  const fixCard = page.getByRole("region", { name: "Suggested fix" });
  const banner = page.locator("[data-cad-fix-banner]");
  const compare = page.getByRole("group", { name: "Compare with the fix" });
  const shots: Record<string, Buffer> = {};
  /**
   * The CAD canvas alone, after the renderer has had time to draw a settled frame. Everything else
   * on the page is hidden for the shot, so the banner, the card and the HTML pins and label over
   * the viewport never count as a change in the model.
   */
  const shootCanvas = async (name: string) => {
    await page.waitForTimeout(2_500);
    shots[name] = await canvas.screenshot({
      path: NodePath.join(out, `canvas-${name}.png`),
      style: "body * { visibility: hidden !important } canvas { visibility: visible !important }",
    });
  };
  /** The share of pixels that differ between two canvas shots taken by `shootCanvas`. */
  const changed = (a: string, b: string) => pixelDifference(page, shots[a]!, shots[b]!);

  await step("chat-opened", async (page) => {
    await page.goto(new URL(`${seed.environmentId}/${seed.threadId}`, webUrl).href, {
      waitUntil: "networkidle",
    });
    await page
      .getByRole("button", { name: "Dismiss notification" })
      .click({ timeout: 2_000 })
      .catch(() => {});
    // The right panel opens on the CAD view; open it unless it is already open.
    for (let attempt = 0; !(await panel.isVisible()); attempt++) {
      if (attempt === 20) throw new Error("The CAD panel never showed");
      const toggle = page.getByRole("button", { name: /^Toggle right panel/ });
      if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
      await panel.waitFor({ timeout: 1_000 }).catch(() => {});
    }
    await canvas.waitFor({ timeout: 120_000 });
    return { url: page.url() };
  });
  // The refusal and the fixes that followed it share a turn, so the chat merges them into one card.
  const refusalNotes = page.locator("[data-rejection]");
  await refusalNotes.first().waitFor({ timeout: 30_000 });
  // A string, since this script type-checks without the DOM library.
  const refusals =
    await page.evaluate(`[...document.querySelectorAll("[data-rejection]")].map((note) => ({
    kind: note.getAttribute("data-rejection"),
    text: note.textContent,
    color: getComputedStyle(note).color,
    headingColor: getComputedStyle(note.closest("section").querySelector("h3")).color,
  }))`);
  const chatText = await page.locator("body").innerText();
  run.check(
    "the chat says the refused fix was not attached, and why, not that a finding failed",
    Array.isArray(refusals) &&
      refusals.length === 1 &&
      refusals[0].kind === "fix" &&
      refusals[0].text.startsWith(
        "A fix was not attached: its checks already passed before the fix",
      ) &&
      // A note in the card's quiet text color, not the heading's.
      refusals[0].color !== refusals[0].headingColor &&
      !/was not published|the server rejected it/.test(chatText) &&
      chatText.includes("Wrote 2 comments, suggested 2 fixes"),
    { refusals },
  );
  const previewCards = await page.getByTestId("featurescript-chat-card").allInnerTexts();
  run.check(
    "a preview card for a moved hole says there is no volume change instead of listing zeros",
    previewCards.some((text) => text.includes("No volume change")) &&
      previewCards.every((text) => !/\b0 new faces|Volume\s+[+−-]?0 mm³/.test(text)),
    { previewCards },
  );

  await step("comment-opened", async (page) => {
    await page.locator("[data-comments-surface] button[aria-expanded=false]").click();
    // The chat lists the finding too; open it in the CAD panel's comments card.
    await page
      .locator('[aria-label="CAD comments"] button[aria-expanded]')
      .filter({ hasText: FINDING_TITLE })
      .click();
    await fixCard.waitFor({ timeout: 30_000 });
    await shootCanvas("before");
    return { card: (await fixCard.innerText()).split("\n").filter(Boolean) };
  });
  /** Text as read in a line: the card lays a step's fields out as a grid, one field a row. */
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  const cardText = await fixCard.innerText();
  const stepsText = flat(await fixCard.getByRole("list", { name: "Steps in Onshape" }).innerText());
  const checksText = await fixCard.getByRole("list", { name: "Checks" }).innerText();
  run.check("the card titles the fix", cardText.includes(OPTION_TITLE), { cardText });
  // The feature, then its dialog fields, each label beside its value, in the server's words.
  run.check(
    "the card gives the step as the fields of Onshape's Fillet dialog",
    /Fillet .*Radius 4 mm/.test(stepsText) && !/millimeter|qContainsPoint/.test(stepsText),
    { stepsText, inputs: option?.steps[0]?.inputs },
  );
  run.check(
    "the card shows the check with its reading before and after, as the one that proves the fix",
    checksText.includes(ROUNDED.label) &&
      /0\s*→\s*1/.test(checksText) &&
      checksText.includes("Failed before, passes with the fix"),
    { checksText },
  );

  const previewButton = fixCard.getByRole("button", { name: "Preview on model" });
  run.check("the card offers Preview on model", await previewButton.isVisible());
  await step("fix-previewed", async () => {
    await previewButton.click();
    await compare.waitFor({ timeout: 60_000 });
    await shootCanvas("fix");
    return { banner: await banner.innerText() };
  });
  const bannerText = await banner.innerText();
  run.check(
    "the banner says it is a preview of this fix, not the user's CAD",
    bannerText.includes("Preview") &&
      bannerText.includes(OPTION_TITLE) &&
      bannerText.includes("Not in your CAD"),
    { bannerText },
  );
  run.check(
    "the switch starts on With fix",
    (await compare.getByRole("button", { name: "With fix" }).getAttribute("aria-pressed")) ===
      "true",
  );
  const fixChange = await pixelDifference(page, shots.before!, shots.fix!);
  run.check("the canvas changed when the fix was drawn", fixChange > CHANGED_PIXELS, {
    changedPixels: fixChange,
  });

  await step("switched-to-current", async () => {
    await compare.getByRole("button", { name: "Current" }).click();
    await banner.filter({ hasText: "Your CAD as it is" }).waitFor({ timeout: 10_000 });
    await shootCanvas("current");
  });
  const currentVsFix = await pixelDifference(page, shots.fix!, shots.current!);
  const currentVsBefore = await pixelDifference(page, shots.before!, shots.current!);
  run.check("Current draws something other than the fix", currentVsFix > CHANGED_PIXELS, {
    changedPixels: currentVsFix,
  });
  run.check(
    "Current draws the model as it was before the preview",
    currentVsBefore < CHANGED_PIXELS,
    { changedPixels: currentVsBefore },
  );

  await step("switched-back-to-fix", async () => {
    await compare.getByRole("button", { name: "With fix" }).click();
    await banner.filter({ hasText: "Not in your CAD" }).waitFor({ timeout: 10_000 });
    await shootCanvas("fix-again");
  });
  const fixAgain = await pixelDifference(page, shots.fix!, shots["fix-again"]!);
  run.check("With fix draws the fix again", fixAgain < CHANGED_PIXELS, {
    changedPixels: fixAgain,
  });

  // At each window width: the open comments card covers none of the banner or its switch, the
  // change's label is shown inside the viewport, and neither the toolbar's Section popover nor an
  // open parts list leaves the banner's Hide control out of reach.
  const commentsCard = page.locator('[aria-label="CAD comments"]');
  // The label over the model, not the same value in the card's steps.
  const changeLabel = panel.locator(':text-is("4 mm"):not([aria-label="CAD comments"] *)');
  const hide = banner.getByRole("button", { name: "Hide preview" });
  const sectionToggle = panel.getByRole("button", { name: "Section", exact: true });
  const sectionPopover = panel.getByRole("form", { name: "Section view" });
  const partsToggle = panel.getByRole("button", { name: "Parts", exact: true });
  const partsList = panel.getByRole("dialog", { name: "View changes and parts" });
  type Box = NonNullable<Awaited<ReturnType<typeof banner.boundingBox>>>;
  /** Waits until `locator`'s box reads the same four times running, 100 ms apart; returns it. */
  const settledBox = async (name: string, locator: typeof banner) => {
    let last = "";
    let same = 0;
    const box = await poll(
      async () => {
        const box = await locator.boundingBox();
        const read = JSON.stringify(box);
        same = box !== null && read === last ? same + 1 : 0;
        last = read;
        return same >= 3 && box ? box : undefined;
      },
      15_000,
      100,
    );
    if (!box) throw new Error(`Timed out waiting for ${name} to stop moving`);
    return box;
  };
  const center = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  /**
   * Which piece of the CAD panel's chrome is drawn on top at a point, so gets a click there:
   * the preview banner, the Section popover, the parts list, or something else (its tag and label).
   */
  const onTopAt = async ({ x, y }: { readonly x: number; readonly y: number }) => {
    const owner = await page.evaluate(`(() => {
      const element = document.elementFromPoint(${x}, ${y});
      if (!element) return "nothing";
      if (element.closest('form[aria-label="Section view"]')) return "section-popover";
      if (element.closest('[role="dialog"][aria-label="View changes and parts"]')) return "parts-list";
      if (element.closest("[data-cad-fix-banner]")) return "banner";
      return element.tagName.toLowerCase() + " " + (element.getAttribute("aria-label") ?? "");
    })()`);
    return String(owner);
  };
  for (const width of WINDOW_WIDTHS) {
    await step(`width-${width}`, async (page) => {
      await page.setViewportSize({ width, height: 900 });
      await settledBox("the panel", panel);
      await settledBox("the banner", banner);
      // The label follows the change frame by frame; it has to be shown, then at rest.
      await changeLabel.waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
      if (await changeLabel.isVisible()) await settledBox("the change's label", changeLabel);
    });
    const measured = await (async () => {
      const [bannerBox, switchBox, cardBox, panelBox] = await Promise.all([
        banner.boundingBox(),
        compare.boundingBox(),
        commentsCard.boundingBox(),
        panel.boundingBox(),
      ]);
      const labelBox = (await changeLabel.isVisible()) ? await changeLabel.boundingBox() : null;
      /** How wide a strip of `box` the card covers; 0 when they don't overlap. */
      const under = (box: typeof bannerBox) => {
        if (!box || !cardBox) return null;
        const wide =
          Math.min(box.x + box.width, cardBox.x + cardBox.width) - Math.max(box.x, cardBox.x);
        const high =
          Math.min(box.y + box.height, cardBox.y + cardBox.height) - Math.max(box.y, cardBox.y);
        return wide > 0 && high > 0 ? Math.round(wide) : 0;
      };
      return {
        bannerBox,
        switchBox,
        commentsCardBox: cardBox,
        panelBox,
        labelBox,
        bannerWidthUnderCardPx: under(bannerBox),
        switchWidthUnderCardPx: under(switchBox),
        bannerText: await banner.innerText(),
      };
    })();
    run.check(
      `at ${width}px wide the comments card covers none of the banner`,
      measured.bannerWidthUnderCardPx === 0 &&
        measured.switchWidthUnderCardPx === 0 &&
        measured.bannerText.includes("Not in your CAD"),
      measured,
    );
    const { labelBox, panelBox } = measured;
    run.check(
      `at ${width}px wide the change's label is shown, inside the viewport`,
      labelBox !== null &&
        panelBox !== null &&
        labelBox.x >= panelBox.x &&
        labelBox.y >= panelBox.y &&
        labelBox.x + labelBox.width <= panelBox.x + panelBox.width &&
        labelBox.y + labelBox.height <= panelBox.y + panelBox.height,
      { labelBox, panelBox },
    );

    // The Section popover opens above the toolbar, where the banner sits in a narrow panel.
    let section: Record<string, unknown> = {};
    await step(`width-${width}-section-open`, async (page) => {
      await sectionToggle.click();
      const popoverBox = await settledBox("the Section popover", sectionPopover);
      // Off the toolbar, so its tooltip is not what a point lands on.
      await page.mouse.move(1, 1);
      const hideBox = await settledBox("the banner's Hide control", hide);
      const apply = sectionPopover.getByRole("button", { name: "Apply section" });
      const applyBox = await settledBox("Apply section", apply);
      section = {
        popoverBox,
        hideBox,
        applyBox,
        onTopAtHide: await onTopAt(center(hideBox)),
        onTopAtApply: await onTopAt(center(applyBox)),
      };
      return section;
    });
    run.check(
      `at ${width}px wide, with Section open, Hide can be clicked or the popover is over it and usable`,
      section.onTopAtHide === "banner" ||
        (section.onTopAtHide === "section-popover" && section.onTopAtApply === "section-popover"),
      section,
    );
    await sectionToggle.click();
    await sectionPopover.waitFor({ state: "detached", timeout: 10_000 });
    run.check(
      `at ${width}px wide, with Section closed again, the banner's Hide can be clicked`,
      (await onTopAt(center(await settledBox("the banner's Hide control", hide)))) === "banner",
    );

    // The parts list reaches down to the banner's corner of the viewport.
    if (await partsToggle.isVisible()) {
      let parts: Record<string, unknown> = {};
      await step(`width-${width}-parts-open`, async (page) => {
        await partsToggle.click();
        const listBox = await settledBox("the parts list", partsList);
        await page.mouse.move(1, 1);
        const [hideBox, switchBox] = [
          await settledBox("the banner's Hide control", hide),
          await settledBox("the switch", compare.getByRole("button", { name: "Current" })),
        ];
        parts = {
          listBox,
          hideBox,
          switchBox,
          onTopAtHide: await onTopAt(center(hideBox)),
          onTopAtSwitch: await onTopAt(center(switchBox)),
        };
        return parts;
      });
      run.check(
        `at ${width}px wide, with the parts list open, the banner's Hide and switch can be clicked`,
        parts.onTopAtHide === "banner" && parts.onTopAtSwitch === "banner",
        parts,
      );
      await partsList.getByRole("button", { name: "Close view changes" }).click();
      await partsList.waitFor({ state: "detached", timeout: 10_000 });
    }
  }
  run.check("the model has a parts list to test the banner against", await partsToggle.isVisible());

  await step("preview-hidden-from-banner", async (page) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    // The banner's own control, not the card's, which a filtered-out comment takes with it.
    await banner.getByRole("button", { name: "Hide preview" }).click();
    await compare.waitFor({ state: "detached", timeout: 10_000 });
  });
  run.check(
    "the banner's Hide ended the preview, and the card offers it again",
    await fixCard.getByRole("button", { name: "Preview on model" }).isVisible(),
  );

  // The hole's fix: two options to choose between.
  const options = fixCard.getByRole("group", { name: "Fix options" });
  const optionA = options.getByRole("button").nth(0);
  const optionB = options.getByRole("button").nth(1);
  const stepsList = fixCard.getByRole("list", { name: "Steps in Onshape" });
  const checksList = fixCard.getByRole("list", { name: "Checks" });
  /** The edge-distance check's row and the guard's, as the card words them. */
  const checkRows = async () => ({
    proving: await checksList
      .getByRole("listitem")
      .filter({ hasText: EDGE_DISTANCE.label })
      .innerText(),
    guard: await checksList.getByRole("listitem").filter({ hasText: ONE_SOLID.label }).innerText(),
  });
  await step("hole-comment-opened", async () => {
    await commentsCard.locator("button[aria-expanded]").filter({ hasText: HOLE_TITLE }).click();
    await options.waitFor({ timeout: 30_000 });
    await shootCanvas("hole-before");
    return { card: (await fixCard.innerText()).split("\n").filter(Boolean) };
  });
  const holeCardText = await fixCard.innerText();
  const [textA, textB] = [await optionA.innerText(), await optionB.innerText()];
  run.check(
    "the card asks the question and offers options A and B, each with its tradeoff",
    (await fixCard.count()) === 1 &&
      (await options.getByRole("button").count()) === 2 &&
      holeCardText.includes(HOLE_QUESTION) &&
      /^A\s/.test(textA) &&
      textA.includes(OPTION_A.title) &&
      textA.includes(OPTION_A.tradeoff) &&
      /^B\s/.test(textB) &&
      textB.includes(OPTION_B.title) &&
      textB.includes(OPTION_B.tradeoff),
    { textA, textB, holeCardText },
  );
  run.check(
    "option A is the one shown first",
    (await optionA.getAttribute("aria-pressed")) === "true" &&
      (await optionB.getAttribute("aria-pressed")) === "false",
  );
  const stepsA = flat(await stepsList.innerText());
  run.check(
    "option A's step reads as Onshape's Move face dialog, set to Translate by 5 mm",
    /Move face /.test(stepsA) &&
      // Onshape shows no label on the type's dropdown or the flip arrow, and the server says so.
      stepsA.includes("Move face type Translate") &&
      stepsA.includes("Distance 5 mm") &&
      stepsA.includes("Opposite direction flipped") &&
      !/millimeter|qGeometry|MoveFaceType/.test(stepsA),
    { stepsA, inputs: holeA?.steps[0]?.inputs },
  );
  const rowsA = await checkRows();
  run.check(
    "option A's edge-distance check is marked as the one that proves the fix, the guard as a guard",
    rowsA.proving.includes("Failed before, passes with the fix") &&
      OPTION_A.reading.test(rowsA.proving) &&
      rowsA.guard.includes("Already passed before the fix"),
    rowsA,
  );

  await step("option-a-previewed", async () => {
    await fixCard.getByRole("button", { name: "Preview on model" }).click();
    await compare.waitFor({ timeout: 60_000 });
    await shootCanvas("hole-a");
    return { banner: await banner.innerText() };
  });
  const changeA = await changed("hole-before", "hole-a");
  run.check(
    "previewing option A names it in the banner and moves the hole on the canvas",
    (await banner.innerText()).includes(OPTION_A.title) && changeA > CHANGED_HOLE_PIXELS,
    { bannerText: await banner.innerText(), changedPixels: changeA },
  );

  await step("option-b-chosen", async () => {
    await optionB.click();
    await banner.filter({ hasText: OPTION_B.title }).waitFor({ timeout: 30_000 });
    await compare.waitFor({ timeout: 60_000 });
    await shootCanvas("hole-b");
    return { banner: await banner.innerText() };
  });
  const stepsB = flat(await stepsList.innerText());
  run.check(
    "option B's step reads as Onshape's Move face dialog, set to Offset by 4 mm",
    (await optionB.getAttribute("aria-pressed")) === "true" &&
      /Move face /.test(stepsB) &&
      stepsB.includes("Move face type Offset") &&
      stepsB.includes("Distance 4 mm") &&
      !/Translate|millimeter|qGeometry|MoveFaceType/.test(stepsB),
    { stepsB, inputs: holeB?.steps[0]?.inputs },
  );
  const rowsB = await checkRows();
  run.check(
    "option B's edge-distance check is marked as the one that proves the fix",
    rowsB.proving.includes("Failed before, passes with the fix") &&
      OPTION_B.reading.test(rowsB.proving) &&
      rowsB.guard.includes("Already passed before the fix"),
    rowsB,
  );
  const [bVsA, bVsBefore] = [
    await changed("hole-a", "hole-b"),
    await changed("hole-before", "hole-b"),
  ];
  run.check(
    "choosing B while previewing draws B's model: not A's, and not the model as it is",
    bVsA > CHANGED_HOLE_PIXELS &&
      bVsBefore > CHANGED_HOLE_PIXELS &&
      (await compare.getByRole("button", { name: "With fix" }).getAttribute("aria-pressed")) ===
        "true",
    { changedFromA: bVsA, changedFromBefore: bVsBefore },
  );

  await step("option-b-hidden-from-card", async () => {
    await fixCard.getByRole("button", { name: "Hide preview" }).click();
    await compare.waitFor({ state: "detached", timeout: 10_000 });
    await shootCanvas("hole-hidden");
  });
  const hidden = await changed("hole-before", "hole-hidden");
  run.check(
    "the card's Hide ends the preview: the model as it was, B still chosen, Preview offered again",
    hidden < CHANGED_HOLE_PIXELS &&
      (await banner.count()) === 0 &&
      (await optionB.getAttribute("aria-pressed")) === "true" &&
      (await fixCard.getByRole("button", { name: "Preview on model" }).isVisible()),
    { changedPixels: hidden },
  );

  // With B (the second option) still chosen, a later turn replaces the fix with a single option.
  const replaced = await runtime.runPromise(replaceHoleFix(seed));
  NodeFS.writeFileSync(
    NodePath.join(out, "replaced.json"),
    `${JSON.stringify(replaced, null, 2)}\n`,
  );
  run.check(
    "a later propose-fix replaced the hole's two options with one",
    replaced.receipt?.commentId === seed.holeCommentId &&
      replaced.fix?.options.length === 1 &&
      replaced.fix.options[0]!.runId === seed.previews.replacement.runId,
    replaced,
  );
  await step("fix-replaced-with-one-option", async () => {
    await fixCard.getByText(REPLACEMENT.title).waitFor({ timeout: 30_000 });
    return { card: (await fixCard.innerText()).split("\n").filter(Boolean) };
  });
  const replacedSteps = flat(await stepsList.innerText());
  run.check(
    "the card shows the one option that replaced them, with no options to choose",
    (await options.count()) === 0 &&
      !(await fixCard.innerText()).includes(OPTION_B.title) &&
      replacedSteps.includes("Move face type Translate") &&
      replacedSteps.includes("Distance 8 mm") &&
      (await fixCard.getByRole("button", { name: "Preview on model" }).isVisible()),
    { card: await fixCard.innerText() },
  );
  await step("replacement-previewed", async () => {
    await fixCard.getByRole("button", { name: "Preview on model" }).click();
    await compare.waitFor({ timeout: 60_000 });
    await shootCanvas("hole-replacement");
    return { banner: await banner.innerText() };
  });
  const [replacementVsBefore, replacementVsB] = [
    await changed("hole-before", "hole-replacement"),
    await changed("hole-b", "hole-replacement"),
  ];
  run.check(
    "Preview draws the replacement, though the option chosen before it is gone",
    (await banner.innerText()).includes(REPLACEMENT.title) &&
      (await fixCard.getByRole("button", { name: "Hide preview" }).isVisible()) &&
      replacementVsBefore > CHANGED_HOLE_PIXELS &&
      replacementVsB > CHANGED_HOLE_PIXELS,
    {
      bannerText: await banner.innerText(),
      changedFromBefore: replacementVsBefore,
      changedFromB: replacementVsB,
    },
  );
  run.check("the page logged no errors", pageErrors.length === 0, { pageErrors });
});
