import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodeWorkerThreads from "node:worker_threads";
import { clip } from "@cadsense/shared/String";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { isStubMesh, splitStepGeometry } from "./StepShards.ts";

export type Rgb = readonly [number, number, number];

/** One occt mesh in world coordinates and meters. Colors are linear RGB in 0..1. */
export interface LocalCadMesh {
  readonly name: string;
  readonly color: Rgb | null;
  /** Inclusive triangle ranges for each B-rep face, with the face's own color when it has one. */
  readonly faces: readonly {
    readonly first: number;
    readonly last: number;
    readonly color: Rgb | null;
  }[];
  readonly position: Float32Array;
  readonly normal: Float32Array | null;
  readonly index: Uint32Array;
}

/** A STEP product occurrence. `meshes` index into `LocalCadModel.meshes`. */
export interface LocalCadTreeNode {
  readonly name: string;
  readonly meshes: readonly number[];
  readonly children: readonly LocalCadTreeNode[];
}

export interface LocalCadModel {
  readonly root: LocalCadTreeNode;
  readonly meshes: readonly LocalCadMesh[];
}

export type LocalCadFormat = "step" | "iges";

export class LocalCadImportError extends Schema.TaggedErrorClass<LocalCadImportError>()(
  "LocalCadImportError",
  {
    reason: Schema.Literals([
      "too-large",
      "unreadable",
      "no-geometry",
      // SolidWorks files, which open in the local SolidWorks. See LocalCad.md.
      "no-file-list",
      "missing-files",
      "solidworks-unavailable",
      "solidworks-file-open",
      "solidworks-failed",
      "solidworks-timeout",
      "solidworks-no-configuration",
    ]),
    /**
     * File names: those an assembly uses that are not in the folder (`missing-files`), or those
     * already open in SolidWorks (`solidworks-file-open`).
     */
    missing: Schema.optionalKey(Schema.Array(Schema.String)),
    /** What SolidWorks reported, for `solidworks-failed`. */
    detail: Schema.optionalKey(Schema.String),
    /**
     * For `solidworks-no-configuration`: the file, the configuration asked for, and the
     * configurations the file has.
     */
    configuration: Schema.optionalKey(
      Schema.Struct({
        file: Schema.String,
        requested: Schema.String,
        available: Schema.Array(Schema.String),
      }),
    ),
  },
) {}

/**
 * Onshape's part export tolerances, so local and Onshape CAD look and measure alike. The
 * deflection is absolute: a bounding-box ratio would retessellate every part when one grows.
 */
const TESSELLATION_PARAMS = {
  linearUnit: "meter",
  linearDeflectionType: "absolute_value",
  linearDeflection: 0.0005,
  angularDeflection: 0.1,
} as const;
export const LOCAL_CAD_TESSELLATION_PROFILE = "occt-import-js-0.0.23-chord-0.0005-angle-0.1";
/**
 * A SolidWorks import's profile: the tessellation, and the version of what the bridge reads from
 * SolidWorks. A snapshot with another profile is converted again in full, so bump the version when
 * the bridge reads something new. Root IDs leave the profile out, so roots and comments carry on.
 * Version 1 added part materials and masses.
 */
export const SOLIDWORKS_IMPORT_PROFILE = `${LOCAL_CAD_TESSELLATION_PROFILE}-solidworks-1`;

// Resolved here, not in the worker, so a bundled server still finds the external package on disk.
const OCCT_ENTRY = NodeModule.createRequire(import.meta.url).resolve("occt-import-js");

// Node also posts on a worker's parent port (watch mode reports every require there), so the
// result carries a type the listener filters on.
const RESULT_TYPE = "cadsense-local-cad-result";

// CommonJS because eval workers are scripts. Typed arrays are transferred, not copied.
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const type = ${JSON.stringify(RESULT_TYPE)};
const fail = (cause) =>
  parentPort.postMessage({
    type,
    ok: false,
    error: cause ? String(cause.stack || cause) : "occt rejected the file",
  });
