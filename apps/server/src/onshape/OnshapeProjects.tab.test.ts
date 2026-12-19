// @effect-diagnostics nodeBuiltinImport:off
/**
 * Ways "which project is this Onshape tab" (`OnshapeProjects.findForTab` and `openForTab`) could
 * fail, written before the code. The sidebar used to answer this itself, by document, workspace
 * and tab id only. The server's identity of a source (`onshapeProjectSourceIdentity`) is fuller,
 * and every test here goes through the real engine, projections and database, so the answer is
 * held to the rule that refuses a duplicate source.
 *
 * The lookup (`findForTab`)
 *  1. Two configurations of one tab answer with one project: whichever was made first, or
 *     whichever the list holds first. A reviewer got "Short" when they asked for "Long".
 *  2. A tab in its default configuration answers with the project of an explicit configuration,
 *     or the other way round. An empty `configuration` in the address is not read as the default.
 *  3. A version and a workspace of one document answer with one project. (Their ids differ at
 *     Onshape, so the ids here are the same on purpose: only the kind tells them apart.)
 *  4. An address in upper case finds nothing: the server saves ids in lower case.
 *  5. Another tab of the document, or a link with no tab, answers with this tab's project.
 *  6. The same ids on another Onshape host answer with this host's project.
 *  7. A project a desktop user made with an API key is not found for its tab, because the
 *     lookup compared the connection.
 *  8. A removed project is still the answer.
 *  9. Looking up makes something: a project, an event, a folder. The sidebar looks up every tab
 *     it follows to, so it would add a project for each tab the user clicks through.
 * 10. An address that is no Onshape document answers "no project", so the sidebar offers to
 *     review it, or it fails with a message the sidebar cannot show.
 *
 * The open (`openForTab`)
 * 11. It makes a second project for a tab that has one, or renames the first.
 * 12. Two sidebars, or two browsers, open one new tab at once. Both look up before either has
 *     made the project, so both make one: two projects, or an error shown to the second.
 * 13. The loser of that race answers with a project of its own that the server refused.
 * 14. It makes a project for an address that is no Onshape document, or for a tab on a host the
 *     browser session cannot read, or when no browser can read Onshape at all.
 * 15. It ignores the configuration, so the new project downloads the default one.
 * 16. It answers before the project can be used: its managed folder does not exist.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  CadOperationId,
  CommandId,
  OnshapeDocumentId,
  OnshapeElementId,
  type OnshapeProjectError,
  OnshapeWorkspaceId,
  type OrchestrationCommand,
  ProjectId,
} from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { OnshapeWorkspaceReactorLive } from "../orchestration/Layers/OnshapeWorkspaceReactor.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OnshapeWorkspaceReactor } from "../orchestration/Services/OnshapeWorkspaceReactor.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import * as ManagedWorkspaceAllocatorLayer from "../workspace/ManagedWorkspaceAllocator.ts";
import { OnshapeConnections } from "./OnshapeConnections.ts";
import * as OnshapeConnectionsLayer from "./OnshapeConnections.ts";
import { OnshapeProjects } from "./OnshapeProjects.ts";
import * as OnshapeProjectsLayer from "./OnshapeProjects.ts";
import * as OnshapeRequestSigner from "./OnshapeRequestSigner.ts";
import * as OnshapeTransport from "./OnshapeTransport.ts";

const D = "a1".repeat(12);
const W = "b2".repeat(12);
const E = "c3".repeat(12);
const OTHER_E = "d4".repeat(12);
const tab = `https://cad.onshape.com/documents/${D}/w/${W}/e/${E}`;
const short = `${tab}?configuration=Length%3DShort`;
const long = `${tab}?configuration=Length%3DLong`;

interface ServerOptions {
  /** Whether a browser has given the server a relay, so the built-in connection is there. */
  readonly relay?: boolean;
  /**
   * Holds every "add this Onshape project" command back until this many have arrived, then lets
   * them all through. It puts the racing opens in the one order that matters: each has looked
   * up, and found nothing, before any project exists.
   */
  readonly holdCreates?: number;
}

/**
 * The real server behind `OnshapeProjects`: the engine with its decider, the projections and a
 * SQLite database in `baseDir`. Stand-ins only where the server would leave the machine: the
 * transport to Onshape, the secret store, and whether a browser relay is held.
 */
