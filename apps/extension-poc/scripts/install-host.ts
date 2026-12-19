/**
 * PROTOTYPE. Registers the native messaging host so a browser will start `host/host.ts` for this
 * extension, and only for this extension.
 *
 *   node scripts/install-host.ts --user-data-dir <dir>   Chromium on Linux with that profile dir
 *   node scripts/install-host.ts --windows               Chrome or a Chromium-branded browser such
 *                                                        as Helium on Windows. Run from WSL, the
 *                                                        host runs in WSL. Run with Windows Node,
 *                                                        it runs natively.
 *   ... --attach [--runtime-file <path>]                 with either: a host that attaches to the
 *                                                        Cadsense desktop app's server
 *
 * Each writes a launcher with the absolute path to node, because a browser starts the host
 * without the user's shell PATH. From WSL it is `.cadsense/run-host.sh`. Natively it is `host.bat`.
 *
 * Without --attach the host is standalone: the launcher sets CADSENSE_POC_HOME, so the host
 * starts a server of its own on that data folder, apart from the desktop app's (see the two
 * modes in `host/host.ts`). The folder is the CADSENSE_POC_HOME set when installing, else
 * `~/.cadsense-extension-poc` on Linux, %LOCALAPPDATA%\CadsenseExtensionPoc\home natively on
 * Windows, and `.cadsense/home` here for a host in WSL. A standalone native host needs this
 * repo's dependencies installed with Windows pnpm, and the built `apps/web/dist`, which its server
 * serves. Set PLAYWRIGHT_BROWSERS_PATH to keep the headless Chromium it downloads somewhere other
 * than %LOCALAPPDATA%\ms-playwright.
 *
 * With --attach the launcher sets no data folder, so the host uses the server of a running
 * Cadsense desktop app. --runtime-file names that app's `runtime/server.json`. Without it the
 * host looks under CADSENSE_HOME, else `~/.cadsense`. A desktop app started with
 * `CADSENSE_REGISTER_EXTENSION_HOST=1` registers such a host by itself.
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
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES } from "@cadsense/contracts/browserExtension";
import { isHostWindows } from "@cadsense/shared/hostProcess";
import { batArgument, batSet, shellWord } from "@cadsense/shared/launcherQuoting";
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
 * How a launcher starts the host, which decides the host's mode (`host/host.ts`):
 *
 * - With `home`, standalone: the host starts its own server on that data folder.
 *   `e2eRelaySecret` fixes its relay's secret, so the end-to-end run can call the relay as the
 *   server does. Only that run passes it.
 * - With `runtimeFile`, attach: the host uses the server of the Cadsense desktop app that
 *   publishes that file, or with null the app at the desktop's default place.
 *
 * For the end-to-end runs only:
 *
 * - `e2eWireLog`: a file the host copies each message it sends the browser to
 *   (`CADSENSE_POC_E2E_WIRE_LOG`), so the run can check what went to the browser.
 * - `e2eHostHello`: a JSON object that changes what the host says in its `hello`
 *   (`CADSENSE_POC_E2E_HOST_HELLO`), so it stands in for a desktop of another release.
 * - `e2eScript`: another host script to run in place of `host/host.ts`, such as one from before
 *   the handshake.
 */
export type HostLaunch = (
  | { readonly home: string; readonly e2eRelaySecret?: string }
  | { readonly runtimeFile: string | null }
) & {
  readonly e2eWireLog?: string;
  readonly e2eHostHello?: string;
  readonly e2eScript?: string;
};

/** The variables a launcher sets for the host, as `host/host.ts` documents them. */
function hostEnvironment(launch: HostLaunch) {
  const names = BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES;
  return Object.entries({
    [names.standaloneHome]: "home" in launch ? launch.home : undefined,
    // Where Playwright keeps the headless Chromium that draws the agent's pictures.
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
    [names.relaySecret]: "home" in launch ? launch.e2eRelaySecret : undefined,
    [names.wireLog]: launch.e2eWireLog,
    [names.hostHello]: launch.e2eHostHello,
  }).flatMap(([name, value]) => (value ? [[name, value] as const] : []));
}

/** The host's command line: node, the host, and in attach mode the runtime file to read. */
const hostCommand = (launch: HostLaunch) => [
  process.execPath,
  launch.e2eScript ?? NodePath.join(packageDir, "host", "host.ts"),
  ...("runtimeFile" in launch && launch.runtimeFile !== null
    ? ["--runtime-file", launch.runtimeFile]
    : []),
];