require(workerData.entry)({ print() {}, printErr() {} })
  .then((occt) => {
    const read = workerData.format === "iges" ? occt.ReadIgesFile : occt.ReadStepFile;
    const result = read(workerData.bytes, workerData.params);
    if (!result || !result.success) return fail(null);
    const transfer = [];
    const meshes = result.meshes.map((mesh) => {
      const position = Float32Array.from(mesh.attributes.position.array);
      const normal = mesh.attributes.normal ? Float32Array.from(mesh.attributes.normal.array) : null;
      const index = Uint32Array.from(mesh.index.array);
      transfer.push(position.buffer, index.buffer);
      if (normal) transfer.push(normal.buffer);
      return {
        name: mesh.name || "",
        color: mesh.color || null,
        faces: (mesh.brep_faces || []).map((face) => ({
          first: face.first,
          last: face.last,
          color: face.color || null,
        })),
        position,
        normal,
        index,
      };
    });
    // The heap only grows, so its size now is the read's peak.
    const heapBytes = occt.HEAPU8.length;
    parentPort.postMessage({ type, ok: true, root: result.root, meshes, heapBytes }, transfer);
  })
  .catch(fail);
`;

const isRgb = (value: unknown): value is Rgb =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((channel) => typeof channel === "number" && Number.isFinite(channel));

const isTreeNode = (value: unknown, depth = 0): value is LocalCadTreeNode =>
  depth <= 256 &&
  typeof value === "object" &&
  value !== null &&
  "name" in value &&
  typeof value.name === "string" &&
  "meshes" in value &&
  Array.isArray(value.meshes) &&
  value.meshes.every(Number.isSafeInteger) &&
  "children" in value &&
  Array.isArray(value.children) &&
  value.children.every((child) => isTreeNode(child, depth + 1));

const isMesh = (value: unknown): value is LocalCadMesh =>
  typeof value === "object" &&
  value !== null &&
  "name" in value &&
  typeof value.name === "string" &&
  "color" in value &&
  (value.color === null || isRgb(value.color)) &&
  "faces" in value &&
  Array.isArray(value.faces) &&
  "position" in value &&
  value.position instanceof Float32Array &&
  "normal" in value &&
  (value.normal === null || value.normal instanceof Float32Array) &&
  "index" in value &&
  value.index instanceof Uint32Array;

const isModel = (value: unknown): value is LocalCadModel =>
  typeof value === "object" &&
  value !== null &&
  "root" in value &&
  isTreeNode(value.root) &&
  "meshes" in value &&
  Array.isArray(value.meshes) &&
  value.meshes.every(isMesh);

/** occt-import-js's WebAssembly heap cannot grow past this. */
const OCCT_HEAP_MAX_BYTES = 2 * 1024 ** 3;
/**
 * Memory one occt worker gets from the cap below, for every `WORKER_PERMIT_BYTES` of STEP it reads:
 * its occt heap plus the JS copies of its meshes. The shards of a 47 MB Onshape export took 300 to
 * 820 MB of heap each (LocalCad.md).
 */
const WORKER_PERMIT_MEMORY = 1024 ** 3;
const WORKER_PERMIT_BYTES = 8 * 1024 ** 2;
/**
 * A worker never takes more permits than this, since its heap stops at 2 GiB. A 55 MB STEP read
 * whole peaks at 2.3 GB of RSS for the whole import, and a 62 MB one at 2.7 GB.
 */
const WORKER_MAX_PERMITS = 3;
/**
 * occt worker permits for the whole server: every import, every shard, and every part SolidWorks
 * exports draw from it, so callers need no limit of their own. One per CPU but one, between 2 and
 * 8, and never more than half the machine's memory at `WORKER_PERMIT_MEMORY` each, so a 16 GB
 * laptop runs 7.
 */
export const OCCT_WORKER_PERMITS = Math.max(
  1,
  Math.min(
    8,
    Math.max(2, NodeOS.availableParallelism() - 1),
    Math.floor(NodeOS.totalmem() / 2 / WORKER_PERMIT_MEMORY),
  ),
);
const occtWorkers = Semaphore.makeUnsafe(OCCT_WORKER_PERMITS);

/**
 * Runs occt on `bytes` in one worker thread, so a large file cannot stall the server, once
 * `occtWorkers` has permits for it: one per `WORKER_PERMIT_BYTES` read, up to `WORKER_MAX_PERMITS`.
 * Interrupting the effect terminates the worker. Also returns the size occt's heap reached.
 */
const runOcct = (bytes: Uint8Array, format: LocalCadFormat) =>
  Effect.callback<
    { readonly model: LocalCadModel; readonly heapBytes: number },
    LocalCadImportError
  >((resume) => {
    let settled = false;
    const settle = (
      result: Effect.Effect<
        { readonly model: LocalCadModel; readonly heapBytes: number },
        LocalCadImportError
      >,
    ) => {
      if (settled) return;
      settled = true;
      resume(result);
    };
    const unreadable = (detail: string) =>
      settle(
        Effect.logWarning("Local CAD tessellation failed", { detail: clip(detail, 2000) }).pipe(
          Effect.andThen(Effect.fail(new LocalCadImportError({ reason: "unreadable" }))),
        ),
      );
    // A private copy owns its whole buffer, so it can be transferred. `Buffer#slice` is a view,
    // and transferring its buffer would detach the caller's bytes or a pooled slab.
    const owned = new Uint8Array(bytes);
    const worker = new NodeWorkerThreads.Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { entry: OCCT_ENTRY, format, bytes: owned, params: TESSELLATION_PARAMS },
      transferList: [owned.buffer],
    });
    worker.on("message", (message: unknown) => {
      if (
        typeof message !== "object" ||
        message === null ||
        !("type" in message) ||
        message.type !== RESULT_TYPE
      )
        return;
      if ("ok" in message && message.ok === true && isModel(message))
        settle(
          Effect.succeed({
            model: { root: message.root, meshes: message.meshes },
            heapBytes:
              "heapBytes" in message && typeof message.heapBytes === "number"
                ? message.heapBytes
                : 0,
          }),
        );
      else
        unreadable(
          "error" in message
            ? String(message.error)
            : "The worker returned an unexpected model shape.",
        );
      void worker.terminate();
    });
    worker.once("error", (error) => unreadable(error.stack ?? error.message));
    // Covers a worker killed by WASM running out of memory, which posts nothing.
    worker.once("exit", (code) => unreadable(`The worker exited with code ${code}.`));
    return Effect.promise(() => worker.terminate()).pipe(Effect.asVoid);
  }).pipe(
    occtWorkers.withPermits(
      Math.min(
        OCCT_WORKER_PERMITS,
        WORKER_MAX_PERMITS,
        Math.max(1, Math.ceil(bytes.byteLength / WORKER_PERMIT_BYTES)),
      ),
    ),
  );

