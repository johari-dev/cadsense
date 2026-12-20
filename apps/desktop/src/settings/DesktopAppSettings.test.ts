import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "./DesktopAppSettings.ts";

// The real settings layer for an app at `appVersion`, storing its file under `home`.
const settingsLayerForVersion = (home: string, appVersion: string) =>
  DesktopAppSettings.layer.pipe(
    Layer.provide(
      DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: home,
        platform: "darwin",
        processArch: "arm64",
        appVersion,
        appPath: "/repo",
        isPackaged: true,
        resourcesPath: "/missing/resources",
        runningUnderArm64Translation: false,
      }),
    ),
    Layer.provide(DesktopConfig.layerTest({ CADSENSE_HOME: home })),
    Layer.provide(NodeServices.layer),
  );

// A fresh settings folder, removed when the test's scope closes.
const freshHome = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-settings-channel-" });
}).pipe(Effect.provide(NodeServices.layer));

const readUpdateChannelAt = (home: string, appVersion: string) =>
  Effect.gen(function* () {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    return yield* settings.load;
  }).pipe(Effect.provide(settingsLayerForVersion(home, appVersion)));

describe("DesktopAppSettings", () => {
  it("keeps only desktop-local window, updater, and WSL preferences", () => {
    assert.deepEqual(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS, {
      linuxPasswordStore: "auto",
      mainWindowBounds: null,
      mainWindowMaximized: false,
      updateChannel: "latest",
      updateChannelConfiguredByUser: false,
      wslBackendEnabled: false,
      wslDistro: null,
      wslOnly: false,
    });
  });

  it("rejects window bounds that are too small", () => {
    assert.isNull(
      DesktopAppSettings.normalizeMainWindowBounds({ x: 0, y: 0, width: 839, height: 620 }),
    );
    assert.deepEqual(
      DesktopAppSettings.normalizeMainWindowBounds({ x: 4, y: 8, width: 840, height: 620 }),
      { x: 4, y: 8, width: 840, height: 620 },
    );
  });

  it.effect("updates WSL preferences in memory", () =>
    Effect.gen(function* () {
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      const enabled = yield* settings.setWslBackendEnabled(true);
      const distro = yield* settings.setWslDistro("Ubuntu");
      const wslOnly = yield* settings.setWslOnly(true);

      assert.isTrue(enabled.changed);
      assert.isTrue(distro.changed);
      assert.isTrue(wslOnly.changed);
      assert.deepEqual(yield* settings.get, {
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        wslBackendEnabled: true,
        wslDistro: "Ubuntu",
        wslOnly: true,
      });
    }).pipe(Effect.provide(DesktopAppSettings.layerTest())),
  );

  it.effect("keeps a nightly build's channel after it installs a stable build", () =>
    Effect.gen(function* () {
      const home = yield* freshHome;
      const pinned = yield* Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.load;
        return yield* settings.setUpdateChannel("nightly");
      }).pipe(Effect.provide(settingsLayerForVersion(home, "0.0.1-nightly.20261220.19")));
      assert.isTrue(pinned.changed);
      assert.isTrue(pinned.settings.updateChannelConfiguredByUser);

      const afterStableInstall = yield* readUpdateChannelAt(home, "0.1.0");
      assert.equal(afterStableInstall.updateChannel, "nightly");
      assert.isTrue(afterStableInstall.updateChannelConfiguredByUser);
    }).pipe(Effect.scoped),
  );

  it.effect("moves an unpinned nightly build's settings to stable on a stable build", () =>
    Effect.gen(function* () {
      const home = yield* freshHome;
      const nightly = yield* readUpdateChannelAt(home, "0.0.1-nightly.20261220.19");
      assert.equal(nightly.updateChannel, "nightly");
      assert.isFalse(nightly.updateChannelConfiguredByUser);

      const stable = yield* readUpdateChannelAt(home, "0.1.0");
      assert.equal(stable.updateChannel, "latest");
    }).pipe(Effect.scoped),
  );

  it.effect("marks a manually selected updater channel", () =>
    Effect.gen(function* () {
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      const changed = yield* settings.setUpdateChannel("nightly");

      assert.isTrue(changed.changed);
      assert.equal(changed.settings.updateChannel, "nightly");
      assert.isTrue(changed.settings.updateChannelConfiguredByUser);
    }).pipe(Effect.provide(DesktopAppSettings.layerTest())),
  );
});
