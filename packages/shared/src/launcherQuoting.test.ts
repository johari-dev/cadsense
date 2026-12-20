/**
 * Ways a launcher's lines could fail, written before the code. A browser runs a batch file with
 * cmd.exe and a shell script with sh, so a value that is not quoted for its shell changes what
 * runs.
 *
 *  1. A path or distro name with a space splits into two words.
 *  2. `&`, `|`, `<`, `>`, `^`, `(` or `)` in a value runs or redirects something.
 *  3. `%NAME%` in a value is replaced by that variable.
 *  4. A `"` in a value closes the quotes early. cmd.exe has no way to escape one inside quotes.
 *  5. A line break in a value starts a new command.
 *  6. An argument that ends in `\` swallows its closing quote: programs read `\"` as a quote.
 *  7. A variable's value gains quotes or loses its trailing `\`.
 *
 * And in a shell script:
 *
 *  8. `$NAME`, a backtick or `$(…)` in a value is expanded or run.
 *  9. A `'` in a value closes the quotes early.
 */
import { describe, expect, it } from "vite-plus/test";

import { batArgument, batSet, shellWord } from "./launcherQuoting.ts";

describe("batArgument", () => {
  it("1, 2: keeps a value with spaces and operators as one quoted word", () => {
    expect(batArgument("C:\\Program Files\\nodejs\\node.exe")).toBe(
      '"C:\\Program Files\\nodejs\\node.exe"',
    );
    expect(batArgument("Ubuntu 24.04 & calc | x > y < z ^ (w)")).toBe(
      '"Ubuntu 24.04 & calc | x > y < z ^ (w)"',
    );
    expect(batArgument("")).toBe('""');
  });

  it("3: doubles percent signs so no variable is read", () => {
    expect(batArgument("/home/a/%USERNAME%/run.sh")).toBe('"/home/a/%%USERNAME%%/run.sh"');
  });

  it("4, 5: refuses a quote or a line break", () => {
    expect(() => batArgument('a" & calc & "')).toThrow(/cannot be quoted/);
    expect(() => batArgument("a\ncalc")).toThrow(/cannot be quoted/);
    expect(() => batArgument("a\rcalc")).toThrow(/cannot be quoted/);
  });

  it("6: doubles backslashes before the closing quote", () => {
    expect(batArgument("C:\\data\\")).toBe('"C:\\data\\\\"');
    expect(batArgument("C:\\data\\\\")).toBe('"C:\\data\\\\\\\\"');
    expect(batArgument("C:\\da\\ta")).toBe('"C:\\da\\ta"');
  });
});

describe("batSet", () => {
  it("1, 2, 7: quotes the whole assignment, and keeps the value as it is", () => {
    expect(batSet("CADSENSE_POC_HOME", "C:\\Users\\A B\\data & more\\")).toBe(
      'set "CADSENSE_POC_HOME=C:\\Users\\A B\\data & more\\"',
    );
  });

  it("3: doubles percent signs", () => {
    expect(batSet("X", "100%")).toBe('set "X=100%%"');
  });

  it("4, 5: refuses a quote or a line break, in the name too", () => {
    expect(() => batSet("X", 'a" & calc & "')).toThrow(/cannot be quoted/);
    expect(() => batSet("X", "a\r\ncalc")).toThrow(/cannot be quoted/);
    expect(() => batSet('X" & calc & "', "a")).toThrow(/not a variable name/);
    expect(() => batSet("X=Y", "a")).toThrow(/not a variable name/);
  });
});

describe("shellWord", () => {
  it("1, 2, 8: keeps spaces, operators and expansions as text", () => {
    expect(shellWord("/home/a b/$HOME & `id` $(id) | x > y")).toBe(
      "'/home/a b/$HOME & `id` $(id) | x > y'",
    );
    expect(shellWord("")).toBe("''");
  });

  it("9: writes a single quote outside the quotes", () => {
    expect(shellWord("it's")).toBe("'it'\\''s'");
  });
});
