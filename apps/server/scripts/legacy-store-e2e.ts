// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check that the app starts on a data folder the older CadSense app left behind. That
 * app used the same `userdata/state.sqlite` and recorded migration ids 1-37 under other names, so
 * migrating it failed at 047_OnshapeConnections and the server exited on every start.
 *
 * The run writes a small stand-in for that store (its migration table, the legacy Onshape tables,
 * and a WAL that was never checkpointed) into a fresh data folder, starts the dev app on it, and
 * checks that the server moved the store aside, logged one line saying so, and serves onboarding.
 *
 *   node apps/server/scripts/legacy-store-e2e.ts --out .cadsense/e2e/legacy-store-$(date +%s)
 *
 * Evidence under --out: home/ (the data folder, with the backup kept), dev.log, NN-*.png, and
 * summary.json.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { writeLegacyCadsenseStore } from "../src/persistence/testFixtures/legacyCadsenseStore.ts";
import { isolatedCliEnv, parseE2eArgs, runE2e, waitFor } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const home = NodePath.join(out, "home");
const userdata = NodePath.join(home, "userdata");
const dbPath = NodePath.join(userdata, "state.sqlite");
NodeFS.mkdirSync(userdata, { recursive: true });
writeLegacyCadsenseStore(dbPath, { leaveWal: true });

const readOnly = <T>(path: string, query: string) => {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(query).all() as T[];
  } finally {
    db.close();
  }
};

await runE2e(out, async (run) => {
  const { check } = run;
  const app = await run.startDevApp({ home, env: isolatedCliEnv(out) });
  const page = await (
    await run.launchChromium()
  ).newPage({ viewport: { width: 1280, height: 860 } });
  const step = run.screenshotSteps(page);

  await step("onboarding", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page.getByText("Connect an AI reviewer").first().waitFor({ timeout: 120_000 });
  });
  check("the app shows onboarding", true);

  const backups = NodeFS.readdirSync(userdata).filter((name) => name.startsWith("state.legacy-"));
  const backup = backups.find((name) => name.endsWith(".sqlite"));
  check(
    "the old store is kept beside the new one, under a legacy name",
    backup !== undefined && /^state\.legacy-\d{8}T\d{6}Z\.sqlite$/.test(backup),
    { files: NodeFS.readdirSync(userdata).toSorted() },
  );
  if (backup !== undefined) {
    const rows = readOnly<{ connection_id: string }>(
      NodePath.join(userdata, backup),
      "SELECT connection_id FROM onshape_connections",
    );
    check("the backup keeps the old data, including the WAL write", rows.length === 1, { rows });
  }

  const applied = readOnly<{ migration_id: number; name: string }>(
    dbPath,
    "SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id",
  );
  check(
    "the new store has this app's migrations, not the old ones",
    applied.find((row) => row.migration_id === 35)?.name === "ProjectionThreadTitleRegeneration" &&
      applied.some((row) => row.name === "OnshapeConnections"),
    { last: applied.at(-1), count: applied.length },
  );

  const log = await waitFor("the set-aside log line", () => {
    const text = NodeFS.readFileSync(NodePath.join(out, "dev.log"), "utf8");
    return text.split("\n").find((line) => line.includes("database from another version"));
  });
  check("the server logs one line naming the backup", log.includes(backup ?? "<none>"), { log });
  check(
    "the lock files are still beside the store",
    NodeFS.existsSync(`${dbPath}.server-lock`) && NodeFS.existsSync(`${dbPath}.server-lock.pid`),
  );
  await app.stop();
});
