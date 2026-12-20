/**
 * Whether the sidebar says "Update Cadsense desktop for every feature." (`desktopUpdate.logic.ts`).
 *
 * Ways it could be wrong, written before the code:
 *
 * 1. It shows with a desktop that has every feature, or does not show with one that lacks some.
 * 2. A dismissal does not last for that desktop version, so the row is back at every page load.
 * 3. A dismissal lasts for good: a desktop still older, of another version, shows nothing.
 * 4. The app's own reload, after routing rewrote the address without the query, forgets what the
 *    extension said, or a new address from the extension (the desktop was updated) keeps it.
 * 5. Storage that throws (blocked, a private window) breaks the sidebar.
 */
import { describe, expect, it } from "vite-plus/test";

import { desktopUpdateShown, dismissDesktopUpdate } from "./desktopUpdate.logic";

/** A storage stand-in, or one that throws on every call. */
const storage = (throws = false) => {
  const items = new Map<string, string>();
  const guard = () => {
    if (throws) throw new Error("blocked");
  };
  return {
    getItem: (key: string) => (guard(), items.get(key) ?? null),
    setItem: (key: string, value: string) => (guard(), void items.set(key, value)),
    removeItem: (key: string) => (guard(), void items.delete(key)),
  };
};

const frame = (search: string, session = storage(), local = storage()) => ({
  search,
  session,
  local,
});

describe("the sidebar's update row", () => {
  it("1: shows only when the extension says the desktop lacks something", () => {
    expect(desktopUpdateShown(frame("?embed=sidebar&desktopUpdate=0.14.2"))).toBe("0.14.2");
    expect(desktopUpdateShown(frame("?embed=sidebar"))).toBeNull();
    // A desktop whose version is not known still lacks something.
    expect(desktopUpdateShown(frame("?embed=sidebar&desktopUpdate="))).toBe("");
  });

  it("2, 3: a dismissal lasts for that desktop version, and not for another", () => {
    const local = storage();
    dismissDesktopUpdate(local, "0.14.2");
    expect(
      desktopUpdateShown(frame("?embed=sidebar&desktopUpdate=0.14.2", storage(), local)),
    ).toBeNull();
    expect(desktopUpdateShown(frame("?embed=sidebar&desktopUpdate=0.13.0", storage(), local))).toBe(
      "0.13.0",
    );
  });

  it("4: keeps what the extension said across the app's own reload, and drops it with a new address", () => {
    const session = storage();
    expect(desktopUpdateShown(frame("?embed=sidebar&desktopUpdate=0.14.2", session))).toBe(
      "0.14.2",
    );
    // Routing took the query away, and the app loaded again.
    expect(desktopUpdateShown(frame("", session))).toBe("0.14.2");
    // The desktop was updated: the extension frames the app anew, saying nothing is off.
    expect(desktopUpdateShown(frame("?embed=sidebar", session))).toBeNull();
    expect(desktopUpdateShown(frame("", session))).toBeNull();
  });

  it("5: storage that throws shows what the address says, and dismissing is a no-op", () => {
    const blocked = storage(true);
    expect(desktopUpdateShown(frame("?embed=sidebar&desktopUpdate=0.14.2", blocked, blocked))).toBe(
      "0.14.2",
    );
    expect(() => dismissDesktopUpdate(blocked, "0.14.2")).not.toThrow();
  });
});
