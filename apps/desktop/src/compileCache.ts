// @effect-diagnostics nodeBuiltinImport:off globalDate:off
// Runs before any Effect runtime exists, so it stays on Node built-ins.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// Turns on Node's on-disk V8 code cache for every module loaded after this one,
// so later launches skip recompiling the large main and server bundles.
// Packaged builds only: boot.ts loads it for the main process, and the local
// backend gets it with `--require`. Dev launches main.cjs directly and skips it.
// Linux uses the user's cache dir because /tmp is shared between users; the
// macOS and Windows temp dirs are already per user.
//
// Skipped under AppImage: it mounts the app at a new /tmp/.mount_* path each
// launch, and Node keys entries by path, so every launch would miss and leave
// another copy behind. The backend inherits APPIMAGE, so this covers it too.

// Node writes into one subdirectory per runtime, e.g. `v24.14.0-x64-1a2b3c4d-1000`.
// An Electron update moves to a new one and strands the old one, so sweep
// subdirectories that no launch has used for this long.
const maxIdleMs = 14 * 24 * 60 * 60 * 1_000;
const engineDirectory = /^v\d+\.\d+\.\d+-\w+-[a-f0-9]+(?:-\d+)?$/;

async function evictIdleEngines(root: string, active: string): Promise<void> {
  // The Effect clock isn't available during bootstrap.
  const now = new Date();
  const cutoff = now.getTime() - maxIdleMs;
  for (const name of await NodeFSP.readdir(root)) {
    if (!engineDirectory.test(name)) continue;
    const candidate = NodePath.join(root, name);
    try {
      const stat = await NodeFSP.lstat(candidate);
      if (!stat.isDirectory()) continue;
      if (candidate === active) {
        // Cache hits leave the directory mtime unchanged, so mark it as used.
        await NodeFSP.utimes(active, now, now);
      } else if (stat.mtimeMs < cutoff) {
        await NodeFSP.rm(candidate, { recursive: true, force: true });
      }
    } catch {
      // Another launch may have removed this directory already.
    }
  }
}

try {
  if (!process.env.APPIMAGE) {
    const root = NodePath.join(
      // oxlint-disable-next-line cadsense/no-global-process-runtime -- Loads before any Effect runtime.
      process.platform === "linux"
        ? process.env.XDG_CACHE_HOME || NodePath.join(NodeOS.homedir(), ".cache")
        : NodeOS.tmpdir(),
      "cadsense",
      "compile-cache",
    );
    NodeModule.enableCompileCache(root);
    const active = NodeModule.getCompileCacheDir();
    // NODE_COMPILE_CACHE may have enabled an unrelated directory first. Only sweep ours.
    if (active && NodePath.dirname(active) === root) {
      void evictIdleEngines(root, active).catch(() => {});
    }
  }
} catch {
  // The cache is only a speedup. Never let it stop the app from starting.
}
