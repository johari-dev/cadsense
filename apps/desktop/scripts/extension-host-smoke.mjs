/**
 * The packaged app's browser extension host, on the system it was built for. Called by
 * `cad-packaged-smoke.mjs`, in a launch of its own:
 *
 * 1. The app starts with `CADSENSE_REGISTER_EXTENSION_HOST=1` on a new data folder. It must write
 *    `runtime/server.json` and register its native messaging host for Chromium: a manifest in
 *    the browser's folder (macOS, Linux), or a registry value that names one (Windows).
 * 2. The launcher the manifest names is started as a browser starts it: with the extension's
 *    origin as its argument (and on Windows through cmd.exe, with `--parent-window`), stdio
 *    pipes, and a small environment. Chrome's native messaging framing on its stdio: a 4-byte
 *    little-endian length, then JSON.
 * 3. It must answer the extension's `hello` with its own, naming the app's version. Then
 *    `open_backend` must be answered with the running server, and the server must accept the
 *    credential in the answer. That credential is not the runtime file's token, and the server
 *    refuses it a relay registration. On macOS the host must not show up as an app (a dock icon).
 *
 * Registration writes the user's browser setup. On Linux this run points it at a temporary
 * folder (`XDG_CONFIG_HOME`). On macOS it goes to `~/Library/Application Support/<browser>`, and
 * on Windows to `HKCU\Software\<browser>\NativeMessagingHosts`. So `runExtensionHostSmoke` puts
 * back what it found there, and its caller runs it only in CI unless told to
 * (`--allow-browser-registration`).
 */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { _electron } from "playwright-core";

const HOST_NAME = "app.cadsense.extension_poc";
const EXTENSION_ID = "hijgapdckifoollegoihmjnlghhmbjoi";
const ORIGIN = `chrome-extension://${EXTENSION_ID}/`;
/** Where each browser keeps its hosts, as `NativeHostRegistration.ts` has them. */
const BROWSERS = {
  linux: ["google-chrome", "microsoft-edge", "chromium"],
  darwin: ["Google/Chrome", "Microsoft Edge", "Chromium"],
  win32: ["Google\\Chrome", "Microsoft\\Edge", "Chromium"],
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Resolves with `read()` once it is not undefined, or fails after `limitMs`. */
const waitFor = async (what, read, limitMs = 90_000) => {
  for (let waited = 0; waited < limitMs; waited += 250) {
    const value = await read();
    if (value !== undefined) return value;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${what}`);
};

// --- What registration touches, and putting it back -------------------------------------------

const registryKey = (browser) => `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${HOST_NAME}`;
const regQuery = (key) => {
  const result = NodeChildProcess.spawnSync("reg.exe", ["query", key, "/ve"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  return /^\s+.*?\s+REG_SZ\s+(.+?)\s*$/mu.exec(result.stdout)?.[1] ?? null;
};
const reg = (args) => {
  const result = NodeChildProcess.spawnSync("reg.exe", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`reg ${args.join(" ")}: ${result.stderr}`);
};

/**
 * What registration may change, as it is now, with `restore` to put it back. On Linux and macOS:
 * each browser folder (made for Chromium when missing, so one browser is "installed") and the
 * manifest in it. On Windows: the three registry values.
 */
async function browserRegistration(platform, appDataDirectory) {
  if (platform === "win32") {
    const before = BROWSERS.win32.map((browser) => ({
      key: registryKey(browser),
      value: regQuery(registryKey(browser)),
    }));
    return {
      manifestPath: () => regQuery(registryKey("Chromium")) ?? undefined,
      restore: () => {
        for (const { key, value } of before)
          if (value === null) {
            if (regQuery(key) !== null) reg(["delete", key, "/f"]);
          } else reg(["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"]);
      },
    };
  }
  const folders = BROWSERS[platform].map((browser) => {
    const folder = NodePath.join(appDataDirectory, browser);
    const hosts = NodePath.join(folder, "NativeMessagingHosts");
    const manifest = NodePath.join(hosts, `${HOST_NAME}.json`);
    return {
      folder,
      hosts,
      manifest,
      folderExisted: NodeFS.existsSync(folder),
      hostsExisted: NodeFS.existsSync(hosts),
      content: NodeFS.existsSync(manifest) ? NodeFS.readFileSync(manifest) : null,
    };
  });
  const chromium = folders[2];
  if (!chromium.folderExisted) await NodeFSP.mkdir(chromium.folder, { recursive: true });
  return {
    manifestPath: () => (NodeFS.existsSync(chromium.manifest) ? chromium.manifest : undefined),
    restore: () => {
      for (const place of folders) {
        if (place.content === null) NodeFS.rmSync(place.manifest, { force: true });
        else NodeFS.writeFileSync(place.manifest, place.content);
        if (!place.hostsExisted) NodeFS.rmSync(place.hosts, { recursive: true, force: true });
        if (!place.folderExisted) NodeFS.rmSync(place.folder, { recursive: true, force: true });
      }
    },
  };
}

// --- The launcher, as a browser starts it ------------------------------------------------------

/** A small environment, as a browser started from the desktop has, without a shell's PATH. */
function browserEnvironment(platform, directory) {
  if (platform === "win32") {
    const root = process.env.SystemRoot ?? "C:\\Windows";
    return {
      SystemRoot: root,
      windir: root,
      ComSpec: NodePath.join(root, "System32", "cmd.exe"),
      PATH: NodePath.join(root, "System32"),
      TEMP: NodeOS.tmpdir(),
      TMP: NodeOS.tmpdir(),
      USERPROFILE: NodeOS.homedir(),
    };
  }
  return { PATH: "/usr/bin:/bin", HOME: NodeOS.homedir(), TMPDIR: directory };
}

/** Starts the launcher with native messaging on its stdio. */
function startLauncher(platform, launcher, directory) {
  const child =
    platform === "win32"
      ? // As Chrome does: cmd.exe runs the batch file, with the origin and the parent window.
        NodeChildProcess.spawn(
          "cmd.exe",
          ["/d", "/s", "/c", `""${launcher}" ${ORIGIN} --parent-window=0"`],
          {
            env: browserEnvironment(platform, directory),
            stdio: ["pipe", "pipe", "pipe"],
            windowsVerbatimArguments: true,
            windowsHide: true,
          },
        )
      : NodeChildProcess.spawn(launcher, [ORIGIN], {
          env: browserEnvironment(platform, directory),
          stdio: ["pipe", "pipe", "pipe"],
        });
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += chunk.toString("utf8")));
  child.stdin.on("error", () => {});
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  const received = [];
  let buffered = Buffer.alloc(0);
  child.stdout.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
      const length = buffered.readUInt32LE(0);
      received.push(JSON.parse(buffered.subarray(4, 4 + length).toString("utf8")));
      buffered = buffered.subarray(4 + length);
    }
  });
  return {
    pid: child.pid,
    exited,
    errors: () => errors,
    send: (message) => {
      const body = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      child.stdin.write(Buffer.concat([header, body]));
    },
    /**
     * The first message of `type`, within 90 seconds (a cold start of the app's runtime). While
     * it waits for `backend`, a `backend_failed` ends the wait at once, with the host's reason.
     */
    receive: (type) =>
      waitFor(`the host's ${type}`, () => {
        const failed =
          type === "backend" && received.find((message) => message.type === "backend_failed");
        if (failed)
          throw new Error(
            `The host answered backend_failed (${failed.reason ?? "no reason"}): ${failed.message}`,
          );
        return received.find((message) => message.type === type);
      }).catch((error) => {
        throw new Error(`${error.message} (stderr: ${errors})`);
      }),
    end: async () => {
      child.stdin.end();
      const code = await Promise.race([exited, sleep(15_000).then(() => "running")]);
      if (code === "running") child.kill();
      return code;
    },
  };
}

