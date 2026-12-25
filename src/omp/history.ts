import type { AgentMessage } from '@oh-my-pi/pi-agent-core';
import { getAnthropicCompactionPayload } from '@oh-my-pi/pi-agent-core/compaction';
import {
  createBranchSummaryMessage,
  createCompactionSummaryMessage,
  createCustomMessage,
} from '@oh-my-pi/pi-agent-core/compaction/messages';
import type { AssistantMessage } from '@oh-my-pi/pi-ai';
import { isEmptyErrorTurn } from '@oh-my-pi/pi-coding-agent/session/messages';
import { getOpenAiRemoteCompactionPayload } from '@oh-my-pi/pi-coding-agent/session/session-context';
import type { SessionEntry } from '@oh-my-pi/pi-coding-agent/session/session-entries';
import {
  groupEvents,
  renderSummary,
  type HistoryEvent,
  type Operation,
  type RecordInput,
  type State,
  type SummaryNode,
} from '../core.ts';
import { prompts } from '../prompts.ts';
import {
  contentText,
  expireToolResult,
  isRecord,
  markMessage,
  marker,
  messageTimestamp,
  prefixRead,
  rewriteNativeReferences,
  serializeMessage,
} from './serialize.ts';

const DATE_CWD_REMINDER_CUSTOM_TYPE = 'date-cwd-reminder';
const TRANSIENT_CUSTOM_TYPES = new Set(['prewalk-plan', 'vibe-mode-context', 'plan-mode-context']);
const CONTEXT_STATUS_TOOL = 'context_status';

interface DatePlacement {
  conversation: string;
  turn: string;
  reminder: string;
  placement: 'prefix' | 'control';
  firstTurn?: string;
  movedFrom?: string;
}

interface OwnedPlacement extends DatePlacement {
  entryId: string;
}

interface Collected {
  events: HistoryEvent[];
  rawByEntry: Map<string, AgentMessage[]>;
  skipped: AgentMessage[];
  controls: { id: string; reminder: string }[];
  prefixes: { id: string; reminder: string }[];
}

interface Expected {
  eventIndex: number;
  message: AgentMessage;
}

interface TurnInfo {
  byKey: Map<string, HistoryEvent>;
  byDigest: Map<string, HistoryEvent>;
}

export interface ProjectionScope {
  pendingUserMarkers?: { body: string; index: number }[];
}

interface PayloadUser {
  body: string;
  hasMarker: (index: number) => boolean;
  hasAnyMarker: () => boolean;
  mark: (index: number) => void;
}

const DATE_REMINDER = /^(<system-reminder>[\s\S]*?<\/system-reminder>\s*)/;

function splitDateReminder(text: string): { prefix: string; body: string } {
  const match = DATE_REMINDER.exec(text);
  if (match === null || !/(Today|current working directory)/.test(match[1]!)) {
    return { prefix: '', body: text };
  }
  return { prefix: match[1]!, body: text.slice(match[1]!.length) };
}

function userBodyText(text: string): string {
  return splitDateReminder(text).body.replace(/^\[E\d+\]\s*/, '').trim();
}

function rememberUser(scope: ProjectionScope | undefined, message: AgentMessage, index: number): void {
  if (scope === undefined || message.role !== 'user') return;
  const body = userBodyText(contentText(message.content));
  if (body.length === 0) return;
  scope.pendingUserMarkers ??= [];
  scope.pendingUserMarkers.push({ body, index });
}

function markUserText(text: string, index: number): string {
  if (/\[E\d+\]/.test(text)) return text;
  const { prefix, body } = splitDateReminder(text);
  const value = marker(index);
  const trimmed = body.replace(/^\s+/, '');
  return `${prefix}${value}${trimmed.length === 0 ? '' : `\n${trimmed}`}`;
}

function isDateReminderBlock(text: string): boolean {
  const { prefix, body } = splitDateReminder(text);
  return prefix.length > 0 && body.trim().length === 0;
}

export function history(entries: readonly SessionEntry[]): HistoryEvent[] {
  return collect(entries).events;
}

