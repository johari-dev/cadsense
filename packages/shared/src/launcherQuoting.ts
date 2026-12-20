/**
 * Quoting for the launcher scripts that start the browser extension's native host: a POSIX shell
 * script, and on Windows a batch file that cmd.exe runs. The desktop app writes one when it
 * registers the host, and the extension's install script writes one for development. A value
 * that is not quoted for its shell changes what runs.
 *
 *   `exec ${shellWord(node)} ${shellWord(host)}`
 *   `${batArgument(node)} ${batArgument(host)}`
 *   batSet("NAME", value)
 */

/**
 * One word for a POSIX shell, whatever `value` holds. Inside single quotes nothing is special but
 * the quote itself, which is written as: close the quotes, an escaped quote, open them again.
 */
export const shellWord = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** Refuses what cmd.exe cannot hold inside double quotes: a quote, or a line break. */
const batQuotable = (value: string): string => {
  if (/["\r\n]/.test(value))
    throw new Error(`${JSON.stringify(value)} cannot be quoted for a batch file.`);
  // In a batch file `%%` is one percent sign, and a single one starts a variable.
  return value.replaceAll("%", "%%");
};

/**
 * One argument of a command in a batch file, whatever `value` holds: in double quotes, where
 * cmd.exe reads spaces and `& | < > ^ ( )` as text. Backslashes before the closing quote are
 * doubled, because the program that gets the argument reads `\"` as a quote. Throws for a value
 * with a quote or a line break, which nothing can quote.
 */
export const batArgument = (value: string): string =>
  `"${batQuotable(value).replace(/\\+$/, (ending) => ending + ending)}"`;

/** A batch file line that sets a variable to exactly `value`. The quotes are not part of it. */
export const batSet = (name: string, value: string): string => {
  if (!/^\w+$/.test(name)) throw new Error(`${JSON.stringify(name)} is not a variable name.`);
  return `set "${name}=${batQuotable(value)}"`;
};