/** What the server says of `token`: authenticated or not. */
const session = async (httpUrl, token) => {
  const response = await fetch(new URL("api/auth/session", httpUrl), {
    headers: { authorization: `Bearer ${token}` },
  });
  return (await response.json()).authenticated === true;
};

/**
 * Runs `work`, then each of `cleanups` in order, each also when `work` or a cleanup before it
 * failed. Gives `work`'s result. When `work` failed, throws its error, and with it every cleanup
 * error, as one `AggregateError` whose message is `work`'s. When only a cleanup failed, throws
 * that: a check that passed still fails when it could not put things back.
 */
export async function withCleanups(work, cleanups) {
  let result;
  let failure = null;
  try {
    result = await work();
  } catch (error) {
    failure = error;
  }
  const cleanupErrors = [];
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (failure !== null && cleanupErrors.length > 0)
    throw Object.assign(new AggregateError([failure, ...cleanupErrors], String(failure)), {
      extensionHost: failure.extensionHost,
    });
  if (failure !== null) throw failure;
  if (cleanupErrors.length > 0) throw cleanupErrors[0];
  return result;
}

/**
 * Runs the check, and gives what it saw for the smoke's report. `launch` describes the packaged
 * app (`executablePath`, and `appImage` on Linux). `env` is the smoke's environment for the app.
 * Whatever happens, it closes the app, puts back the browsers' registration and removes its
 * temporary folder, and an error in that is kept beside the check's own (`withCleanups`).
 */