function makeServerLayer(baseDir: string, options: ServerOptions) {
  const persistence = makeSqlitePersistenceLive(NodePath.join(baseDir, "state.sqlite"));
  const config = ServerConfig.layerTest(process.cwd(), baseDir);
  const secrets = new Map<string, Uint8Array>();
  const connections = OnshapeConnectionsLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        persistence,
        OnshapeRequestSigner.layer,
        Layer.succeed(
          OnshapeTransport.OnshapeBrowserSession,
          OnshapeTransport.OnshapeBrowserSession.of({
            execute: () =>
              Effect.fail(
                new OnshapeTransport.OnshapeTransportFailure({ reason: "no-browser-tab" }),
              ),
            available: Effect.succeed(options.relay ?? true),
            changes: Effect.succeed(0),
            register: () => Effect.void,
            remove: () => Effect.void,
            // These tests bind no operation to a browser, so the two are never run.
            relays: Effect.succeed([]),
            executeOn: ({ relayId }) =>
              Effect.fail(new OnshapeTransport.OnshapeRelayGone({ relayId })),
          }),
        ),
        Layer.succeed(
          OnshapeTransport.OnshapeTransport,
          OnshapeTransport.OnshapeTransport.of({
            // Onshape accepts the API key a test saves.
            execute: () => Effect.succeed({ status: 200, retryAfter: null }),
          }),
        ),
        Layer.succeed(
          ServerSecretStore,
          ServerSecretStore.of({
            get: (name) => Effect.sync(() => Option.fromNullishOr(secrets.get(name))),
            set: (name, value) => Effect.sync(() => secrets.set(name, Uint8Array.from(value))),
            create: (name, value) => Effect.sync(() => secrets.set(name, Uint8Array.from(value))),
            getOrCreateRandom: () => Effect.die("Unused test service method."),
            remove: (name) => Effect.sync(() => secrets.delete(name)),
          }),
        ),
      ),
    ),
  );
  const orchestration = Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(persistence),
    Layer.provideMerge(config),
    Layer.provideMerge(NodeServices.layer),
  );
  const allocator = ManagedWorkspaceAllocatorLayer.layer;
  const workspaceReactor = OnshapeWorkspaceReactorLive.pipe(
    Layer.provideMerge(allocator),
    Layer.provideMerge(orchestration),
  );
  // The engine as `OnshapeProjects` sees it: the real one, with its creates held back on request.
  const heldEngine = Layer.effect(
    OrchestrationEngineService,
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const expected = options.holdCreates ?? 0;
      const allArrived = yield* Deferred.make<void>();
      let arrived = 0;
      const hold = (command: OrchestrationCommand) =>
        expected === 0 || command.type !== "project.onshape.create"
          ? Effect.void
          : Effect.suspend(() => {
              arrived += 1;
              return arrived >= expected
                ? Deferred.succeed(allArrived, undefined)
                : Deferred.await(allArrived);
            });
      return OrchestrationEngineService.of({
        ...engine,
        dispatch: (command, dispatchOptions) =>
          hold(command).pipe(Effect.andThen(engine.dispatch(command, dispatchOptions))),
      });
    }),
  ).pipe(Layer.provide(orchestration));
  const projects = OnshapeProjectsLayer.layer.pipe(
    Layer.provide(heldEngine),
    Layer.provide(connections),
    Layer.provide(workspaceReactor),
    Layer.provide(orchestration),
  );
  return projects.pipe(
    Layer.provideMerge(connections),
    Layer.provideMerge(workspaceReactor),
    Layer.provideMerge(orchestration),
    Layer.provideMerge(config),
    Layer.provideMerge(NodeServices.layer),
  );
}

/** Runs `use` against a new server on a new temporary folder, removed afterwards. */
const withServer = <A, E>(
  options: ServerOptions,
  use: (
    baseDir: string,
  ) => Effect.Effect<
    A,
    E,
    | OnshapeProjects
    | OnshapeConnections
    | OnshapeWorkspaceReactor
    | OrchestrationEngineService
    | ProjectionSnapshotQuery
  >,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-onshape-tab-"))),
    (baseDir) =>
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(makeServerLayer(baseDir, options));
          return yield* Effect.gen(function* () {
            // As the running server does: the reactor makes each new project's folder.
            yield* (yield* OnshapeWorkspaceReactor).start();
            return yield* use(baseDir);
          }).pipe(Effect.provide(context));
        }),
      ),
    (baseDir) => Effect.sync(() => NodeFS.rmSync(baseDir, { recursive: true, force: true })),
  );

