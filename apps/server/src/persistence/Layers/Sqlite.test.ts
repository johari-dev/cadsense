// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { migrationManifest, runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { writeLegacyCadsenseStore } from "../testFixtures/legacyCadsenseStore.ts";
import {
  SqlitePersistenceMemory,
  acquireServerStoreLock,
  claimServerStore,
  makeSqlitePersistenceLive,
} from "./Sqlite.ts";

const lockHolderSource = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("BEGIN IMMEDIATE");
process.stdout.write("locked\\n");
setTimeout(() => {
  db.exec("COMMIT");
  db.close();
}, Number(process.argv[2]));
`;

const spawnWriteLockHolder = (dbPath: string, holdMs: number) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        const holder = NodeChildProcess.spawn(
          process.execPath,
          ["-e", lockHolderSource, dbPath, String(holdMs)],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        holder.stdout.once("data", () => resolve());
        holder.on("error", reject);
        holder.on("exit", () =>
          reject(new Error("lock holder exited before acquiring the write lock")),
        );
      }),
  );

it.effect("waits out a concurrent writer instead of failing with SQLITE_BUSY", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-sqlite-busy-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE busy_probe(id INTEGER PRIMARY KEY)`;
    yield* spawnWriteLockHolder(dbPath, 300);
    yield* sql`INSERT INTO busy_probe(id) VALUES (${1})`;
    const rows = yield* sql<{ readonly id: number }>`SELECT id FROM busy_probe`;
    assert.deepEqual([...rows], [{ id: 1 }]);
  }).pipe(
    Effect.provide(makeSqlitePersistenceLive(dbPath).pipe(Layer.provide(NodeServices.layer))),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("applies busy_timeout in the shared persistence setup", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly timeout: number }>`PRAGMA busy_timeout`;
    assert.equal(rows[0]?.timeout, 5000);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

/**
 * A process that holds the server lock of a store the way a running server does, and exits on its
 * own after `releaseAfterMs`, like a server finishing its shutdown.
 */
const spawnServerLockHolder = (dbPath: string, releaseAfterMs?: number) =>
  Effect.promise(
    () =>
      new Promise<NodeChildProcess.ChildProcess>((resolve, reject) => {
        const holder = NodeChildProcess.spawn(
          process.execPath,
          [
            "-e",
            `const { DatabaseSync } = require("node:sqlite");
             const db = new DatabaseSync(process.argv[1]);
             db.exec("BEGIN EXCLUSIVE");
             process.stdout.write("locked\\n");
             const releaseAfterMs = Number(process.argv[2]);
             if (releaseAfterMs > 0) setTimeout(() => process.exit(0), releaseAfterMs);
             else setInterval(() => {}, 1000);`,
            `${dbPath}.server-lock`,
            String(releaseAfterMs ?? 0),
          ],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        holder.stdout.once("data", () => resolve(holder));
        holder.on("error", reject);
      }),
  );

/** The PID of a process that has already exited. */
const deadPid = Effect.promise(
  () =>
    new Promise<number>((resolve, reject) => {
      const child = NodeChildProcess.spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      child.once("exit", () => (child.pid === undefined ? reject() : resolve(child.pid)));
    }),
);

const killAndWait = (child: NodeChildProcess.ChildProcess) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      }),
  );

