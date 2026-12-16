import { MessageId } from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildBootstrapInput } from "./historyBootstrap";
import type { ChatMessage } from "./types";

const message = (
  id: string,
  role: ChatMessage["role"],
  text: string,
  attachments?: ChatMessage["attachments"],
): ChatMessage => ({
  id: MessageId.make(id),
  role,
  text,
  turnId: null,
  streaming: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...(attachments ? { attachments } : {}),
});

const image = (name: string) => ({
  type: "image" as const,
  id: name,
  name,
  mimeType: "image/png",
  sizeBytes: 1,
});

describe("buildBootstrapInput", () => {
  it("returns the prompt alone when there is no history", () => {
    expect(buildBootstrapInput([], "do it", 100)).toEqual({
      text: "do it",
      includedCount: 0,
      omittedCount: 0,
      truncated: false,
    });
  });

  it("clips a prompt longer than the budget and says so", () => {
    const result = buildBootstrapInput([], "abcdefghij", 4);
    expect(result).toEqual({ text: "abcd", includedCount: 0, omittedCount: 0, truncated: true });
  });

  it("puts the whole transcript in order before the latest request", () => {
    const result = buildBootstrapInput(
      [message("1", "user", "first"), message("2", "assistant", "second")],
      "third",
      10_000,
    );
    expect(result).toMatchObject({ includedCount: 2, omittedCount: 0, truncated: false });
    expect(result.text).toContain("USER:\nfirst\n\nASSISTANT:\nsecond\n\n");
    expect(result.text.endsWith("Latest user request (answer this now):\nthird")).toBe(true);
  });

  it("drops the oldest messages first and reports how many, within the budget", () => {
    const history = [
      message("1", "user", "oldest ".repeat(40)),
      message("2", "assistant", "middle"),
      message("3", "user", "newest"),
    ];
    const full = buildBootstrapInput(history, "now", 10_000).text.length;
    const result = buildBootstrapInput(history, "now", full - 100);
    expect(result).toMatchObject({ includedCount: 2, omittedCount: 1, truncated: true });
    expect(result.text.length).toBeLessThanOrEqual(full - 100);
    expect(result.text).toContain("[1 earlier message(s) omitted to stay within input limits.]");
    expect(result.text).toContain("ASSISTANT:\nmiddle\n\nUSER:\nnewest");
    expect(result.text).not.toContain("oldest");
  });

  it("falls back to the prompt alone when not even the omission note fits", () => {
    expect(buildBootstrapInput([message("1", "user", "history")], "now", 20)).toEqual({
      text: "now",
      includedCount: 0,
      omittedCount: 1,
      truncated: true,
    });
  });

  it("treats an unusable budget as one character", () => {
    expect(buildBootstrapInput([], "abc", Number.NaN).text).toBe("a");
    expect(buildBootstrapInput([], "abc", -5).text).toBe("a");
  });

  it("names up to three attached images and stands in for an empty message", () => {
    const result = buildBootstrapInput(
      [
        message("1", "user", "look", [
          image("a.png"),
          image("b.png"),
          image("c.png"),
          image("d.png"),
        ]),
        message("2", "user", "", [image("only.png")]),
        message("3", "assistant", ""),
      ],
      "now",
      10_000,
    );
    expect(result.text).toContain("USER:\nlook\n[Attached images: a.png, b.png, c.png (+1 more)]");
    expect(result.text).toContain("USER:\n[Attached image: only.png]");
    expect(result.text).toContain("ASSISTANT:\n(empty message)");
  });
});
