// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  normalizeAttachmentRelativePath,
  resolveAttachmentRelativePath,
} from "./attachmentPaths.ts";

describe("normalizeAttachmentRelativePath", () => {
  it("returns a POSIX path relative to the attachments directory", () => {
    expect(normalizeAttachmentRelativePath("thread-1/image.png")).toBe("thread-1/image.png");
    expect(normalizeAttachmentRelativePath("/thread-1//image.png")).toBe("thread-1/image.png");
    expect(normalizeAttachmentRelativePath("thread-1\\image.png")).toBe("thread-1/image.png");
    expect(normalizeAttachmentRelativePath("thread-1/./nested/../image.png")).toBe(
      "thread-1/image.png",
    );
  });

  it("rejects empty paths, NUL bytes, and paths that climb out of the directory", () => {
    expect(normalizeAttachmentRelativePath("")).toBeNull();
    expect(normalizeAttachmentRelativePath("///")).toBeNull();
    expect(normalizeAttachmentRelativePath("image\0.png")).toBeNull();
    expect(normalizeAttachmentRelativePath("..")).toBeNull();
    expect(normalizeAttachmentRelativePath("../secret.txt")).toBeNull();
    expect(normalizeAttachmentRelativePath("thread-1/../../secret.txt")).toBeNull();
  });

  it("rejects backslash-separated traversal on every platform", () => {
    expect(normalizeAttachmentRelativePath("..\\secret.txt")).toBeNull();
    expect(normalizeAttachmentRelativePath("thread-1\\..\\..\\secret.txt")).toBeNull();
    expect(normalizeAttachmentRelativePath("thread-1/..\\..\\secret.txt")).toBeNull();
  });
});

describe("resolveAttachmentRelativePath", () => {
  const attachmentsDir = NodePath.resolve("cadsense-attachments-root");

  it("resolves a relative path inside the attachments directory", () => {
    expect(resolveAttachmentRelativePath({ attachmentsDir, relativePath: "a/b.png" })).toBe(
      NodePath.join(attachmentsDir, "a", "b.png"),
    );
  });

  it("treats a leading slash as relative to the attachments directory", () => {
    expect(resolveAttachmentRelativePath({ attachmentsDir, relativePath: "/etc/passwd" })).toBe(
      NodePath.join(attachmentsDir, "etc", "passwd"),
    );
  });

  it("returns null for traversal, however the separators are written", () => {
    for (const relativePath of [
      "../outside.png",
      "a/../../outside.png",
      "a\\..\\..\\outside.png",
      "..\\outside.png",
    ]) {
      expect(resolveAttachmentRelativePath({ attachmentsDir, relativePath })).toBeNull();
    }
  });

  it("returns null for the attachments directory itself", () => {
    expect(resolveAttachmentRelativePath({ attachmentsDir, relativePath: "a/.." })).toBeNull();
  });
});
