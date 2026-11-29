// Keep titlebar rows clear of the floating sidebar toggle. A hidden sidebar puts the row at
// the window edge, so it pads to the toggle's right side (past the traffic lights on macOS).

export const PAGE_HEADER_TITLEBAR_INSET_CLASS =
  "[[data-sidebar-state=collapsed]_&]:pl-[var(--workspace-titlebar-content-left)]";

export const RIGHT_PANEL_TITLEBAR_INSET_CLASS =
  "[[data-sidebar-state=collapsed]_&]:pl-[var(--workspace-titlebar-content-left)]";
