import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

/** One minimap strip: a user message and the row the minimap jumps to. */
export interface TimelineMinimapItem {
  readonly id: string;
  readonly rowIndex: number;
}

/** The text an open minimap preview shows for one turn, whitespace collapsed. */
export interface TimelineMinimapPreview {
  readonly userText: string | null;
  readonly assistantText: string | null;
}

/**
 * The minimap strips for `rows`, one per user message. This runs on every streamed token, so it
 * only records positions. `resolveTimelineMinimapPreview` reads the text once a preview opens.
 */
export function deriveTimelineMinimapItems(
  rows: ReadonlyArray<MessagesTimelineRow>,
): TimelineMinimapItem[] {
  const items: TimelineMinimapItem[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind === "message" && row.message.role === "user") {
      items.push({ id: row.id, rowIndex: index });
    }
  }
  return items;
}

/**
 * The preview for `item`: its user message and the last assistant message before the next user
 * message. `rows` must be the rows `item` came from. Null when no preview is open.
 */
export function resolveTimelineMinimapPreview(
  rows: ReadonlyArray<MessagesTimelineRow>,
  item: TimelineMinimapItem | null,
): TimelineMinimapPreview | null {
  const userRow = item === null ? undefined : rows[item.rowIndex];
  if (item === null || userRow?.kind !== "message") {
    return null;
  }

  let assistantText: string | null = null;
  for (let index = item.rowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind !== "message") {
      continue;
    }
    if (row.message.role === "user") {
      break;
    }
    if (row.message.role === "assistant") {
      assistantText = row.message.text ?? null;
    }
  }

  return {
    userText: compactMinimapPreview(userRow.message.text),
    assistantText: compactMinimapPreview(assistantText),
  };
}

function compactMinimapPreview(text: string | null | undefined) {
  const compact = text?.replace(/\s+/g, " ").trim() ?? "";
  return compact.length > 0 ? compact : null;
}
