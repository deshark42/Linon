import type { AgentMessage } from '@oh-my-pi/pi-agent-core';
import type {
  AssistantMessage,
  AudioContent,
  ImageContent,
  TextContent,
  ToolCall,
  ToolResultMessage,
  UserContentBlock,
  VideoReferenceContent,
} from '@oh-my-pi/pi-ai';
import type { FileMentionMessage } from '@oh-my-pi/pi-coding-agent/session/transcript/messages';

const MARKER = /^\[E\d+\](?:\s|$)/;

export function marker(index: number): string {
  return `[E${index}]`;
}

export function hasMarker(text: string): boolean {
  return MARKER.test(text);
}

export function stripMarker(text: string): string {
  return text.replace(MARKER, '');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function contentText(content: string | readonly (TextContent | ImageContent | AudioContent | VideoReferenceContent)[]): string {
  if (typeof content === 'string') return content;
  return content.map(blockText).join('\n');
}

function blockText(block: TextContent | ImageContent | AudioContent | VideoReferenceContent): string {
  switch (block.type) {
    case 'text':
      return block.text;
    case 'image':
      return `[image ${block.mimeType}]`;
    case 'audio':
      return `[audio ${block.mimeType}]`;
    case 'video':
      return `[video ${block.mimeType} ${block.sourcePath}]`;
  }
}

export function serializeMessage(message: AgentMessage): string {
  switch (message.role) {
    case 'user':
    case 'developer':
      return contentText(message.content);
    case 'assistant':
      return assistantText(message);
    case 'toolResult':
      return toolResultText(message);
    case 'custom':
    case 'hookMessage':
      return contentText(message.content);
    case 'bashExecution':
      return `$ ${message.command}\n${message.output}`;
    case 'pythonExecution':
      return `$ ${message.code}\n${message.output}`;
    case 'branchSummary':
    case 'compactionSummary':
      return message.summary;
    case 'fileMention':
      return message.files
        .map((file) => `<file path="${file.path}">\n${fileText(file)}\n</file>`)
        .join('\n');
  }
}

function fileText(file: FileMentionMessage['files'][number]): string {
  const parts: string[] = [];
  if (file.content.length > 0) parts.push(file.content);
  if (file.skippedReason !== undefined) parts.push(`[skipped ${file.skippedReason}]`);
  if (file.image !== undefined) parts.push(`[image ${file.image.mimeType}]`);
  if (file.audio !== undefined) parts.push(`[audio ${file.audio.mimeType}]`);
  if (file.video !== undefined) parts.push(`[video ${file.video.mimeType} ${file.video.sourcePath}]`);
  return parts.length === 0 ? '[empty file]' : parts.join('\n');
}

function assistantText(message: AssistantMessage): string {
  return message.content
    .map((block) => {
      switch (block.type) {
        case 'text':
          return block.text;
        case 'thinking':
          return `[thinking]\n${block.thinking}`;
        case 'redactedThinking':
          return `[redacted thinking]\n${block.data}`;
        case 'toolCall':
          return toolCallText(block);
        case 'image':
          return `[image ${block.mimeType}]`;
        default:
          return `[${(block as { type: string }).type}]`;
      }
    })
    .join('\n');
}

function toolCallText(call: ToolCall): string {
  return `[toolCall ${call.name} ${call.id}]\n${JSON.stringify(call.arguments)}`;
}

function toolResultText(message: ToolResultMessage): string {
  const status = message.isError ? ' error' : '';
  return `[toolResult ${message.toolName} ${message.toolCallId}${status}]\n${contentText(message.content)}`;
}

export function startsWithReminder(message: AgentMessage, reminder: string): boolean {
  if (message.role !== 'user' && message.role !== 'developer') return false;
  if (typeof message.content === 'string') return message.content.startsWith(reminder);
  return message.content[0]?.type === 'text' && message.content[0].text === reminder;
}

export function prefixRead(message: AgentMessage, reminder: string, read: () => string): string {
  if (startsWithReminder(message, reminder)) return read();
  return `${reminder}\n\n${read()}`;
}

export function hasExactMarker(text: string, value: string): boolean {
  return text === value || text.startsWith(`${value} `);
}

function contentHasExactMarker(
  content: string | readonly (TextContent | ImageContent | AudioContent | VideoReferenceContent)[],
  value: string,
): boolean {
  if (typeof content === 'string') return hasExactMarker(content, value);
  return content.some((block) => block.type === 'text' && hasExactMarker(block.text, value));
}

function messageHasMarker(message: AgentMessage, value: string): boolean {
  switch (message.role) {
    case 'user':
    case 'developer':
      return (
        contentHasExactMarker(message.content, value) &&
        (message.providerPayload === undefined || nativeHasMarkerItems(message.providerPayload, value))
      );
    case 'custom':
    case 'hookMessage':
      return contentHasExactMarker(message.content, value);
    case 'assistant':
      return (
        message.content.some((block) => block.type === 'text' && hasExactMarker(block.text, value)) &&
        (message.providerPayload === undefined || nativeHasMarkerItems(message.providerPayload, value))
      );
    case 'toolResult':
      return message.content.some((block) => block.type === 'text' && hasExactMarker(block.text, value));
    case 'branchSummary':
      return hasExactMarker(message.summary, value);
    case 'compactionSummary':
      return hasExactMarker(message.summary, value);
    case 'bashExecution':
      return hasExactMarker(message.command, value);
    case 'pythonExecution':
      return hasExactMarker(message.code, value);
    case 'fileMention':
      return message.files.some((file) => hasExactMarker(file.content, value));
  }
}

function nativeHasMarkerItems(
  payload: NonNullable<AssistantMessage['providerPayload']>,
  value: string,
): boolean {
  return payload.type === 'openaiResponsesHistory' && nativeHasMarker(payload.items, value);
}

export function markMessage(message: AgentMessage, index: number): AgentMessage {
  const value = marker(index);
  if (messageHasMarker(message, value)) return message;
  switch (message.role) {
    case 'assistant':
      return markAssistant(message, value);
    case 'toolResult':
      return markToolResult(message, value);
    case 'branchSummary':
      return { ...message, summary: `${value} ${message.summary}` };
    case 'compactionSummary':
      return { ...message, summary: `${value} ${message.summary}` };
    case 'bashExecution':
      return { ...message, command: `${value} ${message.command}` };
    case 'pythonExecution':
      return { ...message, code: `${value} ${message.code}` };
    case 'fileMention':
      return markFileMention(message, value);
    case 'custom':
    case 'hookMessage':
      return { ...message, content: prefixContent(message.content, value) };
    case 'user':
    case 'developer':
      return {
        ...message,
        content: prefixContent(message.content, value),
        ...(message.providerPayload === undefined
          ? {}
          : { providerPayload: markNativeText(message.providerPayload, value, message.role) }),
      };
  }
}

function markAssistant(message: AssistantMessage, value: string): AssistantMessage {
  const content = [...message.content];
  const index = content.findIndex((block) => block.type === 'text' && hasExactMarker(block.text, value));
  if (index >= 0) {
    if (message.providerPayload === undefined || nativeHasMarkerItems(message.providerPayload, value)) return message;
    return { ...message, providerPayload: markNativeText(message.providerPayload, value, 'assistant') };
  }
  const textIndex = content.findIndex((block) => block.type === 'text');
  if (textIndex >= 0) {
    const block = content[textIndex];
    if (block?.type === 'text') {
      content[textIndex] = { ...block, text: `${value} ${block.text}` };
    }
  } else {
    const insertAt = content.findIndex((block) => block.type !== 'thinking' && block.type !== 'redactedThinking');
    content.splice(insertAt < 0 ? content.length : insertAt, 0, { type: 'text', text: value });
  }
  return {
    ...message,
    content,
    ...(message.providerPayload === undefined
      ? {}
      : { providerPayload: markNativeText(message.providerPayload, value, 'assistant') }),
  };
}

function markToolResult(message: ToolResultMessage, value: string): ToolResultMessage {
  const content = [...message.content];
  const first = content[0];
  if (first?.type === 'text') {
    if (hasExactMarker(first.text, value)) return message;
    content[0] = { ...first, text: `${value} ${first.text}` };
  } else {
    content.unshift({ type: 'text', text: value });
  }
  return { ...message, content };
}

function markFileMention(message: FileMentionMessage, value: string): FileMentionMessage {
  const files = message.files.map((file) => ({ ...file }));
  const first = files[0];
  if (first === undefined) {
    files.push({ path: 'context', content: value });
  } else {
    const content = first.content ?? '';
    if (!hasExactMarker(content, value)) first.content = content.length === 0 ? value : `${value}\n${content}`;
  }
  return { ...message, files };
}

function prefixContent(
  content: string | readonly (TextContent | ImageContent)[],
  value: string,
): string | (TextContent | ImageContent)[];
function prefixContent(content: readonly UserContentBlock[], value: string): UserContentBlock[];
function prefixContent(content: string | readonly UserContentBlock[], value: string): string | UserContentBlock[];
function prefixContent(content: string | readonly UserContentBlock[], value: string): string | UserContentBlock[] {
  if (typeof content === 'string') return hasExactMarker(content, value) ? content : `${value} ${content}`;
  const first = content[0];
  if (first?.type === 'text') {
    if (hasExactMarker(first.text, value)) return [...content];
    const blocks: UserContentBlock[] = [
      { ...first, text: `${value} ${first.text}`, textSignature: undefined },
      ...content.slice(1),
    ];
    return blocks;
  }
  return [{ type: 'text', text: value }, ...content];
}

export function expireToolResult(message: ToolResultMessage, text: string): ToolResultMessage {
  if (message.content.length === 1) {
    const first = message.content[0];
    if (first?.type === 'text' && first.text === text) return message;
  }
  return { ...message, content: [{ type: 'text', text }] };
}

export function rewriteCall(message: AssistantMessage, callId: string, reference: string): AssistantMessage {
  let changed = false;
  const content = message.content.map((block) => {
    if (block.type !== 'toolCall' || !sameCallId(block.id, callId)) return block;
    changed = true;
    return { ...block, arguments: { ...block.arguments, summary: reference } };
  });
  const providerPayload =
    message.providerPayload === undefined
      ? undefined
      : rewriteNativeCall(message.providerPayload, callId, reference);
  if (!changed && providerPayload === message.providerPayload) return message;
  return {
    ...message,
    content: changed ? content : message.content,
    ...(providerPayload === undefined ? {} : { providerPayload }),
  };
}

function rewriteNativeCall(
  payload: NonNullable<AssistantMessage['providerPayload']>,
  callId: string,
  reference: string,
): NonNullable<AssistantMessage['providerPayload']> {
  if (payload.type !== 'openaiResponsesHistory') return payload;
  let changed = false;
  const items = payload.items.map((item) => {
    if (item.type !== 'function_call' || typeof item.call_id !== 'string' || !sameCallId(item.call_id, callId)) {
      return item;
    }
    const args = parseArguments(item.arguments);
    if (args === undefined) return item;
    changed = true;
    return { ...item, arguments: JSON.stringify({ ...args, summary: reference }) };
  });
  return changed ? { ...payload, items } : payload;
}

function sameCallId(left: string, right: string): boolean {
  if (left === right) return true;
  const cut = (value: string): string => {
    const separator = value.indexOf('|');
    return separator < 0 ? value : value.slice(0, separator);
  };
  return cut(left) === cut(right);
}

function parseArguments(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function markNativeText(
  payload: NonNullable<AssistantMessage['providerPayload']>,
  value: string,
  role: 'assistant' | 'user' | 'developer',
): NonNullable<AssistantMessage['providerPayload']> {
  if (payload.type !== 'openaiResponsesHistory') return payload;
  const items = [...payload.items];
  const target = items.findIndex((item) => item.type === 'message' && item.role === role);
  if (target >= 0) {
    const item = items[target];
    if (item === undefined) return payload;
    const content = markNativeContent(item.content, value, role);
    if (content === null) return payload;
    if (content !== undefined) {
      items[target] = { ...item, content };
      return { ...payload, items };
    }
  }
  if (nativeHasMarker(items, value)) return payload;
  const markerItem: Record<string, unknown> = {
    type: 'message',
    role,
    content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: value }],
  };
  if (role === 'assistant') {
    const call = items.findIndex((item) => item.type === 'function_call');
    if (call < 0) items.push(markerItem);
    else items.splice(call, 0, markerItem);
  } else {
    items.push(markerItem);
  }
  return { ...payload, items };
}

