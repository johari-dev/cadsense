// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off
/**
 * Checks only what a change can break, at below-normal CPU priority so it can run beside
 * interactive work on the same machine.
 *
 *   node scripts/check-changed.ts              changes since the merge base with origin/main
 *   node scripts/check-changed.ts --base HEAD  only uncommitted and untracked changes
 *   node scripts/check-changed.ts --fix        let `vp check` rewrite format and lint fixes
 *   node scripts/check-changed.ts --all        every package, like CI's check and test jobs
 *
 * Steps, in order:
 *   1. check      `vp check` (format and lint) on the changed files
 *   2. typecheck  each package with a changed file, and every package that depends on it
 *   3. test       the same packages with `vitest --changed <base>`, which runs only the test
 *                 files that import a changed file, across package lines
 *
 * `--changed` follows imports, so it cannot see a change to a file a test reads from disk (a
 * fixture, the FeatureScript std). A changed file that is not a JS or TS module runs every
 * test in its package and in each package that depends on it.
 *
 * A change to a root config file (see GLOBAL_PATHS) widens all three steps to the whole repo.
 *
 * Every step and every package runs to the end, whatever failed before it. That is why this
 * runs each package's script itself instead of one `vp run --filter`: vp stops the other
 * tasks at the first failure, so one red package would hide the errors in the rest.
 *
 * The run prints one line per step, then each failed package's log tail. Evidence goes to
 * .cadsense/check/last/: a log per step and package, and summary.json with the base, the
 * files, and each command with its time and exit code. Exits 0 only when everything passed.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { parse as parseYaml } from "yaml";

const repo = NodePath.resolve(import.meta.dirname, "..");
const out = NodePath.join(repo, ".cadsense/check/last");

/** A change here can break any package, or any file's lint. Matched as path prefixes. */
const GLOBAL_PATHS = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "vite.config.ts",
  "patches/",
  "oxlint-plugin-cadsense/",
];
/** The files vitest's `--changed` can trace from a test through its imports. */
const MODULE_FILE = /\.[cm]?[jt]sx?$/;
/** Package tasks that run at once. tsgo and vitest each use many cores already. */
const CONCURRENCY = 2;
/** Vitest workers per package. With CONCURRENCY packages at once, about half the cores. */
const TEST_WORKERS = "25%";
/** Lines of a failed log to print, and characters per line. The whole log stays on disk. */
const FAILURE_TAIL_LINES = 40;
const FAILURE_LINE_CHARS = 300;

interface WorkspacePackage {
  /** Directory relative to the repo, such as `apps/web`. */
  readonly dir: string;
  readonly name: string;
  readonly scripts: ReadonlySet<string>;
  /** Names of the workspace packages it depends on. */
  readonly workspaceDeps: ReadonlyArray<string>;
}

interface Run {
  readonly label: string;
  readonly cwd: string;
  readonly command: ReadonlyArray<string>;
  readonly ms: number;
  readonly exitCode: number;
  readonly log: string;
}

const { values } = NodeUtil.parseArgs({
  options: {
    base: { type: "string" },
    all: { type: "boolean", default: false },
    fix: { type: "boolean", default: false },
  },
});

const git = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

const lines = (text: string) => text.split("\n").filter((line) => line !== "");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJson = (path: string): unknown => JSON.parse(NodeFS.readFileSync(path, "utf8"));

