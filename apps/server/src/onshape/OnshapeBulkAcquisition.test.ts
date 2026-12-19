/**
 * Bulk snapshot acquisition, through the real `OnshapeSnapshotAcquisition`, snapshot store and
 * sync state on disk. Only Onshape is faked: `OnshapeConnections` answers from a fixture and
 * records every call with the connection that made it.
 *
 * A project's syncs can change route from one to the next: a browser tab while one is open, an
 * API key when not (`OnshapeConnections.begin`). The two routes tessellate differently, so the
 * same part has other geometry keys and other bytes on each. Ways a sync after a route change
 * could fail, written before the code (the last two `describe`s).
 *
 * What the sync reads and makes:
 *
 * 1. A sync on the other route of a model that did not change makes a second snapshot of it. It
 *    reads the document again, on metered calls when the route is a key.
 * 2. Such a sync points the root at an older snapshot (the route's own, from before), so the
 *    root's time goes backwards after a sync.
 * 3. A key sync after an edit has no baseline of its own left, because a browser sync in between
 *    replaced the key's checkpoint. It exports the assembly where a key sync reads two things.
 * 4. An export the key submitted and did not finish is submitted again after a browser sync.
 * 5. The key's checkpoint moves on disk, so the first key sync after an upgrade finds none and
 *    exports a model that did not change.
 * 6. A route's last snapshot is gone from the store (it is no longer the root's current or
 *    rollback snapshot), and the sync fails or returns a snapshot that does not exist.
 * 7. A route takes the other route's snapshot of an earlier revision for the current one.
 *
 * What the diff and the comments say of two snapshots made on different routes (the real
 * `diffCadManifests` and `cadCommentOutdatedCheck`, on manifests the real acquisition made):
 *
 * 8. Every part of an unchanged model reads "geometry-changed", because the bytes of two
 *    tessellations never match. Every comment on the model reads outdated, and `cad_diff` tells
 *    the review agent the whole model changed.
 * 9. After an edit in one studio, every part reads changed, not only that studio's. A comment on
 *    an untouched part of another studio reads outdated.
 * 10. A part whose studio did change reads unchanged, and its comment stays current.
 * 11. A part linked at a document version reads changed, though a version never changes.
 * 12. Occurrence ids differ between the routes, so a comment's target no longer resolves.
 * 13. Snapshots with no shape keys (made before the field, local CAD, SolidWorks) compare
 *     otherwise than before: across tessellations they read changed, as they always did.
 * 14. Two snapshots of one tessellation compare otherwise than before, where bytes decide.
 * 15. One route knew the studios' revisions and the other did not (that read failed), and the
 *     parts read changed though the document did not move.
 *
 * What a browser sync after the first import fetches (the last `describe`). Measured December
 * 2026 on a real model, a sync after one suppressed instance made 28 calls in 10 seconds: the
 * definition, the elements list, the BOM, and the geometry of every Part Studio again.
 *
 * 16. The browser's last snapshot is pruned once the key syncs two edits in a row (retention keeps
 *     a root's current and rollback snapshots), so the browser's next sync of an edit has no
 *     baseline: it reads the BOM and fetches every studio again, parts linked at a version too.
 * 17. A route's first sync found every root-document part stored already (another project synced
 *     this revision), so it read no studio revisions, and its next sync of an edit fetches every
 *     studio again.
 * 18. An edit of the assembly alone (an instance suppressed) reads the BOM or fetches geometry.
 * 19. An edit in one Part Studio fetches the other studios, or parts linked at a version.
 * 20. An edit in one Part Studio is missed: its parts keep the old geometry, or they do not read
 *     "geometry-changed" in the diff. Or parts of studios that did not change read changed.
 * 21. A part whose configuration changes in the assembly, in a studio that did not change, keeps
 *     the geometry of its old configuration.
 * 22. Parts of one studio in one configuration take more than one call. Or parts of two
 *     configurations share a call, which cannot say two configurations.
 * 23. Geometry waits for the BOM, though the definition already names every part it fetches: on
 *     the real model the BOM took 6.4 of a first import's 19.7 seconds.
 * 24. The key's syncs make other calls than before (every `describe` above checks them).
 *
 * What a sync fetches when parts come back into the assembly (the last `describe`). Measured
 * December 2026 on a real model of 134 instances, a browser sync that unsuppressed a folder of
 * two parts from the workspace Part Studio made 5 calls in 1.3 to 4.0 seconds: the session, the
 * definition, the elements list, the whole assembly's BOM (353 KB, 0.8 to 3.2 seconds) for those
 * two parts' look, and their studio's geometry (778 KB), though the snapshot from before the
 * suppression held both.
 *
 * 25. A part comes back from a studio that did not change, and the sync reads the whole BOM for
 *     its look, though a stored snapshot has the part at that studio revision.
 * 26. It fetches the part's geometry again, though a stored snapshot of this route has it.
 * 27. A part edited in its studio while it was out comes back with its old geometry or look.
 * 28. A part that comes back looks otherwise than a BOM read says: its color or opacity differs.
 * 29. A part comes back with geometry from the other route's tessellation.
 * 30. A part that comes back unchanged reads "geometry-changed" against the snapshot from before
 *     it left, or parts of other studios are fetched again or read changed.
 * 31. The snapshot that held the part is gone from the store, and the sync fails, or publishes
 *     the part without geometry or look.
 * 32. The sync makes a call a browser tab refuses (`allowedOnshapeCall`).
 * 33. The key's syncs make a call they did not make before.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  allowedOnshapeCall,
  type CadSnapshotManifest,
  initialCadProjectState,
  type OrchestrationReadModel,
  OnshapeAnnualQuotaExceededError,
  OnshapeInsufficientPermissionsError,
  OnshapeInvalidCredentialsError,
  OnshapeNetworkError,
  OnshapeRateLimitError,
  ProjectId,
  OnshapeResponseError,
  type OnshapeConnectionError,
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
} from "@cadsense/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import { cadCommentOutdatedCheck } from "../cad/CadCommentOutdated.ts";
import { diffCadManifests } from "../cad/CadDiff.ts";
import { normalizeCadGeometry } from "../cad/CadGeometry.ts";
import { pruneCadSnapshots } from "../cad/CadSnapshotRetention.ts";
import { layerTest, ServerConfig } from "../config.ts";
import * as Store from "../cad/CadSnapshotStore.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type {
  OnshapeJsonMethod,
  OnshapeOperation,
  OnshapeOperationBinaryRead,
  OnshapeOperationRead,
} from "./OnshapeAccess.ts";
import { OnshapeConnections, type OnshapeConnectionsShape } from "./OnshapeConnections.ts";
import * as Acquisition from "./OnshapeSnapshotAcquisition.ts";
import * as SyncState from "./OnshapeSyncState.ts";
import {
  bulkFixture,
  bulkInput,
  encodeFixture,
  translationDone,
} from "./testFixtures/bulkExport.ts";
import { threeMfArchive, threeMfXml } from "./testFixtures/threeMf.ts";

const decodeMaterials = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      materials: Schema.Array(
        Schema.Struct({
          alphaMode: Schema.optionalKey(Schema.String),
          doubleSided: Schema.optionalKey(Schema.Boolean),
          pbrMetallicRoughness: Schema.Struct({ baseColorFactor: Schema.Array(Schema.Number) }),
        }),
      ),
    }),
  ),
);
const unused = () => Effect.die("Unexpected operation");
const NOW = "2026-12-19T00:00:00.000Z";
/** Part Studio of each part, by index. Studio 0 is the fixture's own. */
type StudioOf = (part: number) => number;
const oneStudio: StudioOf = () => 0;
const twoStudios: StudioOf = (i) => i % 2;
/** One studio per part, so direct fetches cost more than an export for five or more parts. */
const ownStudios: StudioOf = (i) => i;
const studioId = (studio: number) =>
  studio === 0 ? "888888888888888888888888" : studio.toString(16).padStart(2, "0").repeat(12);
