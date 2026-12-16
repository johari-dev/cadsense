/**
 * One-click provider setup behind onboarding and the providers settings
 * page: install a missing CLI, run the CLI's own browser sign-in, or sign
 * out (say, when the CLI can no longer refresh its access token).
 *
 * Each driver supplies the exact commands for its instance through
 * `ServerProviderShape.setupCommands`, so sign-in and sign-out run with the
 * same environment (CODEX_HOME, CLAUDE_CONFIG_DIR) the instance reads
 * credentials from. While a command runs, and after it fails, the registry publishes its
 * state on the instance's snapshot. After a command succeeds the runner
 * re-probes the instance and returns the fresh snapshots. Each finished install
 * or sign-in counts toward usage analytics as ok or failed; sign-outs do not count.
 *
 * @module providerSetup
 */
import {
  ServerProviderSetupError,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSetupAction,
  type ServerProviderSetupInput,
  type ServerProviderUpdatedPayload,
} from "@cadsense/contracts";
import { CommandResolutionCache, resolveSpawnCommand } from "@cadsense/shared/shell";
import { clip } from "@cadsense/shared/String";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
import type { DailyCounter } from "../telemetry/AnalyticsEvents.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { makeProviderSignIns, type SignInCommand } from "./providerSignIn.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";

