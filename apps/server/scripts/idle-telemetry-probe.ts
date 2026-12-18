// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * Measures what resource telemetry costs an idle server: one with no client attached.
 *
 *   node apps/server/scripts/idle-telemetry-probe.ts --out .cadsense/perf/idle-$(date +%s) [--seconds 90]
 *   node apps/server/scripts/idle-telemetry-probe.ts --out .cadsense/perf/live-$(date +%s) --diagnostics
 *
 * It starts `src/bin.ts` on a fresh data directory and puts a small proxy in front of the native
 * resource monitor (via CADSENSE_RESOURCE_MONITOR_PATH). The proxy logs every command the server
 * sends. After a 10 s warm-up the probe reads the server's and the sidecar's CPU time from /proc,
 * waits --seconds, reads them again, and has the proxy ask the sidecar for its history over the
 * window. The sidecar records every sample in that history, so its length is the sample count.
 * Results land in <out>/result.json, <out>/summary.json and <out>/commands.ndjson.
 *
 * --diagnostics starts the dev app instead, with empty CLI config folders, and keeps Settings >
 * Diagnostics open in headless Chromium for the whole window, so the live path is measured too.
 * It then saves a screenshot of the Resource History stats.
 *
 * Linux only: CPU time comes from /proc/<pid>/stat.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { isolatedCliEnv, parseE2eArgs, repo, runE2e, waitFor } from "./e2e-harness.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Proxy mode: the server spawns this through a wrapper script, with stdin and stdout as the
