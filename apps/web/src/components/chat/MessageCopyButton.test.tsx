import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";

import { MessageCopyButton } from "./MessageCopyButton";

it("names the button after what it copies: the message text, not a link", () => {
  const markup = renderToStaticMarkup(<MessageCopyButton text="Check the gearbox spacing." />);

  expect(markup).toContain('aria-label="Copy message"');
  expect(markup).not.toContain("Copy link");
});
