import type { ToolCall, ToolResultMessage } from '@oh-my-pi/pi-ai';
import { readSourcePaths } from './file-operations.ts';
import { isRecord, serializeMessage } from './serialize.ts';

/**
 * The search label and text of one tool result.
 *
 * The label names the tool that actually ran. A read also names the paths and
 * ranges its own call declared; the call is resolved by toolCallId, never by
 * position, so parallel calls cannot be labeled with a sibling's paths.
 */
export function toolResultSearch(
  message: ToolResultMessage,
  call: ToolCall | undefined,
): Iterable<{ source: string; text: string }> {
  const text = serializeMessage(message, 'search');
  if (text === '') return [];
  return [{ source: toolResultSource(message, call), text }];
}

function toolResultSource(message: ToolResultMessage, call: ToolCall | undefined): string {
  const tool = oneLine(message.toolName);
  if (tool === '') return 'tool';
  if (tool !== 'read') return tool;
  if (call === undefined || call.name !== 'read' || !isRecord(call.arguments)) return tool;

  const paths = readSourcePaths(call.arguments, message.details)
    .map(oneLine)
    .filter((path) => path !== '');
  if (paths.length === 0) return tool;
  return `${tool} ${paths.join(', ')}`;
}

function oneLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
}
