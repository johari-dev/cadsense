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
 * True when `command` is a search whose exit code 1 means "no matches": the program that sets
 * the exit code (the last stage after `&&`, `||`, `;` and `|`) is a search tool, the exit code
 * is exactly 1, and the command printed nothing. Exit 2 or any output means a real error.
 */
export function isSearchWithNoMatches(input: {
  readonly command: string;
  readonly exitCode: number | null | undefined;
  readonly output: string;
}): boolean {
  if (input.exitCode !== 1 || input.output.trim().length > 0) return false;
  const lastStage = splitStages(unwrapShell(input.command.trim())).at(-1);
  return lastStage !== undefined && stageIsSearch(lastStage);
}

/** Strips `bash -lc '…'`, `powershell -Command "…"` and `cmd /c …` wrappers. */
function unwrapShell(command: string): string {
  const match = /^(?:"[^"]*"|\S+)\s+(?:-\S+\s+)*?(?:-l?c|-command|\/c)\s+([\s\S]+)$/iu.exec(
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

/** Splits on `&&`, `||`, `;`, `|` and newlines outside quotes. */
function splitStages(command: string): string[] {
  const stages: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote) {
      if (char === quote) quote = null;
      current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (
      char === ";" ||
      char === "\n" ||
      char === "|" ||
      (char === "&" && command[index + 1] === "&")
    ) {
      // Skip the second character of `&&` and `||`.
      if ((char === "&" || char === "|") && command[index + 1] === char) index += 1;
      stages.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  stages.push(current);
  return stages.map((stage) => stage.trim()).filter((stage) => stage.length > 0);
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
