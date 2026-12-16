/**
 * The server's environment carries variables that give access to things an agent must not reach,
 * such as the socket that relays calls through the user's signed-in Onshape tab. Every process the
 * server starts runs code an agent controls, or runs with a shell an agent can use.
 *
 * Ways this can fail:
 * - A process spawned with no `env` at all inherits the variable from `process.env`.
 * - A process spawned with a partial `env` that extends the server's inherits it.
 * - A provider environment built from the default base (`mergeProviderInstanceEnvironment`,
 *   `makeClaudeEnvironment`) copies it, with or without instance variables on top.
 * - Only the Onshape socket is removed and the other server-only names stay.
 * - The filter removes too much: PATH, the Cadsense settings agents and their tools read, or a
 *   variable the user set on a provider instance.
 * - The server loses the value too, so the browser session stops working.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "./processRunner.ts";
import { makeClaudeEnvironment } from "./provider/Drivers/ClaudeHome.ts";
import { mergeProviderInstanceEnvironment } from "./provider/ProviderInstanceEnvironment.ts";
import * as ServerOnlyEnvironment from "./serverOnlyEnvironment.ts";

const SERVER_ONLY = {
  CADSENSE_ONSHAPE_SESSION_SOCKET: "/tmp/cadsense-test-onshape-session.sock",
  CADSENSE_BOOTSTRAP_FD: "3",
  CADSENSE_POC_ONSHAPE_CREDENTIAL_FILE: "/tmp/cadsense-test-onshape-key.json",
};
const KEPT = {
  CADSENSE_HOME: "/tmp/cadsense-test-home",
  CADSENSE_CHROMIUM_PATH: "/tmp/cadsense-test-chromium",
};

const decodeEnvironment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

/** Starts a real child the way the server does and returns the environment that child saw. */
const childEnvironment = (env?: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const runner = yield* ProcessRunner.ProcessRunner;
    const result = yield* runner.run({
      command: process.execPath,
      args: ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      ...(env === undefined ? {} : { env }),
    });
    return yield* decodeEnvironment(result.stdout);
  });

describe("server-only environment", () => {
  it.effect("keeps server-only variables out of every child and available to the server", () =>
    Effect.gen(function* () {
      const before = { ...process.env };
      Object.assign(process.env, SERVER_ONLY, KEPT);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const name of Object.keys({ ...SERVER_ONLY, ...KEPT })) {
            if (before[name] === undefined) delete process.env[name];
            else process.env[name] = before[name];
          }
        }),
      );

      // The guard: with it missing, a child sees everything the server has.
      expect(yield* childEnvironment()).toMatchObject(SERVER_ONLY);

      yield* Effect.gen(function* () {
        const instance = mergeProviderInstanceEnvironment([
          { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
        ]);
        const environments = {
          inherited: yield* childEnvironment(),
          extended: yield* childEnvironment({ CODEX_NON_INTERACTIVE: "1" }),
          provider: yield* childEnvironment(mergeProviderInstanceEnvironment(undefined)),
          instance: yield* childEnvironment(instance),
          claude: yield* childEnvironment(
            yield* makeClaudeEnvironment({ homePath: "/tmp/cadsense-test-claude" }, instance),
          ),
        };
        for (const [spawn, environment] of Object.entries(environments)) {
          for (const name of Object.keys(SERVER_ONLY))
            expect(environment, `${spawn} child saw ${name}`).not.toHaveProperty(name);
          expect(environment, spawn).toMatchObject(KEPT);
          expect(environment.PATH, spawn).toBe(process.env.PATH);
        }
        expect(environments.extended.CODEX_NON_INTERACTIVE).toBe("1");
        expect(environments.instance.OPENROUTER_API_KEY).toBe("sk-or-test");
        expect(environments.claude.OPENROUTER_API_KEY).toBe("sk-or-test");

        // The server still reads what it took, the way OnshapeTransport and the CLI read it.
        expect(yield* Config.string("CADSENSE_ONSHAPE_SESSION_SOCKET").pipe(Config.option)).toEqual(
          Option.some(SERVER_ONLY.CADSENSE_ONSHAPE_SESSION_SOCKET),
        );
        expect(yield* Config.int("CADSENSE_BOOTSTRAP_FD")).toBe(3);
        expect(yield* Config.string("CADSENSE_HOME")).toBe(KEPT.CADSENSE_HOME);
      }).pipe(Effect.provide(ServerOnlyEnvironment.layer));
    }).pipe(
      Effect.scoped,
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
  );
});
