// Link reference definitions and footnotes resolve across the whole document, also from inside a
// list item or a quote.
const DEFINITION_PATTERN = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*\[[^\]\n]+\]:/;
const FOOTNOTE_PATTERN = /\[\^/;
// Raw HTML, block or inline, can wrap or restyle the blocks after it: `<details>` ... `</details>`,
// or an unclosed `<b>` that the HTML parser carries into the next paragraph.
const HTML_PATTERN = /<[A-Za-z!?/]/;
const INLINE_CODE_PATTERN = /(`+)[^`]*?\1/g;
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;
// After a blank line these still continue the previous block: a list item or indented content.
const CONTINUATION_PATTERN = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;

/**
 * Cuts chat Markdown into top-level blocks that each render exactly as they do inside the whole
 * text, so a streaming reply can keep every block but the last one as it is. The blocks joined
 * give back `text`.
 *
 * A cut falls only at a blank line that closes every open block: never inside a code fence, and
 * never before a list item or indented line, which may continue a list across the blank line.
 * From the block holding the first raw HTML tag on, the rest of the text stays one block. Returns
 * null when the text has a link reference definition or a footnote, which tie blocks together in
 * both directions, or a carriage return, which the line scan does not handle. Text inside code
 * fences and inline code is not checked for these.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  if (text.includes("\r")) return null;
  const blocks: string[] = [];
  let blockStart = 0;
  let lineStart = 0;
  let fence: string | null = null;
  let afterBlankLine = false;
  let cutting = true;
  for (const line of text.split("\n")) {
    const opener = FENCE_PATTERN.exec(line)?.[1];
    if (fence !== null) {
      if (
        opener &&
        opener[0] === fence[0] &&
        opener.length >= fence.length &&
        line.trim() === opener
      ) {
        fence = null;
      }
    } else if (line.trim() === "") {
      afterBlankLine = true;
    } else {
      const prose = line.replace(INLINE_CODE_PATTERN, "");
      if (DEFINITION_PATTERN.test(line) || FOOTNOTE_PATTERN.test(prose)) return null;
      if (cutting && afterBlankLine && lineStart > blockStart && !CONTINUATION_PATTERN.test(line)) {
        blocks.push(text.slice(blockStart, lineStart));
        blockStart = lineStart;
      }
      if (HTML_PATTERN.test(prose)) cutting = false;
      afterBlankLine = false;
      fence = opener ?? null;
    }
    lineStart += line.length + 1;
  }
  blocks.push(text.slice(blockStart));
  return blocks;
}