export function project(
  messages: AgentMessage[],
  events: readonly HistoryEvent[],
  state: State,
  ops: readonly Operation[],
  entries: readonly SessionEntry[],
  scope?: ProjectionScope,
): AgentMessage[] {
  if (scope !== undefined) scope.pendingUserMarkers = [];
  const collected = collect(entries);
  const indexById = eventIndices(events);
  const expected = expectedMessages(collected, events, indexById);
  const skipped = collected.skipped;
  const opsByEvent = operationsByEvent(events, ops, indexById);
  const latestCompression = latestAnchor(events, ops, indexById);
  const nodes = [...state.visible].sort((a, b) => a.start - b.start || a.end - b.end);
  const summaryDone = new Set<string>();
  const reminders = [...state.reminders].sort((a, b) => a.after - b.after);
  let reminderAt = 0;
  const output: AgentMessage[] = [];
  const seenEvent = new Set<number>();
  const timestampByEvent = new Map<number, number>();
  for (const item of expected) {
    if (!timestampByEvent.has(item.eventIndex)) timestampByEvent.set(item.eventIndex, messageTimestamp(item.message));
  }

  const pushReminders = (through: number): void => {
    while (reminderAt < reminders.length && (reminders[reminderAt]?.after ?? Infinity) <= through) {
      const reminder = reminders[reminderAt++];
      output.push({
        role: 'developer',
        content: reminder.text,
        synthetic: true,
        timestamp: Date.now(),
      });
    }
  };
  const pushSummariesBefore = (eventIndex: number): void => {
    for (const node of nodes) {
      if (node.start > eventIndex || summaryDone.has(node.id)) continue;
      summaryDone.add(node.id);
      output.push(summaryMessage(node, timestampByEvent.get(node.start)));
    }
  };
  const nodeAt = (eventIndex: number): SummaryNode | undefined =>
    nodes.find((node) => node.start <= eventIndex && eventIndex <= node.end);

  const lastExpected = new Map<number, number>();
  expected.forEach((item, position) => lastExpected.set(item.eventIndex, position));

  let expectedAt = 0;
  const findExpected = (message: AgentMessage): number => {
    for (let index = expectedAt; index < expected.length; index++) {
      const candidate = expected[index];
      if (candidate !== undefined && sameTurn(candidate.message, message)) return index;
    }
    if (message.role !== 'user') return -1;
    const text = serializeMessage(message);
    for (let index = expectedAt; index < expected.length; index++) {
      const candidate = expected[index];
      if (candidate === undefined || candidate.message.role !== 'user') continue;
      const expectedText = serializeMessage(candidate.message);
      if (
        text === expectedText ||
        text.endsWith(`\n\n${expectedText}`) ||
        text.endsWith(`\n${expectedText}`) ||
        expectedText.endsWith(`\n\n${text}`) ||
        expectedText.endsWith(`\n${text}`)
      ) {
        return index;
      }
    }
    return -1;
  };
  const usedControls = new Set<string>();
  const lastUserPosition = findLastIndex(messages, (message) => message.role === 'user');
  for (const [position, message] of messages.entries()) {
    pushReminders((expected[expectedAt]?.eventIndex ?? Infinity) - 1);
    const match = findExpected(message);
    if (match < 0) {
      if (skipped.some((entryMessage) => sameMessage(entryMessage, message))) continue;
      if (message.role === 'developer') {
        const text = contentText(message.content);
        const control = collected.controls.find(
          (candidate) => !usedControls.has(candidate.id) && candidate.reminder === text,
        );
        const controlIndex = control === undefined ? undefined : indexById.get(control.id);
        if (control !== undefined && controlIndex !== undefined) {
          usedControls.add(control.id);
          output.push(markMessage(message, controlIndex));
          continue;
        }
      }
      if (
        message.role === 'user' &&
        position === lastUserPosition &&
        expectedAt >= expected.length &&
        contentText(message.content).length > 0
      ) {
        rememberUser(scope, message, events.length);
        output.push(markMessage(message, events.length));
        continue;
      }
      output.push(message);
      continue;
    }
    const item = expected[match]!;
    expectedAt = match + 1;
    const eventIndex = item.eventIndex;
    pushSummariesBefore(eventIndex);
    const node = nodeAt(eventIndex);
    if (node !== undefined) {
      if (!summaryDone.has(node.id)) {
        summaryDone.add(node.id);
        output.push(summaryMessage(node, timestampByEvent.get(node.start)));
      }
      pushReminders(node.end);
      continue;
    }
    if (message.role === 'user') rememberUser(scope, message, eventIndex);
    let transformed = message;
    if (
      transformed.role === 'toolResult' &&
      transformed.toolName === CONTEXT_STATUS_TOOL &&
      latestCompression !== undefined &&
      eventIndex < latestCompression
    ) {
      transformed = expireToolResult(transformed, prompts.expired);
    }
    if (!seenEvent.has(eventIndex)) {
      seenEvent.add(eventIndex);
      transformed = markMessage(transformed, eventIndex);
    }
    const eventOps = opsByEvent.get(eventIndex);
    if (eventOps !== undefined && transformed.role === 'assistant') {
      const references = new Map(eventOps.map((op) => [op.callId, prompts.reference(op.node.id)]));
      transformed = rewriteNativeReferences(transformed, references);
    }
    output.push(transformed);
    if (lastExpected.get(eventIndex) === match) pushReminders(eventIndex);
  }

  for (const node of nodes) {
    if (summaryDone.has(node.id)) continue;
    summaryDone.add(node.id);
    output.push(summaryMessage(node, timestampByEvent.get(node.start)));
  }
  pushReminders(Infinity);
  return output;
}