export interface ProviderSetupCommand {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  /** Full environment for the child. Omit to inherit the server's. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/** One command per setup action, run with the instance's own environment. */
export type ProviderSetupCommands = {
  readonly signIn: SignInCommand;
  readonly install: ProviderSetupCommand;
  readonly signOut: ProviderSetupCommand;
};

/**
 * A vendor's standalone install script. Each one downloads a native binary,
 * so installing needs no Node or npm, only the shell the OS already has.
 */
export interface InstallScript {
  /** macOS and Linux: fetched with curl and piped into `shell`. */
  readonly posix: { readonly url: string; readonly shell: "sh" | "bash" };
  /** Windows: run in PowerShell with `irm <url> | iex`. */
  readonly windowsUrl: string;
  /** Full environment for the script. Omit to inherit the server's. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/** The command that runs a vendor install script on `platform`. */
export function installScriptCommand(
  platform: NodeJS.Platform,
  script: InstallScript,
): ProviderSetupCommand {
  if (platform === "win32") {
    return {
      executable: "powershell",
      // -NonInteractive makes a stray Read-Host fail instead of hanging.
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `irm ${script.windowsUrl} | iex`,
      ],
      env: script.env,
    };
  }
  return {
    executable: "bash",
    // pipefail turns a failed download into a failed install, not an empty
    // script that exits 0. The URL goes in as $1 so it needs no quoting.
    args: [
      "-c",
      `set -o pipefail; curl -fsSL "$1" | ${script.posix.shell}`,
      "bash",
      script.posix.url,
    ],
    env: script.env,
  };
}

const INSTALL_TIMEOUT = Duration.minutes(5);
// Sign-in waits for the user to finish in the browser.
const SIGN_IN_TIMEOUT = Duration.minutes(10);
// `claude auth logout` keeps retrying to revoke the token for about 2.5
// minutes when Anthropic is unreachable, and only then deletes it.
const SIGN_OUT_TIMEOUT = Duration.minutes(5);

const ACTION_LABELS = {
  install: "Install",
  signIn: "Sign-in",
  signOut: "Sign-out",
} satisfies Record<ServerProviderSetupAction, string>;
const ACTION_TIMEOUTS = {
  install: INSTALL_TIMEOUT,
  signIn: SIGN_IN_TIMEOUT,
  signOut: SIGN_OUT_TIMEOUT,
} satisfies Record<ServerProviderSetupAction, Duration.Duration>;
const FAILURE_COUNTERS = {
  install: "provider_installs_failed",
  signIn: "provider_signins_failed",
  signOut: null,
} as const satisfies Record<ServerProviderSetupAction, DailyCounter | null>;
const OUTPUT_MAX_BYTES = 10_000;
const FAILURE_OUTPUT_MAX_CHARS = 600;

interface CommandResult {
  readonly exitCode: number;
  readonly output: string;
}

export interface ProviderSetupRunnerShape {
  readonly signIn: Effect.Success<ReturnType<typeof makeProviderSignIns>>["interact"];
  readonly run: (
    input: ServerProviderSetupInput,
  ) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderSetupError>;
}

export class ProviderSetupRunner extends Context.Service<
  ProviderSetupRunner,
  ProviderSetupRunnerShape
>()("@cadsense/server/provider/providerSetup/ProviderSetupRunner") {}

function outputTail(output: string): string {
  const trimmed = output.trim();
  return trimmed.length <= FAILURE_OUTPUT_MAX_CHARS
    ? trimmed
    : `…${clip(trimmed, FAILURE_OUTPUT_MAX_CHARS, "end")}`;
}

export const make = Effect.fn("ProviderSetupRunner.make")(function* () {
  const providerRegistry = yield* ProviderRegistry;
  const analytics = yield* AnalyticsService;
  const signIns = yield* makeProviderSignIns();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Installers write shared folders such as ~/.local/bin, so run one at a time.
  const installLock = yield* Semaphore.make(1);
  // A new sign-in or sign-out for an instance interrupts (and kills) the
  // previous one. Codex's login server holds a fixed port, a user who closed
  // the browser tab should not have to wait out the old attempt, and a
  // sign-out must not leave a login running that signs the account back in.
  const authCommands = yield* FiberMap.make<
    ProviderInstanceId,
    ReadonlyArray<ServerProvider>,
    ServerProviderSetupError
  >();
  // A repeat Install for an instance (say, after the page reloaded mid-install)
  // joins the install already running instead of queuing a second one.
  const installs = yield* FiberMap.make<
    ProviderInstanceId,
    ReadonlyArray<ServerProvider>,
    ServerProviderSetupError
  >();

  /** Run a command to completion. Fails with a user-facing reason; `null` means timed out. */
  const runCommand = (
    input: ServerProviderSetupInput,
    commands: ProviderSetupCommands,
    ready: Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const signIn =
        input.action === "signIn" && input.signIn
          ? yield* signIns.prepare(commands.signIn, input.signIn, input.instanceId, ready)
          : undefined;
      const command = signIn?.login ?? commands[input.action];
      const resolved = yield* resolveSpawnCommand(
        command.executable,
        command.args,
        command.env === undefined ? {} : { env: command.env },
      );
      const child = yield* spawner
        .spawn(
          ChildProcess.make(resolved.command, resolved.args, {
            shell: resolved.shell,
            ...(command.env === undefined ? {} : { env: command.env, extendEnv: false }),
          }),
        )
        .pipe(Effect.mapError((cause) => `Could not run ${command.executable}: ${cause.message}`));
      yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
      if (signIn) return yield* signIn.wait(child);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: OUTPUT_MAX_BYTES }),
          collectUint8StreamText({ stream: child.stderr, maxBytes: OUTPUT_MAX_BYTES }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.mapError((cause) => `${command.executable} failed: ${String(cause)}`));
      return {
        exitCode: Number(exitCode),
        output: [stderr.text, stdout.text].filter(Boolean).join("\n"),
      } satisfies CommandResult;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(ACTION_TIMEOUTS[input.action]),
      Effect.map(Option.getOrNull),
    );

