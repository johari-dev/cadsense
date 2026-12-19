/**
 * The running sync's toast says when a sync spends an API key's calls, and only then. Ways it
 * could go wrong:
 *
 * - A browser sync shows "N API calls", though Onshape counts none of them (the bug this fixes).
 * - A key sync shows no "API" badge, so it looks free.
 * - Before the sync chose a route, the toast shows a count or a badge it cannot back up.
 * - Turning off "Onshape API calls per sync" also hides the badge, so a key sync looks free.
 */
import { CadOperationId, ProjectId, type CadOperationProgress } from "@cadsense/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { CadSyncProgressDescription } from "./CadSyncToast";

const progress = (route?: CadOperationProgress["route"]): CadOperationProgress => ({
  operationId: CadOperationId.make("6f1d2c3b-1a2b-4c3d-8e9f-0a1b2c3d4e5f"),
  projectId: ProjectId.make("7a2e3d4c-2b3c-4d5e-9f0a-1b2c3d4e5f60"),
  step: "reading",
  stepStartedAt: "2026-12-19T10:00:00.000Z",
  apiCalls: 38,
  ...(route === undefined ? {} : { route }),
});

const markup = (entry: CadOperationProgress, showApiCalls: boolean) =>
  renderToStaticMarkup(<CadSyncProgressDescription progress={entry} showApiCalls={showApiCalls} />);

describe("the running sync's toast", () => {
  it("shows no badge and no count for a sync through the browser", () => {
    const shown = markup(progress("browser-session"), true);
    expect(shown).not.toContain("API");
    expect(shown).not.toContain("38");
    expect(shown).toContain("Step 2 of 6");
  });

  it("shows neither before the sync chose a route", () => {
    const shown = markup(progress(), true);
    expect(shown).not.toContain("API");
    expect(shown).not.toContain("38");
  });

  it("marks a key sync with the API badge and its calls so far", () => {
    const shown = markup(progress("api-key"), true);
    expect(shown).toContain('data-api-badge="true"');
    expect(shown).toContain(">API<");
    expect(shown).toContain("38 API calls");
  });

  it("keeps the badge when the count is turned off", () => {
    const shown = markup(progress("api-key"), false);
    expect(shown).toContain('data-api-badge="true"');
    expect(shown).not.toContain("38");
  });
});
