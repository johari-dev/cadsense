import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import { runMigrations } from "../Migrations.ts";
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
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `Another Cadsense server is already running on ${this.stateDir}. Two servers on one data folder corrupt it. Stop the other server, or start this one with a different --base-dir.`;
  }
}

/**
 * Makes the calling server the only one on the store at `dbPath`, until its scope closes. A second
 * server fails with `ServerStoreLockedError` instead of interleaving event streams in one database.
 *
 * The lock is an open write transaction on a lock database beside the store, so the operating
 * system holds it and releases it when the process ends, however it ends. It briefly waits for a
 * server that is still shutting down. Other processes that only open the store, such as
 * `cadsense mcp`, neither take the lock nor wait for it.
 */
export const acquireServerStoreLock = Effect.fn("acquireServerStoreLock")(function* (
  dbPath: string,
) {
  const path = yield* Path.Path;
  const locked = new ServerStoreLockedError({ stateDir: path.dirname(dbPath) });
  const context = yield* Layer.build(
    makeRuntimeSqliteLayer({ filename: `${dbPath}.server-lock` }),
  ).pipe(Effect.mapError(() => locked));
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* sql`BEGIN EXCLUSIVE`.pipe(
    Effect.retry({ times: 8, schedule: Schedule.spaced("250 millis") }),
    Effect.mapError(() => locked),
  );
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
