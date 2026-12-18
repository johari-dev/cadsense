// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";
import * as Effect from "effect/Effect";

// The packaged desktop app turns this cache on with a `--require` preload
// (apps/desktop/src/compileCache.ts). Windows force-kills the backend on quit,
// so write the cache to disk after startup instead of waiting for exit.
// A no-op when caching is off, which includes dev and standalone launches.
export const flushCompileCache = Effect.try(() => NodeModule.flushCompileCache()).pipe(
  Effect.ignore,
);
