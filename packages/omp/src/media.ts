import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { HistoryEvent } from "@linon/core";

/**
 * Persisted images belonging to the events a decompression actually returned.
 *
 * Images live only in the native session entries; the core reads events as text.
 * Resolve by `event.ids` so off-branch or neighbouring events never contribute.
 */
export function imagesForEvents(
  events: readonly HistoryEvent[],
  entries: readonly SessionEntry[],
): ImageContent[] {
  if (events.length === 0 || entries.length === 0) return [];
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);

  const images: ImageContent[] = [];
  const seenEvents = new Set<HistoryEvent>();
  const seenIds = new Set<string>();
  for (const event of events) {
    if (seenEvents.has(event)) continue;
    seenEvents.add(event);
    for (const id of event.ids) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const entry = byId.get(id);
      if (entry === undefined) continue;
      for (const image of entryImages(entry)) images.push(image);
    }
  }
  return images;
}

function entryImages(entry: SessionEntry): ImageContent[] {
  switch (entry.type) {
    case "message":
      return messageImages(entry.message);
    case "custom_message":
      return contentImages(entry.content);
    default:
      return [];
  }
}

function messageImages(message: AgentMessage): ImageContent[] {
  switch (message.role) {
    case "user":
    case "developer":
    case "custom":
    case "hookMessage":
    case "toolResult":
    case "assistant":
      return contentImages(message.content);
    case "fileMention":
      return message.files.flatMap((file) => (file.image === undefined ? [] : [file.image]));
    case "bashExecution":
      return message.images ?? [];
    case "pythonExecution":
    case "branchSummary":
    case "compactionSummary":
      return [];
  }
}

function contentImages(content: string | readonly { type: string }[]): ImageContent[] {
  if (typeof content === "string") return [];
  return content.filter((block): block is ImageContent => block.type === "image");
}
