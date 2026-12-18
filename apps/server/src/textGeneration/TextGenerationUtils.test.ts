import { describe, expect, it } from "vite-plus/test";

import { ThreadTitleGenerationError } from "./TextGeneration.ts";
import { limitSection, normalizeCliError, sanitizeThreadTitle } from "./TextGenerationUtils.ts";

describe("sanitizeThreadTitle", () => {
  it("keeps only the first line, without wrapping quotes or repeated whitespace", () => {
    expect(sanitizeThreadTitle('  "Fix   the\tlogin  flow"  \nSecond line')).toBe(
      "Fix the login flow",
    );
    expect(sanitizeThreadTitle("`Review 'motor' cradle`\r\nmore")).toBe("Review 'motor' cradle");
  });

  it("falls back to the default title when nothing readable remains", () => {
    expect(sanitizeThreadTitle("")).toBe("New thread");
    expect(sanitizeThreadTitle("   \n  ")).toBe("New thread");
    expect(sanitizeThreadTitle('""')).toBe("New thread");
  });

  it("caps long titles at 50 characters including the ellipsis", () => {
    const exact = "a".repeat(50);
    expect(sanitizeThreadTitle(exact)).toBe(exact);

    const long = sanitizeThreadTitle(`${"word ".repeat(12)}tail`);
    expect(long).toHaveLength(50);
    expect(long.endsWith("...")).toBe(true);
    // The cut lands after a space, which is trimmed before the ellipsis.
    expect(sanitizeThreadTitle(`${"a".repeat(46)} ${"b".repeat(10)}`)).toBe(`${"a".repeat(46)}...`);
  });
});

describe("limitSection", () => {
  it("returns a section that fits unchanged", () => {
    expect(limitSection("short", 5)).toBe("short");
  });

  it("marks a section it had to cut", () => {
    expect(limitSection("abcdef", 3)).toBe("abc\n\n[truncated]");
  });
});

describe("normalizeCliError", () => {
  it("passes an existing title generation error through", () => {
    const original = new ThreadTitleGenerationError({
      operation: "generateThreadTitle",
      detail: "already typed",
    });

    expect(normalizeCliError("codex", "generateThreadTitle", original, "fallback")).toBe(original);
  });

  it("reports a missing CLI by name for spawn and ENOENT failures", () => {
    for (const message of [
      "Command not found: codex",
      "spawn codex ENOENT",
      "uv_spawn failed: ENOENT",
    ]) {
      const cause = new Error(message);
      const error = normalizeCliError("codex", "generateThreadTitle", cause, "fallback");

      expect(error.detail).toBe("Codex CLI (`codex`) is required but not available on PATH.");
      expect(error.cause).toBe(cause);
    }
  });

  it("uses the fallback detail for any other failure and keeps the cause", () => {
    const cause = new Error("exit code 1");

    expect(normalizeCliError("claude", "generateThreadTitle", cause, "fallback").detail).toBe(
      "fallback",
    );
    expect(normalizeCliError("claude", "generateThreadTitle", "boom", "fallback")).toMatchObject({
      detail: "fallback",
      cause: "boom",
    });
  });
});
