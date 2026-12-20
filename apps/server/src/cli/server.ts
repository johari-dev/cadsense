import * as Effect from "effect/Effect";
import { GlobalFlag } from "effect/unstable/cli";

import { ServerConfig } from "../config.ts";
import { claimServerStore } from "../persistence/Layers/Sqlite.ts";
import { runServer } from "../server.ts";
import { type CliServerFlags, resolveServerConfig } from "./config.ts";

export const runServerCommand = (flags: CliServerFlags) =>
  Effect.gen(function* () {
    const logLevel = yield* GlobalFlag.LogLevel;
    const config = yield* resolveServerConfig(flags, logLevel);
    // Before anything opens the store: a second server on it must not start at all, and a store
    // the older CadSense app left in the folder is moved aside instead of failing to migrate.
    yield* claimServerStore(config.dbPath).pipe(
      // The error opts out of runMain's report, so this line is all the user sees.
      Effect.catchTag("ServerStoreLockedError", (error) =>
        Effect.logError(error.message).pipe(Effect.andThen(Effect.fail(error))),
      ),
    );
    return yield* runServer.pipe(Effect.provideService(ServerConfig, config));
  }).pipe(Effect.scoped);