  /**
   * Runs one setup action to the end and records its state on the registry.
   * It runs in a fiber the runner owns, so a closed browser tab does not stop
   * a half-finished download or leave the state stuck on "running". An
   * attempt interrupted by a newer one records nothing; the newer one owns
   * the state.
   */
  const perform = (input: ServerProviderSetupInput, commands: ProviderSetupCommands) =>
    Effect.gen(function* () {
      const startedAt = DateTime.formatIso(yield* DateTime.now);
      const running = { action: input.action, status: "running", startedAt } as const;
      const failureCounter = FAILURE_COUNTERS[input.action];
      const fail = (reason: string) =>
        (failureCounter === null ? Effect.void : analytics.count(failureCounter)).pipe(
          Effect.andThen(
            providerRegistry.setSetupState(input.instanceId, {
              action: input.action,
              status: "failed",
              startedAt,
              reason,
            }),
          ),
          Effect.andThen(
            Effect.fail(
              new ServerProviderSetupError({
                instanceId: input.instanceId,
                action: input.action,
                reason,
              }),
            ),
          ),
        );

      yield* providerRegistry.setSetupState(input.instanceId, running);
      const label = ACTION_LABELS[input.action];
      const timeout = ACTION_TIMEOUTS[input.action];
      const result = yield* runCommand(
        input,
        commands,
        providerRegistry.setSetupState(input.instanceId, { ...running, signInReady: true }),
      ).pipe(Effect.result);
      let commandFailure: string | null = null;
      if (result._tag === "Failure") {
        commandFailure = result.failure;
      } else if (result.success === "cancelled") {
        yield* providerRegistry.setSetupState(input.instanceId, null);
        // The CLI may have saved credentials just before the user cancelled.
        return yield* providerRegistry.refreshInstance(input.instanceId);
      } else if (result.success === null) {
        commandFailure =
          input.action === "signIn"
            ? `Sign-in timed out after ${Duration.toMinutes(timeout)} minutes.`
            : `${label} timed out.`;
      } else if (result.success.exitCode !== 0) {
        // Legacy sign-in commands may have printed an authorization URL.
        const detail = input.action === "signIn" ? "" : outputTail(result.success.output);
        commandFailure = `${label} exited with code ${result.success.exitCode}.${detail ? `\n${detail}` : ""}`;
      }
      if (commandFailure !== null) {
        // A sign-in that ends badly may still have signed the account in,
        // for example when the browser finished but the CLI was stopped. A
        // sign-out may fail to revoke a dead token yet still delete it. The
        // CLI's own account check decides.
        const wantedAuth =
          input.action === "signIn"
            ? "authenticated"
            : input.action === "signOut"
              ? "unauthenticated"
              : null;
        const reachedWantedAuth =
          wantedAuth !== null &&
          (yield* providerRegistry.refreshInstance(input.instanceId)).some(
            (provider) =>
              provider.instanceId === input.instanceId && provider.auth.status === wantedAuth,
          );
        if (!reachedWantedAuth) return yield* fail(commandFailure);
      }

      if (input.action === "install") {
        // PATH lookups remember "not found" for 30s. Forget that so the
        // re-probe sees the binary the installer just wrote.
        (yield* CommandResolutionCache).clear();
      }
      const providers = yield* providerRegistry.refreshInstance(input.instanceId);
      const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
      if (input.action === "install" && provider?.installed !== true) {
        return yield* fail(
          `Install finished, but cadsense still cannot find ${commands.signIn.executable} on PATH.`,
        );
      }
      if (input.action === "signIn" && provider?.auth.status === "unauthenticated") {
        return yield* fail("Sign-in finished, but the CLI still reports no signed-in account.");
      }
      if (input.action === "signOut" && provider?.auth.status === "authenticated") {
        return yield* fail("Sign-out finished, but the CLI still reports a signed-in account.");
      }
      yield* providerRegistry.setSetupState(input.instanceId, null);
      // A probe that timed out reads "unknown"; only a confirmed account counts as signed in.
      if (input.action === "install") yield* analytics.count("provider_installs_ok");
      else if (input.action === "signIn" && provider?.auth.status === "authenticated")
        yield* analytics.count("provider_signins_ok");
      return yield* providerRegistry.getProviders;
    });

  const run: ProviderSetupRunnerShape["run"] = Effect.fn("ProviderSetupRunner.run")(
    function* (input) {
      const commands = yield* providerRegistry.getProviderSetupCommands(input.instanceId);
      if (commands === undefined) {
        return yield* new ServerProviderSetupError({
          instanceId: input.instanceId,
          action: input.action,
          reason: "This provider is not running on the server.",
        });
      }
      const fiber =
        input.action === "install"
          ? yield* Option.match(FiberMap.getUnsafe(installs, input.instanceId), {
              onSome: Effect.succeed,
              onNone: () =>
                FiberMap.run(
                  installs,
                  input.instanceId,
                  installLock.withPermits(1)(perform(input, commands)),
                ),
            })
          : yield* FiberMap.run(authCommands, input.instanceId, perform(input, commands));
      return { providers: yield* Fiber.join(fiber) };
    },
  );

  return ProviderSetupRunner.of({ run, signIn: signIns.interact });
});

export const layer = Layer.effect(ProviderSetupRunner, make());