/** The id of the tab's project, or null. */
const find = (url: string) =>
  Effect.flatMap(OnshapeProjects, (projects) => projects.findForTab({ url })).pipe(
    Effect.map((found) => found.projectId),
  );

const open = (url: string, title: string) =>
  Effect.flatMap(OnshapeProjects, (projects) => projects.openForTab({ url, title })).pipe(
    Effect.map((opened) => opened.projectId),
  );

/** The server's active projects, as every client lists them. */
const listed = Effect.flatMap(ProjectionSnapshotQuery, (query) => query.getShellSnapshot()).pipe(
  Effect.map((snapshot) => snapshot.projects),
);

/** How far the server's event log has come: unchanged when nothing was written. */
const written = Effect.flatMap(OrchestrationEngineService, (engine) => engine.latestSequence);

const refusal = (error: OnshapeProjectError) => ({ tag: error._tag, message: error.message });

/** A project a desktop user adds by pasting a link, with a saved API key for `host`. */
const addWithApiKey = (input: { readonly host: string; readonly url: string }) =>
  Effect.gen(function* () {
    const connections = yield* OnshapeConnections;
    const projects = yield* OnshapeProjects;
    const saved = yield* connections.create({
      name: `Key for ${input.host}`,
      host: input.host,
      accessKeyId: "test-access-key",
      secretKey: "test-secret-key",
    });
    const projectId = ProjectId.make(`desktop-${input.host}`);
    yield* projects.create({
      projectId,
      title: "Made in the desktop app",
      connectionId: saved.connectionId,
      url: input.url,
    });
    return projectId;
  });

it.effect("1: two configurations of one tab resolve to their own projects, in both orders", () =>
  Effect.gen(function* () {
    for (const [first, second] of [
      [short, long],
      [long, short],
    ] as const) {
      yield* withServer({}, () =>
        Effect.gen(function* () {
          const firstId = yield* open(first, "Made first");
          const secondId = yield* open(second, "Made second");
          assert.notStrictEqual(firstId, secondId);
          assert.strictEqual(yield* find(first), firstId);
          assert.strictEqual(yield* find(second), secondId);
          // Asked the other way round, too: the answer does not depend on which was asked last.
          assert.strictEqual(yield* find(first), firstId);
          assert.strictEqual((yield* listed).length, 2);
        }),
      );
    }
  }),
);

it.effect("2: the default configuration and an explicit one are two projects", () =>
  withServer({}, () =>
    Effect.gen(function* () {
      const explicitId = yield* open(long, "Long");
      assert.isNull(yield* find(tab));
      const defaultId = yield* open(tab, "Default");
      assert.notStrictEqual(defaultId, explicitId);
      assert.strictEqual(yield* find(tab), defaultId);
      assert.strictEqual(yield* find(long), explicitId);
      // No configuration, an empty one, and other query parameters all name the default.
      assert.strictEqual(yield* find(`${tab}?configuration=`), defaultId);
      assert.strictEqual(yield* find(`${tab}?renderMode=0&uiState=abc`), defaultId);
      assert.strictEqual(yield* find(`${long}&renderMode=0#fragment`), explicitId);
    }),
  ),
);

it.effect("3: a version tab and a workspace tab of one document are two projects", () =>
  withServer({}, () =>
    Effect.gen(function* () {
      const version = tab.replace("/w/", "/v/");
      const workspaceId = yield* open(tab, "Workspace");
      assert.isNull(yield* find(version));
      assert.isNull(yield* find(tab.replace("/w/", "/m/")));
      const versionId = yield* open(version, "Version");
      assert.notStrictEqual(versionId, workspaceId);
      assert.strictEqual(yield* find(tab), workspaceId);
      assert.strictEqual(yield* find(version), versionId);
    }),
  ),
);

