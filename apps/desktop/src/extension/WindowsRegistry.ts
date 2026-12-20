/**
 * The default string value of a Windows registry key, read and written with `reg.exe`. This is
 * the seam `NativeHostRegistration` writes through: the app uses `layer`, and tests pass a map so
 * the real registry is never touched.
 *
 * Keys are spelled as `reg.exe` takes them, for example
 * `HKCU\Software\Google\Chrome\NativeMessagingHosts\<host name>`.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

const REG_TIMEOUT = Duration.seconds(10);

export class WindowsRegistryError extends Schema.TaggedErrorClass<WindowsRegistryError>()(
  "WindowsRegistryError",
  { key: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Windows registry call failed for ${this.key}: ${this.reason}`;
  }
}

export class WindowsRegistry extends Context.Service<
  WindowsRegistry,
  {
    /** None when the key does not exist or has no default string value. */
    readonly readDefaultValue: (
      key: string,
    ) => Effect.Effect<Option.Option<string>, WindowsRegistryError>;
    /** Creates the key if needed and sets its default value. */
    readonly writeDefaultValue: (
      key: string,
      value: string,
    ) => Effect.Effect<void, WindowsRegistryError>;
  }
>()("@cadsense/desktop/extension/WindowsRegistry") {}

/**
 * The value from `reg query <key> /ve` output. The value's name is localized ("(Default)",
 * "(Standard)"), so the line is found by its type, and everything after the type is the value.
 */
export function parseRegQueryDefaultValue(stdout: string): Option.Option<string> {
  const value = /^\s+.*?\s+REG_SZ\s+(.+?)\s*$/mu.exec(stdout)?.[1];
  return Option.fromUndefinedOr(value);
}

export const layer = Layer.effect(
  WindowsRegistry,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    /** Runs `reg.exe` and resolves its exit code and standard output. */
    const reg = (key: string, args: ReadonlyArray<string>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make("reg.exe", args, {
              stdin: "ignore",
              stdout: "pipe",
              stderr: "ignore",
            }),
          );
          const stdout = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString);
          return { exitCode: Number(yield* handle.exitCode), stdout };
        }),
      ).pipe(
        Effect.timeout(REG_TIMEOUT),
        Effect.mapError((cause) => new WindowsRegistryError({ key, reason: cause.message })),
      );

    return WindowsRegistry.of({
      // `reg query` exits 1 for a key that does not exist, which is an answer, not a failure.
      readDefaultValue: (key) =>
        reg(key, ["query", key, "/ve"]).pipe(
          Effect.map(({ exitCode, stdout }) =>
            exitCode === 0 ? parseRegQueryDefaultValue(stdout) : Option.none(),
          ),
        ),
      writeDefaultValue: (key, value) =>
        reg(key, ["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"]).pipe(
          Effect.flatMap(({ exitCode }) =>
            exitCode === 0
              ? Effect.void
              : Effect.fail(
                  new WindowsRegistryError({ key, reason: `reg add exited with ${exitCode}` }),
                ),
          ),
        ),
    });
  }),
);