/** The commit to diff against: --base, else the merge base with origin/main, else with main. */
const resolveBase = (ref: string | undefined) => {
  if (ref !== undefined) return git("rev-parse", "--verify", `${ref}^{commit}`);
  for (const candidate of ["origin/main", "main"]) {
    try {
      return git("merge-base", "HEAD", candidate);
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error("Found neither origin/main nor main to compare against. Pass --base <ref>.");
};

/** Committed, staged, unstaged, and untracked changes since `base`, deletions and both sides of a rename included. */
const changedFiles = (base: string) =>
  [
    ...new Set([
      ...lines(git("diff", "--name-only", "--no-renames", base)),
      ...lines(git("ls-files", "--others", "--exclude-standard")),
    ]),
  ].sort();

/** The packages pnpm-workspace.yaml lists, with their scripts and workspace dependencies. */
const workspacePackages = (): ReadonlyArray<WorkspacePackage> => {
  const workspace: unknown = parseYaml(
    NodeFS.readFileSync(NodePath.join(repo, "pnpm-workspace.yaml"), "utf8"),
  );
  const patterns =
    isRecord(workspace) && Array.isArray(workspace.packages)
      ? workspace.packages.filter((pattern): pattern is string => typeof pattern === "string")
      : [];
  return NodeFS.globSync(patterns, { cwd: repo }).flatMap((dir) => {
    const path = NodePath.join(repo, dir, "package.json");
    if (!NodeFS.existsSync(path)) return [];
    const manifest = readJson(path);
    if (!isRecord(manifest) || typeof manifest.name !== "string") return [];
    const deps = [manifest.dependencies, manifest.devDependencies].flatMap((group) =>
      isRecord(group)
        ? Object.entries(group).flatMap(([name, spec]) =>
            typeof spec === "string" && spec.startsWith("workspace:") ? [name] : [],
          )
        : [],
    );
    return [
      {
        dir,
        name: manifest.name,
        scripts: new Set(isRecord(manifest.scripts) ? Object.keys(manifest.scripts) : []),
        workspaceDeps: deps,
      },
    ];
  });
};

/** `seeds` and every package that depends on one of them, directly or not. */
const withDependents = (
  seeds: ReadonlyArray<WorkspacePackage>,
  all: ReadonlyArray<WorkspacePackage>,
) => {
  const selected = new Set(seeds);
  for (let grew = true; grew; ) {
    grew = false;
    for (const pkg of all) {
      if (selected.has(pkg)) continue;
      if (pkg.workspaceDeps.some((dep) => [...selected].some((s) => s.name === dep))) {
        selected.add(pkg);
        grew = true;
      }
    }
  }
  return [...selected];
};

/** How many workspace packages `pkg` depends on, directly or not. */
const depth = (pkg: WorkspacePackage, all: ReadonlyArray<WorkspacePackage>): number => {
  const seen = new Set<string>();
  const visit = (name: string) => {
    for (const dep of all.find((p) => p.name === name)?.workspaceDeps ?? []) {
      if (!seen.has(dep)) {
        seen.add(dep);
        visit(dep);
      }
    }
  };
  visit(pkg.name);
  return seen.size;
};

const dirs = (packages: Iterable<WorkspacePackage>) =>
  [...packages].map((pkg) => pkg.dir).join(", ");

/** Runs `command` in `cwd` with its output in `log`. Never rejects. */
const run = (label: string, cwd: string, command: ReadonlyArray<string>, log: string) =>
  new Promise<Run>((resolve) => {
    NodeFS.mkdirSync(NodePath.dirname(log), { recursive: true });
    const fd = NodeFS.openSync(log, "w");
    const started = Date.now();
    const [executable = "", ...args] = command;
    const child = NodeChildProcess.spawn(executable, args, { cwd, stdio: ["ignore", fd, fd] });
    // A command that cannot start emits "error" and then "close", so finish only once.
    let finished = false;
    const finish = (exitCode: number, note = "") => {
      if (finished) return;
      finished = true;
      if (note !== "") NodeFS.writeSync(fd, note);
      NodeFS.closeSync(fd);
      resolve({
        label,
        cwd: NodePath.relative(repo, cwd) || ".",
        command,
        ms: Date.now() - started,
        exitCode,
        log: NodePath.relative(repo, log),
      });
    };
    child.once("error", (error) => finish(1, `Could not start ${executable}: ${error.message}\n`));
    child.once("close", (code) => finish(code ?? 1));
  });

/** Runs every job, CONCURRENCY at a time, in the order given. */
const pool = async (jobs: ReadonlyArray<() => Promise<Run>>) => {
  const results: Run[] = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      if (job) results.push(await job());
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
};

/** Prints the step's line, then each failed run's log tail. */
const report = (step: string, runs: ReadonlyArray<Run>, ms: number) => {
  const failed = runs.filter((r) => r.exitCode !== 0);
  console.log(
    `${failed.length === 0 ? "PASS" : "FAIL"} ${step.padEnd(9)} ${(ms / 1000).toFixed(1)}s`,
  );
  for (const r of failed) {
    const tail = NodeFS.readFileSync(NodePath.join(repo, r.log), "utf8").trimEnd().split("\n");
    console.log(`\n--- ${r.label} (full log: ${r.log})`);
    // Vitest can print a whole source file as one line, so cap each line too.
    for (const line of tail.slice(-FAILURE_TAIL_LINES))
      console.log(
        line.length > FAILURE_LINE_CHARS
          ? `${line.slice(0, FAILURE_LINE_CHARS)} [${line.length - FAILURE_LINE_CHARS} more chars in the log]`
          : line,
      );
  }
  if (failed.length > 0) console.log("");
};

/**
 * Deletes a package's typecheck cache when a tsconfig it reads is newer than the cache. tsgo
 * keeps the diagnostics of unchanged files and does not notice a change to the Effect
 * plugin's rules, so without this a rule change would report the old rules' result.
 */
const dropStaleTypecheckCache = (pkg: WorkspacePackage) => {
  const cache = NodePath.join(repo, pkg.dir, "tsconfig.tsbuildinfo");
  const cachedAt = NodeFS.statSync(cache, { throwIfNoEntry: false })?.mtimeMs;
  if (cachedAt === undefined) return;
  const configs = [
    NodePath.join(repo, "tsconfig.base.json"),
    NodePath.join(repo, pkg.dir, "tsconfig.json"),
  ];
  const stale = configs.some(
    (config) => (NodeFS.statSync(config, { throwIfNoEntry: false })?.mtimeMs ?? 0) > cachedAt,
  );
  if (stale) NodeFS.rmSync(cache);
};

/** Runs `script` in each package that has it, with the arguments `args` gives, and reports the step. */
const packageStep = async (
  step: string,
  packages: ReadonlyArray<WorkspacePackage>,
  script: string,
  args: (pkg: WorkspacePackage) => ReadonlyArray<string>,
) => {
  const started = Date.now();
  const runs = await pool(
    packages
      .filter((pkg) => pkg.scripts.has(script))
      .map(
        (pkg) => () =>
          run(
            pkg.dir,
            NodePath.join(repo, pkg.dir),
            ["vp", "run", script, ...args(pkg)],
            NodePath.join(out, step, `${pkg.dir.replaceAll("/", "-")}.log`),
          ),
      ),
  );
  report(step, runs, Date.now() - started);
  return { step, runs };
};

// Children inherit the priority on Linux, macOS, and Windows, so tsgo and every vitest worker
// yield to an editor, a browser, or a dev server the user is working in.
NodeOS.setPriority(NodeOS.constants.priority.PRIORITY_BELOW_NORMAL);
NodeFS.rmSync(out, { recursive: true, force: true });
NodeFS.mkdirSync(out, { recursive: true });

const base = resolveBase(values.base);
const files = changedFiles(base);
const workspace = workspacePackages();
const wide = values.all || files.some((file) => GLOBAL_PATHS.some((path) => file.startsWith(path)));
const owners = workspace.filter((pkg) => files.some((file) => file.startsWith(`${pkg.dir}/`)));
// The packages with the most workspace dependencies start first. apps/server has the most and
// runs its tests one file at a time, so it sets the wall time unless it starts early.
const packages = (wide ? [...workspace] : withDependents(owners, workspace)).toSorted(
  (a, b) => depth(b, workspace) - depth(a, workspace),
);
// A test can read these from disk, and no import records that. See the header.
const unimported = owners.filter((pkg) =>
  files.some((file) => file.startsWith(`${pkg.dir}/`) && !MODULE_FILE.test(file)),
);
const allTests = new Set(wide ? packages : withDependents(unimported, workspace));
const existing = files.filter((file) => NodeFS.existsSync(NodePath.join(repo, file)));

console.log(
  `base ${base.slice(0, 9)}, ${files.length} changed files, ${
    wide ? "all packages" : `owners: ${owners.map((p) => p.dir).join(", ") || "none"}`
  }${wide || allTests.size === 0 ? "" : `, all tests in: ${dirs(allTests)}`}`,
);

const steps: Array<{ readonly step: string; readonly runs: ReadonlyArray<Run> }> = [];
const fix = values.fix ? ["--fix"] : [];
const checkCommand = wide
  ? ["vp", "check", ...fix]
  : ["vp", "check", ...fix, "--no-error-on-unmatched-pattern", ...existing];
if (wide || existing.length > 0) {
  const started = Date.now();
  const check = await run("check", repo, checkCommand, NodePath.join(out, "check.log"));
  report("check", [check], Date.now() - started);
  steps.push({ step: "check", runs: [check] });
}
if (packages.length > 0) {
  packages.forEach(dropStaleTypecheckCache);
  steps.push(await packageStep("typecheck", packages, "typecheck", () => []));
  // With --changed, a package with no related test files exits 0 on its own.
  steps.push(
    await packageStep("test", packages, "test", (pkg) => [
      ...(allTests.has(pkg) ? [] : ["--changed", base]),
      `--maxWorkers=${TEST_WORKERS}`,
    ]),
  );
}

const ok = steps.every(({ runs }) => runs.every((r) => r.exitCode === 0));
NodeFS.writeFileSync(
  NodePath.join(out, "summary.json"),
  `${JSON.stringify(
    {
      base,
      wide,
      files,
      owners: owners.map((p) => p.dir),
      allTests: [...allTests].map((p) => p.dir),
      steps,
      ok,
    },
    null,
    2,
  )}\n`,
);
if (steps.length === 0) console.log("Nothing to check.");
process.exitCode = ok ? 0 : 1;