const makeHarness = (count: number, studioOf: StudioOf) =>
  Effect.gen(function* () {
    const fixture = bulkFixture(count);
    const metadata = fixture.metadata;
    for (let i = 0; i < count; i++) {
      const elementId = studioId(studioOf(i));
      fixture.definition.parts[i]!.elementId = elementId;
      fixture.definition.rootAssembly.instances[i]!.elementId = elementId;
      metadata[i]!.elementId = elementId;
    }
    const assemblyMetadata = () => ({
      bomSource: {
        document: { id: bulkInput.source.documentId },
        element: { id: bulkInput.root.elementId, configuration: "default" },
        documentMicroversion: { id: fixture.definition.rootAssembly.documentMicroversion },
      },
      rows: fixture.definition.parts.map((part, i) => ({
        itemSource: {
          documentId: part.documentId,
          elementId: part.elementId,
          // A part of the root's workspace is at its microversion, as `includeItemMicroversions`
          // reports it; a linked one at its version.
          wvmType: part.documentVersion ? "v" : "m",
          wvmId: part.documentVersion ?? part.documentMicroversion,
          configuration: part.configuration,
          fullConfiguration: part.fullConfiguration,
          distinctConfigurations: [] as string[],
          partId: part.partId,
        },
        headerIdToValue: {
          "57f3fb8efa3416c06701d60d": metadata[i]!.name,
          "57f3fb8efa3416c06701d60c": metadata[i]!.appearance,
        } as Record<string, unknown>,
      })),
    });
    const bulkMetadata = {
      failure: undefined as OnshapeConnectionError | undefined,
      change: (_response: ReturnType<typeof assemblyMetadata>) => {},
    };
    /** Each read, and whether it went through an API key's access. */
    const requests: Array<
      OnshapeOperationRead & { method?: string; body?: unknown; onKey: boolean }
    > = [];
    const options = {
      failDownload: false,
      failPublish: false,
      changedDuringExport: false,
      activeTranslation: false,
      activeSubmission: false,
      omitBody: false,
      omitTwoBodies: false,
      batchFailure: undefined as OnshapeResponseError | undefined,
      batchMissingPart: false,
      failElements: false,
      /** Onshape answers the elements list with something the sync carries on without. */
      unreadableElements: false,
      /** The BOM answers only once geometry is downloading, or after a thousand turns. */
      slowBom: false,
      /** Studio geometry in the parts' authored gray, which their opacity applies to. */
      grayMaterial: false,
    };
    /** Geometry edits of a Part Studio, by element ID: each moves a vertex of its parts. */
    const geometryEdits = new Map<string, number>();
    /** When the BOM starts and ends, and when each geometry download starts. */
    const timeline: Array<"bom:start" | "bom:end" | "geometry"> = [];
    // The same triangle at the browser route's coarser tolerance: one vertex is elsewhere, so
    // the bytes differ from the key route's, as two tessellations of one shape do.
    const coarseBuffer = Buffer.from(
      new Float32Array([0, 0, 0, 1, 0, 0, 0.5, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1]).buffer,
    );
    const coarseBuffers = [
      {
        byteLength: coarseBuffer.length,
        uri: `data:application/octet-stream;base64,${coarseBuffer.toString("base64")}`,
      },
    ];
    /** The triangle with its third vertex at `x`: an edit moves it a tenth for each edit. */
    const editedBuffers = (x: number) => {
      const buffer = Buffer.from(
        new Float32Array([0, 0, 0, 1, 0, 0, x, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1]).buffer,
      );
      return [
        {
          byteLength: buffer.length,
          uri: `data:application/octet-stream;base64,${buffer.toString("base64")}`,
        },
      ];
    };
    // Root-document elements and their revisions, as the elements list reports them.
    const elements = [
      { id: bulkInput.root.elementId, elementType: "ASSEMBLY", microversionId: "a".repeat(24) },
      { id: "8".repeat(24), elementType: "PARTSTUDIO", microversionId: "b".repeat(24) },
      { id: "c".repeat(24), elementType: "FEATURESTUDIO", microversionId: "c".repeat(24) },
      { id: "d".repeat(24), elementType: "ASSEMBLY", microversionId: "d".repeat(24) },
      { id: "6a".repeat(12), elementType: "VARIABLESTUDIO", microversionId: "6a".repeat(12) },
      { id: "e".repeat(24), elementType: "BILLOFMATERIALS", microversionId: "e".repeat(24) },
    ];
    const statusRead = yield* Deferred.make<void>();
    const pollScheduled = yield* Deferred.make<Duration.Duration>();
    const clock = yield* Clock.Clock;
    const { stateDir } = yield* ServerConfig;
    // A change during export moves the workspace revision after submission.
    let exported = false;
    const store = yield* Store.make.pipe(
      Effect.provideService(Store.CadDiskSpace, {
        availableBytes: () => Effect.succeed(10 * 1024 ** 3),
      }),
    );
    const connections: OnshapeConnectionsShape = OnshapeConnections.of({
      list: unused,
      create: unused,
      rename: unused,
      setApiLimit: unused,
      apiUsage: unused,
      remove: unused,
      replaceCredentials: unused,
      // The sync's first read, on the access its source names: these tests fix the access by the
      // connection they pass, a key's or the built-in one. The decision itself is in
      // `OnshapeRoute.test.ts`.
      begin: (request) => {
        const operation = operationOn(
          request.order.some((choice) => choice.connectionId !== undefined),
        );
        return Effect.map(operation.readJson(request), (body) => ({ ...operation, body }));
      },
    });
    /** The handle of a sync on a key's access or the browser's. */
    const operationOn = (onKey: boolean): OnshapeOperation => ({
      body: undefined,
      fetchProfile: onKey ? "metered" : "unmetered",
      readJson: (request: OnshapeOperationRead & OnshapeJsonMethod) =>
        Effect.gen(function* () {
          requests.push({
            path: request.path,
            query: request.query,
            ...(request.method === "POST" ? { method: request.method, body: request.body } : {}),
            onKey,
          });
          if (request.path.endsWith("currentmicroversion"))
            return {
              microversion:
                exported && options.changedDuringExport
                  ? "999999999999999999999999"
                  : fixture.definition.rootAssembly.documentMicroversion,
            };
          if (request.method === "POST") {
            exported = true;
            return options.activeSubmission
              ? { ...translationDone, requestState: "ACTIVE" }
              : translationDone;
          }
          if (request.path.includes("/translations/")) {
            yield* Deferred.succeed(statusRead, undefined);
            return options.activeTranslation
              ? { ...translationDone, requestState: "ACTIVE" }
              : translationDone;
          }
          if (request.path.endsWith("/bom")) {
            timeline.push("bom:start");
            for (let turn = 0; options.slowBom && turn < 1000; turn++) {
              if (timeline.lastIndexOf("geometry") > timeline.lastIndexOf("bom:start")) break;
              yield* Effect.yieldNow;
            }
            timeline.push("bom:end");
            if (bulkMetadata.failure) return yield* bulkMetadata.failure;
            const response = assemblyMetadata();
            bulkMetadata.change(response);
            return response;
          }
          if (request.path.endsWith("/elements")) {
            if (options.failElements) return yield* new OnshapeRateLimitError({});
            if (options.unreadableElements)
              return yield* new OnshapeResponseError({ reason: "too-large" });
            return elements;
          }
          if (request.path.includes("/assemblies/")) return fixture.definition;
          if (request.path.includes("/parts/")) {
            const elementId = /\/e\/([^/]+)/.exec(request.path)?.[1];
            // Studio metadata describes one revision of the document.
            const revision = /\/m\/([^/]+)/.exec(request.path)?.[1];
            return metadata.filter(
              (part) =>
                (!elementId || part.elementId === elementId) &&
                (!revision || part.microversionId === revision),
            );
          }
          return yield* Effect.die("Unexpected API request");
        }),
      readBinary: <E, R>(request: OnshapeOperationBinaryRead<E, R>) =>
        Effect.gen(function* () {
          if (request.beforeRequest) yield* request.beforeRequest;
          requests.push({ path: request.path, query: request.query, onKey });
          if (options.failDownload) return yield* new OnshapeRateLimitError({});
          if (request.beforeChunk) yield* request.beforeChunk(fixture.bytes.length);
          if (request.path.endsWith("/gltf")) {
            timeline.push("geometry");
            const coarse = new URLSearchParams(request.query).get("chordTolerance") === "0.001";
            const edits = geometryEdits.get(/\/e\/([^/]+)/.exec(request.path)?.[1] ?? "") ?? 0;
            const batch = request.path.includes("/partstudios/");
            if (batch && options.batchFailure) return yield* options.batchFailure;
            const partId = batch
              ? fixture.definition.parts[0]!.partId
              : decodeURIComponent(request.path.split("/partid/")[1]!.split("/gltf")[0]!);
            const requested = new Set(new URLSearchParams(request.query).getAll("partId"));
            // A source export holds only the parts at the requested revision.
            const atRevision = (part: (typeof fixture.definition.parts)[number]) =>
              request.path.includes(`/m/${part.documentMicroversion}/`) ||
              (part.documentVersion !== undefined &&
                request.path.includes(`/v/${part.documentVersion}/`));
            const nodes = fixture.definition.parts.flatMap((part, i) =>
              atRevision(part) &&
              (batch && !options.batchMissingPart
                ? requested.has(part.partId)
                : part.partId === partId)
                ? [i]
                : [],
            );
            const bytes = yield* normalizeCadGeometry(
              new TextEncoder().encode(
                encodeFixture({
                  ...fixture.gltf,
                  ...(options.grayMaterial
                    ? {
                        materials: [
                          {
                            pbrMetallicRoughness: {
                              baseColorFactor: [64 / 255, 64 / 255, 64 / 255, 1],
                              metallicFactor: 0,
                              roughnessFactor: 0.7,
                            },
                          },
                        ],
                      }
                    : {}),
                  ...(edits > 0
                    ? { buffers: editedBuffers((coarse ? 0.5 : 0) + edits / 10) }
                    : coarse
                      ? { buffers: coarseBuffers }
                      : {}),
                  nodes: fixture.gltf.nodes.slice(0, count),
                  scenes: [{ nodes }],
                }),
              ),
            ).pipe(Effect.orDie);
            return { bytes, contentType: "model/gltf-binary" };
          }
          const xml = threeMfXml(count, options.omitBody || options.omitTwoBodies);
          const bytes = threeMfArchive(
            options.omitTwoBodies
              ? xml.replace('<item objectid="3" transform="1 0 0 0 1 0 0 0 1 0.01 0 0"/>', "")
              : xml,
          );
          return { bytes, contentType: "model/3mf" };
        }),
    });
    // Rebuild both services for every attempt to test actual on-disk recovery, not an in-memory memo.
    const makeAcquisition = Effect.gen(function* () {
      const syncState = yield* SyncState.make.pipe(
        Effect.provideService(Store.CadSnapshotStore, store),
      );
      return yield* Acquisition.make.pipe(
        Effect.provideService(OnshapeConnections, connections),
        Effect.provideService(SyncState.OnshapeSyncState, syncState),
        Effect.provideService(Store.CadSnapshotStore, {
          ...store,
          publish: (manifest) =>
            options.failPublish
              ? Effect.fail(new Store.CadSnapshotStoreError({ reason: "unavailable" }))
              : store.publish(manifest),
        }),
      );
    });
    // Each project's root, with the current and rollback snapshots a sync leaves it, as
    // `cadLifecycle` moves them: a sync that keeps the current snapshot keeps the rollback too.
    const lineage = new Map<
      string,
      { current: CadSnapshotManifest | null; rollback: CadSnapshotManifest | null }
    >();
    const pointer = (manifest: CadSnapshotManifest | null) =>
      manifest && {
        snapshotId: manifest.snapshotId,
        microversionId: manifest.root.microversionId,
        createdAt: manifest.createdAt,
        manifestBytes: 1,
        assetBytes: 0,
      };
    const readModel = (): OrchestrationReadModel => ({
      snapshotSequence: 0,
      updatedAt: NOW,
      threads: [],
      projects: [...lineage].map(([projectId, root]) => ({
        id: ProjectId.make(projectId),
        title: "CAD",
        workspaceRoot: "/cad",
        defaultModelSelection: null,
        createdAt: NOW,
        updatedAt: NOW,
        deletedAt: null,
        cad: {
          ...initialCadProjectState(),
          roots: [
            {
              rootId: (root.current ?? root.rollback)!.rootId,
              elementId: bulkInput.root.elementId,
              configuration: "default",
              kind: "assembly" as const,
              current: pointer(root.current),
              rollback: pointer(root.rollback),
              lastOutcome: null,
            },
          ],
        },
      })),
    });
    const query = ProjectionSnapshotQuery.of({
      getCadReviewLearnings: () => Effect.succeed([]),
      getCommandReadModel: () => Effect.succeed(readModel()),
      getProjectShellById: unused,
      getActiveProjectIdByOnshapeSource: unused,
      getSnapshot: unused,
      getShellSnapshot: unused,
      listPendingOnshapeProjects: unused,
      getArchivedShellSnapshot: unused,
      searchThreads: unused,
      getSnapshotSequence: unused,
      getCounts: unused,
      getActiveProjectByWorkspaceRoot: unused,
      getFirstActiveThreadIdByProjectId: unused,
      getThreadShellById: unused,
      getThreadMessage: unused,
      getThreadDetailById: unused,
      getThreadDetailSnapshot: unused,
    });
    /** Retention after a sync of `projectId`, as `CadUserOperations` runs it. */
    const retain = (projectId: ProjectId) =>
      makeAcquisition.pipe(
        Effect.flatMap((acquisition) => acquisition.baselines()),
        Effect.flatMap((baselines) => pruneCadSnapshots(projectId, baselines)),
        Effect.provideService(Store.CadSnapshotStore, store),
        Effect.provideService(ProjectionSnapshotQuery, query),
      );
    const acquire = (input: Acquisition.OnshapeSnapshotAcquisitionInput = bulkInput) =>
      Effect.gen(function* () {
        const acquisition = yield* makeAcquisition;
        return yield* acquisition.acquire(input).pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Deferred.succeed(pollScheduled, duration).pipe(Effect.andThen(clock.sleep(duration))),
          }),
        );
      });
    /** A sync as the app runs one: acquire, point the root at the result, then retention. */
    const sync = (input: Acquisition.OnshapeSnapshotAcquisitionInput = bulkInput) =>
      Effect.gen(function* () {
        const manifest = yield* acquire(input);
        const root = lineage.get(input.projectId) ?? { current: null, rollback: null };
        lineage.set(
          input.projectId,
          root.current?.snapshotId === manifest.snapshotId
            ? root
            : { current: manifest, rollback: root.current },
        );
        yield* retain(input.projectId);
        return manifest;
      });
    return {
      acquire,
      sync,
      geometryEdits,
      timeline,
      metadata,
      definition: fixture.definition,
      elements,
      bulkMetadata,
      readAsset: store.readAsset,
      removeSnapshot: (snapshotId: string) => store.remove([snapshotId], []),
      /** The names of the sync checkpoints on disk. */
      checkpoints: () =>
        NodeFS.readdirSync(NodePath.join(stateDir, "onshape-sync")).filter((name) =>
          name.endsWith(".json"),
        ),
      requests,
      options,
      statusRead,
      pollScheduled,
    };
  });
