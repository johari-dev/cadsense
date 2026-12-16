import { MAX_KEYBINDINGS_COUNT, MAX_WHEN_EXPRESSION_DEPTH } from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  compileResolvedKeybindingRule,
  compileResolvedKeybindingsConfig,
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  parseKeybindingShortcut,
  parseKeybindingWhenExpression,
} from "./keybindings.ts";

const noModifiers = {
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: false,
};
const id = (name: string) => ({ type: "identifier" as const, name });

describe("parseKeybindingShortcut", () => {
  it("reads modifiers in any order and case, with their aliases", () => {
    expect(parseKeybindingShortcut("Shift+MOD+K")).toEqual({
      ...noModifiers,
      key: "k",
      shiftKey: true,
      modKey: true,
    });
    expect(parseKeybindingShortcut("cmd + control + option + x")).toEqual({
      ...noModifiers,
      key: "x",
      metaKey: true,
      ctrlKey: true,
      altKey: true,
    });
  });

  it("normalizes named keys", () => {
    expect(parseKeybindingShortcut("mod+space")?.key).toBe(" ");
    expect(parseKeybindingShortcut("esc")?.key).toBe("escape");
  });

  it("reads a trailing plus as the plus key", () => {
    expect(parseKeybindingShortcut("mod++")).toEqual({ ...noModifiers, key: "+", modKey: true });
    expect(parseKeybindingShortcut("+")).toEqual({ ...noModifiers, key: "+" });
  });

  it("rejects shortcuts without exactly one key", () => {
    expect(parseKeybindingShortcut("mod+shift")).toBeNull();
    expect(parseKeybindingShortcut("mod+a+b")).toBeNull();
    expect(parseKeybindingShortcut("mod++a")).toBeNull();
    expect(parseKeybindingShortcut("+a")).toBeNull();
  });
});

describe("parseKeybindingWhenExpression", () => {
  it("binds ! tighter than && and && tighter than ||", () => {
    expect(parseKeybindingWhenExpression("a || !b && c")).toEqual({
      type: "or",
      left: id("a"),
      right: { type: "and", left: { type: "not", node: id("b") }, right: id("c") },
    });
  });

  it("groups with parentheses and associates to the left", () => {
    expect(parseKeybindingWhenExpression("(a || b) && c")).toEqual({
      type: "and",
      left: { type: "or", left: id("a"), right: id("b") },
      right: id("c"),
    });
    expect(parseKeybindingWhenExpression("a && b && c")).toEqual({
      type: "and",
      left: { type: "and", left: id("a"), right: id("b") },
      right: id("c"),
    });
  });

  it("accepts dotted and dashed identifiers and stacked negation", () => {
    expect(parseKeybindingWhenExpression("!!preview.is-focused")).toEqual({
      type: "not",
      node: { type: "not", node: id("preview.is-focused") },
    });
  });

  it.each(["", "   ", "a &&", "&& a", "a b", "(a", "a)", "()", "a & b", "a | b", "1a", "a == b"])(
    "rejects %j",
    (expression) => {
      expect(parseKeybindingWhenExpression(expression)).toBeNull();
    },
  );

  it("limits parenthesis nesting and negation chains", () => {
    const nested = (depth: number) => `${"(".repeat(depth)}a${")".repeat(depth)}`;
    expect(parseKeybindingWhenExpression(nested(MAX_WHEN_EXPRESSION_DEPTH))).toEqual(id("a"));
    expect(parseKeybindingWhenExpression(nested(MAX_WHEN_EXPRESSION_DEPTH + 1))).toBeNull();
    expect(
      parseKeybindingWhenExpression(`${"!".repeat(MAX_WHEN_EXPRESSION_DEPTH)}a`),
    ).not.toBeNull();
    expect(
      parseKeybindingWhenExpression(`${"!".repeat(MAX_WHEN_EXPRESSION_DEPTH + 1)}a`),
    ).toBeNull();
  });
});

describe("compiling keybinding rules", () => {
  it("omits whenAst for an unconditional rule", () => {
    const compiled = compileResolvedKeybindingRule({ key: "mod+b", command: "sidebar.toggle" });
    expect(compiled).toEqual({
      command: "sidebar.toggle",
      shortcut: { ...noModifiers, key: "b", modKey: true },
    });
    expect(compiled && "whenAst" in compiled).toBe(false);
  });

  it("drops a rule whose key or condition does not parse, and keeps the rest", () => {
    expect(
      compileResolvedKeybindingsConfig([
        { key: "mod+a+b", command: "chat.new" },
        { key: "mod+r", command: "preview.refresh", when: "previewFocus &&" },
        { key: "mod+r", command: "preview.refresh", when: "previewFocus" },
      ]),
    ).toEqual([
      {
        command: "preview.refresh",
        shortcut: { ...noModifiers, key: "r", modKey: true },
        whenAst: id("previewFocus"),
      },
    ]);
  });

  it("keeps the last rules when there are more than the limit", () => {
    const rules = Array.from({ length: MAX_KEYBINDINGS_COUNT + 2 }, (_, index) => ({
      key: index === 0 ? "mod+a" : "mod+z",
      command: "chat.new" as const,
    }));
    const compiled = compileResolvedKeybindingsConfig(rules);
    expect(compiled).toHaveLength(MAX_KEYBINDINGS_COUNT);
    expect(compiled.some((rule) => rule.shortcut.key === "a")).toBe(false);
  });

  it("compiles every default binding", () => {
    expect(DEFAULT_RESOLVED_KEYBINDINGS).toHaveLength(DEFAULT_KEYBINDINGS.length);
  });
});
