// @effect-diagnostics nodeBuiltinImport:off - a fixture written with plain node:sqlite, like the old app wrote it.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";

/**
 * The migration history the older CadSense app (github.com/AadiJo/cadsense, v0.0.1 and v0.0.2)
 * recorded in the same `state.sqlite`. Ids 1-37 overlap this app's ids, but 3, 20-22 and 31-37
 * name other migrations, and this app's 35-37 never ran there.
 */
export const legacyMigrationNames = [
  "OrchestrationEvents",
  "OrchestrationCommandReceipts",
  "CheckpointDiffBlobs",
  "ProviderSessionRuntime",
  "Projections",
  "ProjectionThreadSessionRuntimeModeColumns",
  "ProjectionThreadMessageAttachments",
  "ProjectionThreadActivitySequence",
  "ProviderSessionRuntimeMode",
  "ProjectionThreadsRuntimeMode",
  "OrchestrationThreadCreatedRuntimeMode",
  "ProjectionThreadsInteractionMode",
  "ProjectionThreadProposedPlans",
  "ProjectionThreadProposedPlanImplementation",
  "ProjectionTurnsSourceProposedPlan",
  "CanonicalizeModelSelections",
  "ProjectionThreadsArchivedAt",
  "ProjectionThreadsArchivedAtIndex",
  "ProjectionSnapshotLookupIndexes",
  "AuthAccessManagement",
  "AuthSessionClientMetadata",
  "AuthSessionLastConnectedAt",
  "ProjectionThreadShellSummary",
  "BackfillProjectionThreadShellSummary",
  "CleanupInvalidProjectionPendingApprovals",
  "CanonicalizeModelSelectionOptions",
  "ProviderSessionRuntimeInstanceId",
  "ProjectionThreadSessionInstanceId",
  "ProjectionThreadDetailOrderingIndexes",
  "ProjectionThreadShellArchiveIndexes",
  "OnshapeWorkspaceIndex",
  "EnsureExternalContextJsonColumns",
  "ProjectionThreadReviews",
  "CadReviewRunClaims",
  "SettleTerminalProjectionTurns",
  "ClearSettledPendingTurnStarts",
  "ClearArchivedPendingTurnStarts",
] as const;

export interface WriteLegacyCadsenseStoreOptions {
  /** Leave the last write in `<dbPath>-wal` without checkpointing it, as a crashed app would. */
  readonly leaveWal?: boolean;
}

/**
 * Writes a small stand-in for an old CadSense `state.sqlite` at `dbPath`: its migration table and
 * the legacy Onshape tables whose `onshape_connections` makes this app's migration 47 fail. It
 * holds one connection row, so a test can tell the old data survived.
 *
 * With `leaveWal`, the connection row is only in the WAL. The write happens in a child process
 * that exits without closing the database, so the WAL stays beside the file.
 */
export const writeLegacyCadsenseStore = (
  dbPath: string,
  options: WriteLegacyCadsenseStoreOptions = {},
) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE effect_sql_migrations (
      migration_id integer PRIMARY KEY NOT NULL,
      created_at datetime NOT NULL DEFAULT current_timestamp,
      name VARCHAR(255) NOT NULL
    );
    CREATE TABLE onshape_connections (
      connection_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      access_key_id TEXT NOT NULL,
      secret_key_ciphertext BLOB,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE onshape_index_runs (run_id TEXT PRIMARY KEY, connection_id TEXT NOT NULL);
    CREATE TABLE onshape_entities (entity_id TEXT PRIMARY KEY, connection_id TEXT NOT NULL);
    CREATE VIRTUAL TABLE onshape_entity_search USING fts5(entity_id, name);
    CREATE TABLE onshape_thread_contexts (thread_id TEXT PRIMARY KEY, context_json TEXT);
  `);
  const insert = db.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)");
  legacyMigrationNames.forEach((name, index) => insert.run(index + 1, name));
  const connectionRow = `INSERT INTO onshape_connections VALUES
    ('onshape_1', 'Team CAD', 'https://cad.onshape.com', 'legacy-key', NULL, '2026-07-01', '2026-07-01')`;
  db.close();
  if (options.leaveWal !== true) {
    const reopened = new NodeSqlite.DatabaseSync(dbPath);
    reopened.exec(connectionRow);
    reopened.close();
    return;
  }
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA wal_autocheckpoint = 0");
    db.exec(process.argv[2]);
    process.exit(0);
  `;
  const result = NodeChildProcess.spawnSync(process.execPath, [
    "-e",
    script,
    dbPath,
    connectionRow,
  ]);
  if (result.status !== 0) throw new Error(`Writing the legacy WAL failed: ${result.stderr}`);
};