const harness = <A, E, R>(
  use: (h: Effect.Success<ReturnType<typeof makeHarness>>) => Effect.Effect<A, E, R>,
  count = 400,
  studioOf = oneStudio,
) =>
  makeHarness(count, studioOf).pipe(
    Effect.flatMap(use),
    Effect.provide(
      layerTest(process.cwd(), { prefix: "onshape-bulk-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  );

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;
/** Moves every part into the root document, as parts authored in the assembly's own document. */
const authorInRootDocument = (h: Harness) => {
  for (const part of [...h.definition.parts, ...h.definition.rootAssembly.instances]) {
    part.documentId = bulkInput.source.documentId;
    part.documentMicroversion = h.definition.rootAssembly.documentMicroversion;
    Reflect.deleteProperty(part, "documentVersion");
  }
  for (const row of h.metadata) row.microversionId = h.definition.rootAssembly.documentMicroversion;
};
/** A new document revision: every root-document reference moves to it. */
const advanceRevision = (h: Harness, microversion: string) => {
  h.definition.rootAssembly.documentMicroversion = microversion;
  for (const part of [...h.definition.parts, ...h.definition.rootAssembly.instances])
    if (part.documentId === bulkInput.source.documentId && !part.documentVersion)
      part.documentMicroversion = microversion;
  for (const row of h.metadata) row.microversionId = microversion;
};
const editElement = (h: Harness, elementType: string) => {
  const element = h.elements.find(
    (e) => e.elementType === elementType && e.id !== bulkInput.root.elementId,
  )!;
  element.microversionId = "f".repeat(24);
};
const editRootAssembly = (h: Harness) => {
  h.elements[0]!.microversionId = "9".repeat(24);
  h.elements.find((e) => e.elementType === "BILLOFMATERIALS")!.microversionId = "9".repeat(24);
};

/** An export or a source-geometry download. */
const downloadsGeometry = (request: { readonly path: string; readonly method?: string }) =>
  request.method === "POST" ||
  request.path.endsWith("/gltf") ||
  request.path.includes("/externaldata/");

describe("bulk snapshot acquisition", () => {
  it.effect("fetches a few missing studios directly instead of exporting", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          const manifest = yield* h.acquire();
          assert.lengthOf(manifest.assets, 3);
          assert.deepEqual(
            h.requests.map((r) => r.path.split("/").slice(3, 4)[0]),
            ["assemblies", "parts", "partstudios"],
          );
          assert.deepEqual(new URLSearchParams(h.requests[2]!.query).getAll("partId"), [
            "part-0",
            "part-1",
            "part-2",
          ]);
        }),
      3,
    ),
  );
  it.effect("exports when direct fetches would cost more than the export", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          const manifest = yield* h.acquire();
          assert.equal(
            manifest.root.tessellationProfile,
            "onshape-3mf-coarse-meters-z-up-opacity-composite-source-v5",
          );
          assert.lengthOf(
            h.requests.filter((r) => r.method === "POST"),
            1,
          );
          assert.isFalse(h.requests.some((r) => r.path.endsWith("/gltf")));
        }),
      5,
      ownStudios,
    ),
  );
  it.effect(
    "reads every studio directly and skips the export for the browser session connection",
    () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            const manifest = yield* h.acquire({
              ...bulkInput,
              source: { ...bulkInput.source, connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID },
            });
            const direct = h.requests.filter((r) => r.path.endsWith("/gltf"));

            assert.isFalse(h.requests.some((r) => r.method === "POST"));
            assert.lengthOf(direct, 5);
            for (const request of direct) {
              assert.isFalse(request.onKey);
              assert.equal(new URLSearchParams(request.query).get("angleTolerance"), "0.2");
              assert.equal(new URLSearchParams(request.query).get("chordTolerance"), "0.001");
            }
            // Assets of the two modes never mix: the profile is part of every geometry key.
            assert.equal(
              manifest.root.tessellationProfile,
              "onshape-source-angle-0.2-chord-1mm-meters-z-up-opacity-v1",
            );
            assert.lengthOf(manifest.assets, 5);
          }),
        5,
        ownStudios,
      ),
  );
  it.effect("splits a large studio into 64-part batches instead of per-part requests", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          const manifest = yield* h.acquire();
          assert.lengthOf(manifest.assets, 130);
          const batches = h.requests.filter((r) => r.path.endsWith("/gltf"));
          assert.deepEqual(
            batches.map((r) => new URLSearchParams(r.query).getAll("partId").length),
            [64, 64, 2],
          );
          assert.isFalse(h.requests.some((r) => r.path.includes("/partid/")));
        }),
      130,
    ),
  );
  it.effect(
    "uses one assembly metadata read across studios and keeps opacity and review identities",
    () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            h.metadata[0]!.appearance.opacity = 127;
            const manifest = yield* h.acquire();
            assert.lengthOf(
              h.requests.filter((r) => r.path.endsWith("/bom")),
              1,
            );
            assert.lengthOf(
              h.requests.filter((r) => r.path.includes("/parts/")),
              0,
            );
            assert.equal(manifest.parts[0]!.metadata?.appearance?.opacity, 127);
            assert.equal(manifest.parts[0]!.metadata?.partIdentity, null);
            assert.equal(manifest.parts[0]!.metadata?.isHidden, null);
            assert.equal(manifest.nodes[1]!.sourcePartKey, manifest.parts[0]!.geometryKey);
            assert.lengthOf(manifest.assets, 4);
          }),
        4,
        twoStudios,
      ),
  );

  it.effect("matches abbreviated configurations only when the source match is unique", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          for (const part of [...h.definition.parts, ...h.definition.rootAssembly.instances]) {
            part.configuration = "Width=1;Finish=Default";
            part.fullConfiguration = part.configuration;
          }
          h.bulkMetadata.change = (response) => {
            for (const child of response.rows) {
              child.itemSource.configuration = "Width=1";
              Reflect.deleteProperty(child.itemSource, "fullConfiguration");
            }
          };
          const manifest = yield* h.acquire();
          assert.lengthOf(
            h.requests.filter((r) => r.path.endsWith("/bom")),
            1,
          );
          assert.lengthOf(
            h.requests.filter((r) => r.path.includes("/parts/")),
            0,
          );
          assert.equal(manifest.parts[0]!.source.fullConfiguration, "Width=1;Finish=Default");
        }),
      4,
      twoStudios,
    ),
  );

  it.effect("rejects ambiguous abbreviated configurations", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          // Two configurations of the same source part must not borrow each other's appearance.
          for (const i of [0, 2]) {
            for (const part of [h.definition.parts[i]!, h.definition.rootAssembly.instances[i]!]) {
              part.partId = "part-0";
              part.configuration = `Width=1;Finish=${i}`;
              part.fullConfiguration = part.configuration;
            }
          }
          h.bulkMetadata.change = (response) => {
            for (const i of [0, 2]) {
              response.rows[i]!.itemSource.configuration = "Width=1";
              Reflect.deleteProperty(response.rows[i]!.itemSource, "fullConfiguration");
            }
          };
          const manifest = yield* h.acquire();
          assert.lengthOf(
            h.requests.filter((r) => r.path.endsWith("/bom")),
            1,
          );
          assert.lengthOf(
            h.requests.filter((r) => r.path.includes("/parts/") && !r.path.endsWith("/gltf")),
            2,
          );
          assert.equal(manifest.parts[0]!.metadata?.isHidden, false);
        }),
      4,
      twoStudios,
    ),
  );

  it.effect("ignores bulk metadata for a different root revision", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.bulkMetadata.change = (response) => {
            response.bomSource.documentMicroversion.id = "000000000000000000000000";
          };
          yield* h.acquire();
          assert.lengthOf(
            h.requests.filter((r) => r.path.endsWith("/bom")),
            1,
          );
          assert.lengthOf(
            h.requests.filter((r) => r.path.includes("/parts/")),
            1,
          );
        }),
      4,
      twoStudios,
    ),
  );

  it.effect(
    "uses the BOM's explicit distinct configurations when it collapses equivalent parts",
    () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            for (const part of [...h.definition.parts, ...h.definition.rootAssembly.instances]) {
              part.configuration = "Width=1;Visible=false";
              part.fullConfiguration = part.configuration;
            }
            h.bulkMetadata.change = (response) => {
              for (const row of response.rows) {
                row.itemSource.distinctConfigurations = [row.itemSource.fullConfiguration!];
                row.itemSource.fullConfiguration = "Width=1;Visible=true";
                row.itemSource.configuration = "Width=1";
              }
            };
            const manifest = yield* h.acquire();
            assert.lengthOf(
              h.requests.filter((r) => r.path.includes("/parts/")),
              0,
            );
            assert.equal(manifest.parts[0]!.source.fullConfiguration, "Width=1;Visible=false");
          }),
        4,
        twoStudios,
      ),
  );

  for (const fault of [
    "missing",
    "wrong-version",
    "wrong-configuration",
    "conflicting",
    "invalid-appearance",
    "missing-appearance",
  ] as const) {
    it.effect(`falls back only for the affected studio when assembly metadata is ${fault}`, () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            h.bulkMetadata.change = (response) => {
              const child = response.rows[0]!;
              if (fault === "missing") response.rows.shift();
              if (fault === "wrong-version") child.itemSource.wvmId = "000000000000000000000000";
              if (fault === "wrong-configuration") child.itemSource.fullConfiguration = "Width=2";
              if (fault === "invalid-appearance")
                child.headerIdToValue["57f3fb8efa3416c06701d60c"] = "invalid";
              if (fault === "missing-appearance")
                Reflect.deleteProperty(child.headerIdToValue, "57f3fb8efa3416c06701d60c");
              if (fault === "conflicting")
                response.rows.push({
                  ...child,
                  headerIdToValue: {
                    ...child.headerIdToValue,
                    "57f3fb8efa3416c06701d60d": "Wrong part",
                  },
                });
            };
            const manifest = yield* h.acquire();
            assert.lengthOf(
              h.requests.filter((r) => r.path.endsWith("/bom")),
              1,
            );
            assert.lengthOf(
              h.requests.filter((r) => r.path.includes("/parts/")),
              1,
            );
            assert.equal(manifest.parts[0]!.metadata?.name, "Part 0");
            assert.lengthOf(manifest.assets, 4);
          }),
        4,
        twoStudios,
      ),
    );
  }

  for (const failure of [
    new OnshapeResponseError({ reason: "too-large" }),
    new OnshapeResponseError({ reason: "timeout" }),
    new OnshapeNetworkError(),
  ]) {
    it.effect(
      `falls back after an unavailable bulk metadata response: ${failure._tag} ${"reason" in failure ? failure.reason : ""}`,
      () =>
        harness(
          (h) =>
            Effect.gen(function* () {
              h.bulkMetadata.failure = failure;
              const manifest = yield* h.acquire();
              assert.lengthOf(
                h.requests.filter((r) => r.path.endsWith("/bom")),
                1,
              );
              assert.lengthOf(
                h.requests.filter((r) => r.path.includes("/parts/")),
                1,
              );
              assert.lengthOf(manifest.assets, 4);
            }),
          4,
          twoStudios,
        ),
    );
  }

  for (const failure of [
    new OnshapeInvalidCredentialsError(),
    new OnshapeInsufficientPermissionsError(),
    new OnshapeAnnualQuotaExceededError(),
    new OnshapeRateLimitError({}),
  ]) {
    it.effect(`does not spend fallback requests after ${failure._tag}`, () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            h.bulkMetadata.failure = failure;
            const result = yield* h.acquire().pipe(Effect.result);
            assert.equal(result._tag, "Failure");
            assert.lengthOf(
              h.requests.filter((r) => r.path.endsWith("/bom")),
              1,
            );
            assert.lengthOf(
              h.requests.filter((r) => r.path.includes("/parts/") || r.method === "POST"),
              0,
            );
          }),
        4,
        twoStudios,
      ),
    );
  }

  it.effect("publishes translucent base faces while retaining opaque face overrides", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.metadata[0]!.appearance.opacity = 127;
          const manifest = yield* h.acquire();
          const bytes = yield* h.readAsset(manifest.snapshotId, manifest.assets[0]!.sha256);
          const jsonLength = new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true);
          const { materials } = decodeMaterials(
            new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)),
          );
          assert.closeTo(
            materials[0]!.pbrMetallicRoughness.baseColorFactor[3]!,
            0.4980392156862745,
            1e-12,
          );
          assert.equal(materials[0]!.alphaMode, "BLEND");
          assert.equal(materials[1]!.pbrMetallicRoughness.baseColorFactor[3], 1);
        }),
      5,
      ownStudios,
    ),
  );
  it.effect("preserves authored part opacity in bulk snapshot metadata", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.metadata[0]!.appearance.opacity = 127;
          const manifest = yield* h.acquire();
          assert.equal(manifest.parts[0]!.metadata?.appearance?.opacity, 127);
          const metadataRequests = h.requests.filter((request) => request.path.includes("/parts/"));
          assert.lengthOf(metadataRequests, 1);
          assert.include(metadataRequests[0]!.path, "/v/777777777777777777777777/");
          assert.equal(
            new URLSearchParams(metadataRequests[0]!.query).get("linkDocumentId"),
            bulkInput.source.documentId,
          );
        }),
      2,
    ),
  );
  it.effect("reads part mass from the same assembly metadata request", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          const masses = ["0.903691 lb", "2 kg", "250 g", "8 oz", "heavy", "-1 kg", 3, undefined];
          h.bulkMetadata.change = (response) =>
            response.rows.forEach((row, i) => {
              if (masses[i] !== undefined)
                row.headerIdToValue["57f3fb8efa3416c06701d626"] = masses[i];
            });
          const manifest = yield* h.acquire();
          const bom = h.requests.filter((r) => r.path.endsWith("/bom"));
          assert.lengthOf(bom, 1);
          assert.include(
            new URLSearchParams(bom[0]!.query).getAll("bomColumnIds"),
            "57f3fb8efa3416c06701d626",
          );
          assert.lengthOf(
            h.requests.filter((r) => r.path.includes("/parts/")),
            0,
          );
          const metadata = h.definition.parts.map(
            (definition) =>
              manifest.parts.find((part) => part.source.partId === definition.partId)!.metadata!,
          );
          assert.closeTo(metadata[0]!.massKg!, 0.903691 * 0.45359237, 1e-9);
          assert.equal(metadata[1]!.massKg, 2);
          assert.closeTo(metadata[2]!.massKg!, 0.25, 1e-9);
          assert.closeTo(metadata[3]!.massKg!, 8 * 0.028349523125, 1e-9);
          // Unusable or blank mass leaves the rest of the row's metadata intact.
          for (const [i, part] of metadata.entries())
            if (i >= 4) {
              assert.notProperty(part, "massKg");
              assert.equal(part.name, h.metadata[i]!.name);
            }
        }),
      8,
      twoStudios,
    ),
  );
  it.effect("downloads only an omitted source body and resumes without resubmission", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.options.omitBody = true;
          const result = yield* h.acquire();
          assert.lengthOf(result.assets, 5);
          const exports = h.requests.filter((request) => request.method === "POST");
          assert.lengthOf(exports, 1);
          const before = h.requests.length;
          assert.equal((yield* h.acquire()).snapshotId, result.snapshotId);
          assert.equal(h.requests.length - before, 1);
          const fallback = h.requests.filter((request) => request.path.includes("/partid/"));
          assert.lengthOf(fallback, 1);
          assert.include(fallback[0]!.path, "/v/777777777777777777777777/");
          assert.equal(
            new URLSearchParams(fallback[0]!.query).get("linkDocumentId"),
            bulkInput.source.documentId,
          );
          const bytes = yield* h.readAsset(result.snapshotId, result.assets[0]!.sha256);
          const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true);
          const { materials } = decodeMaterials(
            new TextDecoder().decode(bytes.subarray(20, 20 + length)),
          );
          assert.isTrue(materials.every((material) => material.doubleSided === true));
        }),
      5,
      ownStudios,
    ),
  );
  /** Parts 0 and 1 share a studio and four others stand alone: five direct fetches. */
  const pairedStudios: StudioOf = (i) => Math.max(0, i - 1);
  it.effect("batches only unresolved source bodies without a second assembly export", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.options.omitTwoBodies = true;
          const result = yield* h.acquire();
          assert.lengthOf(result.assets, 6);
          assert.lengthOf(
            h.requests.filter((r) => r.method === "POST"),
            1,
          );
          assert.lengthOf(
            h.requests.filter((r) => r.path.includes("/partid/")),
            0,
          );
          const batches = h.requests.filter((r) => r.path.includes("/partstudios/"));
          assert.lengthOf(batches, 1);
          assert.deepEqual(new URLSearchParams(batches[0]!.query).getAll("partId"), [
            "part-0",
            "part-1",
          ]);
          assert.lengthOf(h.requests, 6);
        }),
      6,
      pairedStudios,
    ),
  );
  it.effect("fetches composite parts from source geometry instead of the archive", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          // 3MF exports paint composite faces that inherit a constituent body color with a
          // fixed near-white, so composites must come from the source part geometry.
          h.definition.parts[1]!.bodyType = "composite";
          h.metadata[1]!.bodyType = "composite";
          const result = yield* h.acquire();
          assert.lengthOf(result.assets, 5);
          const fallback = h.requests.filter((r) => r.path.includes("/partid/"));
          assert.lengthOf(fallback, 1);
          assert.include(fallback[0]!.path, "/partid/part-1/gltf");
          assert.lengthOf(
            h.requests.filter((r) => r.path.includes("/partstudios/")),
            0,
          );
        }),
      5,
      ownStudios,
    ),
  );
  for (const fault of ["too-large", "timeout", "missing-part"] as const) {
    it.effect(`falls back only for unresolved geometry after a ${fault} studio batch`, () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            h.options.omitTwoBodies = true;
            if (fault === "missing-part") h.options.batchMissingPart = true;
            else h.options.batchFailure = new OnshapeResponseError({ reason: fault });
            const result = yield* h.acquire();
            assert.lengthOf(result.assets, 6);
            assert.lengthOf(
              h.requests.filter((r) => r.method === "POST"),
              1,
            );
            assert.lengthOf(
              h.requests.filter((r) => r.path.includes("/partstudios/")),
              1,
            );
            assert.lengthOf(
              h.requests.filter((r) => r.path.includes("/partid/")),
              fault === "missing-part" ? 1 : 2,
            );
          }),
        6,
        pairedStudios,
      ),
    );
  }
  it.effect(
    "downloads 400 distinct parts with one metadata request per studio and unchanged sync uses one revision check",
    () =>
      harness((h) =>
        Effect.gen(function* () {
          const first = yield* h.acquire();
          assert.lengthOf(first.parts, 400);
          assert.lengthOf(first.assets, 400);
          assert.lengthOf(h.requests, 5);
          assert.lengthOf(
            h.requests.filter((request) => request.path.includes("/partid/")),
            0,
          );
          const post = h.requests.find((request) => request.method === "POST");
          assert.isDefined(post);
          assert.include(post?.path, "/translations");
          assert.deepInclude("body" in post! ? post.body : {}, {
            formatName: "3MF",
            resolution: "coarse",
          });
          const second = yield* h.acquire();
          assert.equal(second.snapshotId, first.snapshotId);
          assert.lengthOf(h.requests, 6);
          // The workspace definition reports its microversion, so it is the only revision check.
          assert.include(h.requests[5]!.path, `/assemblies/d/${bulkInput.source.documentId}/w/`);
        }),
      ),
  );
  it.effect("resumes a failed download without another export", () =>
    harness((h) =>
      Effect.gen(function* () {
        h.options.failDownload = true;
        const error = yield* h.acquire().pipe(Effect.flip);
        assert.equal(error._tag, "OnshapeRateLimitError");
        const previousRequests = h.requests.length;
        h.options.failDownload = false;
        const manifest = yield* h.acquire();
        assert.lengthOf(manifest.parts, 400);
        assert.equal(h.requests.length - previousRequests, 4);
        assert.lengthOf(
          h.requests.filter((request) => request.method === "POST"),
          1,
        );
      }),
    ),
  );
  it.effect("reuses the downloaded bundle after publication fails", () =>
    harness((h) =>
      Effect.gen(function* () {
        h.options.failPublish = true;
        yield* h.acquire().pipe(Effect.flip);
        const previousRequests = h.requests.length;
        h.options.failPublish = false;
        yield* h.acquire();
        assert.equal(h.requests.length - previousRequests, 1);
      }),
    ),
  );
  it.effect("rejects workspace changes before downloading geometry", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.options.changedDuringExport = true;
          const error = yield* h.acquire().pipe(Effect.flip);
          assert.equal(error._tag, "OnshapeExportError");
          assert.equal("reason" in error ? error.reason : null, "revision-changed");
          assert.lengthOf(h.requests, 4);
        }),
      5,
      ownStudios,
    ),
  );
  it.effect("reuses linked geometry and metadata after a revision change", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          yield* h.acquire();
          const before = h.requests.length;
          h.definition.rootAssembly.documentMicroversion = "aaaaaaaaaaaaaaaaaaaaaaaa";
          const changed = yield* h.acquire();
          assert.equal(changed.root.microversionId, "aaaaaaaaaaaaaaaaaaaaaaaa");
          assert.lengthOf(changed.assets, 3);
          // Linked versions never change, so only the definition is read.
          const requests = h.requests.slice(before);
          assert.lengthOf(requests, 1);
          assert.isFalse(
            requests.some(
              (r) =>
                r.method === "POST" || r.path.endsWith("/gltf") || r.path.endsWith("/elements"),
            ),
          );
        }),
      3,
    ),
  );
  it.effect("reuses root-document geometry without exporting after an assembly-only edit", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          const first = yield* h.acquire();
          assert.lengthOf(
            h.requests.filter((r) => r.path.endsWith("/elements")),
            1,
          );
          const before = h.requests.length;
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          editRootAssembly(h);
          const changed = yield* h.acquire();
          const requests = h.requests.slice(before);
          assert.deepEqual(
            requests.map((r) => r.path.split("/").slice(3, 4)[0]),
            ["assemblies", "documents"],
          );
          assert.include(requests[1]!.path, "/m/aaaaaaaaaaaaaaaaaaaaaaaa/elements");
          assert.equal(changed.root.microversionId, "aaaaaaaaaaaaaaaaaaaaaaaa");
          assert.notDeepEqual(
            changed.parts.map((part) => part.geometryKey),
            first.parts.map((part) => part.geometryKey),
          );
          assert.deepEqual(
            changed.assets.map((asset) => asset.sha256),
            first.assets.map((asset) => asset.sha256),
          );
          // The next edit compares against the reused snapshot.
          advanceRevision(h, "cccccccccccccccccccccccc");
          const after = h.requests.length;
          yield* h.acquire();
          assert.isFalse(h.requests.slice(after).some(downloadsGeometry));
        }),
      3,
    ),
  );
  // Onshape bumps a studio's revision when its features, part properties, Feature Studio code,
  // or derived sources change, and never for assembly edits. Unmeasured kinds count for all.
  for (const [elementType, refetches] of [
    ["PARTSTUDIO", true],
    ["VARIABLESTUDIO", true],
    ["FEATURESTUDIO", false],
    ["ASSEMBLY", false],
  ] as const)
    it.effect(
      `${refetches ? "refetches" : "reuses"} root-document geometry after a ${elementType} edit`,
      () =>
        harness(
          (h) =>
            Effect.gen(function* () {
              authorInRootDocument(h);
              yield* h.acquire();
              const before = h.requests.length;
              advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
              editElement(h, elementType);
              const changed = yield* h.acquire();
              assert.lengthOf(changed.assets, 3);
              assert.equal(h.requests.slice(before).some(downloadsGeometry), refetches);
            }),
          3,
        ),
    );
  it.effect("refetches a part and its metadata after an appearance edit in its studio", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          yield* h.acquire();
          const before = h.requests.length;
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          h.metadata[1]!.appearance.opacity = 127;
          editElement(h, "PARTSTUDIO");
          const changed = yield* h.acquire();
          assert.equal(changed.parts[1]!.metadata?.appearance?.opacity, 127);
          assert.isTrue(h.requests.slice(before).some(downloadsGeometry));
        }),
      3,
    ),
  );
  it.effect("keeps the reuse baseline when the workspace moves during an export", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          for (let studio = 1; studio < 5; studio++)
            h.elements.push({
              id: studioId(studio),
              elementType: "PARTSTUDIO",
              microversionId: studioId(studio),
            });
          const studios = h.elements.filter((e) => e.elementType === "PARTSTUDIO");
          const original = studios.map((e) => e.microversionId);
          yield* h.acquire();
          // Every studio changes, so the sync exports, and the workspace moves meanwhile.
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          for (const studio of studios) studio.microversionId = "f".repeat(24);
          h.options.changedDuringExport = true;
          const error = yield* h.acquire().pipe(Effect.flip);
          assert.equal("reason" in error ? error.reason : null, "revision-changed");
          h.options.changedDuringExport = false;
          // Back at the published studio revisions, the first snapshot still applies.
          advanceRevision(h, "cccccccccccccccccccccccc");
          studios.forEach((studio, i) => (studio.microversionId = original[i]!));
          const before = h.requests.length;
          yield* h.acquire();
          assert.isFalse(h.requests.slice(before).some(downloadsGeometry));
        }),
      5,
      ownStudios,
    ),
  );
  it.effect("keeps a root's baseline when another project stored every part first", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          const other = { ...bulkInput, projectId: ProjectId.make("bulk-test-other") };
          yield* h.acquire();
          yield* h.acquire(other);
          // After an assembly edit, the other project stores this revision's parts first.
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          editRootAssembly(h);
          yield* h.acquire(other);
          yield* h.acquire();
          advanceRevision(h, "cccccccccccccccccccccccc");
          const before = h.requests.length;
          yield* h.acquire();
          assert.isFalse(h.requests.slice(before).some(downloadsGeometry));
        }),
      3,
    ),
  );
  it.effect("keeps a versioned instance of a root-document part apart from the workspace one", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          // Part 2 is part 0 at a document version: same studio and part ID, other geometry.
          for (const part of [h.definition.parts[2]!, h.definition.rootAssembly.instances[2]!]) {
            part.partId = "part-0";
            part.documentVersion = "7".repeat(24);
            part.documentMicroversion = "5".repeat(24);
          }
          h.metadata[2]!.partId = "part-0";
          h.metadata[2]!.microversionId = "5".repeat(24);
          h.metadata[2]!.appearance.opacity = 127;
          const first = yield* h.acquire();
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          editRootAssembly(h);
          const changed = yield* h.acquire();
          assert.deepEqual(
            changed.parts.map((part) => part.metadata?.appearance?.opacity),
            first.parts.map((part) => part.metadata?.appearance?.opacity),
          );
          assert.deepEqual(
            changed.assets.map((asset) => asset.sha256),
            first.assets.map((asset) => asset.sha256),
          );
        }),
      3,
    ),
  );
  it.effect("keeps the reuse baseline when a changed sync fails before exporting", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          yield* h.acquire();
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          h.options.failElements = true;
          assert.equal((yield* h.acquire().pipe(Effect.flip))._tag, "OnshapeRateLimitError");
          h.options.failElements = false;
          const before = h.requests.length;
          yield* h.acquire();
          assert.isFalse(h.requests.slice(before).some(downloadsGeometry));
        }),
      3,
    ),
  );
  it.effect("bounds status polling and preserves the job for the next explicit sync", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.options.failDownload = true;
          yield* h.acquire().pipe(Effect.flip);
          h.options.failDownload = false;
          h.options.activeTranslation = true;
          const fiber = yield* h.acquire().pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(h.statusRead);
          yield* TestClock.adjust("15 minutes");
          const error = yield* Fiber.join(fiber);
          assert.equal(error._tag, "OnshapeExportError");
          assert.equal("reason" in error ? error.reason : null, "translation-pending");
          assert.lengthOf(
            h.requests.filter((request) => request.path.includes("/translations/")),
            24,
          );
          h.options.activeTranslation = false;
          yield* h.acquire();
          assert.lengthOf(
            h.requests.filter((request) => request.method === "POST"),
            1,
          );
        }),
      5,
      ownStudios,
    ),
  );
  it.effect("waits twenty seconds before polling a newly submitted export", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.options.activeSubmission = true;
          const fiber = yield* h.acquire().pipe(Effect.forkChild);
          const delay = yield* Deferred.await(h.pollScheduled);
          assert.equal(Duration.toMillis(delay), 20_000);
          yield* TestClock.adjust("19 seconds");
          assert.lengthOf(
            h.requests.filter((r) => r.path.includes("/translations/")),
            0,
          );
          yield* TestClock.adjust("1 second");
          const manifest = yield* Fiber.join(fiber);
          assert.lengthOf(manifest.assets, 5);
          assert.lengthOf(
            h.requests.filter((r) => r.path.includes("/translations/")),
            1,
          );
        }),
      5,
      ownStudios,
    ),
  );
});

