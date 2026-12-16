import { describe, expect, it } from "vite-plus/test";

import { commandProgramName } from "./commandLabel.ts";

describe("commandProgramName", () => {
  it("returns the program without its directory", () => {
    expect(commandProgramName("git status --short")).toBe("git");
    expect(commandProgramName("./node_modules/.bin/vitest run")).toBe("vitest");
    expect(commandProgramName("  /usr/local/bin/node  script.js ")).toBe("node");
  });

  it("skips leading environment assignments, including quoted values", () => {
    expect(commandProgramName("NODE_ENV=test CI=1 pnpm test")).toBe("pnpm");
    expect(commandProgramName('GREETING="hello world" node app.js')).toBe("node");
    expect(commandProgramName("FOO=bar")).toBeNull();
  });

  it("handles quoting and escapes when splitting the program token", () => {
    expect(commandProgramName('"/opt/my tools/rg" pattern')).toBe("rg");
    expect(commandProgramName("/opt/my\\ tools/rg pattern")).toBe("rg");
    expect(commandProgramName("'my prog' --flag")).toBe("my prog");
  });

  it("keeps backslashes in Windows paths", () => {
    expect(commandProgramName('"C:\\Program Files\\nodejs\\node.exe" script.js')).toBe("node.exe");
    expect(commandProgramName("C:\\tools\\rg.exe pattern")).toBe("rg.exe");
  });

  it("looks through env and sudo wrappers and their options", () => {
    expect(commandProgramName("env FOO=1 node app.js")).toBe("node");
    expect(commandProgramName("/usr/bin/env -i PATH=/bin ls")).toBe("ls");
    expect(commandProgramName("env -u FOO --chdir /tmp make")).toBe("make");
    expect(commandProgramName("env -uFOO make")).toBe("make");
    expect(commandProgramName("sudo -u root apt install jq")).toBe("apt");
    expect(commandProgramName("sudo --user=root apt install jq")).toBe("apt");
    expect(commandProgramName("sudo -nE systemctl restart x")).toBe("systemctl");
    expect(commandProgramName("sudo -nu root systemctl restart x")).toBe("systemctl");
    expect(commandProgramName("sudo -- ls")).toBe("ls");
    expect(commandProgramName("sudo env FOO=1 node app.js")).toBe("node");
  });

  it("reads the program out of an env split-string argument", () => {
    expect(commandProgramName("env -S 'node --inspect' app.js")).toBe("node");
    expect(commandProgramName('env --split-string="deno run" x.ts')).toBe("deno");
    expect(commandProgramName("env -S")).toBeNull();
  });

  it("returns null when the command cannot be parsed reliably", () => {
    expect(commandProgramName("")).toBeNull();
    expect(commandProgramName("echo 'unterminated")).toBeNull();
    expect(commandProgramName("echo trailing\\")).toBeNull();
    expect(commandProgramName("echo $(date")).toBeNull();
    expect(commandProgramName("sudo -u")).toBeNull();
    expect(commandProgramName("sudo --unknown-option=1 ls")).toBeNull();
    expect(commandProgramName("sudo -z ls")).toBeNull();
    expect(commandProgramName("sudo")).toBeNull();
  });

  it("keeps a command substitution with spaces as one token", () => {
    expect(commandProgramName("FOO=$(printf 'a b') node app.js")).toBe("node");
  });

  it("stops recursing through nested split strings", () => {
    const nested = Array.from({ length: 9 }).reduce<string>(
      (command) => `env -S ${JSON.stringify(command)}`,
      "node",
    );
    expect(commandProgramName(nested)).toBeNull();
  });
});
