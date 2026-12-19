/**
 * Decides what the Onshape page tells its open sidebar about the tab it shows, one poll at a
 * time. No browser APIs, so it is tested on its own (`tab-follow.test.ts`). `content.ts` keeps
 * the state and does the sending.
 *
 * Onshape sets a tab's address first and the page's title a moment later. A move goes out as soon
 * as the title has changed. If it has not after `UNNAMED_POLLS`, the move goes out with no name,
 * so the sidebar switches but names nothing after the previous tab. The name follows when the
 * title changes, or after `SAME_NAME_POLLS` more if it never does: two tabs can share a title.
 */

/** Polls a moved page may keep its old title before the move goes out with no name. */
const UNNAMED_POLLS = 3;
/** Polls after that before the unchanged title is taken as the new tab's own. */
const SAME_NAME_POLLS = 8;

export interface FollowState {
  /** The tab the sidebar was last told about. */
  readonly bound: string;
  /** The page's title at that moment. */
  readonly boundTitle: string;
  /** Whether the sidebar has that tab's name. False after a move that went out with none. */
  readonly named: boolean;
  /** Polls spent waiting for the title to change. */
  readonly waited: number;
}

export interface FollowStep {
  readonly state: FollowState;
  /** What to send: the tab with its name, the tab with no name yet, or nothing. */
  readonly send: "named" | "unnamed" | null;
}

/**
 * One step. `page.tab` names the tab the page shows, or is empty off a document tab. `settled`
 * is for a call that cannot wait for the title: the sidebar opened again, or its frame loaded.
 */
export function followStep(
  state: FollowState,
  page: { readonly tab: string; readonly title: string },
  settled: boolean,
): FollowStep {
  const named = (): FollowStep => ({
    state: { bound: page.tab, boundTitle: page.title, named: true, waited: 0 },
    send: "named",
  });
  const wait = (): FollowStep => ({ state: { ...state, waited: state.waited + 1 }, send: null });

  if (!page.tab) return { state: { ...state, waited: 0 }, send: null };
  const titleChanged = page.title !== state.boundTitle;
  if (page.tab !== state.bound) {
    if (settled || titleChanged) return named();
    if (state.waited + 1 < UNNAMED_POLLS) return wait();
    return {
      state: { bound: page.tab, boundTitle: state.boundTitle, named: false, waited: 0 },
      send: "unnamed",
    };
  }
  // The same tab: its late title, a rename, or a title that was the tab's own all along.
  if (titleChanged) return named();
  if (state.named) return { state: { ...state, waited: 0 }, send: null };
  return state.waited + 1 < SAME_NAME_POLLS ? wait() : named();
}
