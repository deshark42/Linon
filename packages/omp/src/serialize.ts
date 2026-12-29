import type { AgentMessage } from '@oh-my-pi/pi-agent-core';
import type {
  AssistantMessage,
  AudioContent,
  ImageContent,
  TextContent,
  ToolCall,
  ToolResultMessage,
  VideoReferenceContent,
} from '@oh-my-pi/pi-ai';
import type { FileMentionMessage } from '@oh-my-pi/pi-coding-agent/session/transcript/messages';
import type { ReadMode } from '@linon/core';
import { CONTEXT_TOOLS } from './context-tools.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function contentText(
  content: string | readonly (TextContent | ImageContent | AudioContent | VideoReferenceContent)[],
): string {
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

export function serializeMessage(message: AgentMessage, mode?: ReadMode): string {
  switch (message.role) {
    case 'user':
    case 'developer':
      return contentText(message.content);
    case 'assistant':
      return assistantText(message, mode);
    case 'toolResult':
      if (mode === 'search' && CONTEXT_TOOLS[message.toolName] === true) return '';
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

type AssistantBlock = AssistantMessage['content'][number];

function assistantBlockText(block: AssistantBlock): string {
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
}

function assistantText(message: AssistantMessage, mode?: ReadMode): string {
  let text = '';
  let separator = '';
  for (const block of message.content) {
    if (mode === 'search' && block.type === 'toolCall' && CONTEXT_TOOLS[block.name] === true) {
      continue;
    }
    text += separator + assistantBlockText(block);
    separator = '\n';
  }
  return text;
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
  const block = message.content[0];
  return block?.type === 'text' && block.text === reminder;
}

export function prefixRead(
  message: AgentMessage,
  reminder: string,
  read: (mode?: ReadMode) => string,
  mode?: ReadMode,
): string {
  if (startsWithReminder(message, reminder)) return read(mode);
  return `${reminder}\n\n${read(mode)}`;
}

export function messageTimestamp(message: AgentMessage): number {
  return typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) ? message.timestamp : 0;
}