/** Writes the shell script a browser starts as the host. */
function writeLauncher(launcher: string, launch: HostLaunch) {
  const environment = hostEnvironment(launch).map(([name, value]) => `${name}=${shellWord(value)}`);
  NodeFS.mkdirSync(NodePath.dirname(launcher), { recursive: true });
  NodeFS.writeFileSync(
    launcher,
    `#!/bin/sh\n${[...environment, "exec", ...hostCommand(launch).map(shellWord)].join(" ")}\n`,
    { mode: 0o755 },
  );
  return launcher;
}

/**
 * Registers the host for a Chromium on Linux that runs with `--user-data-dir <userDataDir>`. The
 * launcher lives in that directory too, so each profile can have its own.
 */
export function installForUserDataDir(userDataDir: string, launch: HostLaunch) {
  const directory = NodePath.join(userDataDir, "NativeMessagingHosts");
  NodeFS.mkdirSync(directory, { recursive: true });
  const path = NodePath.join(directory, `${HOST_NAME}.json`);
  NodeFS.writeFileSync(
    path,
    hostManifest(writeLauncher(NodePath.join(userDataDir, "run-host.sh"), launch)),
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

/**
 * Registers a host that runs in WSL, from inside WSL. `attach` is the attach-mode launch, or
 * null for a standalone host on `CADSENSE_POC_HOME`, else `.cadsense/home` here.
 */
function installForWindowsFromWsl(attach: Extract<HostLaunch, { runtimeFile: unknown }> | null) {
  // `wslpath -w /` prints the UNC root, whose third segment is the distro name. WSL_DISTRO_NAME is
  // not set in every shell.
  const distro = run("wslpath", ["-w", "/"]).split("\\")[3];
  if (!distro) throw new Error("--windows must run inside WSL or on Windows.");
  const launcher = writeLauncher(
    NodePath.join(packageDir, ".cadsense", "run-host.sh"),
    attach ?? {
      home: process.env.CADSENSE_POC_HOME || NodePath.join(packageDir, ".cadsense", "home"),
    },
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
 * Run it with Windows Node from this repo on the Windows machine. `attach` is the attach-mode
 * launch, or null for a standalone host.
 */
function installForWindowsNatively(attach: Extract<HostLaunch, { runtimeFile: unknown }> | null) {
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
  // A standalone host keeps its data beside its files unless CADSENSE_POC_HOME says otherwise.
  // The importer wants 2 GiB free where it keeps its data, so a full system drive needs another.
  const launch = attach ?? {
    home: process.env.CADSENSE_POC_HOME || NodePath.join(windowsDir, "home"),
  };
  return registerOnWindows(
    windowsDir,
    windowsDir,
    [
      "@echo off",
      ...hostEnvironment(launch).map(([name, value]) => batSet(name, value)),
      `${hostCommand(launch).map(batArgument).join(" ")} 2>nul`,
    ],
    (args) => run("reg.exe", args),
  );
}

if (import.meta.main) {
  const { values } = NodeUtil.parseArgs({
    options: {
      "user-data-dir": { type: "string" },
      windows: { type: "boolean" },
      attach: { type: "boolean" },
      "runtime-file": { type: "string" },
    },
  });
  if (values["runtime-file"] && !values.attach) throw new Error("--runtime-file needs --attach.");
  const attach = values.attach
    ? { runtimeFile: values["runtime-file"] ? NodePath.resolve(values["runtime-file"]) : null }
    : null;
  if (values.windows) {
    const windowsDir = onWindows
      ? installForWindowsNatively(attach)
      : installForWindowsFromWsl(attach);
    console.log(`Registered ${HOST_NAME}. Host files: ${windowsDir}`);
    console.log(`Now load the unpacked extension from ${windowsDir}\\extension`);
  } else if (values["user-data-dir"]) {
    const launch = attach ?? {
      home:
        process.env.CADSENSE_POC_HOME || NodePath.join(NodeOS.homedir(), ".cadsense-extension-poc"),
    };
    console.log(
      `Wrote ${installForUserDataDir(NodePath.resolve(values["user-data-dir"]), launch)}`,
    );
  } else {
    throw new Error(
      "Usage: install-host.ts (--user-data-dir <dir> | --windows) [--attach [--runtime-file <path>]]",
    );
  }
}
