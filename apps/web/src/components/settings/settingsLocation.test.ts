import { EnvironmentId } from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import { parseSettingsSearch, SETTINGS_TAB_LABELS, settingsLocation } from "./settingsLocation";

describe("parseSettingsSearch", () => {
  it("accepts every tab and the tabless diagnostics page", () => {
    for (const tab of [...Object.keys(SETTINGS_TAB_LABELS), "diagnostics"]) {
      expect(parseSettingsSearch({ settings: tab })).toEqual({ settings: tab });
    }
  });

  it("opens nothing for a missing or unknown tab", () => {
    expect(parseSettingsSearch({})).toEqual({});
    expect(parseSettingsSearch({ settings: "billing" })).toEqual({});
    expect(parseSettingsSearch({ settings: 1 })).toEqual({});
    expect(parseSettingsSearch({ settings: ["general"] })).toEqual({});
  });

  it("does not treat inherited object keys as tabs", () => {
    expect(parseSettingsSearch({ settings: "toString" })).toEqual({});
    expect(parseSettingsSearch({ settings: "constructor" })).toEqual({});
  });

  it("keeps a valid device id beside the tab", () => {
    expect(
      parseSettingsSearch({ settings: "integrations", onshapeEnvironmentId: "environment-1" }),
    ).toEqual({
      settings: "integrations",
      onshapeEnvironmentId: EnvironmentId.make("environment-1"),
    });
  });

  it("opens nothing for a malformed device id instead of falling back to another device", () => {
    expect(parseSettingsSearch({ settings: "integrations", onshapeEnvironmentId: "" })).toEqual({});
    expect(parseSettingsSearch({ settings: "integrations", onshapeEnvironmentId: 7 })).toEqual({});
    expect(parseSettingsSearch({ settings: "integrations", onshapeEnvironmentId: null })).toEqual(
      {},
    );
  });

  it("drops a device id that has no tab to open", () => {
    expect(parseSettingsSearch({ onshapeEnvironmentId: "environment-1" })).toEqual({});
  });
});

describe("settingsLocation", () => {
  it("round-trips through parseSettingsSearch", () => {
    const environmentId = EnvironmentId.make("environment-1");
    expect(parseSettingsSearch(settingsLocation("providers").search)).toEqual({
      settings: "providers",
    });
    expect(parseSettingsSearch(settingsLocation("integrations", environmentId).search)).toEqual({
      settings: "integrations",
      onshapeEnvironmentId: environmentId,
    });
  });

  it("stays on the current page and omits an absent device id", () => {
    expect(settingsLocation("general")).toEqual({ to: ".", search: { settings: "general" } });
  });
});
