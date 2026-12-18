import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as LogLevel from "effect/LogLevel";
import * as References from "effect/References";

import * as ServerConfig from "./config.ts";
import { ServerLoggerLive } from "./serverLogger.ts";
import * as ErrorReports from "./telemetry/ErrorReports.ts";

const loggerLayer = (logLevel: LogLevel.LogLevel) =>
  ServerLoggerLive.pipe(
    Layer.provide(
      Layer.effect(
        ServerConfig.ServerConfig,
        ServerConfig.ServerConfig.pipe(Effect.map((config) => ({ ...config, logLevel }))),
      ),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-logger-test-" })),
  );

it.layer(NodeServices.layer)("ServerLoggerLive", (it) => {
  it.effect("takes the minimum log level from the server config", () =>
    Effect.gen(function* () {
      const warn = yield* References.MinimumLogLevel.pipe(Effect.provide(loggerLayer("Warn")));
      const debug = yield* References.MinimumLogLevel.pipe(Effect.provide(loggerLayer("Debug")));

      assert.strictEqual(warn, "Warn");
      assert.strictEqual(debug, "Debug");
    }),
  );

  it.effect("holds error logs for usage analytics and drops logs below the minimum level", () =>
    Effect.gen(function* () {
      ErrorReports.takeReports();

      yield* Effect.logWarning("server logger test warning").pipe(
        Effect.andThen(Effect.logError("server logger test failure")),
        Effect.provide(loggerLayer("Fatal")),
      );
      assert.deepStrictEqual(ErrorReports.takeReports(), []);

      yield* Effect.logError("server logger test failure").pipe(
        Effect.provide(loggerLayer("Error")),
      );
      assert.deepStrictEqual(
        ErrorReports.takeReports().map((held) => held.report.value),
        ["server logger test failure"],
      );
    }),
  );
});