it.effect("4: an upper-case address finds its project", () =>
  withServer({}, () =>
    Effect.gen(function* () {
      const projectId = yield* open(long, "Long");
      const upper = `https://cad.onshape.com/documents/${D.toUpperCase()}/W/${W.toUpperCase()}/e/${E.toUpperCase()}?configuration=Length%3DLong`;
      assert.strictEqual(yield* find(upper), projectId);
      assert.strictEqual(yield* open(upper, "Asked again in upper case"), projectId);
      // The configuration is read as written: Onshape tells `Long` from `long`.
      assert.isNull(yield* find(`${tab}?configuration=length%3Dlong`));
    }),
  ),
);

it.effect("5: another tab of the document, or a link with no tab, is another source", () =>
  withServer({}, () =>
    Effect.gen(function* () {
      const projectId = yield* open(tab, "Tab");
      assert.isNull(yield* find(tab.replace(E, OTHER_E)));
      assert.isNull(yield* find(`https://cad.onshape.com/documents/${D}/w/${W}`));
      assert.strictEqual(yield* find(tab), projectId);
    }),
  ),
);

it.effect("6, 7: a desktop project is its tab's, on its own Onshape host only", () =>
  withServer({}, () =>
    Effect.gen(function* () {
      const enterprise = tab.replace("cad.onshape.com", "acme.onshape.com");
      const enterpriseId = yield* addWithApiKey({
        host: "https://acme.onshape.com",
        url: enterprise,
      });
      // The same ids on the public stack are another source.
      assert.isNull(yield* find(tab));
      assert.strictEqual(yield* find(enterprise), enterpriseId);

      const desktopId = yield* addWithApiKey({ host: "https://cad.onshape.com", url: long });
      const made = (yield* listed).find((project) => project.id === desktopId);
      assert.notStrictEqual(
        made?.onshapeSource?.connectionId,
        BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
      );
      // The sidebar's tab finds the project the desktop made, and opens it without a second one.
      assert.strictEqual(yield* find(long), desktopId);
      assert.strictEqual(yield* open(long, "Asked from the sidebar"), desktopId);
      // A regional name of the public stack is the same host.
      assert.strictEqual(
        yield* find(long.replace("cad.onshape.com", "cad-euw1.onshape.com")),
        desktopId,
      );
      assert.strictEqual((yield* listed).length, 2);
    }),
  ),
);

it.effect("8: a removed project is no longer its tab's, and the tab can be opened again", () =>
  withServer({}, () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const removedId = yield* open(tab, "Removed");
      // As the CAD storage controls remove a project: reserve the removal, then remove.
      const operationId = CadOperationId.make("00000000-0000-4000-8000-0000000000aa");
      yield* engine.dispatch({
        type: "project.cad.operation.reserve",
        commandId: CommandId.make("tab-test-reserve-removal"),
        projectId: removedId,
        operationId,
        kind: "cleanup",
        root: null,
      });
      yield* engine.dispatch({
        type: "project.onshape.remove",
        commandId: CommandId.make("tab-test-remove"),
        projectId: removedId,
        operationId,
        deleteCad: true,
        deleteWorkspace: true,
      });
      assert.deepStrictEqual(yield* listed, []);
      assert.isNull(yield* find(tab));
      const againId = yield* open(tab, "Opened again");
      assert.notStrictEqual(againId, removedId);
      assert.strictEqual(yield* find(tab), againId);
    }),
  ),
);

it.effect("9: a tab with no project resolves to nothing, and looking makes nothing", () =>
  withServer({}, (baseDir) =>
    Effect.gen(function* () {
      const before = yield* written;
      const files = () => NodeFS.readdirSync(baseDir, { recursive: true }).length;
      const filesBefore = files();
      for (const url of [tab, short, long, tab.replace("/w/", "/v/"), tab.toUpperCase()])
        assert.isNull(yield* find(url), url);
      assert.deepStrictEqual(yield* listed, []);
      assert.strictEqual(yield* written, before);
      assert.strictEqual(files(), filesBefore);
    }),
  ),
);

it.effect("10, 14: an address that is no Onshape document is refused, and makes nothing", () =>
  withServer({}, () =>
    Effect.gen(function* () {
      const before = yield* written;
      for (const url of [
        "https://example.com/",
        "https://cad.onshape.com/documents",
        `https://cad.onshape.com/documents/${D}`,
        `https://cad.onshape.com.attacker.example/documents/${D}/w/${W}/e/${E}`,
        `http://cad.onshape.com/documents/${D}/w/${W}/e/${E}`,
        `https://user@cad.onshape.com/documents/${D}/w/${W}/e/${E}`,
        `${tab}?configuration=a&configuration=b`,
        "not an address",
      ]) {
        const expected = {
          tag: "OnshapeTabNotDocumentError",
          message: "This page is not an Onshape document.",
        };
        assert.deepStrictEqual(refusal(yield* Effect.flip(find(url))), expected, url);
        assert.deepStrictEqual(refusal(yield* Effect.flip(open(url, "No"))), expected, url);
      }
      assert.deepStrictEqual(yield* listed, []);
      assert.strictEqual(yield* written, before);
    }),
  ),
);

