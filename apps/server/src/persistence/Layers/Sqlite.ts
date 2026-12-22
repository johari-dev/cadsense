import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { SERVER_STORE_LOCKED_EXIT_CODE } from "@cadsense/contracts";

import { findMismatchedMigration, runMigrations } from "../Migrations.ts";
import { ServerConfig } from "../../config.ts";

type RuntimeSqliteLayerConfig = {
  readonly filename: string;
  readonly spanAttributes?: Record<string, unknown>;
};

type Loader = {
  layer: (config: RuntimeSqliteLayerConfig) => Layer.Layer<SqlClient.SqlClient, SqlError>;
};
const defaultSqliteClientLoaders = {
  bun: () => import("@effect/sql-sqlite-bun/SqliteClient"),
  node: () => import("../NodeSqliteClient.ts"),
} satisfies Record<string, () => Promise<Loader>>;

const makeRuntimeSqliteLayer = Effect.fn("makeRuntimeSqliteLayer")(function* (
  config: RuntimeSqliteLayerConfig,
) {
  const runtime = process.versions.bun !== undefined ? "bun" : "node";
  const loader = defaultSqliteClientLoaders[runtime];
  const clientModule = yield* Effect.promise<Loader>(loader);
  return clientModule.layer(config);
}, Layer.unwrap);

const setup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    yield* sql`PRAGMA journal_mode = WAL;`;
    // Commits run on the server's only thread, up to 60 a second per streaming reply, and SQLite's
    // default (FULL) waits for the disk on each one. NORMAL syncs at WAL checkpoints instead. A
    // power cut or OS crash can lose the latest commits but cannot corrupt the store, and a crash
    // of this process loses nothing.
    yield* sql`PRAGMA synchronous = NORMAL;`;
    yield* runMigrations();
  }),
);

export const makeSqlitePersistenceLive = Effect.fn("makeSqlitePersistenceLive")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

  return Layer.provideMerge(
    setup,
    makeRuntimeSqliteLayer({
      filename: dbPath,
      spanAttributes: {
        "db.name": path.basename(dbPath),
        "service.name": "cadsense-server",
      },
    }),
  );
}, Layer.unwrap);

export class ServerStoreLockedError extends Schema.TaggedErrorClass<ServerStoreLockedError>()(
  "ServerStoreLockedError",
  { stateDir: Schema.String, holderPid: Schema.UndefinedOr(Schema.Int) },
) {
  // The desktop app reads this code to tell the user rather than restart in a crash loop.
  override readonly [Runtime.errorExitCode] = SERVER_STORE_LOCKED_EXIT_CODE;
  // The CLI prints the message on its own line; runMain's report would bury it in a stack trace.
  override readonly [Runtime.errorReported] = false;

  override get message(): string {
    const holder = this.holderPid === undefined ? "" : ` (PID ${this.holderPid})`;
    return `Another Cadsense server${holder} is already using the data folder ${this.stateDir}. Two servers on one folder corrupt it, so this one did not start. Stop the other server, or give this one its own folder with --base-dir (the dev runner takes --home-dir).`;
  }
}

/** `kill(pid, 0)` sends no signal. It throws ESRCH for a dead PID and EPERM for a live one. */
const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/**
 * Makes the calling server the only one on the store at `dbPath`, until its scope closes. A second
 * server fails with `ServerStoreLockedError` instead of interleaving event streams in one database.
 *
 * The lock is an open write transaction on a lock database beside the store, so the operating
 * system holds it and releases it when the process ends, however it ends. It briefly waits for a
 * server that is still shutting down. Other processes that only open the store, such as
 * `cadsense mcp`, neither take the lock nor wait for it.
 *
 * The holder's PID goes in a file beside the lock, for the error a second server shows. Only the
 * holder writes it, after taking the lock, and a reader names the PID only while it is alive, so
 * the file a killed server leaves behind is never reported.
 */