function markNativeContent(
  content: unknown,
  value: string,
  role: 'assistant' | 'user' | 'developer',
): unknown | null | undefined {
  if (typeof content === 'string') return hasExactMarker(content, value) ? null : `${value} ${content}`;
  if (!Array.isArray(content)) return undefined;
  let found = false;
  const blocks = content.map((block) => {
    if (typeof block !== 'object' || block === null) return block;
    const record = block as Record<string, unknown>;
    if (typeof record.text !== 'string') return block;
    if (hasExactMarker(record.text, value)) {
      found = true;
      return block;
    }
    if (found) return block;
    found = true;
    return { ...record, text: `${value} ${record.text}` };
  });
  if (found) return blocks;
  blocks.unshift({ type: role === 'assistant' ? 'output_text' : 'input_text', text: value });
  return blocks;
}

function nativeHasMarker(items: readonly unknown[], value: string): boolean {
  return items.some((item) => {
    if (!isRecord(item) || item.type !== 'message') return false;
    return contentHasMarker(item.content, value);
  });
}

function contentHasMarker(content: unknown, value: string): boolean {
  if (typeof content === 'string') return hasExactMarker(content, value);
  if (!Array.isArray(content)) return false;
  return content.some((block) => isRecord(block) && typeof block.text === 'string' && hasExactMarker(block.text, value));
}

export function rewriteNativeReferences(
  message: AgentMessage,
  references: ReadonlyMap<string, string>,
): AgentMessage {
  if (message.role !== 'assistant' || references.size === 0) return message;
  let assistant = message;
  for (const [callId, reference] of references) assistant = rewriteCall(assistant, callId, reference);
  return assistant;
}

export function messageTimestamp(message: AgentMessage): number {
  return typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) ? message.timestamp : 0;
}

