/**
 * The host as the desktop app ships it: one script built by `vp pack` (`pnpm build:host`), run by
 * plain Node from a folder with no `node_modules` anywhere above it, in attach mode against a
 * stand-in for the desktop's server. The packaged app runs this same file with its own runtime
 * (`ELECTRON_RUN_AS_NODE=1`), which the desktop's packaged smoke test covers on each system.
 *
 * Ways the bundle could fail, written before the build step:
 *
 * 1. It still imports a package at run time (a bare import that is not `node:`), so it dies with
 *    ERR_MODULE_NOT_FOUND where no `node_modules` is, which is everywhere a user runs it.
 * 2. It finds a file by its own place in the repo (`import.meta.dirname`) on the attach path, so
 *    it works from `dist-host` and nowhere else.
 * 3. Bundling changes what goes to standard output: a line outside native messaging's framing
 *    breaks the browser's port.
 * 4. It does not answer `open_backend` with the runtime file's server and a credential the
 *    server issued for the pages, or does not give that server its relay.
 * 5. It does not exit when the browser closes the port, or exits without taking the relay back
 *    and revoking the credential.
 * 6. The test runs a bundle left from an earlier build, not one of the source it sits beside.
 * 7. The shipped host obeys a variable meant for development or the end-to-end runs, left in the
 *    user's environment: `CADSENSE_POC_HOME` makes it start a server of its own (from a path
 *    beside the copied bundle, which does not exist), `CADSENSE_POC_E2E_WIRE_LOG` writes the
 *    pages' credentials to a file, `CADSENSE_POC_E2E_HOST_HELLO` changes what it says it can do,
 *    and `CADSENSE_POC_E2E_RELAY_SECRET` fixes its relay's secret.
 * 8. The shipped host carries standalone mode, which no launcher of the desktop's reaches: the
 *    server start, its paths into the repo, the lock takeover and `icacls`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BROWSER_EXTENSION_HOST_BUNDLE } from "@cadsense/contracts/browserExtension";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { useHostTestKit, writeRuntimeFile } from "./host-test-support.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const built = NodePath.join(packageDir, "dist-host", BROWSER_EXTENSION_HOST_BUNDLE.file);

const { makeHome, startDesktopServer, startHost } = useHostTestKit();

/** Every folder from `folder` up to the root. */
const ancestors = (folder: string): string[] => {
  const parent = NodePath.dirname(folder);
  return parent === folder ? [folder] : [folder, ...ancestors(parent)];
};

describe("the bundled host", () => {
  /** A folder of its own with only the bundle in it. */
  let shipped: { readonly folder: string; readonly script: string };

  beforeAll(() => {
    // 6: built now, from this checkout.
    NodeFS.rmSync(built, { force: true });
    const build = NodeChildProcess.spawnSync(
      NodePath.join(packageDir, "node_modules", ".bin", "vp"),
      ["pack"],
      { cwd: packageDir, encoding: "utf8" },
    );
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-host-bundle-"));
    const script = NodePath.join(folder, BROWSER_EXTENSION_HOST_BUNDLE.file);
    NodeFS.copyFileSync(built, script);
    shipped = { folder, script };
    return () => NodeFS.rmSync(folder, { recursive: true, force: true });
  }, 120_000);

  it("1: imports nothing but Node's own modules", () => {
    const source = NodeFS.readFileSync(shipped.script, "utf8");
    // Statements at the start of a line. The bundle keeps its packages' comments, whose examples
    // show imports of their own after a ` * `.
    const imported = [
      ...source.matchAll(/^(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm),
      ...source.matchAll(/^import\s*["']([^"']+)["']/gm),
      ...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
      ...source.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1]);
    expect(imported.length).toBeGreaterThan(0);
    expect(imported.filter((name) => !name?.startsWith("node:"))).toEqual([]);
    // And there is no node_modules for it to fall back on.
    for (const folder of ancestors(shipped.folder))
      expect(NodeFS.existsSync(NodePath.join(folder, "node_modules")), folder).toBe(false);
  });

  it("2-5: runs from a folder of its own, attaches to the desktop's server, and lets go", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(
      home,
      ["--runtime-file", runtimeFile, "--desktop-version", "1.2.3", "chrome-extension://abc/"],
      {},
      { script: shipped.script, cwd: shipped.folder },
    );

    // With a credential the server issued for the pages, never its own token.
    expect(await host.ask()).toEqual({
      type: "backend",
      httpUrl: server.httpUrl,
      token: "page-1",
      serverVersion: "1.0.0",
    });
    // It said what it is first, with the version the desktop's launcher gave it.
    expect(await host.hostHello()).toMatchObject({ protocol: 1, version: "1.2.3" });
    expect(server.relayCalls[0]?.method).toBe("PUT");
    expect(await host.end()).toBe(0);
    expect(server.relayCalls.at(-1)?.method).toBe("DELETE");
    expect(server.revoked).toEqual(["session-1"]);
    // 3: only framed native messages went to standard output, and nothing failed.
    expect(host.stray()).toBe("");
    expect(host.errors()).toBe("");
  }, 30_000);

  it("8: leaves standalone mode out, and keeps what attach mode proves the server with", () => {
    const source = NodeFS.readFileSync(shipped.script, "utf8");
    for (const standalone of ["startBackend", "server/src/bin.ts", "takeOverStale", "icacls"])
      expect(source, standalone).not.toContain(standalone);
    for (const attach of ["provesToken", "sessionFor", "processRuns"])
      expect(source, attach).toContain(attach);
  });

  it("7: ignores every development and end-to-end variable", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const wireLog = NodePath.join(home, "wire.ndjson");
    const host = startHost(
      home,
      ["--runtime-file", runtimeFile, "--desktop-version", "1.2.3"],
      {
        CADSENSE_POC_HOME: NodePath.join(home, "poc"),
        CADSENSE_POC_E2E_WIRE_LOG: wireLog,
        CADSENSE_POC_E2E_HOST_HELLO: JSON.stringify({ protocol: 99, version: "made-up" }),
        CADSENSE_POC_E2E_RELAY_SECRET: "a-secret-from-the-environment",
      },
      { script: shipped.script, cwd: shipped.folder },
    );

    expect(await host.ask()).toMatchObject({ type: "backend", httpUrl: server.httpUrl });
    expect(await host.hostHello()).toMatchObject({ protocol: 1, version: "1.2.3" });
    expect(server.relayCalls[0]?.body.secret).not.toBe("a-secret-from-the-environment");
    expect(await host.end()).toBe(0);
    expect(NodeFS.existsSync(wireLog)).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(home, "poc"))).toBe(false);
    expect(host.stray()).toBe("");
    expect(host.stray()).toBe("");
    expect(host.errors()).toBe("");
  }, 30_000);
});
