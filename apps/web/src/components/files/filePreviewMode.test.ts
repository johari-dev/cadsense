import { describe, expect, it } from "vite-plus/test";

import { isMarkdownPreviewFile, setMarkdownTaskChecked } from "./filePreviewMode";

describe("isMarkdownPreviewFile", () => {
  it("matches markdown extensions in any case", () => {
    expect(isMarkdownPreviewFile("DESIGN.md")).toBe(true);
    expect(isMarkdownPreviewFile("docs/Guide.MDX")).toBe(true);
  });

  it("needs the extension at the end of the path", () => {
    expect(isMarkdownPreviewFile("notes.md.bak")).toBe(false);
    expect(isMarkdownPreviewFile("readme")).toBe(false);
    expect(isMarkdownPreviewFile("src/md")).toBe(false);
    expect(isMarkdownPreviewFile("cmd")).toBe(false);
  });
});

describe("setMarkdownTaskChecked", () => {
  const markdown = "- [ ] first\n- [x] second\n- [X] third\n";

  it("checks and unchecks the marker at the offset and nothing else", () => {
    expect(setMarkdownTaskChecked(markdown, 2, true)).toBe(
      "- [x] first\n- [x] second\n- [X] third\n",
    );
    expect(setMarkdownTaskChecked(markdown, markdown.indexOf("[x]"), false)).toBe(
      "- [ ] first\n- [ ] second\n- [X] third\n",
    );
    expect(setMarkdownTaskChecked(markdown, markdown.indexOf("[X]"), false)).toBe(
      "- [ ] first\n- [x] second\n- [ ] third\n",
    );
  });

  it("keeps the text length, so later marker offsets stay valid", () => {
    expect(setMarkdownTaskChecked(markdown, 2, true)).toHaveLength(markdown.length);
  });

  it("leaves the text alone when the offset no longer points at a task marker", () => {
    // The file can change under a rendered preview, which makes its offsets stale.
    for (const offset of [-1, 0, 3, markdown.length, markdown.length + 10, Number.NaN]) {
      expect(setMarkdownTaskChecked(markdown, offset, true)).toBe(markdown);
    }
    expect(setMarkdownTaskChecked("see [link] here", 4, true)).toBe("see [link] here");
    expect(setMarkdownTaskChecked("- [", 2, true)).toBe("- [");
    expect(setMarkdownTaskChecked("- [ ", 2, true)).toBe("- [ ");
  });
});
