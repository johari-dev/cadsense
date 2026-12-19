/** PROTOTYPE. File helpers shared by the native host and its backend launcher. */
import * as NodeFS from "node:fs";

/**
 * Replaces `path` with `data` in one step: a reader sees the old file or the new one, never half
 * of one, and a write that fails (a full disk, a killed host) leaves the old file in place.
 * The file is readable by this user only.
 */
export const writeFileAtomic = (path: string, data: string) => {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    NodeFS.writeFileSync(temporary, data, { mode: 0o600 });
    NodeFS.renameSync(temporary, path);
  } catch (cause) {
    NodeFS.rmSync(temporary, { force: true });
    throw cause;
  }
};
