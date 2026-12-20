// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off
// Generates first-turn thread titles for the home screen's starter prompts with a real Claude
// call through ClaudeTextGeneration, in an empty directory like a new project's managed
// workspace. Prints one line per prompt and writes titles.json to --out. --message replaces the
// starter prompts with one message of your own:
//   node apps/server/scripts/thread-title-probe.ts --project "Disc transfer" --out <dir>
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { layer as NodeServicesLayer } from "@effect/platform-node/NodeServices";
import { ClaudeSettings, ProviderInstanceId } from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { clip } from "@cadsense/shared/String";

import { makeClaudeTextGeneration } from "../src/textGeneration/ClaudeTextGeneration.ts";

// Copied from apps/web/src/components/chat/DraftHeroHeadline.tsx (STARTING_TASKS).
const STARTER_PROMPTS = [
  "Review this design and identify details that need attention. Explain your findings and reference the relevant parts.",
  "Walk me through this assembly and explain how its main components fit and work together.",
  "Help me plan a design change. Start by asking what I want to change and what constraints matter.",
];

const args = process.argv.slice(2);
const flagValue = (name: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const projectTitle = flagValue("--project");
const outDir = flagValue("--out") ?? NodePath.join(".cadsense", "title-probe", `${Date.now()}`);
const model = flagValue("--model") ?? "claude-opus-5-5";
const customMessage = flagValue("--message");
const claudeSettings = Schema.decodeUnknownSync(ClaudeSettings)({});

const program = Effect.gen(function* () {
  const textGeneration = yield* makeClaudeTextGeneration(claudeSettings, process.env);
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "title-probe-"));
  const results = yield* Effect.forEach(
    customMessage !== undefined ? [customMessage] : STARTER_PROMPTS,
    (message) =>
      textGeneration
        .generateThreadTitle({
          cwd,
          message,
          ...(projectTitle !== undefined ? { projectTitle } : {}),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model,
            options: [{ id: "effort", value: "medium" }],
          },
        })
        .pipe(Effect.map(({ title }) => ({ message, title }))),
    { concurrency: 3 },
  );
  for (const { message, title } of results)
    yield* Effect.log(`${title}  <=  ${clip(message, 40)}…`);
  NodeFS.mkdirSync(outDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(outDir, "titles.json"),
    JSON.stringify({ projectTitle, model, results }, null, 2),
  );
  yield* Effect.log(`wrote ${NodePath.join(outDir, "titles.json")}`);
});

Effect.runPromise(program.pipe(Effect.provide(NodeServicesLayer))).catch((error) => {
  console.error(error);
  process.exit(1);
});