export function projectPayload(
  payload: unknown,
  events: readonly HistoryEvent[],
  state: State,
  entries: readonly SessionEntry[],
  scope?: ProjectionScope,
): unknown {
  const collected = collect(entries);
  const indexById = eventIndices(events);
  const nodes = state.visible;
  const users = payloadUsers(payload);
  if (!applyPendingUserMarkers(users, scope)) applyEventUserMarkers(users, events, collected, nodes);
  const controlParts = payloadParts(payload);
  const used = new Set<PayloadPart>();

  for (const control of collected.controls) {
    const index = indexById.get(control.id);
    if (index === undefined || insideNode(index, nodes)) continue;
    if (controlParts.some((candidate) => hasEventMarker(candidate.groupText(), index))) continue;
    const part = controlParts.find(
      (candidate) =>
        !used.has(candidate) &&
        !hasAnyEventMarker(candidate.groupText()) &&
        (candidate.role === 'developer' || candidate.role === 'user') &&
        candidate.text === control.reminder,
    );
    if (part === undefined) continue;
    used.add(part);
    if (part.text === control.reminder) part.setText(`${marker(index)} ${part.text}`);
  }

  for (const prefix of collected.prefixes) {
    const index = indexById.get(prefix.id);
    if (index === undefined || insideNode(index, nodes)) continue;
    if (controlParts.some((candidate) => hasEventMarker(candidate.groupText(), index))) continue;
    const prefixText = `${prefix.reminder}\n\n`;
    const part = controlParts.find((candidate) => {
      if (used.has(candidate) || candidate.role !== 'user' || hasAnyEventMarker(candidate.groupText())) return false;
      if (candidate.text === prefix.reminder) return true;
      return candidate.text.startsWith(prefixText);
    });
    if (part === undefined) continue;
    used.add(part);
    if (part.text === prefix.reminder) {
      part.setText(`${part.text}\n\n${marker(index)}`);
    } else {
      part.setText(`${prefixText}${marker(index)} ${part.text.slice(prefixText.length)}`);
    }
  }

  return payload;
}

function hasAnyEventMarker(text: string): boolean {
  return /\[E\d+\]/.test(text);
}