const viaBrowser = {
  ...bulkInput,
  source: { ...bulkInput.source, connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID },
};
/** What each call since `from` read, and whether a key made it. */
const callsSince = (h: Harness, from: number) =>
  h.requests.slice(from).map((request) => ({
    read: request.path.split("/").slice(3, 4)[0],
    onKey: request.onKey,
  }));
const KEY_PROFILE = "onshape-3mf-coarse-meters-z-up-opacity-composite-source-v5";
const BROWSER_PROFILE = "onshape-source-angle-0.2-chord-1mm-meters-z-up-opacity-v1";
/** Adds the fixture's second Part Studio to the document's elements, at its first revision. */
const addSecondStudio = (h: Harness) =>
  h.elements.push({ id: studioId(1), elementType: "PARTSTUDIO", microversionId: studioId(1) });

describe("a sync after the route changed", () => {
  it.effect("keeps the one snapshot of a model that did not change, for one read (1, 2)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          const first = yield* h.acquire();
          let mark = h.requests.length;
          yield* h.acquire();
          // What a second key sync costs: the one read that says nothing changed.
          const secondKeySync = callsSince(h, mark);
          assert.deepEqual(secondKeySync, [{ read: "assemblies", onKey: true }]);

          mark = h.requests.length;
          const inBrowser = yield* h.acquire(viaBrowser);
          assert.deepEqual(callsSince(h, mark), [{ read: "assemblies", onKey: false }]);
          assert.equal(inBrowser.snapshotId, first.snapshotId);

          mark = h.requests.length;
          const back = yield* h.acquire();
          assert.deepEqual(callsSince(h, mark), secondKeySync);
          assert.equal(back.snapshotId, first.snapshotId);
          // No second snapshot of the model was made, on either route.
          assert.lengthOf(h.checkpoints(), 1);
        }),
      3,
    ),
  );

  it.effect("carries a key's own last snapshot forward over a browser sync of an edit (3)", () => {
    /** The key's calls for a sync after two assembly edits, the first synced in a browser or not. */
    const afterEdits = (browserBetween: boolean) =>
      harness(
        (h) =>
          Effect.gen(function* () {
            authorInRootDocument(h);
            const first = yield* h.acquire();
            advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
            editRootAssembly(h);
            if (browserBetween)
              assert.equal(
                (yield* h.acquire(viaBrowser)).root.tessellationProfile,
                BROWSER_PROFILE,
              );
            advanceRevision(h, "cccccccccccccccccccccccc");
            h.elements[0]!.microversionId = "7".repeat(24);
            const mark = h.requests.length;
            const changed = yield* h.acquire();
            assert.equal(changed.root.tessellationProfile, KEY_PROFILE);
            assert.deepEqual(
              changed.assets.map((asset) => asset.sha256),
              first.assets.map((asset) => asset.sha256),
            );
            return callsSince(h, mark);
          }),
        3,
      );
    return Effect.gen(function* () {
      const plain = yield* afterEdits(false);
      assert.deepEqual(plain, [
        { read: "assemblies", onKey: true },
        { read: "documents", onKey: true },
      ]);
      assert.deepEqual(yield* afterEdits(true), plain);
    });
  });

  it.effect(
    "does not submit again an export the key did not finish, after a browser sync (4)",
    () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            h.options.failDownload = true;
            yield* h.acquire().pipe(Effect.flip);
            h.options.failDownload = false;
            const inBrowser = yield* h.acquire(viaBrowser);
            assert.equal(inBrowser.root.tessellationProfile, BROWSER_PROFILE);

            // The browser finished this revision, so the key has nothing left to export.
            const mark = h.requests.length;
            const manifest = yield* h.acquire();
            assert.equal(manifest.snapshotId, inBrowser.snapshotId);
            assert.deepEqual(callsSince(h, mark), [{ read: "assemblies", onKey: true }]);
            assert.lengthOf(
              h.requests.filter((request) => request.method === "POST"),
              1,
            );
          }),
        5,
        ownStudios,
      ),
  );

  it.effect("keeps the key's checkpoint where it was, and the browser's beside it (5)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          const manifest = yield* h.acquire();
          const keyCheckpoint = `${NodeCrypto.createHash("sha256")
            .update(bulkInput.projectId)
            .update("\0")
            .update(manifest.rootId)
            .digest("hex")}.json`;
          assert.deepEqual(h.checkpoints(), [keyCheckpoint]);

          h.definition.rootAssembly.documentMicroversion = "aaaaaaaaaaaaaaaaaaaaaaaa";
          yield* h.acquire(viaBrowser);
          assert.lengthOf(h.checkpoints(), 2);
          assert.include(h.checkpoints(), keyCheckpoint);
        }),
      3,
    ),
  );

  it.effect("syncs in full when the last snapshot is gone from the store (6)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          const first = yield* h.acquire();
          yield* h.removeSnapshot(first.snapshotId);

          // Neither route hands out the snapshot that is gone.
          const inBrowser = yield* h.acquire(viaBrowser);
          assert.notEqual(inBrowser.snapshotId, first.snapshotId);
          assert.equal(inBrowser.root.tessellationProfile, BROWSER_PROFILE);
          assert.lengthOf(inBrowser.assets, 3);
          yield* h.removeSnapshot(inBrowser.snapshotId);

          const mark = h.requests.length;
          const again = yield* h.acquire();
          assert.equal(again.root.tessellationProfile, KEY_PROFILE);
          assert.lengthOf(again.assets, 3);
          assert.isTrue(callsSince(h, mark).every((call) => call.onKey));
        }),
      3,
    ),
  );
});

