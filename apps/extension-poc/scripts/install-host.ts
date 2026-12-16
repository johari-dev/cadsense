/**
 * PROTOTYPE. Registers the native messaging host so a browser will start `host/host.ts` for this
 * extension, and only for this extension.
 *
 *   node scripts/install-host.ts --user-data-dir <dir>   Chromium on Linux with that profile dir
 *   node scripts/install-host.ts --windows               Chrome or a Chromium-branded browser such
 *                                                        as Helium on Windows. Run from WSL, the
 *                                                        host runs in WSL. Run with Windows Node,
 *                                                        it runs natively with Windows `claude.exe`.
 *
 * Each writes a launcher with absolute paths to node and claude, because a browser starts the host
 * without the user's shell PATH. From WSL it is `.cadsense/run-host.sh`. Natively it is `host.bat`.
 * A native host needs this repo's dependencies installed with Windows pnpm, and the built
 * `apps/web/dist`, whose `render-host.html` draws the agent's pictures. Set CADSENSE_POC_HOME when
 * installing to keep its reviews somewhere other than `.cadsense/home`, and PLAYWRIGHT_BROWSERS_PATH
 * to keep the headless Chromium it downloads somewhere other than %LOCALAPPDATA%\ms-playwright.
 *
 * By default Cadsense reads Onshape through the browser's signed-in session. To use an API key
 * instead, set ONSHAPE_CREDENTIAL_FILE to a JSON file with `accessKeyId` and `secretKey` when
 * installing. The launcher stores the file's path, never the key.
 *
 * --windows writes to %LOCALAPPDATA%\CadsenseExtensionPoc: `host.bat`, the host manifest, and
 * a copy of the built extension in `extension\` to load unpacked. It adds two HKCU registry values
 * and keeps the `cadsense mcp` data in `.cadsense/home`. Undo it by removing the extension in the
 * browser, deleting that folder, and running:
 *   reg delete "HKCU\Software\Chromium\NativeMessagingHosts\app.cadsense.extension_poc" /f
 *   reg delete "HKCU\Software\Google\Chrome\NativeMessagingHosts\app.cadsense.extension_poc" /f
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { isHostWindows } from "@cadsense/shared/hostProcess";
import * as Effect from "effect/Effect";

import manifest from "../public/manifest.json" with { type: "json" };
import { HOST_NAME } from "../src/protocol.ts";

/** Whether this runs on Windows, where sockets are named pipes and `where` finds programs. */
const onWindows = Effect.runSync(isHostWindows);

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const run = (command: string, args: ReadonlyArray<string>, cwd?: string) =>
  NodeChildProcess.execFileSync(command, args, { encoding: "utf8", cwd }).trim();
/** Windows programs by full path, started from a Windows directory: cmd.exe rejects a WSL one. */
const runWindows = (program: string, args: ReadonlyArray<string>) =>
  run(`/mnt/c/Windows/System32/${program}`, args, "/mnt/c");

/** Chrome derives an extension's ID from the manifest `key`: SHA-256 of the DER, hex mapped to a-p. */
export const extensionId = Array.from(
  NodeCrypto.createHash("sha256")
    .update(Buffer.from(manifest.key, "base64"))
    .digest("hex")
    .slice(0, 32),
  (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)),
).join("");

const hostManifest = (path: string) =>
  JSON.stringify(
    {
      name: HOST_NAME,
      description: "Cadsense extension PoC host",
      path,
      type: "stdio",
      allowed_origins: [`chrome-extension://${extensionId}/`],
    },
    null,
    2,
  );

/** The variables the host reads, as `host/host.ts` documents them. Unset ones are left out. */
function hostEnvironment(home?: string) {
  const credentialFile = process.env.ONSHAPE_CREDENTIAL_FILE;
  // `where` lists every match on Windows. The first is the one a shell would run.
  const claude =
    process.env.CADSENSE_POC_CLAUDE ??
    run(onWindows ? "where" : "which", ["claude"]).split(/\r?\n/)[0];
  return Object.entries({
    CADSENSE_POC_CLAUDE: claude,
    CADSENSE_POC_HOME: home,
    CADSENSE_POC_ONSHAPE_CREDENTIAL_FILE: credentialFile && NodePath.resolve(credentialFile),
    CADSENSE_POC_ONSHAPE_ACQUIRE: process.env.CADSENSE_POC_ONSHAPE_ACQUIRE,
    // Where Playwright keeps the headless Chromium that draws the agent's pictures.
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
  }).flatMap(([name, value]) => (value ? [[name, value] as const] : []));
}

/**
 * One word for a POSIX shell, whatever `value` holds. Inside single quotes nothing is special but
 * the quote itself, which is written as: close the quotes, an escaped quote, open them again.
 */
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Writes the shell script a browser starts as the host. It sets the host's environment, which
 * `host/host.ts` documents. `home` is the data directory for `cadsense mcp`; without it the host
 * uses its default.
 */
function writeLauncher(launcher: string, home?: string) {
  const environment = hostEnvironment(home).map(([name, value]) => `${name}=${shellQuote(value)}`);
  const command = [process.execPath, NodePath.join(packageDir, "host", "host.ts")].map(shellQuote);
  NodeFS.mkdirSync(NodePath.dirname(launcher), { recursive: true });
  NodeFS.writeFileSync(launcher, `#!/bin/sh\n${[...environment, "exec", ...command].join(" ")}\n`, {
    mode: 0o755,
  });
  return launcher;
}

/**
 * Registers the host for a Chromium on Linux that runs with `--user-data-dir <userDataDir>`. The
 * launcher lives in that directory too, so each profile can have its own `home`.
 */
