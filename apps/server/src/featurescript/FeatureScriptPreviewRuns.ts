import {
  CadCommentFixOption,
  CadCommentFixStep,
  FEATURESCRIPT_PREVIEW_STATUSES,
  FeatureScriptChanges,
  FeatureScriptCheck,
  FeatureScriptCheckResult,
  ThreadId,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/**
 * What an agent's preview for a chat leaves beside its artifacts as `run.json`: the scripts as they
 * ran, the base, the outcome and its checks (readings and definitions). `cad_comments_publish` reads it to attach the run as a
 * fix, so a fix carries what the server saw rather than the agent's account of it. Runs go with
 * their directory when newer ones prune it.
 */
export const FeatureScriptPreviewRun = Schema.Struct({
  runId: Schema.String,
  threadId: ThreadId,
  status: Schema.Literals(FEATURESCRIPT_PREVIEW_STATUSES),
  /** Every feature in order; the last is the previewed one. */
  steps: Schema.Array(CadCommentFixStep),
  base: CadCommentFixOption.fields.base,
  checks: Schema.Array(FeatureScriptCheckResult),
  /**
   * The checks as the agent wrote them, in the order of `checks`, so a fix can measure a newer
   * revision the same way. Runs recorded before have none.
   */
  measures: Schema.Array(FeatureScriptCheck).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  changes: Schema.NullOr(FeatureScriptChanges),
  /** The chat card's iso view, an attachment of the thread. */
  image: Schema.NullOr(Schema.String),
});
export type FeatureScriptPreviewRun = typeof FeatureScriptPreviewRun.Type;

/** Run directories are `<time>-<uuid>`; nothing else is a run, so a run id can't leave the folder. */
const RUN_ID = /^\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECORD = "run.json";
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(FeatureScriptPreviewRun));
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(FeatureScriptPreviewRun));

/** Where agent previews write their run directories. */
export const featureScriptRunsDirectory = (path: Path.Path, attachmentsDir: string) =>
  path.join(attachmentsDir, "featurescript-previews");

/** The services and folder a run record lives with; services resolve them once, at construction. */
export interface FeatureScriptRunStorage {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly attachmentsDir: string;
}

/** Writes `record` into its run directory. */
export const writeFeatureScriptPreviewRun = Effect.fn("writeFeatureScriptPreviewRun")(function* (
  { fs, path }: FeatureScriptRunStorage,
  directory: string,
  record: FeatureScriptPreviewRun,
) {
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(path.join(directory, RECORD), yield* encodeRecord(record));
});

/** A run's record and directory, or none when the id isn't a run or it was pruned. */
export const readFeatureScriptPreviewRun = Effect.fn("readFeatureScriptPreviewRun")(function* (
  { fs, path, attachmentsDir }: FeatureScriptRunStorage,
  runId: string,
) {
  if (!RUN_ID.test(runId)) return Option.none();
  const directory = path.join(featureScriptRunsDirectory(path, attachmentsDir), runId);
  return yield* fs.readFileString(path.join(directory, RECORD)).pipe(
    Effect.flatMap(decodeRecord),
    Effect.map((record) => Option.some({ record, directory })),
    Effect.orElseSucceed(() => Option.none()),
  );
});