const otherProject = ProjectId.make("bulk-test-other");
/** The occurrences that show a part, each with the Part Studio its part is from. */
const partOccurrences = (manifest: CadSnapshotManifest) => {
  const studios = new Map(manifest.parts.map((part) => [part.geometryKey, part.source.elementId]));
  return manifest.nodes.flatMap((node) =>
    node.sourcePartKey === null ? [] : [{ node, studio: studios.get(node.sourcePartKey) }],
  );
};
/** A comment on one occurrence, as the outdated check reads it. */
const commentOn = (node: CadSnapshotManifest["nodes"][number]) => ({
  targets: [
    {
      kind: "part" as const,
      label: node.name,
      occurrenceId: node.id,
      preciseLocationLimitation: "No point was inspected.",
    },
  ],
});
/** The occurrences a diff lists, and for which change. */
const changedOccurrences = (base: CadSnapshotManifest, target: CadSnapshotManifest) =>
  diffCadManifests(base, target).entries.map((entry) => ({
    occurrenceId: entry.targetOccurrenceId,
    status: entry.status,
    changes: entry.changes,
  }));
const sharesShapeKey = (
  a: CadSnapshotManifest["parts"][number],
  b: CadSnapshotManifest["parts"][number],
) => (a.shapeKeys ?? []).some((key) => (b.shapeKeys ?? []).includes(key));