it.live("admits one server per store, and the next one once it stops", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-server-lock-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      yield* acquireServerStoreLock(dbPath);
      const second = yield* acquireServerStoreLock(dbPath).pipe(Effect.scoped, Effect.flip);
      assert.equal(second._tag, "ServerStoreLockedError");
      // The message names the folder and the holder, which recorded its PID beside the lock.
      assert.include(second.message, tempDir);
      assert.include(second.message, `(PID ${process.pid})`);
      // Processes that only open the store, such as the CLI, are not locked out.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE lock_probe(id INTEGER PRIMARY KEY)`;
      }).pipe(Effect.provide(makeSqlitePersistenceLive(dbPath)));
    }).pipe(Effect.scoped);
    yield* acquireServerStoreLock(dbPath).pipe(Effect.scoped);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.live("refuses a store another process serves, until that process is killed", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-server-lock-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    const holder = yield* spawnServerLockHolder(dbPath);
    // A PID file left by a server that was killed earlier must not be reported as the holder.
    NodeFS.writeFileSync(`${dbPath}.server-lock.pid`, String(yield* deadPid));
    const refused = yield* acquireServerStoreLock(dbPath).pipe(Effect.scoped, Effect.flip);
    assert.equal(refused._tag, "ServerStoreLockedError");
    assert.notInclude(refused.message, "PID");

    // A crash releases the lock: nothing has to clean up after a killed server.
    yield* killAndWait(holder);
    yield* acquireServerStoreLock(dbPath).pipe(Effect.scoped);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.live("waits for a server that is still shutting down", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-server-lock-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    yield* spawnServerLockHolder(dbPath, 1_000);
    yield* acquireServerStoreLock(dbPath).pipe(Effect.scoped);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

/*
 * A store left by the older CadSense app, which used the same data folder, records migration ids
 * this app also uses, under other names. Migrating it fails, and the server exits on every start.
 * `claimServerStore` moves such a store aside before anything migrates it. Ways that can go wrong:
 *
 *   1. This app's own store that is behind by N migrations is moved instead of migrated.
 *   2. This app's own current store is moved, or the check leaves anything new beside it.
 *   3. A foreign store is migrated and fails, or moved without its data, or deleted.
 *   4. An empty file (0 bytes, a store nothing wrote yet) is treated as foreign.
 *   5. A server that does not hold the lock moves the store out from under the one that does.
 *   6. A foreign store's WAL stays behind, and SQLite replays it into the fresh store, or the
 *      backup loses the writes that were only in the WAL.
 *   7. A backup from an earlier start in the same second is overwritten.
 *   8. The lock files beside the store move with it, and a second server is no longer refused.
 */

const withTempStore = <A, E, R>(body: (dbPath: string, dir: string) => Effect.Effect<A, E, R>) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-foreign-store-"));
  return body(NodePath.join(dir, "state.sqlite"), dir).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
  );
};

/** Opens the store the way the server does after claiming it: migrations run to the latest. */
const migrateStore = (dbPath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly name: string }>`
      SELECT name FROM effect_sql_migrations ORDER BY migration_id`;
    return rows.map((row) => row.name);
  }).pipe(Effect.provide(makeSqlitePersistenceLive(dbPath)));

const readRows = (dbPath: string, query: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(query).all();
  } finally {
    db.close();
  }
};

const legacyFiles = (dir: string) =>
  NodeFS.readdirSync(dir)
    .filter((name) => name.startsWith("state.legacy-"))
    .toSorted();

const latestName = migrationManifest.at(-1)?.[1];

