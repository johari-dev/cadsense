import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  OnshapeAnnualQuotaExceededError,
  OnshapeApiBudgetError,
  OnshapeInsufficientPermissionsError,
  OnshapeInvalidCredentialsError,
  OnshapeNetworkError,
  OnshapeRateLimitError,
  ProjectId,
  OnshapeResponseError,
  type OnshapeConnectionError,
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
import { normalizeCadGeometry } from "../cad/CadGeometry.ts";
import { layerTest } from "../config.ts";
import * as Store from "../cad/CadSnapshotStore.ts";
import {
  OnshapeConnections,
  type OnshapeJsonRequest,
  type OnshapeReadRequest,
} from "./OnshapeConnections.ts";
import * as Acquisition from "./OnshapeSnapshotAcquisition.ts";
import * as SyncState from "./OnshapeSyncState.ts";
import { CadProgressReporter } from "../cad/CadOperationProgress.ts";
import { CAD_SYNC_STEPS } from "@cadsense/contracts";
import {
  bulkFixture,
  bulkInput,
  encodeFixture,
  translationDone,
} from "./testFixtures/bulkExport.ts";
import { threeMfArchive, threeMfXml } from "./testFixtures/threeMf.ts";

const decodeBudgetError = Schema.decodeUnknownSync(OnshapeApiBudgetError);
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
          wvmType: "v",
          wvmId: part.documentVersion,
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
    const requests: Array<OnshapeReadRequest & { method?: string }> = [];
    const options = {
      failDownload: false,
      failPublish: false,
      changedDuringExport: false,
      activeTranslation: false,
      activeSubmission: false,
      omitBody: false,
      omitTwoBodies: false,
      /** Leaves this many leading parts out of the archive. */
      omitParts: 0,
      batchFailure: undefined as OnshapeResponseError | undefined,
      batchMissingPart: false,
      failElements: false,
      failTranslation: false,
      failPartGltf: false,
      /** Holds the BOM response open until released, as a slow Onshape BOM does. */
      bomGate: undefined as Deferred.Deferred<void> | undefined,
      /** Holds every glTF response open until released. */
      gltfGate: undefined as Deferred.Deferred<void> | undefined,
    };
    const bomStarted = yield* Deferred.make<void>();
    const gltfRead = yield* Deferred.make<void>();
    // Onshape requests in flight now and at most, to bound the overlap.
    const flight = { now: 0, max: 0 };
    // Source glTF requests in flight per Part Studio, and whether one studio ever had two.
    const studioFlight = { now: new Map<string, number>(), overlapped: false };
    const inStudio = <A, E, R>(path: string, effect: Effect.Effect<A, E, R>) => {
      const studio = path.endsWith("/gltf") ? /\/e\/([^/]+)/.exec(path)![1]! : undefined;
      if (studio === undefined) return effect;
      return Effect.sync(() => {
        const count = (studioFlight.now.get(studio) ?? 0) + 1;
        studioFlight.now.set(studio, count);
        if (count > 1) studioFlight.overlapped = true;
      }).pipe(
        Effect.andThen(effect),
        Effect.ensuring(
          Effect.sync(() => studioFlight.now.set(studio, studioFlight.now.get(studio)! - 1)),
        ),
      );
    };
    const inFlight = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.sync(() => {
        flight.now++;
        flight.max = Math.max(flight.max, flight.now);
      }).pipe(Effect.andThen(effect), Effect.ensuring(Effect.sync(() => flight.now--)));
    // Every sync step reported, in order, across all attempts.
    const steps: string[] = [];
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
    // A change during export moves the workspace revision after submission.
    let exported = false;
    const store = yield* Store.make.pipe(
      Effect.provideService(Store.CadDiskSpace, {
        availableBytes: () => Effect.succeed(10 * 1024 ** 3),
      }),
    );
    const connections = OnshapeConnections.of({
      list: unused,
      create: unused,
      rename: unused,
      setApiLimit: unused,
      apiUsage: unused,
      remove: unused,
      replaceCredentials: unused,
      readJson: (request: OnshapeJsonRequest) =>
        inFlight(
          Effect.gen(function* () {
            requests.push(request);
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
              if (options.failTranslation) return { ...translationDone, requestState: "FAILED" };
              return options.activeTranslation
                ? { ...translationDone, requestState: "ACTIVE" }
                : translationDone;
            }
            if (request.path.endsWith("/bom")) {
              yield* Deferred.succeed(bomStarted, undefined);
              if (options.bomGate) yield* Deferred.await(options.bomGate);
              if (bulkMetadata.failure) return yield* bulkMetadata.failure;
              const response = assemblyMetadata();
              bulkMetadata.change(response);
              return response;
            }
            if (request.path.endsWith("/elements")) {
              if (options.failElements) return yield* new OnshapeRateLimitError({});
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
        ),
      readBinary: (request) =>
        inStudio(
          request.path,
          inFlight(
            Effect.gen(function* () {
              if (request.beforeRequest) yield* request.beforeRequest;
              requests.push(request);
              if (options.failDownload) return yield* new OnshapeRateLimitError({});
              if (request.beforeChunk) yield* request.beforeChunk(fixture.bytes.length);
              if (request.path.endsWith("/gltf")) {
                yield* Deferred.succeed(gltfRead, undefined);
                if (options.gltfGate) yield* Deferred.await(options.gltfGate);
                if (options.failPartGltf && request.path.includes("/partid/"))
                  return yield* new OnshapeRateLimitError({});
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
                      nodes: fixture.gltf.nodes.slice(0, count),
                      scenes: [{ nodes }],
                    }),
                  ),
                ).pipe(Effect.orDie);
                return { bytes, contentType: "model/gltf-binary" };
              }
              let xml = threeMfXml(count, options.omitBody || options.omitTwoBodies);
              for (let i = 0; i < options.omitParts; i++)
                xml = xml.replace(new RegExp(`<item objectid="${i + 2}" [^>]*/>`), "");
              const bytes = threeMfArchive(
                options.omitTwoBodies
                  ? xml.replace('<item objectid="3" transform="1 0 0 0 1 0 0 0 1 0.01 0 0"/>', "")
                  : xml,
              );
              return { bytes, contentType: "model/3mf" };
            }),
          ),
        ),
    });
    // Rebuild both services for every attempt to test actual on-disk recovery, not an in-memory memo.
    const acquire = (input: Acquisition.OnshapeSnapshotAcquisitionInput = bulkInput) =>
      Effect.gen(function* () {
        const syncState = yield* SyncState.make.pipe(
          Effect.provideService(Store.CadSnapshotStore, store),
        );
        const acquisition = yield* Acquisition.make.pipe(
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
        return yield* acquisition.acquire(input).pipe(
          Effect.provideService(CadProgressReporter, {
            step: (step) => Effect.sync(() => steps.push(step)),
            apiCall: Effect.void,
          }),
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Deferred.succeed(pollScheduled, duration).pipe(Effect.andThen(clock.sleep(duration))),
          }),
        );
      });
    return {
      acquire,
      metadata,
      definition: fixture.definition,
      elements,
      bulkMetadata,
      readAsset: store.readAsset,
      requests,
      options,
      statusRead,
      pollScheduled,
      bomStarted,
      gltfRead,
      flight,
      studioFlight,
      steps,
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
          yield* h.acquire();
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
          // Definition, submission, and revision check. This fixture finishes the export at
          // once, so the revision check fails before the BOM read, which runs alongside, starts.
          assert.lengthOf(h.requests, 3);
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

/*
 * A first export overlaps its slow reads. Ways the overlap could go wrong, each tested below:
 * - The export finishes before the BOM: the download must wait, and the snapshot must still
 *   carry the BOM metadata.
 * - The BOM read fails hard, or the API budget runs out, while the export runs: the saved job
 *   must resume on the next sync without another submission, and read the metadata again.
 * - The sync is cancelled mid-overlap: same as above.
 * - The revision changes, or the export fails, while the BOM is still loading: the sync must
 *   stop without waiting for the BOM and drop the job, so a late metadata write cannot bring
 *   it back.
 * - A composite part's source glTF, fetched while the export runs, fails: the job is kept.
 * - Source geometry the archive lacks downloads two studios at a time, never more, and one
 *   studio's batches in turn: Onshape answers a studio's later batches fast once it has
 *   tessellated the studio for the first.
 * - The overlap must not add requests, run more than two at once, or move a step backwards.
 */
describe("overlapped first export", () => {
  const countOf = (h: Harness, match: (r: Harness["requests"][number]) => boolean) =>
    h.requests.filter(match).length;
  const isPost = (r: { readonly method?: string }) => r.method === "POST";
  const isBom = (r: { readonly path: string }) => r.path.endsWith("/bom");
  const isDownload = (r: { readonly path: string }) => r.path.includes("/externaldata/");
  const makeComposite = (h: Harness) => {
    h.definition.parts[1]!.bodyType = "composite";
    h.metadata[1]!.bodyType = "composite";
  };

  it.effect("submits the export before the BOM and publishes the BOM metadata", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.options.activeSubmission = true;
          const gate = yield* Deferred.make<void>();
          h.options.bomGate = gate;
          const fiber = yield* h.acquire().pipe(Effect.forkChild);
          yield* Deferred.await(h.bomStarted);
          yield* Deferred.await(h.pollScheduled);
          assert.equal(countOf(h, isPost), 1);
          // The export is done while the BOM is still loading.
          yield* TestClock.adjust("20 seconds");
          yield* Deferred.await(h.statusRead);
          assert.equal(countOf(h, isDownload), 0);
          yield* Deferred.succeed(gate, undefined);
          const manifest = yield* Fiber.join(fiber);
          assert.equal(manifest.parts[0]!.metadata?.name, h.metadata[0]!.name);
          assert.lengthOf(manifest.assets, 5);
          // The same six requests as one after another: definition, BOM, submit, poll, revision
          // check, download.
          assert.lengthOf(h.requests, 6);
          assert.isAtMost(h.flight.max, 2);
          const order = h.steps.map((step) => CAD_SYNC_STEPS.indexOf(step as never));
          assert.deepEqual(
            order,
            order.toSorted((a, b) => a - b),
          );
          assert.deepEqual(
            [...new Set(h.steps)],
            ["reading", "exporting", "downloading", "building", "saving"],
          );
        }),
      5,
      ownStudios,
    ),
  );

  for (const failure of [
    new OnshapeRateLimitError({}),
    decodeBudgetError({
      _tag: "OnshapeApiBudgetError",
      connectionId: bulkInput.source.connectionId,
      connectionName: "Team",
      year: 2026,
      used: 2500,
      limit: 2500,
    }),
  ])
    it.effect(`resumes the submitted export after the BOM fails with ${failure._tag}`, () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            h.options.activeSubmission = true;
            h.bulkMetadata.failure = failure;
            assert.equal((yield* h.acquire().pipe(Effect.flip))._tag, failure._tag);
            assert.equal(countOf(h, isPost), 1);
            h.bulkMetadata.failure = undefined;
            const manifest = yield* h.acquire();
            assert.equal(countOf(h, isPost), 1);
            assert.equal(countOf(h, isBom), 2);
            assert.equal(manifest.parts[0]!.metadata?.name, h.metadata[0]!.name);
          }),
        5,
        ownStudios,
      ),
    );

  it.effect("resumes the submitted export after a cancel mid-overlap", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.options.activeSubmission = true;
          h.options.bomGate = yield* Deferred.make<void>();
          const fiber = yield* h.acquire().pipe(Effect.forkChild);
          yield* Deferred.await(h.bomStarted);
          yield* Fiber.interrupt(fiber);
          h.options.bomGate = undefined;
          const manifest = yield* h.acquire();
          assert.equal(countOf(h, isPost), 1);
          assert.equal(manifest.parts[0]!.metadata?.name, h.metadata[0]!.name);
        }),
      5,
      ownStudios,
    ),
  );

  for (const fault of ["revision-changed", "translation-failed"] as const)
    it.effect(`stops without the BOM and drops the job after ${fault}`, () =>
      harness(
        (h) =>
          Effect.gen(function* () {
            h.options.activeSubmission = true;
            h.options.bomGate = yield* Deferred.make<void>();
            if (fault === "revision-changed") h.options.changedDuringExport = true;
            else h.options.failTranslation = true;
            const fiber = yield* h.acquire().pipe(Effect.flip, Effect.forkChild);
            yield* Deferred.await(h.bomStarted);
            yield* Deferred.await(h.pollScheduled);
            yield* TestClock.adjust("20 seconds");
            // The BOM never answers; the sync ends anyway.
            const error = yield* Fiber.join(fiber);
            assert.equal("reason" in error ? error.reason : null, fault);
            assert.equal(countOf(h, isDownload), 0);
            h.options.bomGate = undefined;
            h.options.activeSubmission = false;
            h.options.changedDuringExport = false;
            h.options.failTranslation = false;
            yield* h.acquire();
            assert.equal(countOf(h, isPost), 2);
          }),
        5,
        ownStudios,
      ),
    );

  it.effect("downloads composite source geometry while the export runs", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          makeComposite(h);
          h.options.activeSubmission = true;
          const fiber = yield* h.acquire().pipe(Effect.forkChild);
          yield* Deferred.await(h.gltfRead);
          assert.equal(
            countOf(h, (r) => r.path.includes("/translations/")),
            0,
          );
          yield* TestClock.adjust("20 seconds");
          const manifest = yield* Fiber.join(fiber);
          assert.lengthOf(manifest.assets, 5);
          assert.equal(
            countOf(h, (r) => r.path.endsWith("/gltf")),
            1,
          );
          assert.isAtMost(h.flight.max, 2);
        }),
      5,
      ownStudios,
    ),
  );

  it.effect("downloads geometry the archive lacks two studios at a time", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          h.options.omitTwoBodies = true;
          const gate = yield* Deferred.make<void>();
          h.options.gltfGate = gate;
          const fiber = yield* h.acquire().pipe(Effect.forkChild);
          yield* Deferred.await(h.gltfRead);
          // Let the second fetch start while the first is held open.
          while (h.flight.now < 2) yield* Effect.yieldNow;
          assert.equal(
            countOf(h, (r) => r.path.endsWith("/gltf")),
            2,
          );
          yield* Deferred.succeed(gate, undefined);
          const manifest = yield* Fiber.join(fiber);
          assert.lengthOf(manifest.assets, 6);
          assert.equal(h.flight.max, 2);
          assert.equal(countOf(h, isPost), 1);
        }),
      6,
      ownStudios,
    ),
  );

  it.effect("downloads one studio's batches in turn while another studio runs alongside", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          // 130 parts in one studio, then ten single-part studios; the archive lacks 131.
          h.options.omitParts = 131;
          const gate = yield* Deferred.make<void>();
          h.options.gltfGate = gate;
          const fiber = yield* h.acquire().pipe(Effect.forkChild);
          yield* Deferred.await(h.gltfRead);
          while (h.flight.now < 2) yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          const manifest = yield* Fiber.join(fiber);
          assert.lengthOf(manifest.assets, 140);
          assert.isFalse(h.studioFlight.overlapped);
          assert.equal(h.flight.max, 2);
          // Three batches for the large studio and one part fetch for the other.
          assert.equal(
            countOf(h, (r) => r.path.endsWith("/gltf")),
            4,
          );
        }),
      140,
      (i) => Math.max(0, i - 129),
    ),
  );

  it.effect("keeps the job when a composite download fails during the export", () =>
    harness(
      (h) =>
        Effect.gen(function* () {
          makeComposite(h);
          h.options.activeSubmission = true;
          h.options.failPartGltf = true;
          assert.equal((yield* h.acquire().pipe(Effect.flip))._tag, "OnshapeRateLimitError");
          h.options.failPartGltf = false;
          const manifest = yield* h.acquire();
          assert.lengthOf(manifest.assets, 5);
          assert.equal(countOf(h, isPost), 1);
        }),
      5,
      ownStudios,
    ),
  );
});