// sidecar protocol. Forwards both ways, logs commands, and on SIGUSR2 reads the sidecar's history
// without passing the reply on to the server.
if (process.argv[2] === "--proxy") {
  const [, , , sidecarPath, controlDir] = process.argv;
  if (sidecarPath === undefined || controlDir === undefined) throw new Error("proxy needs paths");
  const sidecar = NodeChildProcess.spawn(sidecarPath, [], { stdio: ["pipe", "pipe", "inherit"] });
  const commands = NodeFS.createWriteStream(NodePath.join(controlDir, "commands.ndjson"));
  NodeFS.writeFileSync(
    NodePath.join(controlDir, "pids.json"),
    JSON.stringify({ serverPid: process.ppid, sidecarPid: sidecar.pid }),
  );
  const requestId = "idle-telemetry-probe";
  let historyCount = 0;
  NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
    commands.write(`${JSON.stringify({ at: Date.now(), command: JSON.parse(line) })}\n`);
    sidecar.stdin.write(`${line}\n`);
  });
  process.stdin.on("end", () => sidecar.stdin.end());
  NodeReadline.createInterface({ input: sidecar.stdout }).on("line", (line) => {
    const event = JSON.parse(line) as {
      type?: string;
      requestId?: string;
      done?: boolean;
      snapshots?: ReadonlyArray<{ sampledAtUnixMs?: number }>;
    };
    if (event.type === "historyChunk" && event.requestId === requestId) {
      historyCount += event.snapshots?.length ?? 0;
      if (event.done)
        NodeFS.writeFileSync(
          NodePath.join(controlDir, "history.json"),
          JSON.stringify({ snapshotCount: historyCount }),
        );
      return;
    }
    process.stdout.write(`${line}\n`);
  });
  process.on("SIGUSR2", () => {
    const windowMs = Number(NodeFS.readFileSync(NodePath.join(controlDir, "window-ms"), "utf8"));
    historyCount = 0;
    sidecar.stdin.write(
      `${JSON.stringify({ version: 2, type: "readHistory", requestId, windowMs })}\n`,
    );
  });
  sidecar.on("exit", (code) => process.exit(code ?? 0));
} else {
  const { values, out } = parseE2eArgs("--out <dir> [--seconds <n>] [--diagnostics]", {
    seconds: { type: "string" },
    diagnostics: { type: "boolean" },
  });
  const seconds = Number(values.seconds ?? "90");
  const clockTicks = Number(NodeChildProcess.execSync("getconf CLK_TCK").toString().trim());
  // utime + stime, fields 14 and 15 of /proc/<pid>/stat, counted after the ")" of the name.
  const cpuMs = (pid: number) => {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return ((Number(fields[11]) + Number(fields[12])) * 1_000) / clockTicks;
  };

  await runE2e(out, async (run) => {
    const sidecar = NodePath.join(
      repo,
      "native/resource-monitor/target/release/cadsense-resource-monitor",
    );
    run.check("the release sidecar is built", NodeFS.existsSync(sidecar), { sidecar });
    const wrapper = NodePath.join(out, "resource-monitor-proxy.sh");
    NodeFS.writeFileSync(
      wrapper,
      `#!/bin/sh\nexec "${process.execPath}" "${import.meta.filename}" --proxy "${sidecar}" "${out}"\n`,
      { mode: 0o755 },
    );
    const page = values.diagnostics
      ? await (async () => {
          const { url } = await run.startDevApp({
            home: NodePath.join(out, "home"),
            env: { ...isolatedCliEnv(out), CADSENSE_RESOURCE_MONITOR_PATH: wrapper },
          });
          const page = await (
            await run.launchChromium()
          ).newPage({ viewport: { width: 1440, height: 1200 } });
          await page.goto(`${url}?settings=diagnostics`, { waitUntil: "load" });
          await page.getByText("Resource History").waitFor({ timeout: 90_000 });
          return page;
        })()
      : await run
          .startServer({
            baseDir: NodePath.join(out, "base"),
            logPath: NodePath.join(out, "server.log"),
            env: { ...process.env, CADSENSE_RESOURCE_MONITOR_PATH: wrapper },
          })
          .then(() => undefined);
    const pids = await waitFor(
      "the server to start the resource monitor",
      () => {
        const file = NodePath.join(out, "pids.json");
        return NodeFS.existsSync(file)
          ? (JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
              serverPid: number;
              sidecarPid: number;
            })
          : undefined;
      },
      60_000,
    );
    await sleep(10_000);

    const startedAt = performance.now();
    const before = { server: cpuMs(pids.serverPid), sidecar: cpuMs(pids.sidecarPid) };
    await sleep(seconds * 1_000);
    const after = { server: cpuMs(pids.serverPid), sidecar: cpuMs(pids.sidecarPid) };
    const windowMs = Math.round(performance.now() - startedAt);

    NodeFS.writeFileSync(NodePath.join(out, "window-ms"), String(windowMs));
    const proxyPid = Number(
      NodeChildProcess.execSync(`ps -o ppid= -p ${pids.sidecarPid}`).toString().trim(),
    );
    process.kill(proxyPid, "SIGUSR2");
    const history = await waitFor(
      "the sidecar history",
      () => {
        const file = NodePath.join(out, "history.json");
        return NodeFS.existsSync(file)
          ? (JSON.parse(NodeFS.readFileSync(file, "utf8")) as { snapshotCount: number })
          : undefined;
      },
      15_000,
    );

    const commands = NodeFS.readFileSync(NodePath.join(out, "commands.ndjson"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { command: { type: string } }).command);
    const result = {
      windowSeconds: windowMs / 1_000,
      serverCpuMs: after.server - before.server,
      sidecarCpuMs: after.sidecar - before.sidecar,
      sidecarSamples: history.snapshotCount,
      commands,
    };
    NodeFS.writeFileSync(NodePath.join(out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify({ ...result, commands: commands.map((command) => command.type) }));
    run.check(
      "the server configured the sidecar",
      commands.some((c) => c.type === "configure"),
    );
    run.check("the sidecar answered the history read", history.snapshotCount >= 0, result);
    if (page !== undefined) {
      // Both history sections read once on open, before the live subscription starts sampling.
      for (const refresh of await page
        .getByRole("button", { name: "Refresh resource history" })
        .all())
        await refresh.click();
      await sleep(2_000);
      await page.getByText("Resource History").first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: NodePath.join(out, "diagnostics.png") });
      run.check(
        "with diagnostics open the sidecar samples about once a second",
        history.snapshotCount >= seconds * 0.8,
        { sidecarSamples: history.snapshotCount },
      );
    }
  });
}