/**
 * Tessellates a whole STEP or IGES file with OpenCascade in one worker thread. The worker's heap
 * is capped at 2 GiB, which a STEP of about 45 MB fills, and the read is one thread, so
 * `tessellateLocalCad` splits large STEP files instead.
 */
export const tessellateWholeLocalCad = (bytes: Uint8Array, format: LocalCadFormat) =>
  runOcct(bytes, format).pipe(Effect.map(({ model }) => model));

/**
 * Tessellates one shard made by `splitStepGeometry`. Fails if occt rejects it, or if it filled
 * occt's heap, where OpenCascade drops the faces it cannot allocate and returns what is left.
 */
export const tessellateStepShard = (shard: Uint8Array) =>
  runOcct(shard, "step").pipe(
    Effect.flatMap(({ model, heapBytes }) =>
      heapBytes < OCCT_HEAP_MAX_BYTES
        ? Effect.succeed(model)
        : Effect.logWarning("Local CAD shard filled occt's heap", { heapBytes }).pipe(
            Effect.andThen(Effect.fail(new LocalCadImportError({ reason: "unreadable" }))),
          ),
    ),
  );

/** STEP files below this size tessellate whole: splitting them saves less than it costs. */
const SHARD_MIN_BYTES = 8 * 1024 ** 2;
/** About how many bytes of a STEP file each shard reads. */
const SHARD_TARGET_BYTES = 4 * 1024 ** 2;

const sameBytes = (a: ArrayBufferView, b: ArrayBufferView) =>
  Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
    Buffer.from(b.buffer, b.byteOffset, b.byteLength),
  );

/**
 * Joins the models of a file's shards (see `splitStepGeometry`) into the model one pass over the
 * whole file gives. Every shard has the same part tree and the same meshes in the same order, but
 * only its own bodies are real; the others are markers. Each mesh comes from the shard where it is
 * real. Returns null when the shards disagree about the tree or a mesh name, or when two shards
 * both hold different geometry for one mesh, so the caller falls back to the whole file.
 */
