/**
 * The ways following the Onshape page's tab has failed or could fail, written before the code.
 * Onshape changes a tab's address first and the page's title a moment later.
 *
 * - A title that took more than two seconds went out as the previous tab's, and was never
 *   corrected: the sidebar named the new tab's model after the old tab.
 * - The correction must go out when the title does arrive, for the tab the sidebar is already on.
 * - A tab whose title really is the same as the last one's (two documents with the same names)
 *   must still get its name, after a longer wait.
 * - A renamed tab must send its new name.
 * - Nothing may go out while the page shows no document tab, or when nothing changed.
 * - A move whose title has already changed must go out at once, not wait.
 * - A settled call (the sidebar opened again, or its frame just loaded) must send at once.
 */
import { describe, expect, it } from "vite-plus/test";

import { followStep, type FollowState } from "./tab-follow.ts";

const onA: FollowState = { bound: "tab-a", boundTitle: "Doc | A", named: true, waited: 0 };

/** Runs the same page through `polls` polls and gives what each one sent, and the last state. */
function poll(state: FollowState, page: { tab: string; title: string }, polls: number) {
  const sent: Array<"named" | "unnamed" | null> = [];
  let current = state;
  for (let index = 0; index < polls; index++) {
    const step = followStep(current, page, false);
    sent.push(step.send);
    current = step.state;
  }
  return { sent, state: current };
}

describe("followStep", () => {
  it("sends nothing when nothing changed", () => {
    expect(poll(onA, { tab: "tab-a", title: "Doc | A" }, 5).sent).toEqual(Array(5).fill(null));
  });

  it("sends nothing while the page shows no document tab", () => {
    expect(poll(onA, { tab: "", title: "Documents" }, 5).sent).toEqual(Array(5).fill(null));
  });

  it("sends a move at once when its title has changed", () => {
    const step = followStep(onA, { tab: "tab-b", title: "Doc | B" }, false);
    expect(step.send).toBe("named");
    expect(step.state).toMatchObject({ bound: "tab-b", boundTitle: "Doc | B", named: true });
  });

  it("sends a slow move without the stale name, then the name when it arrives", () => {
    const slow = poll(onA, { tab: "tab-b", title: "Doc | A" }, 3);
    expect(slow.sent).toEqual([null, null, "unnamed"]);
    expect(slow.state).toMatchObject({ bound: "tab-b", named: false });
    const late = followStep(slow.state, { tab: "tab-b", title: "Doc | B" }, false);
    expect(late.send).toBe("named");
    expect(late.state).toMatchObject({ bound: "tab-b", boundTitle: "Doc | B", named: true });
  });

  it("names a tab whose title never changes, after a longer wait, once", () => {
    const slow = poll(onA, { tab: "tab-b", title: "Doc | A" }, 3);
    const same = poll(slow.state, { tab: "tab-b", title: "Doc | A" }, 12);
    expect(same.sent.filter((send) => send !== null)).toEqual(["named"]);
    expect(same.sent.indexOf("named")).toBeGreaterThan(3);
  });

  it("sends a renamed tab's new name", () => {
    const step = followStep(onA, { tab: "tab-a", title: "Doc | A2" }, false);
    expect(step.send).toBe("named");
    expect(step.state.boundTitle).toBe("Doc | A2");
  });

  it("sends a settled move at once, even with the old title", () => {
    expect(followStep(onA, { tab: "tab-b", title: "Doc | A" }, true).send).toBe("named");
  });

  it("starts the wait again when the page goes back before it ran out", () => {
    const one = followStep(onA, { tab: "tab-b", title: "Doc | A" }, false);
    const back = followStep(one.state, { tab: "tab-a", title: "Doc | A" }, false);
    expect(back.send).toBeNull();
    expect(poll(back.state, { tab: "tab-b", title: "Doc | A" }, 2).sent).toEqual([null, null]);
  });
});
