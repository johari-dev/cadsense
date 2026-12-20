"use client";

/**
 * Tabs with an underline under the active one, the look of the settings modal's page tabs.
 *
 *   <Tabs value={tab} onValueChange={setTab}>
 *     <TabsList aria-label="Views">
 *       <TabsTab value="chat">Chat</TabsTab>
 *     </TabsList>
 *     <TabsPanel value="chat" keepMounted>…</TabsPanel>
 *   </Tabs>
 *
 * Base UI supplies the roles (`tablist`, `tab`, `tabpanel`) and the keyboard: the arrow keys,
 * Home and End move focus along the list, and Enter or Space activates the focused tab. Only the
 * active tab is in the page's Tab order. `keepMounted` on a panel keeps its content alive while
 * another tab shows.
 */
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";

import { cn } from "./cn";

function Tabs({ className, ...props }: TabsPrimitive.Root.Props) {
  return (
    <TabsPrimitive.Root
      className={cn("flex min-h-0 flex-col", className)}
      data-slot="tabs"
      {...props}
    />
  );
}

function TabsList({ className, ...props }: TabsPrimitive.List.Props) {
  return (
    <TabsPrimitive.List
      className={cn("flex shrink-0 items-center gap-1 border-b border-border", className)}
      data-slot="tabs-list"
      {...props}
    />
  );
}

function TabsTab({ className, ...props }: TabsPrimitive.Tab.Props) {
  return (
    <TabsPrimitive.Tab
      className={cn(
        "relative flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-2.5 text-sm whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-disabled:pointer-events-none data-disabled:opacity-50",
        "data-active:text-foreground data-active:after:absolute data-active:after:inset-x-2 data-active:after:-bottom-px data-active:after:h-0.5 data-active:after:rounded-full data-active:after:bg-foreground",
        className,
      )}
      data-slot="tabs-tab"
      {...props}
    />
  );
}

function TabsPanel({ className, ...props }: TabsPrimitive.Panel.Props) {
  return (
    <TabsPrimitive.Panel
      className={cn(
        "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        className,
      )}
      data-slot="tabs-panel"
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTab, TabsPanel };
