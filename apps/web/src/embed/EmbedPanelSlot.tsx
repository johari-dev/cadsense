/**
 * Where the sidebar embed shows the desktop's right panel: its Model tab. `SidebarEmbedShell`
 * mounts the two places, `EmbedPanelSlot` in the Model tab's panel and `EmbedPanelTitleSlot` in
 * its header, only while that tab shows. `ChatView` keeps all of the panel's logic and renders
 * the panel into them (`useEmbedPanelSlot`), its title row into the header and the rest into the
 * tab, so the model sits right under the tabs. With no places mounted, nothing renders, so a
 * hidden Model tab holds no CAD scene.
 */
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

interface EmbedPanelSlots {
  /** The Model tab's panel, which the right panel fills. */
  readonly panel: HTMLElement | null;
  /** A place in the shell's header for the right panel's title row. */
  readonly title: HTMLElement | null;
}

const useSlots = create<EmbedPanelSlots>()(() => ({ panel: null, title: null }));

/** The shell's places for the right panel, both null while the Model tab is not showing. */
export const useEmbedPanelSlot = () =>
  useSlots(useShallow((slots) => ({ panel: slots.panel, title: slots.title })));

// Module-level, so React calls them only when a place mounts or unmounts. A new callback on
// every render would empty the place for a moment, and the panel's CAD scene with it.
const setPanel = (panel: HTMLElement | null) => useSlots.setState({ panel });
const setTitle = (title: HTMLElement | null) => useSlots.setState({ title });

/** The Model tab's content: the right panel, from `ChatView`. */
export function EmbedPanelSlot({ className }: { readonly className?: string }) {
  return <div data-embed-panel-slot className={className} ref={setPanel} />;
}

/** The right panel's title row, in the shell's header: the scene picker, Sync and the brief. */
export function EmbedPanelTitleSlot({ className }: { readonly className?: string }) {
  return <div data-embed-panel-title className={className} ref={setTitle} />;
}
