---
name: check-cadsense-change
description: Verify a cadsense code change before handing it back, committing, or opening a PR. Covers format, lint, typecheck, unit tests for only the affected packages, and headless end-to-end checks, all sized to share the machine with a person working on it.
---

# Check a cadsense change

The person who owns this machine works on it while agents run. Every check here runs at below-normal CPU priority, headless, on worktree-local state and ports. Keep it that way: run the commands below as written, and verify UI in headless Chromium.

## Run the changed-files check

Run from the repository root after each edit you want verified:

```bash
node scripts/check-changed.ts
```

It diffs against the merge base with `origin/main`, uncommitted and untracked files included. It then runs `vp check` on those files, typechecks their packages and every dependent package, and runs `vitest --changed`, which picks only the test files that import a changed file, across package lines. Your check is _green_ when it exits 0.

- **Read the output, then the evidence.** Each step prints one line. A failed step also prints its log tail. Full logs and `summary.json` are in `.cadsense/check/last/`.
- **`--fix`** lets `vp check` rewrite format and lint fixes in place.
- **`--base HEAD`** narrows the check to uncommitted work, which is the fastest loop while iterating.
- **`--all`** runs every package. A change to a root config file (`package.json`, the lockfile, `tsconfig.base.json`, `vite.config.ts`, `patches/`, the oxlint plugin) widens to all packages on its own.
- **A changed file that is not a JS or TS module** (a fixture, a `.fs` file in the FeatureScript std, a package's `package.json`) runs every test in its package and in each dependent package. `--changed` follows imports, and a test can read such a file from disk.

Typical times on this machine: a web-only edit takes about 10s. An edit in `packages/shared` reaches about 70 server test files, which run one at a time, so about 2 minutes. A full run takes about 3 minutes. Typecheck is incremental, so a repeat run only re-checks what changed.

## When the check selects no tests

`test` passes with zero test files when no unit test imports the changed module. `apps/server/src/server.ts` and `ws.ts` are like this. Cover that code with an end-to-end script instead.

## Verify behaviour end to end

The `*-e2e.ts` scripts in `apps/server/scripts/` start their own dev server on a fresh data directory and free ports, drive headless Chromium, and leave screenshots and `summary.json` under `--out`. Read the top of `e2e-harness.ts` before writing a new one. A run takes 15 to 20 seconds.

```bash
node apps/server/scripts/settings-overlay-e2e.ts --out .cadsense/e2e/settings-overlay-$(date +%s)
```

If Chromium is missing, the harness prints the install command for the pinned `playwright-core`. Use that command, not `npx playwright install`, which fetches a different build.

To keep a dev server open across many checks instead, follow the `test-cadsense-app` skill. Use `vp run dev` and a headless browser for this. `dev:desktop` opens Electron windows on the person's desktop and takes focus.

## Known flake

`packages/featurescript/test/faceOps.e2e.test.ts` > "doesn't slow booleans that touch no cylinder" compares two timings. It can fail when the machine is busy. Re-run that file alone before treating the failure as real:

```bash
cd packages/featurescript && vp test run test/faceOps.e2e.test.ts -t "touch no cylinder"
```
