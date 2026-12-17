// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  SqlitePersistenceMemory,
  acquireServerStoreLock,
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
