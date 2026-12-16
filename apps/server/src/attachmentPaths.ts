// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

/**
 * POSIX form of a path inside the attachments directory, or null when it names
 * nothing inside it. Backslashes count as separators on every platform, so they
 * are converted before `..` segments are collapsed.
 */
export function normalizeAttachmentRelativePath(rawRelativePath: string): string | null {
  const normalized = NodePath.posix
    .normalize(rawRelativePath.replace(/\\/g, "/"))
    .replace(/^\/+/, "");
  if (
    normalized.length === 0 ||
    normalized === "." ||
    normalized.startsWith("..") ||
    normalized.includes("\0")
  ) {
    return null;
  }
  return normalized;
}

export function resolveAttachmentRelativePath(input: {
  readonly attachmentsDir: string;
  readonly relativePath: string;
}): string | null {
  const normalizedRelativePath = normalizeAttachmentRelativePath(input.relativePath);
  if (!normalizedRelativePath) {
    return null;
  }

  const attachmentsRoot = NodePath.resolve(input.attachmentsDir);
  const filePath = NodePath.resolve(NodePath.join(attachmentsRoot, normalizedRelativePath));
  if (!filePath.startsWith(`${attachmentsRoot}${NodePath.sep}`)) {
    return null;
  }
  return filePath;
}
