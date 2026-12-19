/**
 * Publishes where the desktop app's server is, in `<baseDir>/runtime/server.json`, so the browser
 * extension's native host can attach to it. The shared contract is `DesktopServerRuntimeFile` in
 * `@cadsense/contracts`. The host reads the file each time an extension page asks for the server
 * (`apps/extension-poc/host/attach.ts`), and learns its path from the launcher that
 * `NativeHostRegistration` writes.
 *
 *   yield* runtimeFile.publish({ httpUrl, token })   when the primary server is ready
 *   yield* runtimeFile.remove                        when it stops
 *
 * The file is replaced in one step and only this user can read it (mode 0600; Windows ignores the
 * mode, and the user's profile folder protects it there). Neither call fails: the file is an
 * invitation to the extension, and the app runs without it. The layer also removes the file when
 * the app's scope closes. A crash leaves it behind, which is why it names this app's pid.
 */
import {
  DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS,
  DesktopServerRuntimeFile as RuntimeFileSchema,
} from "@cadsense/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";

const RuntimeFileJson = Schema.fromJsonString(RuntimeFileSchema);
const encodeRuntimeFile = Schema.encodeEffect(RuntimeFileJson);
const decodeRuntimeFile = Schema.decodeUnknownOption(RuntimeFileJson);

const { logWarning } = DesktopObservability.makeComponentLogger("desktop-server-runtime-file");

export class DesktopServerRuntimeFile extends Context.Service<
  DesktopServerRuntimeFile,
  {
    readonly publish: (server: {
      readonly httpUrl: string;
      readonly token: string;
    }) => Effect.Effect<void>;
    /** Removes the file if this app wrote it. Another running app's file stays. */
    readonly remove: Effect.Effect<void>;
  }
>()("@cadsense/desktop/extension/DesktopServerRuntimeFile") {}

/** `pid` is this app's process id, which the file names as the server's owner. */
export const make = Effect.fn("desktop.serverRuntimeFile.make")(function* (input: {
  readonly pid: number;
}) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const filePath = environment.path.join(
    environment.baseDir,
    ...DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS,
  );
  const directory = environment.path.dirname(filePath);
  const temporaryPath = `${filePath}.${input.pid}.tmp`;

  const publish: DesktopServerRuntimeFile["Service"]["publish"] = Effect.fn(
    "desktop.serverRuntimeFile.publish",
  )(
    function* (server) {
      const encoded = yield* encodeRuntimeFile({ ...server, pid: input.pid });
      yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 });
      yield* fileSystem.writeFileString(temporaryPath, `${encoded}\n`, { mode: 0o600 });
      // `mode` only applies to a new file. A temporary file left by a crash keeps its old one.
      yield* fileSystem.chmod(temporaryPath, 0o600);
      yield* fileSystem.rename(temporaryPath, filePath);
    },
    Effect.catch((error) =>
      fileSystem.remove(temporaryPath, { force: true }).pipe(
        Effect.ignore,
        Effect.andThen(
          logWarning("could not write the server runtime file", {
            path: filePath,
            error: error.message,
          }),
        ),
      ),
    ),
  );

  const remove = Effect.gen(function* () {
    const current = yield* fileSystem.readFileString(filePath).pipe(Effect.option);
    if (Option.isNone(current)) return;
    const owner = Option.map(decodeRuntimeFile(current.value), (file) => file.pid);
    // A file that does not decode is nobody's, so it goes too.
    if (Option.isSome(owner) && owner.value !== input.pid) return;
    yield* fileSystem.remove(filePath, { force: true });
  }).pipe(
    Effect.catch((error) =>
      logWarning("could not remove the server runtime file", {
        path: filePath,
        error: error.message,
      }),
    ),
    Effect.withSpan("desktop.serverRuntimeFile.remove"),
  );

  yield* Effect.addFinalizer(() => remove);
  return DesktopServerRuntimeFile.of({ publish, remove });
});

export const layer = (input: { readonly pid: number }) =>
  Layer.effect(DesktopServerRuntimeFile, make(input));
