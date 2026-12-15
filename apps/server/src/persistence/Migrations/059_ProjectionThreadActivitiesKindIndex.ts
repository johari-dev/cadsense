import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Index for reading one thread's activities of a few kinds. The thread shell
 * summary reads only the user-input lifecycle kinds on every session change
 * and user message; without this index that read walks every activity row of
 * the thread, most of which are tool activity.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_thread_kind
    ON projection_thread_activities(thread_id, kind)
  `;
});
