import { describe, expect, it } from "vite-plus/test";

import { isNightlyDesktopVersion, resolveDefaultDesktopUpdateChannel } from "./updateChannels.ts";

describe("isNightlyDesktopVersion", () => {
  it("recognizes the version format the nightly release script writes", () => {
    expect(isNightlyDesktopVersion("0.0.18-nightly.20260620.412")).toBe(true);
  });

  it("rejects stable versions, other prereleases, and malformed nightly suffixes", () => {
    for (const version of [
      "0.0.18",
      "0.0.18-beta.1",
      "0.0.18-nightly",
      "0.0.18-nightly.2026062.1",
      "0.0.18-nightly.20260620",
      "0.0.18-nightly.20260620.412+build",
      "nightly.20260620.412",
    ]) {
      expect(isNightlyDesktopVersion(version), version).toBe(false);
    }
  });
});

describe("resolveDefaultDesktopUpdateChannel", () => {
  it("follows the channel of the installed build", () => {
    expect(resolveDefaultDesktopUpdateChannel("1.2.3-nightly.20260620.1")).toBe("nightly");
    expect(resolveDefaultDesktopUpdateChannel("1.2.3")).toBe("latest");
    expect(resolveDefaultDesktopUpdateChannel("1.2.3-rc.1")).toBe("latest");
  });
});
