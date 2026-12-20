import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { CadScenePicker } from "./CadScenePicker";

const scenes = [
  { id: "assembly", label: "Offline assembly" },
  { id: "studio", label: "Offline multipart" },
];
/** The scene select's trigger tag, with its classes. */
const trigger = (markup: string) => /<button[^>]*aria-label="CAD scene"[^>]*>/.exec(markup)?.[0];

describe("CadScenePicker", () => {
  it("shrinks the scene select to a chevron beside the document link", () => {
    const markup = renderToStaticMarkup(
      <CadScenePicker
        scenes={scenes}
        selectedId="assembly"
        disabled={false}
        onSelect={() => {}}
        documentUrl="https://cad.onshape.com/documents/1"
      />,
    );

    // The link names the scene, so the select only needs its chevron. The kit's trigger has a
    // 9rem minimum width that would otherwise hold it open and squeeze the title beside it.
    expect(trigger(markup)).toContain("w-9");
    expect(trigger(markup)).toContain("min-w-0");
    expect(trigger(markup)).not.toContain("min-w-36");
    expect(markup).toContain("sr-only");
  });

  it("keeps the scene select full width, with its label, when there is no link", () => {
    const markup = renderToStaticMarkup(
      <CadScenePicker scenes={scenes} selectedId="studio" disabled={false} onSelect={() => {}} />,
    );

    expect(trigger(markup)).toContain("w-full");
    expect(markup).toContain("Offline multipart");
    expect(markup).not.toContain("sr-only");
  });
});