export const acquireServerStoreLock = Effect.fn("acquireServerStoreLock")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockPath = `${dbPath}.server-lock`;
  const pidPath = `${lockPath}.pid`;
  const context = yield* Layer.build(makeRuntimeSqliteLayer({ filename: lockPath }));
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* sql`BEGIN EXCLUSIVE`.pipe(
    Effect.retry({ times: 8, schedule: Schedule.spaced("250 millis") }),
    Effect.catch(() =>
      fs.readFileString(pidPath).pipe(
        Effect.map((text) => Number(text.trim())),
        Effect.map((pid) =>
          Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid) ? pid : undefined,
        ),
        Effect.orElseSucceed(() => undefined),
        Effect.flatMap((holderPid) =>
          Effect.fail(new ServerStoreLockedError({ stateDir: path.dirname(dbPath), holderPid })),
        ),
      ),
    ),
  );
  // Write then rename, so a reader never sees a partly written PID. The PID only improves the
  // message, so failing to record it does not stop the server.
  const tempPath = `${pidPath}.${process.pid}`;
  yield* fs
    .writeFileString(tempPath, String(process.pid))
    .pipe(Effect.andThen(fs.rename(tempPath, pidPath)), Effect.ignore);
});

/** The migration history recorded in the store at `dbPath`; empty when it has none yet. */
const readAppliedMigrations = (dbPath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'`;
    if (tables.length === 0) return [];
    return yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM effect_sql_migrations`;
  }).pipe(Effect.provide(makeRuntimeSqliteLayer({ filename: dbPath })));

/**
 * Moves the store at `dbPath` aside when its migration history came from other code, so the
 * server starts on a fresh store instead of failing the same migration on every start. The older
 * CadSense app used the same data folder and recorded ids 1-37 under other names, so migration 47
 * met its own `onshape_connections` table. A store with this app's history, even one that is
 * behind, is never touched.
 *
 * The store keeps its `-wal` and `-shm` files under the backup's name: a WAL left beside a fresh
 * store would be replayed into it. The backup is `<name>.legacy-<UTC time>.sqlite` in the same
 * folder, with `-2`, `-3`, ... when that name is taken. Nothing deletes it.
 */
const setAsideForeignStore = Effect.fn("setAsideForeignStore")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(dbPath))) return;
  // Reading through SQLite includes writes still in the WAL. Closing checkpoints them.
  const mismatch = findMismatchedMigration(yield* readAppliedMigrations(dbPath));
  if (mismatch === undefined) return;

  const { dir, name, ext } = path.parse(dbPath);
  const stamp = DateTime.formatIso(yield* DateTime.now).replace(/[-:]|\.\d+/g, "");
  const sidecars = ["-wal", "-shm"];
  let backupPath = path.join(dir, `${name}.legacy-${stamp}${ext}`);
  for (let attempt = 2; ; attempt++) {
    const taken = yield* Effect.forEach([backupPath, ...sidecars.map((s) => backupPath + s)], (p) =>
      fs.exists(p),
    );
    if (!taken.includes(true)) break;
    backupPath = path.join(dir, `${name}.legacy-${stamp}-${attempt}${ext}`);
  }

  // Sidecars first: if the store itself then fails to move, they go back beside it.
  const moved: Array<string> = [];
  for (const sidecar of sidecars) {
    if (!(yield* fs.exists(dbPath + sidecar))) continue;
    yield* fs.rename(dbPath + sidecar, backupPath + sidecar);
    moved.push(sidecar);
  }
  yield* fs
    .rename(dbPath, backupPath)
    .pipe(
      Effect.tapError(() =>
        Effect.forEach(moved, (sidecar) =>
          fs.rename(backupPath + sidecar, dbPath + sidecar).pipe(Effect.ignore),
        ),
      ),
    );
  yield* Effect.logWarning(
    `The data folder held a database from another version of CadSense (migration ${mismatch.id} is ${mismatch.appliedName} there, ${mismatch.codeName} here). Moved it to ${backupPath} and started a fresh database.`,
  );
});

/**
 * Makes the calling server the owner of the store at `dbPath` until its scope closes: takes the
 * store lock (see `acquireServerStoreLock`), then moves aside a store another app left there (see
 * `setAsideForeignStore`). The server calls this before anything opens the store. Moving the store
 * only under the lock means no running server has it open. The lock files stay where they are.
 */
export const claimServerStore = Effect.fn("claimServerStore")(function* (dbPath: string) {
  yield* acquireServerStoreLock(dbPath);
  yield* setAsideForeignStore(dbPath);
});

export const SqlitePersistenceMemory = Layer.provideMerge(
  setup,
  makeRuntimeSqliteLayer({ filename: ":memory:" }),
);

export const layerConfig = Layer.unwrap(
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    return makeSqlitePersistenceLive(dbPath);
  }),
);