export const mergeShardModels = (shards: readonly LocalCadModel[]): LocalCadModel | null => {
  const [first] = shards;
  if (!first) return null;
  const tree = JSON.stringify(first.root);
  if (
    shards.some(
      (shard) => shard.meshes.length !== first.meshes.length || JSON.stringify(shard.root) !== tree,
    )
  )
    return null;
  const meshes: LocalCadMesh[] = [];
  for (let slot = 0; slot < first.meshes.length; slot += 1) {
    const candidates = shards.map((shard) => shard.meshes[slot]!);
    if (candidates.some((mesh) => mesh.name !== first.meshes[slot]!.name)) return null;
    const real = candidates.find((mesh) => !isStubMesh(mesh));
    // Geometry that is not a body, such as loose faces, is in every shard, and must be the same.
    if (
      candidates.some(
        (other) =>
          other !== real &&
          !isStubMesh(other) &&
          !(sameBytes(other.position, real!.position) && sameBytes(other.index, real!.index)),
      )
    )
      return null;
    // A body that no shard has real never meshed in any shard.
    meshes.push(
      real ?? {
        ...first.meshes[slot]!,
        faces: [],
        position: new Float32Array(),
        normal: null,
        index: new Uint32Array(),
      },
    );
  }
  return { root: first.root, meshes };
};

/**
 * Tessellates a STEP or IGES file. A large STEP file is split by body and tessellated in parallel
 * workers, which is several times faster and stays under occt's 2 GiB heap. See `StepShards.ts`.
 * A file the split cannot handle, a shard that fails (occt rejects it, or it fills occt's heap),
 * and shards that do not merge all log why and tessellate the whole file, as before the split.
 */
export const tessellateLocalCad = (
  bytes: Uint8Array,
  format: LocalCadFormat,
  options: {
    /**
     * Sees each shard's model as it finishes, while later shards still mesh, so a caller can start
     * work on the meshes that are real in it (`isStubMesh` is false). The merged model reuses those
     * mesh objects. Not called for a file tessellated whole, and stopped if the file falls back to
     * whole.
     */
    readonly onShard?: (shard: LocalCadModel) => Effect.Effect<void>;
    /** Tessellates shard `index`. Tests wrap `tessellateStepShard` to make one shard fail. */
    readonly tessellateShard?: (
      shard: Uint8Array,
      index: number,
    ) => Effect.Effect<LocalCadModel, LocalCadImportError>;
  } = {},
) => {
  if (format !== "step" || bytes.byteLength < SHARD_MIN_BYTES)
    return tessellateWholeLocalCad(bytes, format);
  const { onShard = () => Effect.void, tessellateShard = tessellateStepShard } = options;
  return Effect.suspend(() => {
    const split = splitStepGeometry(bytes, Math.ceil(bytes.byteLength / SHARD_TARGET_BYTES));
    if (!split) return tessellateWholeLocalCad(bytes, format);
    const { shards } = split;
    return Effect.gen(function* () {
      // `onShard` runs beside the remaining shards, not in a worker slot.
      const hooks: Fiber.Fiber<void>[] = [];
      const models = yield* Effect.forEach(
        shards,
        (shard, index) =>
          tessellateShard(shard, index).pipe(
            Effect.tapError(() =>
              Effect.logWarning("Local CAD shard failed; tessellating the whole file", {
                shard: index,
                shards: shards.length,
                bytes: shard.byteLength,
              }),
            ),
            Effect.tap((model) =>
              Effect.forkScoped(onShard(model)).pipe(Effect.map((hook) => hooks.push(hook))),
            ),
          ),
        // `occtWorkers` caps the workers across imports; this only stops one import from queuing
        // all its shards at once.
        { concurrency: OCCT_WORKER_PERMITS },
      );
      yield* Fiber.joinAll(hooks);
      const merged = mergeShardModels(models);
      if (!merged)
        yield* Effect.logWarning("Local CAD shards did not merge; tessellating the whole file");
      return merged;
    }).pipe(
      // Closing the scope stops the other shards and any `onShard` still running.
      Effect.scoped,
      // The failed shard is logged above. Its error says only "unreadable", like the whole file's.
      Effect.catchTag("LocalCadImportError", () => Effect.succeed(null)),
      Effect.flatMap((merged) =>
        merged ? Effect.succeed(merged) : tessellateWholeLocalCad(bytes, format),
      ),
    );
  });
};
