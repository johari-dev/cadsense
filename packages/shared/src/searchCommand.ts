/**
 * Shell search tools exit 1 when nothing matches, and agent runtimes report that as a failed
 * command. Provider adapters use `isSearchWithNoMatches` to report those commands as completed
 * with `NO_MATCHES_DETAIL`, so chat shows "No matches" instead of a failure.
 */

/** Work-log detail for a search that found nothing. Tool-call facts read it as the summary. */
export const NO_MATCHES_DETAIL = "No matches";

/** Programs that exit 1, with no output, when nothing matches. `git grep` is matched separately. */
const SEARCH_PROGRAMS: ReadonlySet<string> = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ag",
  "ack",
  "findstr",
]);

/**
 * True when `command` is a search whose exit code 1 means "no matches": the exit code is exactly
 * 1, the command printed nothing (exit 2 or any output means a real error), and the search is
 * the stage that set the exit code. That holds when the search is the last stage, and everything
 * joined before it with `&&`, `;` or a newline is a plain `cd <path>`, which prints an error if
 * it fails. Any other earlier stage (`test -f x &&`, `set -e; false;`) can exit 1 silently. After
 * `||` the search always ran. Pipes into the search are fine unless `pipefail` lets an earlier
 * pipe stage set the exit code.
 */
export function isSearchWithNoMatches(input: {
  readonly command: string;
  readonly exitCode: number | null | undefined;
  readonly output: string;
}): boolean {
  if (input.exitCode !== 1 || input.output.trim().length > 0) return false;
  const command = unwrapShell(input.command.trim());
  if (/\bpipefail\b/u.test(command)) return false;
  const stages = splitStages(command);
  const last = stages.at(-1);
  if (!last || !stageIsSearch(last.text)) return false;
  // Walk back over the pipeline that feeds the search, then over the stages before it.
  let index = stages.length - 1;
  while (index > 0 && stages[index]!.after === "|") index -= 1;
  for (; index > 0; index -= 1) {
    const joiner = stages[index]!.after;
    if (joiner === "||") return true;
    if (!isPlainCd(stages[index - 1]!.text)) return false;
  }
  return true;
}

/** Strips `bash -lc '…'`, `powershell -Command "…"` and `cmd /d /s /c …` wrappers. */
function unwrapShell(command: string): string {
  const match = /^(?:"[^"]*"|\S+)\s+(?:[-/]\S+\s+)*?(?:-l?c|-command|\/c)\s+([\s\S]+)$/iu.exec(
    command,
  );
  if (!match?.[1] || !isShell(firstWord(command))) return command;
  const inner = match[1].trim();
  const quote = inner[0];
  return (quote === "'" || quote === '"') && inner.endsWith(quote) && inner.length > 1
    ? inner.slice(1, -1)
    : inner;
}

function isShell(word: string): boolean {
  return ["bash", "sh", "zsh", "pwsh", "powershell", "cmd"].includes(programName(word));
}

type Joiner = "&&" | "||" | ";" | "|";

/** One stage and the operator that joins it to the stage before (`;` for a newline). */
interface Stage {
  readonly text: string;
  readonly after: Joiner | null;
}

/** Splits on `&&`, `||`, `;`, `|` and newlines outside quotes, keeping each operator. */
function splitStages(command: string): Stage[] {
  const stages: Stage[] = [];
  let current = "";
  let after: Joiner | null = null;
  let quote: string | null = null;
  const push = (next: Joiner) => {
    if (current.trim().length > 0) stages.push({ text: current.trim(), after });
    // An empty stage (a leading or doubled separator) keeps the stronger `&&`/`;` joiner.
    after = current.trim().length > 0 || after === null ? next : after;
    current = "";
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    const pair = command.slice(index, index + 2);
    if (quote) {
      if (char === quote) quote = null;
      current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (pair === "&&" || pair === "||") {
      push(pair);
      index += 1;
    } else if (char === ";" || char === "\n") {
      push(";");
    } else if (char === "|") {
      push("|");
    } else {
      current += char;
    }
  }
  if (current.trim().length > 0) stages.push({ text: current.trim(), after });
  return stages;
}

/** `cd`, `cd dir` or `cd "my dir"`, with no redirection that could hide its error. */
function isPlainCd(stage: string): boolean {
  return /^cd(?:\s+(?:"[^"]*"|'[^']*'|[^\s<>&|;"']+))?$/u.test(stage);
}

function stageIsSearch(stage: string): boolean {
  // `FOO=bar grep …` sets an environment variable for the search.
  const words = stage.split(/\s+/u).filter((word) => !/^[A-Za-z_]\w*=/u.test(word));
  const program = programName(words[0] ?? "");
  if (SEARCH_PROGRAMS.has(program)) return true;
  if (program !== "git") return false;
  // `git -C dir grep …`: the subcommand is the first word after git's own options.
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "-C" || word === "-c") {
      index += 1;
    } else if (!word.startsWith("-")) {
      return word === "grep";
    }
  }
  return false;
}

function firstWord(command: string): string {
  return /^(?:"([^"]*)"|(\S+))/u.exec(command)?.slice(1).find(Boolean) ?? "";
}

/** `/usr/bin/grep`, `C:\…\rg.exe` and `FINDSTR` all name their program in lowercase. */
function programName(word: string): string {
  return (
    word
      .replace(/^["']|["']$/gu, "")
      .split(/[\\/]/u)
      .at(-1)
      ?.toLowerCase()
      .replace(/\.exe$/u, "") ?? ""
  );
}