export async function runExtensionHostSmoke({ platform, executablePath, appImage, env, output }) {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cadsense-ext-host-"));
  const baseDir = NodePath.join(directory, "app-state");
  const xdgConfig = NodePath.join(directory, "xdg-config");
  const appDataDirectory =
    platform === "darwin"
      ? NodePath.join(NodeOS.homedir(), "Library", "Application Support")
      : xdgConfig;
  const seen = { directory, baseDir };
  let registration;
  let application;
  return withCleanups(async () => {
    try {
      registration = await browserRegistration(platform, appDataDirectory);
      return await check();
    } catch (error) {
      seen.passed = false;
      seen.error = String(error);
      throw Object.assign(error, { extensionHost: seen });
    }
  }, [
    async () => {
      await application?.close().catch(() => undefined);
    },
    () => registration?.restore(),
    () => NodeFSP.rm(directory, { recursive: true, force: true }),
  ]);

  /** The check itself. */
  async function check() {
    application = await _electron.launch({
      executablePath,
      cwd: directory,
      timeout: 45_000,
      env: {
        ...env,
        CADSENSE_HOME: baseDir,
        XDG_CONFIG_HOME: xdgConfig,
        APPDATA: NodePath.join(directory, "electron-profile"),
        LOCALAPPDATA: NodePath.join(directory, "electron-local"),
        CADSENSE_REGISTER_EXTENSION_HOST: "1",
        // The app runs from the extracted AppImage, and registers its launcher as one started
        // from the AppImage file, which a browser then starts.
        ...(appImage ? { APPIMAGE: appImage } : {}),
      },
    });
    const page = await application.firstWindow({ timeout: 45_000 });
    await page.getByTestId("sidebar-add-project-trigger").waitFor({ timeout: 45_000 });
    const appVersion = await application.evaluate(({ app }) => app.getVersion());
    seen.appVersion = appVersion;

    // 1. The runtime file and the host manifest.
    const runtimeFile = NodePath.join(baseDir, "runtime", "server.json");
    const server = await waitFor("runtime/server.json", () =>
      NodeFS.existsSync(runtimeFile)
        ? JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8"))
        : undefined,
    );
    NodeAssert.ok(await session(server.httpUrl, server.token), "server.json names the server");
    // This launch's manifest: its launcher is in this run's data folder. The app leaves another
    // app's registration alone while that one's launcher exists, so an earlier launch's can stay
    // registered, and its host attaches to a desktop that is not running.
    const inBaseDir = (path) =>
      platform === "win32"
        ? path.toLowerCase().startsWith(baseDir.toLowerCase())
        : path.startsWith(baseDir);
    let registered = null;
    const manifestPath = await waitFor("this launch's host manifest", () => {
      const path = registration.manifestPath();
      if (path === undefined) return undefined;
      registered = JSON.parse(NodeFS.readFileSync(path, "utf8"));
      return inBaseDir(registered.path) ? path : undefined;
    }).catch((error) => {
      throw new Error(
        `${error.message}: the registered launcher is ${registered?.path ?? "none"}, not in ${baseDir}`,
      );
    });
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
    NodeAssert.equal(manifest.name, HOST_NAME);
    NodeAssert.deepEqual(manifest.allowed_origins, [ORIGIN]);
    const launcherText = NodeFS.readFileSync(manifest.path, "utf8");
    seen.manifest = { path: manifestPath, launcher: manifest.path };
    await NodeFSP.writeFile(NodePath.join(output, "extension-host-launcher.txt"), launcherText);
    NodeAssert.ok(
      launcherText.includes("ELECTRON_RUN_AS_NODE"),
      "The launcher runs the app's executable as Node",
    );

    // 2, 3. Started as a browser starts it.
    const host = startLauncher(platform, manifest.path, directory);
    seen.hostPid = host.pid;
    // As the extension's background does: its hello first (`src/protocol.ts` in the extension).
    host.send({
      type: "hello",
      protocol: 1,
      oldestPeerProtocol: 1,
      minPeerVersion: appVersion,
      capabilities: ["onshape-call-binding", "onshape-cancel", "page-credential"],
      version: appVersion,
    });
    host.send({ type: "open_backend" });
    const hello = await host.receive("hello");
    seen.hostHello = hello;
    NodeAssert.equal(hello.protocol, 1, "The host speaks the handshake");
    NodeAssert.equal(hello.version, appVersion, "The host names the app that registered it");
    const answer = await host.receive("backend");
    seen.serverVersion = answer.serverVersion ?? null;
    NodeAssert.equal(answer.httpUrl, server.httpUrl, "The host names the running server");
    NodeAssert.ok(await session(answer.httpUrl, answer.token), "The server accepts the answer");
    // A credential of the pages' own, which the relay route refuses.
    NodeAssert.notEqual(answer.token, server.token, "The host never sends the desktop's token");
    const relay = await fetch(new URL("api/onshape/session-relay", server.httpUrl), {
      method: "PUT",
      headers: { authorization: `Bearer ${answer.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        socketPath: NodePath.join(directory, "x.sock"),
        secret: "x".repeat(32),
      }),
    });
    seen.relayWithPageCredential = relay.status;
    NodeAssert.equal(relay.status, 403, "The relay route refuses the page's credential");
    if (platform === "darwin") {
      // An app with a dock icon is one LaunchServices knows. The host must not be one.
      const apps = NodeChildProcess.spawnSync("lsappinfo", ["list"], { encoding: "utf8" }).stdout;
      seen.hostIsAnApp = new RegExp(`\\bpid = ${host.pid}\\b`).test(apps);
      NodeAssert.equal(seen.hostIsAnApp, false, "The host shows no dock icon");
    }
    seen.hostExit = await host.end();
    seen.hostStderr = host.errors().slice(0, 4_000);
    NodeAssert.equal(seen.hostExit, 0, `The host exits when the browser goes: ${host.errors()}`);
    seen.passed = true;
    return seen;
  }
}
