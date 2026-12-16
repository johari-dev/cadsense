// @effect-diagnostics preferSchemaOverJson:off
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettingsPatch,
} from "@cadsense/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";

const instanceId = ProviderInstanceId.make("codex_work");
const codex = ProviderDriverKind.make("codex");
const SECRET_VALUE = "sk-test-secret-value";
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const makeBaseDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-settings-test-" });
});

/** Runs `use` against a new settings service over `baseDir`, like a server restart would. */
const withSettings = <A, E>(
  baseDir: string,
  use: (
    settings: ServerSettings.ServerSettingsService["Service"],
  ) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap(use),
    Effect.provide(
      ServerSettings.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(Layer.fresh(ServerConfig.layerTest(process.cwd(), baseDir))),
      ),
    ),
  );

const settingsPath = (baseDir: string) =>
  Effect.map(Path.Path, (path) => path.join(baseDir, "userdata", "settings.json"));

const readSettingsFile = (baseDir: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.readFileString(yield* settingsPath(baseDir));
  });

const writeSettingsFile = (baseDir: string, contents: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = yield* settingsPath(baseDir);
    yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, contents);
  });

/** Contents of every stored provider environment secret. */
const readProviderSecrets = (baseDir: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const secretsDir = path.join(baseDir, "userdata", "secrets");
    const names = (yield* fileSystem.readDirectory(secretsDir)).filter((name) =>
      name.startsWith("provider-env-"),
    );
    return yield* Effect.forEach(names, (name) =>
      fileSystem.readFileString(path.join(secretsDir, name)),
    );
  });

const environmentPatch = (
  environment: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    readonly sensitive: boolean;
    readonly valueRedacted?: boolean;
  }>,
): ServerSettingsPatch => ({
  providerInstances: { [instanceId]: { driver: codex, environment } },
});

