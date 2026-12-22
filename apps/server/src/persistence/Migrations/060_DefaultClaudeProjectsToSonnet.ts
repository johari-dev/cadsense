import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Projects created while Cadsense inherited the manifest's Claude default (Fable 5.1) get the
// Cadsense default. Onboarding stored that default without options, so a selection that carries
// options was chosen by hand and stays. A null default would not do: new threads would pick
// whatever provider is ready, not Claude. "sonnet" is the manifest's alias for the newest Sonnet;
// when the installed Claude Code is too old for that one, the web uses the default model instead.
const claudeSonnetSelection = JSON.stringify({ instanceId: "claudeAgent", model: "sonnet" });

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    UPDATE projection_projects
    SET default_model_selection_json = ${claudeSonnetSelection}
    WHERE json_extract(default_model_selection_json, '$.instanceId') = 'claudeAgent'
      AND json_extract(default_model_selection_json, '$.model') = 'claude-fable-5-1'
      AND json_type(default_model_selection_json, '$.options') IS NULL
  `;

  yield* sql`
    UPDATE orchestration_events
    SET payload_json = json_set(
      payload_json,
      '$.defaultModelSelection',
      json(${claudeSonnetSelection})
    )
    WHERE event_type IN ('project.created', 'project.meta-updated')
      AND json_extract(payload_json, '$.defaultModelSelection.instanceId') = 'claudeAgent'
      AND json_extract(payload_json, '$.defaultModelSelection.model') = 'claude-fable-5-1'
      AND json_type(payload_json, '$.defaultModelSelection.options') IS NULL
  `;
});
