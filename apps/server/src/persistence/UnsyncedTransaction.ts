import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Connection } from "effect/unstable/sql/SqlConnection";

/**
 * Like `sql.withTransaction`, but the commit does not wait for the disk (`synchronous = NORMAL`
 * instead of SQLite's default FULL). The wait takes milliseconds and blocks the server's only
 * thread, so use this for frequent writes that are fine to lose.
 *
 * A crash of this process loses nothing. A power cut or OS crash can lose these commits, back to
 * the last ordinary one, but cannot corrupt the store: every ordinary commit syncs the whole WAL,
 * including the unsynced commits before it. Never use this for a write that something outside the
 * database relies on, such as a request about to be sent or a file about to be deleted.
 *
 * SQLite only changes the setting between transactions. It is set and restored while this
 * transaction holds the connection, so no other write commits under it. The Bun client can let a
 * statement into another fiber's transaction (see the permit in NodeSqliteClient.ts), so on Bun
 * this is an ordinary transaction.
 */
export const makeWithUnsyncedTransaction = (
  sql: SqlClient.SqlClient,
): SqlClient.SqlClient["withTransaction"] => {
  if (process.versions.bun !== undefined) return sql.withTransaction;
  const run = (connection: Connection, statement: string) =>
    Effect.asVoid(connection.executeUnprepared(statement, [], undefined));
  // Retries for as long as it takes: this transaction still holds the connection, so no ordinary
  // write can run until its commit would sync again.
  const syncAgain = (connection: Connection) =>
    run(connection, "PRAGMA synchronous = FULL").pipe(
      Effect.tapError((error) => Effect.logError("could not restore full database sync", error)),
      Effect.retry(Schedule.spaced("100 millis")),
      Effect.orDie,
    );
  return SqlClient.makeWithTransaction({
    transactionService: sql.transactionService,
    spanAttributes: [["db.system.name", "sqlite"]],
    acquireConnection: Effect.flatMap(Scope.make(), (scope) =>
      Effect.map(Scope.provide(sql.reserve, scope), (connection) => [scope, connection] as const),
    ),
    begin: (connection) =>
      Effect.andThen(run(connection, "PRAGMA synchronous = NORMAL"), run(connection, "BEGIN")),
    // A refused COMMIT leaves the transaction open, and the setting can't change inside one.
    commit: (connection) =>
      run(connection, "COMMIT").pipe(
        Effect.onError(() => Effect.ignore(run(connection, "ROLLBACK"))),
        Effect.ensuring(syncAgain(connection)),
      ),
    rollback: (connection) => Effect.ensuring(run(connection, "ROLLBACK"), syncAgain(connection)),
    savepoint: (connection, id) => run(connection, `SAVEPOINT effect_sql_${id}`),
    rollbackSavepoint: (connection, id) =>
      run(connection, `ROLLBACK TO SAVEPOINT effect_sql_${id}`),
  });
};
