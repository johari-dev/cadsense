import * as NodeUtil from "node:util";
import {
  type ProviderInstanceId,
  type ProviderSignInPrompt,
  type ProviderSignInRequest,
  type ServerProviderSetupInput,
  ServerProviderSetupError,
} from "@cadsense/contracts";
import { HostProcessPlatform } from "@cadsense/shared/hostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type { ChildProcessSpawner } from "effect/unstable/process";

import type { ProviderSetupCommand } from "./providerSetup.ts";

type SignIn = NonNullable<ServerProviderSetupInput["signIn"]>;
export type SignInCommand = ProviderSetupCommand & { readonly provider: "claude" | "codex" };

function signInUrl(text: string, provider: SignInCommand["provider"]) {
  if (!text.startsWith("https://") || text.length > 16_384 || /\s/u.test(text)) return;
  const url = URL.parse(text);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return;
  const allowed =
    provider === "claude"
      ? /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/u.test(url.hostname)
      : url.hostname === "auth.openai.com";
  return allowed ? url.href : undefined;
}

// Claude opens a localhost callback link but prints a different link that requires a
// pasted code. Capture the former without launching a browser on the server.
const captureBrowser = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: Path.Path) {
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "cadsense-login-" });
  const helper = path.join(dir, "browser");
  yield* fs.writeFileString(
    helper,
    `#!/bin/sh
printf '%s\\n' "$1" > "$0.tmp" && mv "$0.tmp" "$0.url"
`,
    { mode: 0o700 },
  );
  const read = fs.readFileString(`${helper}.url`).pipe(
    Effect.map((s) => signInUrl(s.trim(), "claude")),
    Effect.orElseSucceed(() => undefined),
    Effect.repeat({ while: (url) => !url, times: 100, schedule: Schedule.spaced("50 millis") }),
  );
  return { helper, read };
});

interface Attempt {
  readonly key: string;
  prompt: ProviderSignInPrompt;
  readonly code: Deferred.Deferred<string>;
  readonly cancel: Deferred.Deferred<void>;
}

export const makeProviderSignIns = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcessPlatform;
  // Never put the URL, device code or pasted code on a shared provider snapshot.
  const attempts = new Map<ProviderInstanceId, Attempt>();

  const interact = Effect.fnUntraced(function* ({
    instanceId,
    key,
    action,
  }: ProviderSignInRequest) {
    const attempt = attempts.get(instanceId);
    if (!attempt || attempt.key !== key) return null;
    if (action === "read") return attempt.prompt;
    if (action === "cancel") {
      yield* Deferred.succeed(attempt.cancel, undefined);
      return null;
    }
    const code = action.code.trim();
    if (attempt.prompt.kind !== "pasteCode" || !code || code.length > 4096 || /\s/u.test(code)) {
      return yield* new ServerProviderSetupError({
        instanceId,
        action: "signIn",
        reason: "Paste the code from Claude and try again.",
      });
    }
    attempt.prompt = { kind: "verifying" };
    yield* Deferred.succeed(attempt.code, code);
    return attempt.prompt;
  });

  const prepare = Effect.fnUntraced(function* (
    command: SignInCommand,
    signIn: SignIn,
    instanceId: ProviderInstanceId,
    ready: Effect.Effect<void>,
  ) {
    const claude = command.provider === "claude";
    const device = !claude && !signIn.local;
    // On Windows there is no POSIX helper. Use Claude's printed code link there too.
    const capture =
      claude && signIn.local && platform !== "win32"
        ? yield* captureBrowser(fs, path).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    const login = {
      ...command,
      args: device ? [...command.args, "--device-auth"] : command.args,
      env: claude ? { ...command.env, BROWSER: capture?.helper ?? "true" } : command.env,
    };

    const wait = Effect.fnUntraced(function* (child: ChildProcessSpawner.ChildProcessHandle) {
      const prompt = yield* Deferred.make<ProviderSignInPrompt>();
      const code = yield* Deferred.make<string>();
      const cancel = yield* Deferred.make<void>();
      let deviceUrl: string | undefined;
      // Bound the parser, but keep draining both pipes until the CLI exits.
      let remaining = 64 * 1024;
      const drain = (stream: typeof child.stdout) =>
        stream.pipe(
          Stream.decodeText(),
          Stream.map((chunk) => {
            const text = chunk.slice(0, remaining);
            remaining -= text.length;
            return text;
          }),
          Stream.splitLines,
          Stream.runForEach((raw) =>
            Effect.gen(function* () {
              if (Deferred.isDoneUnsafe(prompt)) return;
              const line = NodeUtil.stripVTControlCharacters(raw).trim();
              const url = signInUrl(line, command.provider);
              if (device) {
                if (url && new URL(url).pathname === "/codex/device") deviceUrl = url;
                else if (deviceUrl && /^[A-Z0-9-]{6,32}$/u.test(line)) {
                  yield* Deferred.succeed(prompt, {
                    kind: "deviceCode",
                    url: deviceUrl,
                    code: line,
                  });
                }
              } else if (url) {
                // Give the browser helper time to run. If execution is blocked, the
                // printed code link still works.
                if (capture) yield* Effect.sleep("1 second");
                yield* Deferred.succeed(prompt, { kind: claude ? "pasteCode" : "browser", url });
              }
            }),
          ),
          Effect.ignore,
          Effect.forkScoped,
        );
      yield* drain(child.stdout);
      yield* drain(child.stderr);
      if (capture)
        yield* capture.read.pipe(
          Effect.flatMap((url) =>
            url ? Deferred.succeed(prompt, { kind: "browser", url }) : Effect.void,
          ),
          Effect.forkScoped,
        );
      const present = Effect.gen(function* () {
        const interaction = yield* Deferred.await(prompt).pipe(
          Effect.timeout("30 seconds"),
          Effect.mapError(() => "The CLI did not provide a sign-in link. Try again."),
        );
        const attempt = { key: signIn.key, prompt: interaction, code, cancel };
        attempts.set(instanceId, attempt);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (attempts.get(instanceId) === attempt) attempts.delete(instanceId);
          }),
        );
        yield* ready;
        if (interaction.kind === "pasteCode") {
          yield* Effect.raceFirst(
            Deferred.await(cancel),
            Stream.fromEffect(Deferred.await(code)).pipe(
              Stream.map((value) => `${value}\n`),
              Stream.encodeText,
              Stream.run(child.stdin),
              Effect.mapError(() => "Claude could not read the code. Start sign-in again."),
            ),
          );
        }
        yield* Deferred.await(cancel);
        return "cancelled" as const;
      });
      return yield* Effect.raceFirst(
        present,
        child.exitCode.pipe(
          Effect.mapError(() => "The sign-in process stopped unexpectedly."),
          Effect.flatMap((exitCode) => {
            if (exitCode === 0) return Effect.succeed({ exitCode: 0, output: "" });
            if (device)
              return Effect.fail(
                "ChatGPT sign-in failed. Check that device code sign-in is enabled in ChatGPT security settings.",
              );
            return Effect.fail(
              claude
                ? "Claude could not finish sign-in. Try again."
                : "ChatGPT could not finish sign-in. Try again.",
            );
          }),
        ),
      );
    });
    return { login, wait };
  });
  return { prepare, interact };
});