describe("the diff and the comments across the two routes", () => {
  for (const workspace of [true, false])
    it.effect(
      `read an unchanged model of ${workspace ? "parts in its own document" : "parts linked at a version"} as unchanged (8, 11, 12)`,
      () =>
        harness(
          (h) =>
            Effect.gen(function* () {
              if (workspace) authorInRootDocument(h);
              const onKey = yield* h.acquire();
              // The same model in another project, so the browser makes a snapshot of its own.
              const inBrowser = yield* h.acquire({ ...viaBrowser, projectId: otherProject });
              assert.equal(onKey.root.tessellationProfile, KEY_PROFILE);
              assert.equal(inBrowser.root.tessellationProfile, BROWSER_PROFILE);
              // Two tessellations: no asset of one is an asset of the other.
              const keyBytes = new Set(onKey.assets.map((asset) => asset.sha256));
              assert.isFalse(inBrowser.assets.some((asset) => keyBytes.has(asset.sha256)));

              // 12: a comment's target is an occurrence id, and both routes give the same ones.
              assert.deepEqual(
                inBrowser.nodes.map((node) => node.id),
                onKey.nodes.map((node) => node.id),
              );
              for (const [from, to] of [
                [onKey, inBrowser],
                [inBrowser, onKey],
              ] as const) {
                const diff = diffCadManifests(from, to);
                assert.deepEqual(diff.entries, []);
                assert.equal(diff.counts.unchanged, to.nodes.length);
                const outdated = cadCommentOutdatedCheck(from, to);
                for (const { node } of partOccurrences(from))
                  assert.isNull(outdated(commentOn(node)));
              }
            }),
          3,
        ),
    );

  it.effect("read it as unchanged when only one route knew the studios' revisions (15)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          h.options.unreadableElements = true;
          const onKey = yield* h.acquire();
          h.options.unreadableElements = false;
          const inBrowser = yield* h.acquire({ ...viaBrowser, projectId: otherProject });

          assert.deepEqual(diffCadManifests(onKey, inBrowser).entries, []);
          assert.deepEqual(diffCadManifests(inBrowser, onKey).entries, []);
        }),
      3,
    ),
  );

  it.effect("read only the edited studio's parts as changed after an edit (7, 9, 10)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          addSecondStudio(h);
          const first = yield* h.acquire();

          // One Part Studio changes (the fixture's first), and the browser syncs the edit.
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          editElement(h, "PARTSTUDIO");
          const edited = yield* h.acquire(viaBrowser);
          assert.notEqual(edited.snapshotId, first.snapshotId);
          assert.equal(edited.root.tessellationProfile, BROWSER_PROFILE);

          const inEditedStudio = partOccurrences(edited).filter(
            ({ studio }) => studio === studioId(0),
          );
          const untouched = partOccurrences(first).filter(({ studio }) => studio === studioId(1));
          assert.lengthOf(inEditedStudio, 2);
          assert.lengthOf(untouched, 2);
          assert.sameDeepMembers(
            changedOccurrences(first, edited),
            inEditedStudio.map(({ node }) => ({
              occurrenceId: node.id,
              status: "modified" as const,
              changes: ["geometry-changed" as const],
            })),
          );
          const outdated = cadCommentOutdatedCheck(first, edited);
          for (const { node } of untouched) assert.isNull(outdated(commentOn(node)));
          for (const { node } of inEditedStudio)
            assert.equal(outdated(commentOn(node)), "geometry-changed");

          // The key syncs next, and nothing moved since: it keeps the browser's snapshot.
          const mark = h.requests.length;
          assert.equal((yield* h.acquire()).snapshotId, edited.snapshotId);
          assert.deepEqual(callsSince(h, mark), [{ read: "assemblies", onKey: true }]);

          // Then an edit of the assembly alone, synced with the key: no part changed since the
          // browser's snapshot, and the first snapshot's comments read as they did.
          advanceRevision(h, "cccccccccccccccccccccccc");
          editRootAssembly(h);
          const onKey = yield* h.acquire();
          assert.equal(onKey.root.tessellationProfile, KEY_PROFILE);
          assert.deepEqual(changedOccurrences(edited, onKey), []);
          const later = cadCommentOutdatedCheck(first, onKey);
          for (const { node } of untouched) assert.isNull(later(commentOn(node)));
        }),
      4,
      twoStudios,
    ),
  );

  it.effect("read snapshots with no shape keys as changed, as before (13)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          const onKey = yield* h.acquire();
          const inBrowser = yield* h.acquire({ ...viaBrowser, projectId: otherProject });
          // A snapshot from before the field.
          const before = {
            ...onKey,
            parts: onKey.parts.map(({ shapeKeys: _, ...part }) => part),
          };

          for (const [from, to] of [
            [before, inBrowser],
            [inBrowser, before],
          ] as const) {
            assert.sameDeepMembers(
              changedOccurrences(from, to),
              partOccurrences(to).map(({ node }) => ({
                occurrenceId: node.id,
                status: "modified" as const,
                changes: ["geometry-changed" as const],
              })),
            );
            const outdated = cadCommentOutdatedCheck(from, to);
            for (const { node } of partOccurrences(from))
              assert.equal(outdated(commentOn(node)), "geometry-changed");
          }
        }),
      3,
    ),
  );

  it.effect("let bytes decide between two snapshots of one tessellation, as before (14)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorInRootDocument(h);
          const first = yield* h.acquire();
          // The studio's revision moves and its parts come out the same, byte for byte.
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          editElement(h, "PARTSTUDIO");
          const second = yield* h.acquire();
          assert.equal(second.root.tessellationProfile, first.root.tessellationProfile);
          assert.notEqual(second.snapshotId, first.snapshotId);
          // The shape keys say "may have changed" ...
          assert.isNotEmpty(first.parts[0]!.shapeKeys ?? []);
          assert.isFalse(sharesShapeKey(first.parts[0]!, second.parts[0]!));
          // ... and the bytes prove it did not.
          assert.deepEqual(changedOccurrences(first, second), []);
        }),
      3,
    ),
  );
});