function hasEventMarker(text: string, index: number): boolean {
  const escaped = marker(index).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)${escaped}(?=\\s|$)`).test(text);
}

function insideNode(index: number, nodes: readonly SummaryNode[]): boolean {
  return nodes.some((node) => node.start <= index && index <= node.end);
}

interface PayloadPart {
  text: string;
  role: string | undefined;
  setText: (text: string) => void;
  groupText: () => string;
}

function payloadParts(payload: unknown): PayloadPart[] {
  const parts: PayloadPart[] = [];
  const visited = new Set<unknown>();
  const visitItems = (items: unknown): void => {
    if (!Array.isArray(items) || visited.has(items)) return;
    visited.add(items);
    for (const item of items) {
      if (!isRecord(item)) continue;
      const role = typeof item.role === 'string' ? item.role : undefined;
      const content = item.content;
      if (typeof content === 'string') {
        parts.push({
          text: content,
          role,
          setText: (text) => {
            item.content = text;
          },
          groupText: () => (typeof item.content === 'string' ? item.content : ''),
        });
        continue;
      }
      if (!Array.isArray(content)) continue;
      const groupText = (): string =>
        Array.isArray(item.content)
          ? item.content
              .map((block) => (isRecord(block) && typeof block.text === 'string' ? block.text : ''))
              .join('\n')
          : '';
      for (const block of content) {
        if (!isRecord(block) || typeof block.text !== 'string') continue;
        parts.push({
          text: block.text,
          role,
          setText: (text) => {
            block.text = text;
          },
          groupText,
        });
      }
    }
  };
  const visitPayload = (value: unknown, depth: number): void => {
    if (depth > 4) return;
    if (Array.isArray(value)) {
      visitItems(value);
      return;
    }
    if (!isRecord(value)) return;
    visitItems(value.input);
    visitItems(value.messages);
    visitPayload(value.body, depth + 1);
    visitPayload(value.request, depth + 1);
    visitPayload(value.params, depth + 1);
  };
  visitPayload(payload, 0);
  return parts;
}

function applyPendingUserMarkers(users: readonly PayloadUser[], scope: ProjectionScope | undefined): boolean {
  const pending = scope?.pendingUserMarkers;
  if (pending === undefined || pending.length === 0) return false;
  const consumed = new Set<number>();
  for (const request of pending) {
    const already = users.findIndex((user, index) => !consumed.has(index) && user.hasMarker(request.index));
    if (already >= 0) {
      consumed.add(already);
      continue;
    }
    const target = users.findIndex(
      (user, index) => !consumed.has(index) && !user.hasAnyMarker() && user.body === request.body,
    );
    if (target < 0) continue;
    users[target]!.mark(request.index);
    consumed.add(target);
  }
  return true;
}

function applyEventUserMarkers(
  users: readonly PayloadUser[],
  events: readonly HistoryEvent[],
  collected: Collected,
  nodes: readonly SummaryNode[],
): void {
  const candidates: { index: number; body: string }[] = [];
  for (const [index, event] of events.entries()) {
    if (insideNode(index, nodes)) continue;
    const message = collected.rawByEntry.get(event.ids[0] ?? '')?.[0];
    if (message === undefined || message.role !== 'user') continue;
    const body = userBodyText(contentText(message.content));
    if (body.length > 0) candidates.push({ index, body });
  }
  const used = new Set<number>();
  for (const user of users) {
    for (const candidate of candidates) {
      if (!used.has(candidate.index) && candidate.body === user.body && user.hasMarker(candidate.index)) {
        used.add(candidate.index);
      }
    }
  }
  for (const user of users) {
    if (user.hasAnyMarker()) continue;
    const candidate = candidates.find((entry) => !used.has(entry.index) && entry.body === user.body);
    if (candidate === undefined) continue;
    user.mark(candidate.index);
    used.add(candidate.index);
  }
}

function payloadUsers(payload: unknown): PayloadUser[] {
  const users: PayloadUser[] = [];
  const visited = new Set<unknown>();
  const visitItems = (items: unknown): void => {
    if (!Array.isArray(items) || visited.has(items)) return;
    visited.add(items);
    for (const item of items) {
      if (!isRecord(item) || item.role !== 'user' || item.synthetic === true || item.preview === true) continue;
      if (typeof item.content !== 'string' && !Array.isArray(item.content)) continue;
      const groupText = (): string => {
        const content = item.content;
        if (typeof content === 'string') return content;
        if (!Array.isArray(content)) return '';
        return content
          .map((block) => (isRecord(block) && typeof block.text === 'string' ? block.text : ''))
          .join('\n');
      };
      const user: PayloadUser = {
        body: userBodyText(groupText()),
        hasMarker: (index) => hasEventMarker(groupText(), index),
        hasAnyMarker: () => hasAnyEventMarker(groupText()),
        mark: (index) => {
          if (hasAnyEventMarker(groupText())) return;
          if (typeof item.content === 'string') {
            item.content = markUserText(item.content, index);
            return;
          }
          if (!Array.isArray(item.content)) return;
          const blocks = item.content;
          let target = blocks.find(
            (block) => isRecord(block) && typeof block.text === 'string' && !isDateReminderBlock(block.text),
          );
          if (!isRecord(target) || typeof target.text !== 'string') {
            target = [...blocks].reverse().find((block) => isRecord(block) && typeof block.text === 'string');
          }
          if (isRecord(target) && typeof target.text === 'string') target.text = markUserText(target.text, index);
        },
      };
      if (user.body.length > 0) users.push(user);
    }
  };
  const visitPayload = (value: unknown, depth: number): void => {
    if (depth > 4) return;
    if (Array.isArray(value)) {
      visitItems(value);
      return;
    }
    if (!isRecord(value)) return;
    visitItems(value.input);
    visitItems(value.messages);
    visitPayload(value.body, depth + 1);
    visitPayload(value.request, depth + 1);
    visitPayload(value.params, depth + 1);
  };
  visitPayload(payload, 0);
  return users;
}

function collect(entries: readonly SessionEntry[]): Collected {
  const resetIndex = findLastIndex(entries, (entry) => entry.type === 'reset_boundary');
  const start = resetIndex + 1;
  const compactionIndex = findLastIndex(entries, (entry) => entry.type === 'compaction');
  const compactionEntry = compactionIndex >= start ? entries[compactionIndex] : undefined;
  const compaction = compactionEntry?.type === 'compaction' ? compactionEntry : undefined;
  const rawByEntry = new Map<string, AgentMessage[]>();
  const records: RecordInput[] = [];

  const addRecord = (entry: SessionEntry, message: AgentMessage): void => {
    const read = () => serializeMessage(message);
    rawByEntry.set(entry.id, [message]);
    records.push({
      id: entry.id,
      kind: message.role === 'assistant' ? 'assistant' : message.role === 'toolResult' ? 'toolResult' : 'other',
      ...(message.role === 'assistant' ? { calls: toolCallIds(message) } : {}),
      ...(message.role === 'toolResult' ? { callId: message.toolCallId } : {}),
      ...(message.role === 'assistant' && tokenCount(message) !== undefined
        ? { tokens: tokenCount(message) }
        : {}),
      read,
    });
  };

  if (compaction !== undefined) {
    const message = compactionSummaryMessage(compaction);
    rawByEntry.set(compaction.id, [message]);
    records.push({
      id: compaction.id,
      kind: 'other',
      read: () => serializeMessage(message),
    });
  }

  const retainedStart = compaction === undefined ? start : compactionRetainedStart(entries, compaction, compactionIndex);
  const tailStart = Math.max(retainedStart, start);
  const rewindSummaryIds = new Set<string>();
  for (let index = 1; index < entries.length; index++) {
    const entry = entries[index];
    const previous = entries[index - 1];
    if (entry?.type === 'custom_message' && entry.customType === 'rewind-report' && previous?.type === 'branch_summary') {
      rewindSummaryIds.add(previous.id);
    }
  }
  const selected: SessionEntry[] = [];
  for (let index = 0; index < entries.length; index++) {
    if (index < start) continue;
    const entry = entries[index]!;
    if (entry.type === 'compaction') continue;
    if (rewindSummaryIds.has(entry.id)) continue;
    if (entry.type === 'custom_message' && entry.customType === 'idle-compaction-marker') continue;
    if (compaction !== undefined) {
      if (index >= tailStart && index < compactionIndex) selected.push(entry);
      if (index > compactionIndex) selected.push(entry);
    } else {
      selected.push(entry);
    }
  }

  for (const entry of selected) {
    const message = entryMessage(entry);
    if (message === undefined) continue;
    addRecord(entry, message);
  }

  const events = groupEvents(records);
  const skipped: AgentMessage[] = [];
  for (const entry of entries) {
    if (rawByEntry.has(entry.id)) continue;
    const message = entrySource(entry);
    if (message !== undefined) skipped.push(message);
  }

  const placements = datePlacements(entries, start);
  const turnInfo = turnKeys(events, rawByEntry);
  const eventForPlacement = (placement: OwnedPlacement): HistoryEvent | undefined => {
    const direct = turnInfo.byKey.get(placement.turn);
    if (direct !== undefined) return direct;
    if (placement.turn !== placement.conversation || placement.firstTurn === undefined) return undefined;
    return turnInfo.byDigest.get(placement.firstTurn);
  };
  const prefixByEvent = new Map<HistoryEvent, { reminder: string; conversation: string }>();
  for (const placement of placements) {
    if (placement.placement !== 'prefix') continue;
    const event = eventForPlacement(placement);
    if (event !== undefined) {
      prefixByEvent.set(event, { reminder: placement.reminder, conversation: placement.conversation });
    }
  }
  for (const event of events) {
    const read = event.read;
    const prefix = prefixByEvent.get(event);
    const message = rawByEntry.get(event.ids[0] ?? '')?.[0];
    if (prefix !== undefined && message !== undefined) {
      event.read = () => prefixRead(message, prefix.reminder, read);
    }
  }

  const controls: { id: string; reminder: string; anchor: HistoryEvent }[] = [];
  const controlState: { id: string; reminder: string; conversation: string; anchor?: HistoryEvent }[] = [];
  const controlOwners = new Map<string, Set<string>>();
  for (const placement of placements) {
    if (placement.placement !== 'control') continue;
    const anchor = eventForPlacement(placement);
    if (placement.movedFrom !== undefined) {
      const oldAnchor = turnInfo.byKey.get(placement.movedFrom) ??
        (placement.movedFrom === placement.conversation && placement.firstTurn !== undefined
          ? turnInfo.byDigest.get(placement.firstTurn)
          : undefined);
      const moved = controlState.findLastIndex(
        (control) => control.anchor === oldAnchor && control.reminder === placement.reminder,
      );
      if (moved >= 0) {
        controlState[moved] = {
          id: placement.entryId,
          reminder: placement.reminder,
          conversation: placement.conversation,
          ...(anchor === undefined ? {} : { anchor }),
        };
        continue;
      }
    }
    if (anchor === undefined) continue;
    const key = `${anchor.ids[0] ?? ''}\0${placement.reminder}`;
    const owners = controlOwners.get(key) ?? new Set<string>();
    if (owners.size > 0 && !owners.has(placement.conversation)) continue;
    owners.add(placement.conversation);
    controlOwners.set(key, owners);
    controlState.push({
      id: placement.entryId,
      reminder: placement.reminder,
      conversation: placement.conversation,
      anchor,
    });
  }
  for (const control of controlState) {
    if (control.anchor === undefined) continue;
    controls.push({ id: control.id, reminder: control.reminder, anchor: control.anchor });
  }

  const byAnchor = new Map<HistoryEvent, typeof controls>();
  for (const control of controls) {
    const list = byAnchor.get(control.anchor) ?? [];
    list.push(control);
    byAnchor.set(control.anchor, list);
  }
  const merged: HistoryEvent[] = [];
  for (const event of events) {
    merged.push(event);
    const list = byAnchor.get(event);
    if (list === undefined) continue;
    for (const control of list) {
      merged.push({ ids: [control.id], read: () => control.reminder });
    }
  }

  const prefixes = [...prefixByEvent.entries()].map(([event, prefix]) => ({
    id: event.ids[0] ?? '',
    reminder: prefix.reminder,
  }));
  return {
    events: merged,
    rawByEntry,
    skipped,
    controls: controls.map((control) => ({ id: control.id, reminder: control.reminder })),
    prefixes,
  };
}

function compactionRetainedStart(
  entries: readonly SessionEntry[],
  compaction: Extract<SessionEntry, { type: 'compaction' }>,
  compactionIndex: number,
): number {
  const firstKeptIndex = entries.findIndex(
    (entry, index) => index < compactionIndex && entry.id === compaction.firstKeptEntryId,
  );
  const snapshotIndex = compaction.providerReplayThroughEntryId
    ? entries.findIndex((entry) => entry.id === compaction.providerReplayThroughEntryId)
    : -1;
  const replaced = getOpenAiRemoteCompactionPayload(compaction) !== undefined;
  const anthropic = getAnthropicCompactionPayload(compaction.preserveData) !== undefined;
  if (!replaced && firstKeptIndex >= 0) return firstKeptIndex;
  if (
    (replaced || (anthropic && compaction.firstKeptEntryId === '')) &&
    snapshotIndex >= 0 &&
    snapshotIndex < compactionIndex
  ) {
    return snapshotIndex + 1;
  }
  return compactionIndex;
}

function entryMessage(entry: SessionEntry): AgentMessage | undefined {
  switch (entry.type) {
    case 'message': {
      const message = entry.message;
      if (message.role === 'assistant' && hiddenAssistant(message)) return undefined;
      if (message.role === 'custom') {
        if (message.excludeFromContext === true) return undefined;
        if (TRANSIENT_CUSTOM_TYPES.has(message.customType)) return undefined;
      }
      if (message.role === 'hookMessage' && TRANSIENT_CUSTOM_TYPES.has(message.customType)) return undefined;
      if (message.role === 'bashExecution' || message.role === 'pythonExecution') {
        if (message.excludeFromContext === true) return undefined;
      }
      return message;
    }
    case 'custom_message': {
      if (entry.excludeFromContext === true) return undefined;
      if (TRANSIENT_CUSTOM_TYPES.has(entry.customType)) return undefined;
      return customMessage(entry);
    }
    case 'branch_summary':
      if (!entry.summary) return undefined;
      return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);
    case 'compaction':
      return compactionSummaryMessage(entry);
    default:
      return undefined;
  }
}

function customMessage(entry: Extract<SessionEntry, { type: 'custom_message' }>): AgentMessage {
  return createCustomMessage(
    entry.customType,
    entry.content,
    entry.display,
    entry.details,
    entry.timestamp,
    entry.attribution,
    entry.excludeFromContext,
  ) as AgentMessage;
}

function compactionSummaryMessage(entry: Extract<SessionEntry, { type: 'compaction' }>): AgentMessage {
  const providerPayload = compactionProviderPayload(entry);
  return createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp, {
    ...(entry.shortSummary === undefined ? {} : { shortSummary: entry.shortSummary }),
    ...(entry.warning === undefined ? {} : { warning: entry.warning }),
    ...(providerPayload === undefined ? {} : { providerPayload }),
  }) as AgentMessage;
}

function compactionProviderPayload(entry: Extract<SessionEntry, { type: 'compaction' }>) {
  return getAnthropicCompactionPayload(entry.preserveData) ?? getOpenAiRemoteCompactionPayload(entry);
}

function hiddenAssistant(message: AssistantMessage): boolean {
  if (message.retryRecovery !== undefined) return true;
  if (message.stopReason === 'error' && message.errorRequiresCompaction === true) return true;
  return isEmptyErrorTurn(message);
}

function toolCallIds(message: AssistantMessage): string[] {
  return message.content.flatMap((block) => (block.type === 'toolCall' ? [block.id] : []));
}

function tokenCount(message: AssistantMessage): number | undefined {
  return message.usage.totalTokens ?? message.usage.contextTokens;
}

function datePlacements(entries: readonly SessionEntry[], start: number): OwnedPlacement[] {
  const placements: OwnedPlacement[] = [];
  for (let index = start; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.type !== 'custom' || entry.customType !== DATE_CWD_REMINDER_CUSTOM_TYPE) continue;
    const data = entry.data;
    if (!isRecord(data)) continue;
    const { conversation, turn, reminder, placement, firstTurn, movedFrom } = data;
    if (
      typeof conversation !== 'string' ||
      typeof turn !== 'string' ||
      typeof reminder !== 'string' ||
      (placement !== 'prefix' && placement !== 'control')
    ) {
      continue;
    }
    placements.push({
      entryId: entry.id,
      conversation,
      turn,
      reminder,
      placement,
      ...(typeof firstTurn === 'string' ? { firstTurn } : {}),
      ...(typeof movedFrom === 'string' ? { movedFrom } : {}),
    });
  }
  return placements;
}

function turnKeys(
  events: readonly HistoryEvent[],
  rawByEntry: ReadonlyMap<string, AgentMessage[]>,
): TurnInfo {
  const counts = new Map<string, number>();
  const byKey = new Map<string, HistoryEvent>();
  const byDigest = new Map<string, HistoryEvent>();
  for (const [eventIndex, event] of events.entries()) {
    for (const id of event.ids) {
      const messages = rawByEntry.get(id) ?? [];
      for (const message of messages) {
        for (const key of messageKeys(message)) {
          const count = counts.get(key) ?? 0;
          counts.set(key, count + 1);
          byKey.set(count === 0 ? key : `${key}#${count}`, event);
        }
        if (message.role === 'user') {
          for (const digest of [firstTurnDigest(message), firstTurnDigest(markMessage(message, eventIndex))]) {
            if (digest !== undefined) byDigest.set(digest, event);
          }
        }
      }
    }
  }
  return { byKey, byDigest };
}