it.effect("11: opening a tab again answers with the same project, and keeps its name", () =>
  withServer({}, () =>
    Effect.gen(function* () {
      const projectId = yield* open(long, "The first name");
      assert.strictEqual(yield* open(long, "Another name"), projectId);
      assert.strictEqual(yield* open(`${long}&renderMode=0`, "A third name"), projectId);
      const projects = yield* listed;
      assert.deepStrictEqual(
        projects.map((project) => project.title),
        ["The first name"],
      );
    }),
  ),
);

it.effect("12, 13: concurrent opens of one new tab make one project, with no error", () =>
  Effect.gen(function* () {
    // Held: all eight have looked up and found nothing before any project exists.
    // Not held: whatever order the server's own scheduling gives.
    for (const holdCreates of [8, 2, 0]) {
      yield* withServer({ holdCreates }, () =>
        Effect.gen(function* () {
          const opened = yield* Effect.all(
            Array.from({ length: Math.max(holdCreates, 8) }, (_, index) =>
              open(long, `Sidebar ${index}`),
            ),
            { concurrency: "unbounded" },
          );
          const projects = yield* listed;
          assert.strictEqual(projects.length, 1, `held ${holdCreates}`);
          const [project] = projects;
          assert.deepStrictEqual([...new Set(opened)], [project?.id], `held ${holdCreates}`);
          assert.strictEqual(yield* find(long), project?.id);
          // Another configuration opened at the same time is still its own project.
          assert.notStrictEqual(yield* open(short, "Short"), project?.id);
        }),
      );
    }
  }),
);

it.effect("14: a tab the browser session cannot read gets no project", () =>
  Effect.gen(function* () {
    yield* withServer({}, () =>
      Effect.gen(function* () {
        const enterprise = tab.replace("cad.onshape.com", "acme.onshape.com");
        assert.isNull(yield* find(enterprise));
        const refused = refusal(yield* Effect.flip(open(enterprise, "Enterprise")));
        assert.strictEqual(refused.tag, "OnshapeProjectHostMismatchError");
        assert.deepStrictEqual(yield* listed, []);
      }),
    );
    // No browser has given the server a relay: the built-in connection is not there.
    yield* withServer({ relay: false }, () =>
      Effect.gen(function* () {
        assert.isNull(yield* find(tab));
        const refused = refusal(yield* Effect.flip(open(tab, "No relay")));
        assert.strictEqual(refused.tag, "OnshapeConnectionNotFoundError");
        // The sidebar shows this text: it names the missing link, not a connection.
        assert.strictEqual(
          refused.message,
          "This browser is not linked to Cadsense desktop. Open Cadsense desktop, then try again.",
        );
        assert.deepStrictEqual(yield* listed, []);
      }),
    );
  }),
);

it.effect("15, 16: a new project keeps the tab's source whole, and is ready to use", () =>
  withServer({}, () =>
    Effect.gen(function* () {
      const projectId = yield* open(
        `${tab.replace("/w/", "/v/")}?configuration=Length%3D0.762%2Bmeter%3BHex%3DList_a&renderMode=0`,
        "Roller",
      );
      const [project] = yield* listed;
      assert.strictEqual(project?.id, projectId);
      assert.strictEqual(project?.title, "Roller");
      assert.deepStrictEqual(project?.onshapeSource, {
        connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
        host: "https://cad.onshape.com",
        documentId: OnshapeDocumentId.make(D),
        workspaceType: "v",
        workspaceId: OnshapeWorkspaceId.make(W),
        elementId: OnshapeElementId.make(E),
        configuration: "Length=0.762+meter;Hex=List_a",
        managedWorkspaceReady: true,
      });
      assert.isTrue(NodeFS.existsSync(project?.workspaceRoot ?? ""));
    }),
  ),
);
