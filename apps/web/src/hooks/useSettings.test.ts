import {
  type AuthEnvironmentScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@cadsense/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@cadsense/contracts/settings";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";

import {
  mergeEnvironmentSettings,
  resolveEnvironmentIdentificationMode,
  settingsSaveRefusalMessage,
} from "./useSettings";

describe("settingsSaveRefusalMessage", () => {
  it("tells the user to use the desktop only for a save that needs environment:admin", () => {
    const refusal = (requiredScope: AuthEnvironmentScope) => ({
      cause: Cause.fail(new EnvironmentAuthorizationError({ message: "refused", requiredScope })),
    });
    expect(settingsSaveRefusalMessage(refusal("environment:admin"))).toBe(
      "Do this in Cadsense desktop.",
    );
    expect(settingsSaveRefusalMessage(refusal("orchestration:operate"))).toBeNull();
    expect(settingsSaveRefusalMessage({ cause: Cause.fail(new Error("disk full")) })).toBeNull();
  });
});

describe("resolveEnvironmentIdentificationMode", () => {
  it("keeps identification hidden until client settings hydrate", () => {
    expect(resolveEnvironmentIdentificationMode({ mode: "artwork", settingsHydrated: false })).toBe(
      "none",
    );
    expect(resolveEnvironmentIdentificationMode({ mode: "pill", settingsHydrated: true })).toBe(
      "pill",
    );
  });

  it("uses a pill instead of artwork with a palette theme", () => {
    expect(
      resolveEnvironmentIdentificationMode({
        mode: "artwork",
        settingsHydrated: true,
        paletteThemeActive: true,
      }),
    ).toBe("pill");
  });

  it("respects none with a palette theme", () => {
    expect(
      resolveEnvironmentIdentificationMode({
        mode: "none",
        settingsHydrated: true,
        paletteThemeActive: true,
      }),
    ).toBe("none");
  });

  it("keeps artwork when the palette theme opts into it", () => {
    expect(
      resolveEnvironmentIdentificationMode({
        mode: "artwork",
        settingsHydrated: true,
        paletteThemeActive: true,
        paletteThemeAllowsArtwork: true,
      }),
    ).toBe("artwork");
  });
});

describe("mergeEnvironmentSettings", () => {
  it("combines the selected environment's server settings with client preferences", () => {
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("codex_secondary")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
        },
      },
    };
    const clientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      favorites: [
        {
          provider: ProviderInstanceId.make("codex_secondary"),
          model: "gpt-5.4",
        },
      ],
    };

    const settings = mergeEnvironmentSettings(serverSettings, clientSettings);

    expect(settings.providerInstances).toBe(serverSettings.providerInstances);
    expect(settings.favorites).toBe(clientSettings.favorites);
  });
});