/** Parts 0 to 3 in the root document's two Part Studios; 4 and 5 linked at a version, in a third. */
const mixedStudios: StudioOf = (i) => (i < 4 ? i % 2 : 2);
const authorMixed = (h: Harness) => {
  const local = (_: unknown, i: number) => i < 4;
  for (const part of [
    ...h.definition.parts.filter(local),
    ...h.definition.rootAssembly.instances.filter(local),
  ]) {
    part.documentId = bulkInput.source.documentId;
    part.documentMicroversion = h.definition.rootAssembly.documentMicroversion;
    Reflect.deleteProperty(part, "documentVersion");
  }
  for (const row of h.metadata.filter(local))
    row.microversionId = h.definition.rootAssembly.documentMicroversion;
  addSecondStudio(h);
};
/** Suppresses part `i`'s instance: an edit of the assembly alone, at a new revision. */
const suppress = (h: Harness, i: number, microversion: string) => {
  advanceRevision(h, microversion);
  editRootAssembly(h);
  h.definition.rootAssembly.instances[i]!.suppressed = true;
};
/** How many calls of each kind were made since `from`. */
const callKinds = (h: Harness, from: number) => {
  const counts: Record<string, number> = {};
  for (const request of h.requests.slice(from)) {
    const kind =
      request.method === "POST"
        ? "export"
        : request.path.endsWith("/bom")
          ? "bom"
          : request.path.endsWith("/elements")
            ? "elements"
            : request.path.endsWith("/gltf")
              ? "geometry"
              : request.path.split("/")[3]!;
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
};
/** Each geometry call since `from`: its Part Studio, configuration, and the parts it asked for. */
const geometryCalls = (h: Harness, from: number) =>
  h.requests
    .slice(from)
    .filter((request) => request.path.endsWith("/gltf"))
    .map((request) => ({
      studio: /\/e\/([^/]+)/.exec(request.path)![1]!,
      configuration: new URLSearchParams(request.query).get("configuration"),
      parts: request.path.includes("/partid/")
        ? [decodeURIComponent(request.path.split("/partid/")[1]!.split("/gltf")[0]!)]
        : new URLSearchParams(request.query).getAll("partId"),
    }));
/** The base color alpha of a part's stored asset, which carries the part's authored opacity. */
const assetAlpha = (h: Harness, manifest: CadSnapshotManifest, part: number) =>
  Effect.gen(function* () {
    const key = manifest.parts.find((p) => p.source.partId === `part-${part}`)!.geometryKey;
    const asset = manifest.assets.find((a) => a.geometryKey === key)!;
    const bytes = yield* h.readAsset(manifest.snapshotId, asset.sha256);
    const jsonLength = new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true);
    const { materials } = decodeMaterials(
      new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)),
    );
    return materials[0]!.pbrMetallicRoughness.baseColorFactor[3]!;
  });

describe("a browser sync after the first import", () => {
  it.effect("finds the browser's own last snapshot after the key synced two edits (16, 18)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorMixed(h);
          const first = yield* h.sync(viaBrowser);
          // Two edits, each synced with the key: the root's current and rollback are the key's.
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          editRootAssembly(h);
          assert.equal((yield* h.sync()).root.tessellationProfile, KEY_PROFILE);
          advanceRevision(h, "cccccccccccccccccccccccc");
          h.elements[0]!.microversionId = "7".repeat(24);
          assert.equal((yield* h.sync()).root.tessellationProfile, KEY_PROFILE);

          // An instance suppressed, and the browser syncs it: the definition and the elements
          // list say no Part Studio changed, so no BOM and no geometry.
          suppress(h, 0, "dddddddddddddddddddddddd");
          const mark = h.requests.length;
          const changed = yield* h.sync(viaBrowser);
          assert.deepEqual(callKinds(h, mark), { assemblies: 1, elements: 1 });
          assert.equal(changed.root.tessellationProfile, BROWSER_PROFILE);
          assert.lengthOf(changed.assets, 5);
          // The suppressed instance is the one change.
          const entries = diffCadManifests(first, changed).entries;
          assert.lengthOf(entries, 1);
          assert.include(entries[0]!.changes, "suppression-changed");
        }),
      6,
      mixedStudios,
    ),
  );

  it.effect("reads studio revisions on a first sync that found every part stored (17)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorMixed(h);
          yield* h.sync({ ...viaBrowser, projectId: otherProject });
          yield* h.sync(viaBrowser);
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          editRootAssembly(h);
          const mark = h.requests.length;
          yield* h.sync(viaBrowser);
          assert.deepEqual(callKinds(h, mark), { assemblies: 1, elements: 1 });
        }),
      6,
      mixedStudios,
    ),
  );

  it.effect("fetches only an edited studio, and only its parts read changed (19, 20)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorMixed(h);
          const first = yield* h.sync(viaBrowser);
          // Studio 0 alone changes: its revision moves, and so does its parts' geometry.
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          editElement(h, "PARTSTUDIO");
          h.geometryEdits.set(studioId(0), 1);
          const mark = h.requests.length;
          const edited = yield* h.sync(viaBrowser);
          assert.deepEqual(callKinds(h, mark), {
            assemblies: 1,
            elements: 1,
            bom: 1,
            geometry: 1,
          });
          assert.deepEqual(geometryCalls(h, mark), [
            { studio: studioId(0), configuration: "default", parts: ["part-0", "part-2"] },
          ]);
          const inEdited = partOccurrences(edited).filter(({ studio }) => studio === studioId(0));
          assert.lengthOf(inEdited, 2);
          assert.sameDeepMembers(
            changedOccurrences(first, edited),
            inEdited.map(({ node }) => ({
              occurrenceId: node.id,
              status: "modified" as const,
              changes: ["geometry-changed" as const],
            })),
          );
          const outdated = cadCommentOutdatedCheck(first, edited);
          for (const { node, studio } of partOccurrences(first))
            assert.equal(
              outdated(commentOn(node)),
              studio === studioId(0) ? "geometry-changed" : null,
            );
        }),
      6,
      mixedStudios,
    ),
  );

  it.effect("fetches a part again in a configuration its unchanged studio had not given (21)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorMixed(h);
          yield* h.sync(viaBrowser);
          advanceRevision(h, "aaaaaaaaaaaaaaaaaaaaaaaa");
          editRootAssembly(h);
          for (const part of [h.definition.parts[1]!, h.definition.rootAssembly.instances[1]!]) {
            part.configuration = "Length=2";
            part.fullConfiguration = "Length=2";
          }
          const mark = h.requests.length;
          const changed = yield* h.sync(viaBrowser);
          assert.deepEqual(geometryCalls(h, mark), [
            { studio: studioId(1), configuration: "Length=2", parts: ["part-1"] },
          ]);
          assert.lengthOf(changed.assets, 6);
        }),
      6,
      mixedStudios,
    ),
  );

  it.effect("asks for each studio's parts in one call for each configuration (22)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          // Three parts linked from one studio at a version; part 1 in another configuration.
          for (const part of [h.definition.parts[1]!, h.definition.rootAssembly.instances[1]!]) {
            part.configuration = "Length=2";
            part.fullConfiguration = "Length=2";
          }
          const manifest = yield* h.sync(viaBrowser);
          assert.lengthOf(manifest.assets, 3);
          assert.sameDeepMembers(geometryCalls(h, 0), [
            { studio: studioId(0), configuration: "default", parts: ["part-0", "part-2"] },
            { studio: studioId(0), configuration: "Length=2", parts: ["part-1"] },
          ]);
        }),
      3,
    ),
  );

  it.effect("downloads geometry while the BOM loads, and stores it with the BOM's look (23)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorMixed(h);
          h.metadata[0]!.appearance.opacity = 127;
          h.metadata[4]!.appearance.opacity = 127;
          h.options.slowBom = true;
          h.options.grayMaterial = true;
          const manifest = yield* h.sync(viaBrowser);
          assert.lengthOf(manifest.assets, 6);
          const whileBomLoads = h.timeline.slice(
            h.timeline.indexOf("bom:start"),
            h.timeline.indexOf("bom:end"),
          );
          assert.include(whileBomLoads, "geometry");
          // Only the BOM says parts 0 and 4 are translucent.
          for (const [part, alpha] of [
            [0, 127 / 255],
            [1, 1],
            [4, 127 / 255],
            [5, 1],
          ] as const)
            assert.closeTo(yield* assetAlpha(h, manifest, part), alpha, 1e-6);
        }),
      6,
      mixedStudios,
    ),
  );
});

