/**
 * The sidebar embed's Threads tab: the desktop's own thread sidebar, with the shell's project
 * first and expanded and every other project collapsed under it, one tap from its threads.
 *
 * The tab takes the place of the sidebar's mobile sheet. While it shows, the sheet counts as open
 * (`AppSidebarLayout` mounts no sheet in the embed). The sidebar closes its sheet when it opens
 * something to show in the content's place: a thread, a new thread, a project's settings. Then
 * `onClose` returns the shell to its Chat tab, which shows it.
 */
import type { ScopedProjectRef } from "@cadsense/contracts";
import { useEffect, useMemo, useRef } from "react";

import ThreadSidebar from "../components/Sidebar";
import { Sidebar, useSidebar } from "../components/ui/sidebar";

export function EmbedThreads(props: {
  /** The project to list first, expanded. Null while the shell has none. */
  readonly projectRef: ScopedProjectRef | null;
  /** A note beside that project's name, such as "This tab". */
  readonly note: string | null;
  readonly onClose: () => void;
}) {
  const { projectRef, note, onClose } = props;
  const { openMobile, setOpenMobile } = useSidebar();

  useEffect(() => {
    setOpenMobile(true);
    return () => setOpenMobile(false);
  }, [setOpenMobile]);
  // Only a close after this tab opened the sheet: it starts closed.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !openMobile) onClose();
    wasOpen.current = openMobile;
  }, [openMobile, onClose]);

  const embed = useMemo(() => ({ projectRef, note }), [projectRef, note]);
  return (
    <Sidebar collapsible="none" data-embed-threads="" className="size-full">
      <ThreadSidebar embed={embed} />
    </Sidebar>
  );
}
