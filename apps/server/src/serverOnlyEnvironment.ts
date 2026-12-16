import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * Environment variables meant for the server process alone. Agents, their tools and every other
 * child inherit `process.env`, and an agent with a shell can use whatever it finds there, so
 * these must never reach a child.
 *
 * This is a denylist because agents and their tools need the rest of the environment: PATH, HOME,
 * provider API keys, and Cadsense settings such as CADSENSE_HOME and CADSENSE_CHROMIUM_PATH. Add
 * a name here when the server starts to receive something that grants access.
 */
export const SERVER_ONLY_ENVIRONMENT_NAMES = [
  // The socket that relays HTTP calls through the user's signed-in Onshape tab. Anything that can
  // open it acts as the user in Onshape.
  "CADSENSE_ONSHAPE_SESSION_SOCKET",
  // The descriptor the desktop sends the bootstrap token on. The number is no secret, but a
  // Cadsense server an agent starts would read its own descriptor of that number as a bootstrap.
  "CADSENSE_BOOTSTRAP_FD",
  // Set for the browser extension's host, which passes its whole environment on: the path of a
  // file holding an Onshape API key.
  "CADSENSE_POC_ONSHAPE_CREDENTIAL_FILE",
] as const;

/**
 * Removes the server-only variables from `env` and returns the ones that were set. Run on
 * `process.env` before the first spawn, every child the server starts lacks them, however that
 * spawn builds its environment.
 */
export function takeServerOnlyEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const taken: Record<string, string> = {};
  for (const name of SERVER_ONLY_ENVIRONMENT_NAMES) {
    const value = env[name];
    if (value !== undefined) taken[name] = value;
    delete env[name];
  }
  return taken;
}

/**
 * Takes the server-only variables out of `process.env` and keeps them readable through `Config`,
 * which is how the server reads them. `bin.ts` provides it around every command, so it runs
 * before anything spawns.
 */
export const layer = Layer.unwrap(
  Effect.sync(() =>
    ConfigProvider.layerAdd(
      ConfigProvider.fromEnv({ env: takeServerOnlyEnvironment(process.env) }),
    ),
  ),
);