it.layer(NodeServices.layer)("ServerSettingsService", (it) => {
  it.effect("returns the defaults before anything is saved", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const settings = yield* withSettings(baseDir, (service) => service.getSettings);

      assert.deepStrictEqual(settings, DEFAULT_SERVER_SETTINGS);
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(yield* settingsPath(baseDir)));
    }),
  );

  it.effect("saves only the values that differ from the defaults and reloads them", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const updated = yield* withSettings(baseDir, (service) =>
        service.updateSettings({
          streamAssistantText: false,
          enableUsageAnalytics: true,
          observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        }),
      );
      const saved = yield* decodeJson(yield* readSettingsFile(baseDir));
      const reloaded = yield* withSettings(baseDir, (service) => service.getSettings);

      assert.isFalse(updated.streamAssistantText);
      // `enableUsageAnalytics: true` is the default, so the file does not repeat it.
      assert.deepStrictEqual(saved, {
        streamAssistantText: false,
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
      });
      assert.deepStrictEqual(reloaded, updated);
    }),
  );

  it.effect("drops a value from the file once it is set back to its default", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      yield* withSettings(baseDir, (service) =>
        service
          .updateSettings({ streamAssistantText: false })
          .pipe(Effect.andThen(service.updateSettings({ streamAssistantText: true }))),
      );

      assert.deepStrictEqual(yield* decodeJson(yield* readSettingsFile(baseDir)), {});
    }),
  );

  it.effect("falls back to the defaults when the settings file cannot be parsed", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      yield* writeSettingsFile(baseDir, '{ "streamAssistantText": false, ');
      const broken = yield* withSettings(baseDir, (service) => service.getSettings);
      yield* writeSettingsFile(baseDir, '{ "streamAssistantText": "nope" }');
      const mistyped = yield* withSettings(baseDir, (service) => service.getSettings);

      assert.deepStrictEqual(broken, DEFAULT_SERVER_SETTINGS);
      assert.deepStrictEqual(mistyped, DEFAULT_SERVER_SETTINGS);
    }),
  );

  it.effect("reads a hand-edited file with comments and trailing commas", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      yield* writeSettingsFile(
        baseDir,
        '{\n  // edited by hand\n  "streamAssistantText": false,\n}\n',
      );
      const settings = yield* withSettings(baseDir, (service) => service.getSettings);

      assert.isFalse(settings.streamAssistantText);
    }),
  );

  it.effect("keeps a sensitive environment value out of the settings file", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const updated = yield* withSettings(baseDir, (service) =>
        service.updateSettings(
          environmentPatch([
            { name: "OPENAI_API_KEY", value: SECRET_VALUE, sensitive: true },
            { name: "CODEX_HOME", value: "/tmp/codex", sensitive: false },
          ]),
        ),
      );
      const file = yield* readSettingsFile(baseDir);
      const reloaded = yield* withSettings(baseDir, (service) => service.getSettings);
      const forClient = ServerSettings.redactServerSettingsForClient(reloaded);

      assert.notInclude(file, SECRET_VALUE);
      assert.include(file, "/tmp/codex");
      assert.deepStrictEqual(yield* readProviderSecrets(baseDir), [SECRET_VALUE]);
      // The server-side view carries the real value for spawning the provider.
      for (const settings of [updated, reloaded]) {
        assert.deepStrictEqual(settings.providerInstances[instanceId]?.environment, [
          { name: "OPENAI_API_KEY", value: SECRET_VALUE, sensitive: true, valueRedacted: true },
          { name: "CODEX_HOME", value: "/tmp/codex", sensitive: false },
        ]);
      }
      assert.deepStrictEqual(forClient.providerInstances[instanceId]?.environment, [
        { name: "OPENAI_API_KEY", value: "", sensitive: true, valueRedacted: true },
        { name: "CODEX_HOME", value: "/tmp/codex", sensitive: false },
      ]);
    }),
  );

  it.effect("keeps a stored secret when the client echoes the redacted variable back", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const updated = yield* withSettings(baseDir, (service) =>
        service
          .updateSettings(
            environmentPatch([{ name: "OPENAI_API_KEY", value: SECRET_VALUE, sensitive: true }]),
          )
          .pipe(
            Effect.andThen(
              service.updateSettings(
                environmentPatch([
                  { name: "OPENAI_API_KEY", value: "", sensitive: true, valueRedacted: true },
                ]),
              ),
            ),
          ),
      );

      assert.deepStrictEqual(yield* readProviderSecrets(baseDir), [SECRET_VALUE]);
      assert.strictEqual(
        updated.providerInstances[instanceId]?.environment?.[0]?.value,
        SECRET_VALUE,
      );
    }),
  );

  it.effect("deletes a stored secret when its variable is removed, cleared, or made plain", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const secret = environmentPatch([
        { name: "OPENAI_API_KEY", value: SECRET_VALUE, sensitive: true },
      ]);
      const afterEach = yield* withSettings(baseDir, (service) =>
        Effect.forEach(
          [
            environmentPatch([]),
            environmentPatch([{ name: "OPENAI_API_KEY", value: "", sensitive: true }]),
            environmentPatch([{ name: "OPENAI_API_KEY", value: "plain", sensitive: false }]),
            { providerInstances: {} } satisfies ServerSettingsPatch,
          ],
          (patch) =>
            service.updateSettings(secret).pipe(
              Effect.andThen(readProviderSecrets(baseDir)),
              Effect.tap((stored) =>
                Effect.sync(() => assert.deepStrictEqual(stored, [SECRET_VALUE])),
              ),
              Effect.andThen(service.updateSettings(patch)),
              Effect.andThen(readProviderSecrets(baseDir)),
            ),
        ),
      );

      assert.deepStrictEqual(afterEach, [[], [], [], []]);
      assert.notInclude(yield* readSettingsFile(baseDir), SECRET_VALUE);
    }),
  );

  it.effect("lets an explicit disable win when a file carries two enabled flags", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      yield* writeSettingsFile(
        baseDir,
        JSON.stringify({
          providerInstances: {
            codex_work: { driver: "codex", enabled: true, config: { enabled: false, a: 1 } },
            codex_home: { driver: "codex", config: { enabled: true, a: 2 } },
            codex_odd: { driver: "codex", config: { enabled: "false" } },
          },
        }),
      );
      const { providerInstances } = yield* withSettings(baseDir, (service) => service.getSettings);

      assert.deepStrictEqual(providerInstances[ProviderInstanceId.make("codex_work")], {
        driver: codex,
        enabled: false,
        config: { a: 1 },
      });
      assert.deepStrictEqual(providerInstances[ProviderInstanceId.make("codex_home")], {
        driver: codex,
        enabled: true,
        config: { a: 2 },
      });
      // A malformed flag stays for the driver's own validation to report.
      assert.deepStrictEqual(providerInstances[ProviderInstanceId.make("codex_odd")], {
        driver: codex,
        config: { enabled: "false" },
      });
    }),
  );

  it.effect("serves another enabled provider for text generation without saving the swap", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const updated = yield* withSettings(baseDir, (service) =>
        service.updateSettings({ providers: { codex: { enabled: false } } }),
      );
      const reloaded = yield* withSettings(baseDir, (service) => service.getSettings);

      assert.strictEqual(DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId, "codex");
      assert.strictEqual(updated.textGenerationModelSelection.instanceId, "claudeAgent");
      assert.strictEqual(reloaded.textGenerationModelSelection.instanceId, "claudeAgent");
      // Re-enabling Codex must bring the user's own selection back, so it is never overwritten.
      assert.deepStrictEqual(yield* decodeJson(yield* readSettingsFile(baseDir)), {
        providers: { codex: { enabled: false } },
      });
    }),
  );

  it.effect("publishes each saved change to subscribers with secrets filled in", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const published = yield* withSettings(baseDir, (service) =>
        Effect.gen(function* () {
          const changes = yield* service.subscribeChanges;
          const next = yield* Stream.runHead(changes).pipe(Effect.forkChild);
          yield* service.updateSettings(
            environmentPatch([{ name: "OPENAI_API_KEY", value: SECRET_VALUE, sensitive: true }]),
          );
          return yield* Fiber.join(next);
        }).pipe(Effect.scoped),
      );

      assert.strictEqual(
        Option.getOrThrow(published).providerInstances[instanceId]?.environment?.[0]?.value,
        SECRET_VALUE,
      );
    }),
  );

  it.effect("applies patches in memory for the test layer", () =>
    Effect.gen(function* () {
      const settings = yield* Effect.gen(function* () {
        const service = yield* ServerSettings.ServerSettingsService;
        const initial = yield* service.getSettings;
        yield* service.updateSettings({ addProjectBaseDirectory: "  ~/projects  " });
        return { initial, updated: yield* service.getSettings };
      }).pipe(Effect.provide(ServerSettings.layerTest({ streamAssistantText: false })));

      assert.isFalse(settings.initial.streamAssistantText);
      assert.strictEqual(settings.updated.addProjectBaseDirectory, "~/projects");
      assert.isFalse(settings.updated.streamAssistantText);
    }),
  );
});
