import { describe, expect, it } from "vite-plus/test";

import { isSearchWithNoMatches } from "./searchCommand.ts";

// Ways the rule can go wrong, written before the code:
// - A search that exits 1 with no output still shows as failed (rg, grep, egrep, fgrep,
//   git grep, ag, ack, findstr), including behind a path, `.exe`, or an env prefix.
// - Shell wrappers hide the search: Codex reports `/bin/bash -lc '...'`, PowerShell
//   `-Command "..."`, and `cmd /c ...`.
// - The search is the last stage that sets the exit code: `cat a | grep x`,
//   `cd dir && rg x`, `rg x || grep y`. A separator inside quotes (`rg "a|b"`) must not
//   split the command.
// - An earlier stage fails silently and the search never runs: `test -f nope && grep x`,
//   `cd missing 2>/dev/null && rg x`, `set -e; false; rg x`, or `pipefail` lets a pipe's
//   first stage set the exit code. Only a plain `cd <path>` may come before the search.
// - A real failure turns into success: exit 2 (bad regex, missing path), exit 1 with error
//   text, a non-search command that exits 1 (`false`), a search followed by another stage
//   (`rg x; false`, `rg x && echo found`), a missing exit code, or a search word used as an
//   argument (`echo rg`, `git log --grep x`).
describe("isSearchWithNoMatches", () => {
  const noMatches = (command: string) =>
    isSearchWithNoMatches({ command, exitCode: 1, output: "" });

  it.each([
    "rg zzz a.txt",
    "grep zzz a.txt",
    "egrep zzz a.txt",
    "fgrep zzz a.txt",
    "git grep zzz",
    "git -C repo grep -n zzz",
    "ag zzz",
    "ack zzz",
    "findstr zzz a.txt",
    "FINDSTR /s zzz *.txt",
    "/usr/bin/grep zzz a.txt",
    "rg.exe zzz",
    "LC_ALL=C grep zzz a.txt",
    "cat a.txt | grep zzz",
    "cd /tmp && rg zzz rec-claude",
    "rg zzz || grep zzz a.txt",
    'rg "a|b;c&&d" a.txt',
    "rg 'zzz' a.txt 2>&1",
    "/bin/bash -lc 'rg -n \"zone identifier|zoneId\" .'",
    '/bin/zsh -lc "cd src && rg zzz"',
    'sh -c "grep zzz a.txt"',
    '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "rg zzz"',
    "pwsh -NoProfile -Command rg zzz",
    "cmd.exe /c findstr zzz a.txt",
    "cmd /d /s /c findstr zzz a.txt",
    "cd src && rg x",
    'cd "my dir" && cd sub && rg x',
    "cd src; rg x",
    "test -f nope || grep x a.txt",
  ])("treats `%s` exiting 1 with no output as no matches", (command) => {
    expect(noMatches(command)).toBe(true);
  });

  it.each([
    "false",
    "rg zzz; false",
    "rg zzz && echo found",
    "echo rg",
    "git log --grep zzz",
    "vp test run",
    "/bin/bash -lc 'grep zzz a.txt | wc -l'",
    "",
    // An earlier stage can fail silently, so the search may never have run.
    "test -f nope && grep x nope",
    "cd missing 2>/dev/null && rg x",
    "[ -d src ] && rg x src",
    "set -o pipefail; false | grep -q x",
    "/bin/bash -lc 'set -euo pipefail; cat a.txt | grep x'",
    "set -e; false; rg x",
    "test -f a.txt && cat a.txt | grep x",
  ])("keeps `%s` exiting 1 as a failure", (command) => {
    expect(noMatches(command)).toBe(false);
  });

  it("keeps searches that print an error", () => {
    expect(
      isSearchWithNoMatches({
        command: "grep zzz missing.txt",
        exitCode: 1,
        output: "grep: missing.txt: No such file or directory\n",
      }),
    ).toBe(false);
  });

  it.each([2, 0, 127, null, undefined])("keeps a search that exits %s", (exitCode) => {
    expect(isSearchWithNoMatches({ command: "rg zzz", exitCode, output: "" })).toBe(false);
  });

  it("ignores whitespace-only output", () => {
    expect(isSearchWithNoMatches({ command: "rg zzz", exitCode: 1, output: " \n" })).toBe(true);
  });
});
