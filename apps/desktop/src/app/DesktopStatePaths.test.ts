import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { resolveDesktopBaseDir, resolveDesktopStateDir } from "./DesktopStatePaths.ts";

const joinPath = (first: string, ...segments: string[]) => [first, ...segments].join("/");

describe("resolveDesktopBaseDir", () => {
  it("defaults to .cadsense in the home directory", () => {
    expect(
      resolveDesktopBaseDir({ homeDirectory: "/home/me", joinPath, cadsenseHome: Option.none() }),
    ).toBe("/home/me/.cadsense");
  });

  it("uses a configured home, trimmed", () => {
    expect(
      resolveDesktopBaseDir({
        homeDirectory: "/home/me",
        joinPath,
        cadsenseHome: Option.some("  /data/cadsense  "),
      }),
    ).toBe("/data/cadsense");
  });

  it("treats a blank configured home as not configured", () => {
    expect(
      resolveDesktopBaseDir({
        homeDirectory: "/home/me",
        joinPath,
        cadsenseHome: Option.some("   "),
      }),
    ).toBe("/home/me/.cadsense");
  });
});

describe("resolveDesktopStateDir", () => {
  const baseDir = "/home/me/.cadsense";

  it("keeps development state apart from production state by default", () => {
    expect(
      resolveDesktopStateDir({
        baseDir,
        isDevelopment: true,
        joinPath,
        cadsenseHome: Option.none(),
      }),
    ).toBe(`${baseDir}/dev`);
    expect(
      resolveDesktopStateDir({
        baseDir,
        isDevelopment: false,
        joinPath,
        cadsenseHome: Option.none(),
      }),
    ).toBe(`${baseDir}/userdata`);
  });

  it("uses userdata in development when a home is configured explicitly", () => {
    expect(
      resolveDesktopStateDir({
        baseDir: "/data/cadsense",
        isDevelopment: true,
        joinPath,
        cadsenseHome: Option.some("/data/cadsense"),
      }),
    ).toBe("/data/cadsense/userdata");
  });

  it("still uses the dev directory when the configured home is blank", () => {
    expect(
      resolveDesktopStateDir({
        baseDir,
        isDevelopment: true,
        joinPath,
        cadsenseHome: Option.some(" "),
      }),
    ).toBe(`${baseDir}/dev`);
  });
});
