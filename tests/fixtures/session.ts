import type {
  CompactionEntry,
  CustomEntry,
  SessionEntry,
  SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent";
import type {
  AssistantMessage,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@oh-my-pi/pi-ai";
import { prompts } from "../../src/prompts.ts";

let stamp = 1_700_000_000_000;
let sequence = 0;

function base(prefix: string): { type: "message"; id: string; parentId: string | null; timestamp: string } {
  sequence += 1;
  stamp += 1;
  return {
    type: "message",
    id: `${prefix}-${sequence}`,
    parentId: null,
    timestamp: new Date(stamp).toISOString(),
  };
}

export function userMessage(text: string): UserMessage {
  return { role: "user", content: text, timestamp: stamp };
}

export function assistantMessage(
  content: AssistantMessage["content"],
  options: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "openai",
    model: "gpt-4.1",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: stamp,
    ...options,
  };
}

export function textBlock(text: string): { type: "text"; text: string } {
  return { type: "text", text };
}

export function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

export function toolResultMessage(
  toolCallId: string,
  toolName: string,
  text: string,
  options: Partial<ToolResultMessage> = {},
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [textBlock(text)],
    isError: false,
    timestamp: stamp,
    ...options,
  };
}

export function messageEntry(message: SessionMessageEntry["message"]): SessionMessageEntry {
  return { ...base("m"), message };
}

export function userEntry(text: string): SessionMessageEntry {
  return messageEntry(userMessage(text));
}

export function assistantEntry(
  content: AssistantMessage["content"],
  options: Partial<AssistantMessage> = {},
): SessionMessageEntry {
  return messageEntry(assistantMessage(content, options));
}

export function toolEntry(
  toolCallId: string,
  toolName: string,
  text: string,
  options: Partial<ToolResultMessage> = {},
): SessionMessageEntry {
  return messageEntry(toolResultMessage(toolCallId, toolName, text, options));
}

export function rebuildResultEntry(callId: string): SessionMessageEntry {
  return toolEntry(callId, "ctx_rebuild", prompts.rebuildRequested, {
    details: { rebuild: "queued" },
  });
}

export function customEntry(customType: string, data?: unknown): CustomEntry {
  return { ...base("c"), type: "custom", customType, data };
}

export function compactionEntry(
  summary: string,
  firstKeptEntryId: string,
  tokensBefore = 100,
): CompactionEntry {
  const identity = base("k");
  return {
    type: "compaction",
    id: identity.id,
    parentId: identity.parentId,
    timestamp: identity.timestamp,
    summary,
    firstKeptEntryId,
    tokensBefore,
  };
}

export function hookEntry(
  customType: string,
  text: string,
  display = true,
  excludeFromContext = false,
): SessionMessageEntry {
  return messageEntry({
    role: "custom",
    customType,
    content: text,
    display,
    ...(excludeFromContext ? { excludeFromContext: true } : {}),
    timestamp: stamp,
  });
}

export function chain(entries: SessionEntry[]): SessionEntry[] {
  let parentId: string | null = null;
  for (const entry of entries) {
    entry.parentId = parentId;
    parentId = entry.id;
  }
  return entries;
}

export function resetEntry(): SessionEntry {
  return { ...base("r"), type: "reset_boundary" };
}