export function installForUserDataDir(userDataDir: string, home?: string) {
  const directory = NodePath.join(userDataDir, "NativeMessagingHosts");
  NodeFS.mkdirSync(directory, { recursive: true });
  const path = NodePath.join(directory, `${HOST_NAME}.json`);
  NodeFS.writeFileSync(
    path,
    hostManifest(writeLauncher(NodePath.join(userDataDir, "run-host.sh"), home)),
  );
  return path;
}

/**
 * Registers the host for Chrome and Chromium-branded browsers on Windows, and copies the built
 * extension beside it. `directory` is the Windows folder as this process sees it, and `hostBat`
 * the lines of the `host.bat` the browser starts. `reg` runs Windows' reg.exe.
 */
function registerOnWindows(
  windowsDir: string,
  directory: string,
  hostBat: ReadonlyArray<string>,
  reg: (args: ReadonlyArray<string>) => string,
) {
  NodeFS.mkdirSync(directory, { recursive: true });
  // A browser loads an unpacked extension more reliably from a Windows folder than a WSL path.
  // Copied over the old files, not replaced, because a browser that has it loaded locks them.
  NodeFS.cpSync(NodePath.join(packageDir, "dist"), NodePath.join(directory, "extension"), {
    recursive: true,
  });
  NodeFS.writeFileSync(NodePath.join(directory, "host.bat"), [...hostBat, ""].join("\r\n"));
  NodeFS.writeFileSync(
    NodePath.join(directory, `${HOST_NAME}.json`),
    hostManifest(`${windowsDir}\\host.bat`),
  );
  // Helium and other Chromium-branded builds read the first key, Chrome the second.
  for (const browser of ["Chromium", "Google\\Chrome"])
    reg([
      "add",
      `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${HOST_NAME}`,
      "/ve",
      "/t",
      "REG_SZ",
      "/d",
      `${windowsDir}\\${HOST_NAME}.json`,
      "/f",
    ]);
  return windowsDir;
}

/** Registers a host that runs in WSL, from inside WSL. */
function installForWindowsFromWsl() {
  // `wslpath -w /` prints the UNC root, whose third segment is the distro name. WSL_DISTRO_NAME is
  // not set in every shell.
  const distro = run("wslpath", ["-w", "/"]).split("\\")[3];
  if (!distro) throw new Error("--windows must run inside WSL or on Windows.");
  const launcher = writeLauncher(
    NodePath.join(packageDir, ".cadsense", "run-host.sh"),
    NodePath.join(packageDir, ".cadsense", "home"),
  );
  const windowsDir = `${runWindows("cmd.exe", ["/c", "echo %LOCALAPPDATA%"])}\\CadsenseExtensionPoc`;
  // A browser may start host.bat with a PATH that lacks System32, or as a 32-bit process that only
  // sees the 64-bit wsl.exe under Sysnative. stderr is dropped: a shared log file would be locked
  // by the first host and stop a second panel's host from starting. To see why a host exits, run
  // the file in a terminal.
  return registerOnWindows(
    windowsDir,
    run("wslpath", [windowsDir]),
    [
      "@echo off",
      'set "WSL=%SystemRoot%\\System32\\wsl.exe"',
      'if exist "%SystemRoot%\\Sysnative\\wsl.exe" set "WSL=%SystemRoot%\\Sysnative\\wsl.exe"',
      `"%WSL%" -d ${distro} --exec ${launcher} 2>nul`,
    ],
    (args) => runWindows("reg.exe", args),
  );
}

/**
 * Registers a host that runs natively on Windows, with this Node and the Windows `claude.exe`.
 * Run it with Windows Node from this repo on the Windows machine.
 */
function installForWindowsNatively() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) throw new Error("LOCALAPPDATA is not set.");
  const windowsDir = NodePath.join(localAppData, "CadsenseExtensionPoc");
  // `cadsense mcp` would download its headless Chromium on the first picture, in the middle of a
  // review, where a run that ends first leaves half a browser. Download it now instead.
  const serverDir = NodePath.resolve(packageDir, "../server");
  const playwright = NodePath.join(
    NodePath.dirname(
      NodeModule.createRequire(NodePath.join(serverDir, "package.json")).resolve(
        "playwright-core/package.json",
      ),
    ),
    "cli.js",
  );
  NodeChildProcess.execFileSync(
    process.execPath,
    [playwright, "install", "chromium-headless-shell"],
    {
      stdio: "inherit",
    },
  );
  // The importer wants 2 GiB free where it keeps reviews, so a full system drive needs another.
  const environment = hostEnvironment(
    process.env.CADSENSE_POC_HOME ?? NodePath.join(packageDir, ".cadsense", "home"),
  );
  return registerOnWindows(
    windowsDir,
    windowsDir,
    [
      "@echo off",
      // `set "NAME=value"` keeps spaces and stops at the closing quote.
      ...environment.map(([name, value]) => `set "${name}=${value}"`),
      `"${process.execPath}" "${NodePath.join(packageDir, "host", "host.ts")}" 2>nul`,
    ],
    (args) => run("reg.exe", args),
  );
}

if (import.meta.main) {
  const { values } = NodeUtil.parseArgs({
    options: { "user-data-dir": { type: "string" }, windows: { type: "boolean" } },
  });
  if (values.windows) {
    const windowsDir = onWindows ? installForWindowsNatively() : installForWindowsFromWsl();
    console.log(`Registered ${HOST_NAME}. Host files: ${windowsDir}`);
    console.log(`Now load the unpacked extension from ${windowsDir}\\extension`);
  } else if (values["user-data-dir"]) {
    console.log(`Wrote ${installForUserDataDir(NodePath.resolve(values["user-data-dir"]))}`);
  } else {
    throw new Error("Usage: install-host.ts --user-data-dir <dir> | --windows");
  }
}