function firstTurnDigest(message: AgentMessage): string | undefined {
  if (message.role !== 'user') return undefined;
  return Bun.hash(JSON.stringify([message.attribution ?? '', message.content])).toString(16);
}

function messageKeys(message: AgentMessage): string[] {
  const stamp = messageTimestamp(message);
  if (message.role === 'user' || message.role === 'developer') {
    return [`${message.role}:${stamp}:${message.attribution ?? ''}`];
  }
  if (message.role === 'fileMention') {
    return [`developer:${stamp}:`, `user:${stamp}:`];
  }
  if (message.role === 'branchSummary' || message.role === 'compactionSummary') {
    return [`user:${stamp}:`];
  }
  return [`${message.role}:${stamp}`];
}

function entrySource(entry: SessionEntry): AgentMessage | undefined {
  switch (entry.type) {
    case 'message':
      return entry.message;
    case 'custom_message':
      return customMessage(entry);
    case 'branch_summary':
      if (!entry.summary) return undefined;
      return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);
    case 'compaction':
      return compactionSummaryMessage(entry);
    default:
      return undefined;
  }
}

function expectedMessages(
  collected: Collected,
  events: readonly HistoryEvent[],
  indexById: ReadonlyMap<string, number>,
): Expected[] {
  const expected: Expected[] = [];
  for (const event of events) {
    const eventIndex = indexById.get(event.ids[0] ?? '');
    if (eventIndex === undefined) continue;
    for (const id of event.ids) {
      const messages = collected.rawByEntry.get(id);
      if (messages === undefined) continue;
      for (const message of messages) expected.push({ eventIndex, message });
    }
  }
  return expected;
}