/** Brings part `i`'s instance back into the assembly: an edit of the assembly alone. */
const unsuppress = (h: Harness, i: number, microversion: string) => {
  advanceRevision(h, microversion);
  editRootAssembly(h);
  h.definition.rootAssembly.instances[i]!.suppressed = false;
};
const partOf = (manifest: CadSnapshotManifest, part: number) =>
  manifest.parts.find((p) => p.source.partId === `part-${part}`)!;
/** The browser's calls since `from` that a tab refuses to make. */
const refusedByTab = (h: Harness, from: number) =>
  h.requests
    .slice(from)
    .filter(
      (request) =>
        !request.onKey &&
        allowedOnshapeCall(
          request.method ?? "GET",
          `https://cad.onshape.com${request.path}${request.query ? `?${request.query}` : ""}`,
          request.method === "POST" ? JSON.stringify(request.body) : undefined,
        ) === null,
    );

describe("a sync after parts came back into the assembly", () => {
  it.effect(
    "takes a returning part's look from a stored snapshot, not the BOM (25, 28, 29, 32)",
    () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            authorMixed(h);
            h.metadata[0]!.appearance.opacity = 127;
            h.options.grayMaterial = true;
            // The key imports the model, then the browser syncs it with part 0 suppressed.
            const keyed = yield* h.sync();
            suppress(h, 0, "dddddddddddddddddddddddd");
            yield* h.sync(viaBrowser);
            // Part 0 comes back. Its studio did not change, so the key's snapshot knows its look,
            // and only the browser's tessellation of it is missing.
            unsuppress(h, 0, "eeeeeeeeeeeeeeeeeeeeeeee");
            const mark = h.requests.length;
            const returned = yield* h.sync(viaBrowser);
            assert.deepEqual(callKinds(h, mark), { assemblies: 1, elements: 1, geometry: 1 });
            assert.deepEqual(geometryCalls(h, mark), [
              { studio: studioId(0), configuration: "default", parts: ["part-0"] },
            ]);
            assert.deepEqual(refusedByTab(h, 0), []);
            assert.equal(returned.root.tessellationProfile, BROWSER_PROFILE);
            // The look the key's BOM read gave.
            assert.deepEqual(partOf(returned, 0).metadata, partOf(keyed, 0).metadata);
            assert.deepEqual(partOf(returned, 0).metadata?.appearance, h.metadata[0]!.appearance);
            assert.closeTo(yield* assetAlpha(h, returned, 0), 127 / 255, 1e-6);
          }),
        6,
        mixedStudios,
      ),
  );

  it.effect("fetches a part edited in its studio while it was out, with its new look (27)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorMixed(h);
          h.options.grayMaterial = true;
          const first = yield* h.sync(viaBrowser);
          suppress(h, 0, "dddddddddddddddddddddddd");
          yield* h.sync(viaBrowser);
          // Studio 0 changes while part 0 is out: its shape and its opacity.
          advanceRevision(h, "eeeeeeeeeeeeeeeeeeeeeeee");
          editElement(h, "PARTSTUDIO");
          h.geometryEdits.set(studioId(0), 1);
          h.metadata[0]!.appearance.opacity = 127;
          yield* h.sync(viaBrowser);
          unsuppress(h, 0, "a1a1a1a1a1a1a1a1a1a1a1a1");
          const mark = h.requests.length;
          const returned = yield* h.sync(viaBrowser);
          assert.deepEqual(callKinds(h, mark), {
            assemblies: 1,
            elements: 1,
            bom: 1,
            geometry: 1,
          });
          assert.deepEqual(geometryCalls(h, mark), [
            { studio: studioId(0), configuration: "default", parts: ["part-0"] },
          ]);
          assert.equal(partOf(returned, 0).metadata?.appearance?.opacity, 127);
          assert.closeTo(yield* assetAlpha(h, returned, 0), 127 / 255, 1e-6);
          // Against the import, the edited studio's parts read changed, and no others.
          assert.sameDeepMembers(
            changedOccurrences(first, returned),
            partOccurrences(returned)
              .filter(({ studio }) => studio === studioId(0))
              .map(({ node }) => ({
                occurrenceId: node.id,
                status: "modified" as const,
                changes: ["geometry-changed" as const],
              })),
          );
        }),
      6,
      mixedStudios,
    ),
  );

  it.effect(
    "reuses a returning part's stored geometry, for the definition and elements (26, 30)",
    () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            authorMixed(h);
            h.metadata[0]!.appearance.opacity = 127;
            h.options.grayMaterial = true;
            const first = yield* h.sync(viaBrowser);
            // Parts 0 (studio 0) and 4 (linked at a version) leave, and come back.
            suppress(h, 0, "dddddddddddddddddddddddd");
            h.definition.rootAssembly.instances[4]!.suppressed = true;
            const suppressed = yield* h.sync(viaBrowser);
            assert.lengthOf(suppressed.assets, 4);
            unsuppress(h, 0, "eeeeeeeeeeeeeeeeeeeeeeee");
            h.definition.rootAssembly.instances[4]!.suppressed = false;
            const mark = h.requests.length;
            const returned = yield* h.sync(viaBrowser);
            assert.deepEqual(callKinds(h, mark), { assemblies: 1, elements: 1 });
            assert.lengthOf(returned.assets, 6);
            // The same bytes and look as before the parts left, under this revision's keys.
            for (const part of [0, 4]) {
              const was = partOf(first, part);
              const is = partOf(returned, part);
              assert.deepEqual(is.metadata, was.metadata);
              assert.equal(
                returned.assets.find((a) => a.geometryKey === is.geometryKey)?.sha256,
                first.assets.find((a) => a.geometryKey === was.geometryKey)?.sha256,
              );
            }
            assert.closeTo(yield* assetAlpha(h, returned, 0), 127 / 255, 1e-6);
            // Nothing changed since the import, so the diff and the comments say so.
            assert.deepEqual(changedOccurrences(first, returned), []);
            const outdated = cadCommentOutdatedCheck(first, returned);
            for (const { node } of partOccurrences(first)) assert.isNull(outdated(commentOn(node)));
            // Against the snapshot without them, the two came back, and only they.
            assert.sameMembers(
              changedOccurrences(suppressed, returned).map((entry) => entry.occurrenceId),
              [0, 4].map(
                (part) =>
                  partOccurrences(returned).find(
                    ({ node }) => node.sourcePartKey === partOf(returned, part).geometryKey,
                  )!.node.id,
              ),
            );
          }),
        6,
        mixedStudios,
      ),
  );

  it.effect("syncs a returning part in full once no stored snapshot holds it (31)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorMixed(h);
          yield* h.sync(viaBrowser);
          suppress(h, 0, "dddddddddddddddddddddddd");
          yield* h.sync(viaBrowser);
          // A second edit while part 0 is out: retention keeps the root's current and rollback
          // snapshots and the route's last one, and none of them holds part 0.
          advanceRevision(h, "eeeeeeeeeeeeeeeeeeeeeeee");
          h.elements[0]!.microversionId = "7".repeat(24);
          yield* h.sync(viaBrowser);
          unsuppress(h, 0, "a1a1a1a1a1a1a1a1a1a1a1a1");
          const mark = h.requests.length;
          const returned = yield* h.sync(viaBrowser);
          assert.deepEqual(callKinds(h, mark), {
            assemblies: 1,
            elements: 1,
            bom: 1,
            geometry: 1,
          });
          assert.deepEqual(geometryCalls(h, mark), [
            { studio: studioId(0), configuration: "default", parts: ["part-0"] },
          ]);
          assert.lengthOf(returned.assets, 6);
        }),
      6,
      mixedStudios,
    ),
  );

  it.effect("makes the key's calls of before when a part comes back on its route (33)", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          authorMixed(h);
          yield* h.sync();
          suppress(h, 0, "dddddddddddddddddddddddd");
          yield* h.sync();
          unsuppress(h, 0, "eeeeeeeeeeeeeeeeeeeeeeee");
          const mark = h.requests.length;
          const returned = yield* h.sync();
          // At most what it made before: the definition, the elements list, the BOM, and the
          // part's studio. Its own snapshot from before the suppression holds the part.
          const calls = callKinds(h, mark);
          assert.deepEqual(calls, { assemblies: 1, elements: 1 });
          assert.isTrue(h.requests.slice(mark).every((request) => request.onKey));
          assert.lengthOf(returned.assets, 6);
          assert.equal(returned.root.tessellationProfile, KEY_PROFILE);
        }),
      6,
      mixedStudios,
    ),
  );
});
