import { describe, expect, it } from "vite-plus/test";

import { deepMerge } from "./Struct.ts";

type Settings = {
  readonly name: string | undefined;
  readonly nested: { keep: number; change: number; deeper: { x: number; y: number } };
  readonly list: readonly number[];
  readonly nullable: { set: boolean } | null;
};

describe("deepMerge", () => {
  const current: Settings = {
    name: "a",
    nested: { keep: 1, change: 2, deeper: { x: 1, y: 2 } },
    list: [1, 2, 3],
    nullable: { set: true },
  };

  it("merges nested objects key by key and leaves the input untouched", () => {
    const next = deepMerge(current, { nested: { change: 3, deeper: { y: 9 } } });
    expect(next).toEqual({ ...current, nested: { keep: 1, change: 3, deeper: { x: 1, y: 9 } } });
    expect(current.nested).toEqual({ keep: 1, change: 2, deeper: { x: 1, y: 2 } });
    expect(next.list).toBe(current.list);
  });

  it("replaces arrays instead of merging them by index", () => {
    expect(deepMerge(current, { list: [9] }).list).toEqual([9]);
  });

  it("skips undefined but applies null", () => {
    const next = deepMerge(current, { name: undefined, nullable: null });
    expect(next.name).toBe("a");
    expect(next.nullable).toBeNull();
  });

  it("replaces a null with the patch object", () => {
    const cleared: Settings = { ...current, nullable: null };
    expect(deepMerge(cleared, { nullable: { set: false } }).nullable).toEqual({ set: false });
  });
});