function operationsByEvent(
  events: readonly HistoryEvent[],
  ops: readonly Operation[],
  indexById: ReadonlyMap<string, number>,
): Map<number, Operation[]> {
  const byEvent = new Map<number, Operation[]>();
  for (const op of ops) {
    const index = indexById.get(op.anchor);
    if (index === undefined) continue;
    const list = byEvent.get(index) ?? [];
    list.push(op);
    byEvent.set(index, list);
  }
  return byEvent;
}

function latestAnchor(
  events: readonly HistoryEvent[],
  ops: readonly Operation[],
  indexById: ReadonlyMap<string, number>,
): number | undefined {
  let latest: number | undefined;
  for (const op of ops) {
    const index = indexById.get(op.anchor);
    if (index !== undefined && (latest === undefined || index > latest)) latest = index;
  }
  return latest;
}

function eventIndices(events: readonly HistoryEvent[]): Map<string, number> {
  const index = new Map<string, number>();
  for (const [position, event] of events.entries()) {
    for (const id of event.ids) {
      if (!index.has(id)) index.set(id, position);
    }
  }
  return index;
}

function summaryMessage(node: SummaryNode, timestamp: number | undefined): AgentMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: renderSummary(node) }],
    api: 'memory',
    provider: 'memory',
    model: 'summary',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: timestamp ?? Date.now(),
  };
}

function sameMessage(left: AgentMessage, right: AgentMessage): boolean {
  return sameTurn(left, right) && serializeMessage(left) === serializeMessage(right);
}

function sameTurn(left: AgentMessage, right: AgentMessage): boolean {
  if (left.role !== right.role) return false;
  if (left.role === 'custom' || left.role === 'hookMessage') {
    if (!('customType' in right) || left.customType !== right.customType) return false;
  }
  if (left.role === 'toolResult' && (!('toolCallId' in right) || left.toolCallId !== right.toolCallId)) {
    return false;
  }
  const leftTime = messageTimestamp(left);
  const rightTime = messageTimestamp(right);
  if (leftTime !== 0 && rightTime !== 0 && leftTime !== rightTime) return false;
  return true;
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (predicate(items[index]!)) return index;
  }
  return -1;
}

