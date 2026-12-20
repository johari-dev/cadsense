/**
 * PROTOTYPE. Registers the native messaging host so a browser will start `host/host.ts` for this
 * extension, and only for this extension.
 *
 *   node scripts/install-host.ts --user-data-dir <dir>   Chromium on Linux with that profile dir
 *   node scripts/install-host.ts --windows               Chrome or a Chromium-branded browser such
 *                                                        as Helium on Windows. Run from WSL, the
 *                                                        host runs in WSL. Run with Windows Node,
 *                                                        it runs natively.
 *
 * Each writes a launcher with the absolute path to node, because a browser starts the host
 * without the user's shell PATH. From WSL it is `.cadsense/run-host.sh`. Natively it is `host.bat`.
 * A native host needs this repo's dependencies installed with Windows pnpm, and the built
 * `apps/web/dist`, which the server serves. It keeps its data in
 * %LOCALAPPDATA%\CadsenseExtensionPoc\home. Set CADSENSE_POC_HOME when installing to keep it
 * somewhere else, and PLAYWRIGHT_BROWSERS_PATH to keep the headless Chromium it downloads
 * somewhere other than %LOCALAPPDATA%\ms-playwright. A host in WSL keeps its data in
 * `.cadsense/home` here.
 *
 * --windows writes to %LOCALAPPDATA%\CadsenseExtensionPoc: `host.bat`, the host manifest, and
 * a copy of the built extension in `extension\` to load unpacked. It adds two HKCU registry
 * values. Undo it by removing the extension in the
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

/** Whether this script runs on Windows itself, not in WSL. */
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

/**
 * The variables the host reads, as `host/host.ts` documents them. Unset ones are left out.
 * `e2eRelaySecret` is for the end-to-end run's launcher only: see `host.ts`.
 */
function hostEnvironment(home?: string, e2eRelaySecret?: string) {
  return Object.entries({
    CADSENSE_POC_HOME: home,
    // Where Playwright keeps the headless Chromium that draws the agent's pictures.
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
    CADSENSE_POC_E2E_RELAY_SECRET: e2eRelaySecret,
  }).flatMap(([name, value]) => (value ? [[name, value] as const] : []));
}

/**
 * One word for a POSIX shell, whatever `value` holds. Inside single quotes nothing is special but
 * the quote itself, which is written as: close the quotes, an escaped quote, open them again.
 */
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Refuses what cmd.exe cannot hold inside double quotes: a quote, or a line break. */
const batQuotable = (value: string) => {
  if (/["\r\n]/.test(value))
    throw new Error(`${JSON.stringify(value)} cannot be quoted for host.bat.`);
  // In a batch file `%%` is one percent sign, and a single one starts a variable.
  return value.replaceAll("%", "%%");
};

/**
 * One argument of a command in `host.bat`, whatever `value` holds: in double quotes, where
 * cmd.exe reads spaces and `& | < > ^ ( )` as text. Backslashes before the closing quote are
 * doubled, because the program that gets the argument reads `\"` as a quote.
 */
export const batArgument = (value: string) =>
  `"${batQuotable(value).replace(/\\+$/, (ending) => ending + ending)}"`;

/** A `host.bat` line that sets a variable to exactly `value`. The quotes are not part of it. */
export const batSet = (name: string, value: string) => {
  if (!/^\w+$/.test(name)) throw new Error(`${JSON.stringify(name)} is not a variable name.`);
  return `set "${name}=${batQuotable(value)}"`;
};

/**
 * Writes the shell script a browser starts as the host. It sets the host's environment, which
 * `host/host.ts` documents. `home` is the host's data directory; without it the host uses its
 * default.
 */
function writeLauncher(launcher: string, home?: string, e2eRelaySecret?: string) {
  const environment = hostEnvironment(home, e2eRelaySecret).map(
    ([name, value]) => `${name}=${shellQuote(value)}`,
  );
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
 * `e2eRelaySecret` fixes the relay's secret, so the end-to-end run can call the relay as the
 * server does. Only that run passes it.
 */
export function installForUserDataDir(userDataDir: string, home?: string, e2eRelaySecret?: string) {
  const directory = NodePath.join(userDataDir, "NativeMessagingHosts");
  NodeFS.mkdirSync(directory, { recursive: true });
  const path = NodePath.join(directory, `${HOST_NAME}.json`);
  NodeFS.writeFileSync(
    path,
    hostManifest(writeLauncher(NodePath.join(userDataDir, "run-host.sh"), home, e2eRelaySecret)),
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
  // by the first host and stop a second panel's host from starting. To see why a host exits, read
  // `host.log` in its data folder.
  return registerOnWindows(
    windowsDir,
    run("wslpath", [windowsDir]),
    [
      "@echo off",
      'set "WSL=%SystemRoot%\\System32\\wsl.exe"',
      'if exist "%SystemRoot%\\Sysnative\\wsl.exe" set "WSL=%SystemRoot%\\Sysnative\\wsl.exe"',
      `"%WSL%" -d ${batArgument(distro)} --exec ${batArgument(launcher)} 2>nul`,
    ],
    (args) => runWindows("reg.exe", args),
  );
}

/** Whether a Windows path is on a network share, which is where Windows sees a WSL folder. */
export const isUncPath = (path: string) => /^[\\/]{2}/.test(path);

/**
 * Registers a host that runs natively on Windows, with this Node.
 * Run it with Windows Node from this repo on the Windows machine.
 */
function installForWindowsNatively() {
  // pnpm's links in a WSL checkout are Linux symlinks, which Windows Node cannot follow: the host
  // would exit at its first import.
  if (isUncPath(packageDir))
    throw new Error(
      `This checkout is at ${packageDir}, a network path such as a WSL folder. A native Windows host needs a clone on a Windows drive, with \`pnpm install\` run there by Windows pnpm. To run the host in WSL, run this script inside WSL.`,
    );
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) throw new Error("LOCALAPPDATA is not set.");
  const windowsDir = NodePath.join(localAppData, "CadsenseExtensionPoc");
  // The server would download its headless Chromium on the first picture, in the middle of a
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
  // Without CADSENSE_POC_HOME the host uses its default, %LOCALAPPDATA%\CadsenseExtensionPoc\home.
  // The importer wants 2 GiB free where it keeps its data, so a full system drive needs another.
  const environment = hostEnvironment(process.env.CADSENSE_POC_HOME);
  return registerOnWindows(
    windowsDir,
    windowsDir,
    [
      "@echo off",
      ...environment.map(([name, value]) => batSet(name, value)),
      `${batArgument(process.execPath)} ${batArgument(NodePath.join(packageDir, "host", "host.ts"))} 2>nul`,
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
