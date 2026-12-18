import { describe, expect, it } from "vite-plus/test";

import { resolvePathLinkTarget, splitPathAndPosition } from "./path-links";

describe("splitPathAndPosition", () => {
  it("reads a trailing line, or line and column", () => {
    expect(splitPathAndPosition("src/a.ts")).toEqual({
      path: "src/a.ts",
      line: undefined,
      column: undefined,
    });
    expect(splitPathAndPosition("src/a.ts:12")).toEqual({
      path: "src/a.ts",
      line: "12",
      column: undefined,
    });
    expect(splitPathAndPosition("src/a.ts:12:4")).toEqual({
      path: "src/a.ts",
      line: "12",
      column: "4",
    });
  });

  it("does not take a Windows drive colon for a position", () => {
    expect(splitPathAndPosition("C:\\repo\\a.ts:7")).toEqual({
      path: "C:\\repo\\a.ts",
      line: "7",
      column: undefined,
    });
  });
});

describe("resolvePathLinkTarget", () => {
  it("joins a relative path to the cwd and keeps its position", () => {
    expect(resolvePathLinkTarget("src/a.ts:12:4", "/home/me/repo/")).toBe(
      "/home/me/repo/src/a.ts:12:4",
    );
  });

  it("uses backslashes under a Windows cwd", () => {
    expect(resolvePathLinkTarget("src/a.ts:3", "C:\\Users\\me\\repo")).toBe(
      "C:\\Users\\me\\repo\\src\\a.ts:3",
    );
  });

  it("leaves absolute paths alone", () => {
    expect(resolvePathLinkTarget("/etc/hosts:2", "/home/me/repo")).toBe("/etc/hosts:2");
    expect(resolvePathLinkTarget("D:\\other\\a.ts", "C:\\Users\\me\\repo")).toBe("D:\\other\\a.ts");
    expect(resolvePathLinkTarget("\\\\server\\share\\a.ts", "/home/me")).toBe(
      "\\\\server\\share\\a.ts",
    );
  });

  it("expands ~ from the home directory the cwd sits in", () => {
    expect(resolvePathLinkTarget("~/notes/a.md:9", "/home/me/repo")).toBe("/home/me/notes/a.md:9");
    expect(resolvePathLinkTarget("~/notes/a.md", "/Users/me/repo")).toBe("/Users/me/notes/a.md");
    expect(resolvePathLinkTarget("~/notes/a.md", "C:\\Users\\me\\repo")).toBe(
      "C:\\Users\\me\\notes\\a.md",
    );
  });

  it("keeps ~ when the cwd names no home directory", () => {
    expect(resolvePathLinkTarget("~/notes/a.md", "/srv/repo")).toBe("~/notes/a.md");
  });
});