it.live("migrates this app's own store that is behind, without moving it", () =>
  withTempStore((dbPath, dir) =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 46 });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE own_probe(id INTEGER PRIMARY KEY)`;
        yield* sql`INSERT INTO own_probe(id) VALUES (${7})`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      yield* claimServerStore(dbPath).pipe(Effect.scoped);
      const names = yield* migrateStore(dbPath);
      assert.equal(names.at(-1), latestName);
      assert.deepEqual(readRows(dbPath, "SELECT id FROM own_probe"), [{ id: 7 }]);
      assert.deepEqual(legacyFiles(dir), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("leaves this app's own current store and an empty file where they are", () =>
  withTempStore((dbPath, dir) =>
    Effect.gen(function* () {
      yield* migrateStore(dbPath);
      const before = NodeFS.readdirSync(dir).toSorted();
      yield* claimServerStore(dbPath).pipe(Effect.scoped);
      // Only the lock files are new.
      assert.deepEqual(
        NodeFS.readdirSync(dir)
          .filter((name) => !name.includes(".server-lock"))
          .toSorted(),
        before,
      );
      assert.deepEqual(legacyFiles(dir), []);

      NodeFS.rmSync(dir, { recursive: true, force: true });
      NodeFS.mkdirSync(dir);
      NodeFS.writeFileSync(dbPath, "");
      yield* claimServerStore(dbPath).pipe(Effect.scoped);
      assert.deepEqual(legacyFiles(dir), []);
      assert.equal((yield* migrateStore(dbPath)).at(-1), latestName);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("moves a store from the older CadSense app aside, WAL included, and starts fresh", () =>
  withTempStore((dbPath, dir) =>
    Effect.gen(function* () {
      writeLegacyCadsenseStore(dbPath, { leaveWal: true });
      assert.isTrue(NodeFS.existsSync(`${dbPath}-wal`));

      yield* Effect.gen(function* () {
        yield* claimServerStore(dbPath);
        // The lock stays with the store's path: a second server is still refused.
        const second = yield* claimServerStore(dbPath).pipe(Effect.scoped, Effect.flip);
        assert.equal(second._tag, "ServerStoreLockedError");
        assert.isTrue(NodeFS.existsSync(`${dbPath}.server-lock`));
        assert.isTrue(NodeFS.existsSync(`${dbPath}.server-lock.pid`));

        const backups = legacyFiles(dir);
        assert.equal(backups.length, 1);
        const backup = NodePath.join(dir, backups[0] ?? "");
        assert.match(backups[0] ?? "", /^state\.legacy-\d{8}T\d{6}Z\.sqlite$/);
        assert.isFalse(NodeFS.existsSync(dbPath));
        assert.isFalse(NodeFS.existsSync(`${dbPath}-wal`));
        assert.isFalse(NodeFS.existsSync(`${dbPath}-shm`));
        // The backup holds the old data, including the write that was only in the WAL.
        assert.deepEqual(readRows(backup, "SELECT connection_id FROM onshape_connections"), [
          { connection_id: "onshape_1" },
        ]);
        assert.equal(
          readRows(backup, "SELECT name FROM effect_sql_migrations WHERE migration_id = 35")[0]
            ?.name,
          "SettleTerminalProjectionTurns",
        );

        const names = yield* migrateStore(dbPath);
        assert.deepEqual(
          names,
          migrationManifest.map(([, name]) => name),
        );
      }).pipe(Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live("leaves a foreign store alone while another server holds the lock", () =>
  withTempStore((dbPath, dir) =>
    Effect.gen(function* () {
      writeLegacyCadsenseStore(dbPath);
      const holder = yield* spawnServerLockHolder(dbPath);
      const refused = yield* claimServerStore(dbPath).pipe(Effect.scoped, Effect.flip);
      assert.equal(refused._tag, "ServerStoreLockedError");
      assert.isTrue(NodeFS.existsSync(dbPath));
      assert.deepEqual(legacyFiles(dir), []);
      yield* killAndWait(holder);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

// it.effect runs on a test clock that starts at the epoch, so the backup name is known.
it.effect("never overwrites an earlier backup with the same name", () =>
  withTempStore((dbPath, dir) =>
    Effect.gen(function* () {
      const taken = NodePath.join(dir, "state.legacy-19700101T000000Z.sqlite");
      NodeFS.writeFileSync(taken, "earlier backup");
      writeLegacyCadsenseStore(dbPath);
      yield* claimServerStore(dbPath).pipe(Effect.scoped);
      assert.equal(NodeFS.readFileSync(taken, "utf8"), "earlier backup");
      assert.deepEqual(legacyFiles(dir), [
        "state.legacy-19700101T000000Z-2.sqlite",
        "state.legacy-19700101T000000Z.sqlite",
      ]);
      assert.isFalse(NodeFS.existsSync(dbPath));
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);
