/**
 * Ways the `host.bat` lines could fail, written before the code. A browser runs the file with
 * cmd.exe, so a value that is not quoted for cmd.exe changes what runs.
 *
 *  1. A path or distro name with a space splits into two words.
 *  2. `&`, `|`, `<`, `>`, `^`, `(` or `)` in a value runs or redirects something.
 *  3. `%NAME%` in a value is replaced by that variable.
 *  4. A `"` in a value closes the quotes early. cmd.exe has no way to escape one inside quotes.
 *  5. A line break in a value starts a new command.
 *  6. An argument that ends in `\` swallows its closing quote: programs read `\"` as a quote.
 *  7. A variable's value gains quotes or loses its trailing `\`.
 *
 * And the check on where a native Windows install runs from:
 *
 *  8. A WSL checkout seen from Windows (`\\wsl.localhost\…`, `\\wsl$\…`, or with forward
 *     slashes) is taken for a Windows drive, and the host later fails at its first import.
 *  9. A checkout on a Windows drive is refused.
 */
import { describe, expect, it } from "vite-plus/test";

import { batArgument, batSet, isUncPath } from "./install-host.ts";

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

describe("isUncPath", () => {
  it("8: knows a WSL folder seen from Windows", () => {
    expect(isUncPath("\\\\wsl.localhost\\Ubuntu\\home\\a\\cadsense\\apps\\extension-poc")).toBe(
      true,
    );
    expect(isUncPath("\\\\wsl$\\Ubuntu\\home\\a")).toBe(true);
    expect(isUncPath("//wsl.localhost/Ubuntu/home/a")).toBe(true);
    expect(isUncPath("\\\\server\\share\\cadsense")).toBe(true);
  });

  it("9: lets a Windows drive, and a Linux path, through", () => {
    expect(isUncPath("C:\\Users\\a\\cadsense\\apps\\extension-poc")).toBe(false);
    expect(isUncPath("D:/src/cadsense")).toBe(false);
    expect(isUncPath("/home/a/cadsense")).toBe(false);
  });
});
