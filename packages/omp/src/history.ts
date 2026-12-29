import type { AgentMessage } from '@oh-my-pi/pi-agent-core';
import { getAnthropicCompactionPayload } from '@oh-my-pi/pi-agent-core/compaction';
import {
  createBranchSummaryMessage,
  createCompactionSummaryMessage,
  createCustomMessage,
} from '@oh-my-pi/pi-agent-core/compaction/messages';
import type { AssistantMessage, ToolCall } from '@oh-my-pi/pi-ai';
import { isEmptyErrorTurn } from '@oh-my-pi/pi-coding-agent/session/messages';
import { getOpenAiRemoteCompactionPayload } from '@oh-my-pi/pi-coding-agent/session/session-context';
import type { SessionEntry } from '@oh-my-pi/pi-coding-agent/session/session-entries';
import {
  eventCoverage,
  groupEvents,
  renderSummary,
  type HistoryEvent,
  type RecordInput,
  type Reminder,
  type State,
  type SummaryNode,
} from '@linon/core';
import { toolResultSearch } from './search-sources.ts';
import { isRecord, messageTimestamp, prefixRead, serializeMessage } from './serialize.ts';

const DATE_CWD_REMINDER_CUSTOM_TYPE = 'date-cwd-reminder';
const TRANSIENT_CUSTOM_TYPES = new Set(['prewalk-plan', 'vibe-mode-context', 'plan-mode-context']);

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

export interface HistorySnapshot {
  events: HistoryEvent[];
  rawByEntry: Map<string, AgentMessage[]>;
  controlIds: Set<string>;
  skipped: AgentMessage[];
}

interface Expected {
  eventIndex: number;
  message: AgentMessage;
  /** A stored date/cwd control: matched by body, never by turn key. */
  control?: true;
}

interface TurnInfo {
  byKey: Map<string, HistoryEvent>;
  byDigest: Map<string, HistoryEvent>;
}

export function history(entries: readonly SessionEntry[]): HistoryEvent[] {
  return collectHistory(entries).events;
}

/**
 * The projection of a branch before any view is applied: its events plus the
 * raw message behind every event id, date/cwd controls included. A rebuild can
 * hand this snapshot to both the retention meter and `project` instead of
 * replaying the branch again.
 */
export function collectHistory(entries: readonly SessionEntry[]): HistorySnapshot {
  return collect(entries);
}

/**
 * Message `project` appends after a completed step. The retention meter prices
 * the same message, so the marker text has one definition.
 */
export function stepMarkerMessage(step: number, timestamp: number): AgentMessage {
  return {
    role: 'developer',
    content: `<step-end id="s${step}" />`,
    attribution: 'agent',
    synthetic: true,
    timestamp,
  };
}

/**
 * Rewrite the provider-bound message list to the displayed history.
 *
 * `state.visible` holds the summary nodes to display (with any frozen text from
 * `prepareView`) and `state.reminders` the independent reminders to append.
 * Original messages are only ever dropped whole or passed through unchanged;
 * summaries, step-end markers and reminders are appended as new messages.
 * `snapshot`, when given, must be the one `events` came from.
 */
export function project(
  messages: readonly AgentMessage[],
  events: readonly HistoryEvent[],
  state: State,
  entries: readonly SessionEntry[],
  snapshot?: HistorySnapshot,
): AgentMessage[] {
  const collected = snapshot ?? collectHistory(entries);
  const expected = expectedMessages(collected, events);
  const skipped = collected.skipped;
  const nodes =
    state.visible.length === 0
      ? []
      : [...state.visible].sort(
          (left, right) =>
            left.start - right.start ||
            left.end - right.end ||
            (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
        );
  // Staged reminders belong to the message gap, not to a Step marker: they
  // stay after newer user input and before the assistant that answers it.
  const anchored: Reminder[] = [];
  const gaps: Reminder[] = [];
  for (const reminder of state.reminders) {
    if (reminder.atGapEnd === true) gaps.push(reminder);
    else anchored.push(reminder);
  }
  const reminders = anchored.sort((left, right) => left.after - right.after);
  const gapReminders = gaps.sort((left, right) => left.after - right.after);
  // A summary is emitted only after the last live message of its final Step.
  // Any protected user inside it has already been passed, so it cannot be
  // moved behind the summary.
  const coveredBy: (SummaryNode | undefined)[] =
    nodes.length === 0 ? [] : eventCoverage(events, { ...state, visible: nodes });
  const stepStartedAt = new Map<number, number>();
  const remaining = new Map<number, number>();
  const toolCallAt = new Map<string, number>();
  for (const [position, item] of expected.entries()) {
    const event = events[item.eventIndex];
    remaining.set(item.eventIndex, (remaining.get(item.eventIndex) ?? 0) + 1);
    if (item.message.role === 'toolResult' && !toolCallAt.has(item.message.toolCallId)) {
      toolCallAt.set(item.message.toolCallId, position);
    }
    if (event?.kind !== 'step' || stepStartedAt.has(event.step)) continue;
    stepStartedAt.set(event.step, messageTimestamp(item.message));
  }
  const matched = new Uint8Array(expected.length);

  const now = Date.now();
  const output: AgentMessage[] = [];
  const emitted = new Set<string>();
  const marked = new Set<number>();
  const pending: AgentMessage[] = [];
  let nodeAt = 0;
  let reminderAt = 0;
  let gapAt = 0;
  let expectedAt = 0;
  const gapStarted = new Set<number>();

  const emitReminder = (reminder: Reminder): void => {
    output.push({
      role: 'developer',
      content: reminder.text,
      synthetic: true,
      timestamp: now,
    });
  };
  const flushReminders = (through: number): void => {
    while (reminderAt < reminders.length && (reminders[reminderAt]?.after ?? Infinity) <= through) {
      const reminder = reminders[reminderAt++];
      if (reminder === undefined) break;
      emitReminder(reminder);
    }
  };
  // `after` is the last Step before the gap. Emit at the first assistant of
  // the next Step, after any user and held messages, so later projections
  // keep the same position rather than moving after that Step's marker.
  const flushGaps = (step: number): void => {
    while (gapAt < gapReminders.length && (gapReminders[gapAt]!.after + 1) <= step) {
      const reminder = gapReminders[gapAt++];
      if (reminder === undefined) break;
      emitReminder(reminder);
    }
  };
  const emitNode = (node: SummaryNode): void => {
    if (emitted.has(node.id)) return;
    emitted.add(node.id);
    output.push(summaryMessage(node, stepStartedAt.get(node.start) ?? now));
    flushReminders(node.end);
  };
  const emitBefore = (step: number): void => {
    while (nodeAt < nodes.length) {
      const node = nodes[nodeAt];
      if (node === undefined || node.end >= step) break;
      nodeAt += 1;
      emitNode(node);
    }
  };
  const flushStep = (step: number): void => {
    output.push(stepMarkerMessage(step, now));
    flushReminders(step);
  };
  // An unmatched provider message has no Step to compare against. Hold it
  // until the next matched message: when that message is past a pending
  // summary's last Step, the summary must precede the held message; otherwise
  // the message is still inside the covered range and precedes the summary.
  const flushPending = (step: number): void => {
    if (pending.length === 0) return;
    const next = nodes[nodeAt];
    if (next !== undefined && next.end < step) emitBefore(step);
    output.push(...pending);
    pending.length = 0;
  };

  const findExpected = (message: AgentMessage): number => {
    if (message.role === 'toolResult') {
      const owner = toolCallAt.get(message.toolCallId);
      if (owner !== undefined && matched[owner] !== 1) {
        const candidate = expected[owner];
        if (candidate !== undefined && sameTurn(candidate.message, message)) return owner;
      }
    }
    while (expectedAt < expected.length && matched[expectedAt] === 1) expectedAt += 1;
    for (let index = expectedAt; index < expected.length; index++) {
      if (matched[index] === 1) continue;
      const candidate = expected[index];
      if (candidate === undefined || candidate.control === true) continue;
      if (sameTurn(candidate.message, message)) return index;
    }
    if (message.role === 'developer') {
      const text = serializeMessage(message);
      for (const [index, candidate] of expected.entries()) {
        if (candidate.control !== true || matched[index] === 1) continue;
        if (serializeMessage(candidate.message) === text) return index;
      }
    }
    if (message.role !== 'user') return -1;
    const text = serializeMessage(message);
    for (let index = expectedAt; index < expected.length; index++) {
      if (matched[index] === 1) continue;
      const candidate = expected[index];
      if (candidate === undefined || candidate.control === true) continue;
      if (candidate.message.role !== 'user') continue;
      if (isUserMessage(candidate.message) !== isUserMessage(message)) continue;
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

  // A notice for a display with no completed Step leads every original message.
  flushReminders(-1);

  for (const message of messages) {
    const match = findExpected(message);
    if (match < 0) {
      if (skipped.some((entryMessage) => sameMessage(entryMessage, message))) continue;
      if (nodes.length === 0) output.push(message);
      else pending.push(message);
      continue;
    }
    const item = expected[match];
    if (item === undefined) {
      output.push(message);
      continue;
    }
    matched[match] = 1;
    const event = events[item.eventIndex];
    if (event === undefined) {
      output.push(message);
      continue;
    }
    flushPending(event.step);
    const left = (remaining.get(item.eventIndex) ?? 1) - 1;
    remaining.set(item.eventIndex, left);
    const startsAssistant =
      event.kind === 'step' && message.role === 'assistant' && !gapStarted.has(event.step);
    if (startsAssistant) gapStarted.add(event.step);
    const node = coveredBy[item.eventIndex];
    if (node !== undefined) {
      emitBefore(node.start);
      if (startsAssistant) flushGaps(event.step);
      if (event.kind === 'step' && event.step === node.end && left === 0) emitNode(node);
      continue;
    }
    emitBefore(event.step);
    if (startsAssistant) flushGaps(event.step);
    output.push(message);
    if (event.kind !== 'step' || left > 0 || event.complete === false) continue;
    if (marked.has(item.eventIndex)) continue;
    marked.add(item.eventIndex);
    flushStep(event.step);
  }

  flushPending(Infinity);
  while (nodeAt < nodes.length) {
    const node = nodes[nodeAt];
    nodeAt += 1;
    if (node !== undefined) emitNode(node);
  }
  // A gap whose Step never appears (or was fully replaced by a summary) still
  // ends after the last held message.
  flushGaps(Infinity);
  flushReminders(Infinity);
  return output;
}

function collect(entries: readonly SessionEntry[]): HistorySnapshot {
  const resetIndex = findLastIndex(entries, (entry) => entry.type === 'reset_boundary');
  const start = resetIndex + 1;
  const compactionIndex = findLastIndex(entries, (entry) => entry.type === 'compaction');
  const compactionEntry = compactionIndex >= start ? entries[compactionIndex] : undefined;
  const compaction = compactionEntry?.type === 'compaction' ? compactionEntry : undefined;
  const rawByEntry = new Map<string, AgentMessage[]>();
  const records: RecordInput[] = [];
  const calls = new Map<string, ToolCall>();

  const addRecord = (entry: SessionEntry, message: AgentMessage): void => {
    rawByEntry.set(entry.id, [message]);
    const tokens = message.role === 'assistant' ? tokenCount(message) : undefined;
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall') calls.set(block.id, block);
      }
    }
    records.push({
      id: entry.id,
      kind:
        message.role === 'assistant'
          ? 'assistant'
          : message.role === 'toolResult'
            ? 'toolResult'
            : isUserMessage(message)
              ? 'user'
              : 'other',
      role: message.role,
      ...(message.role === 'assistant'
        ? { calls: message.content.flatMap((block) => (block.type === 'toolCall' ? [block.id] : [])) }
        : {}),
      ...(message.role === 'toolResult'
        ? {
            callId: message.toolCallId,
            search: () => toolResultSearch(message, calls.get(message.toolCallId)),
          }
        : {}),
      ...(tokens === undefined ? {} : { tokens }),
      read: (mode) => serializeMessage(message, mode),
    });
  };

  if (compaction !== undefined) {
    const message = compactionSummaryMessage(compaction);
    rawByEntry.set(compaction.id, [message]);
    records.push({
      id: compaction.id,
      kind: 'other',
      role: 'compactionSummary',
      read: () => serializeMessage(message),
    });
  }

  const retainedStart =
    compaction === undefined ? start : compactionRetainedStart(entries, compaction, compactionIndex);
  const tailStart = Math.max(retainedStart, start);
  const rewindSummaryIds = new Set<string>();
  for (let index = 1; index < entries.length; index++) {
    const entry = entries[index];
    const previous = entries[index - 1];
    if (
      entry?.type === 'custom_message' &&
      entry.customType === 'rewind-report' &&
      previous?.type === 'branch_summary'
    ) {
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
  for (const entry of selected) {
    if (rawByEntry.has(entry.id)) continue;
    const message = entrySource(entry);
    if (message !== undefined) skipped.push(message);
  }

  const placements = datePlacements(entries, start);
  const turnInfo = turnKeys(events, rawByEntry);
  const eventForPlacement = (placement: OwnedPlacement): HistoryEvent | undefined => {
    const direct = turnInfo.byKey.get(placement.turn);
    if (direct !== undefined) return direct;
    if (placement.turn !== placement.conversation || placement.firstTurn === undefined) {
      return undefined;
    }
    return turnInfo.byDigest.get(placement.firstTurn);
  };

  const prefixByEvent = new Map<HistoryEvent, string>();
  for (const placement of placements) {
    if (placement.placement !== 'prefix') continue;
    const event = eventForPlacement(placement);
    if (event !== undefined) prefixByEvent.set(event, placement.reminder);
  }
  for (const [event, reminder] of prefixByEvent) {
    const message = rawByEntry.get(event.ids[0] ?? '')?.[0];
    if (message === undefined) continue;
    const read = event.read;
    event.read = (mode) => prefixRead(message, reminder, read, mode);
    // The date reminder is part of what a user sees, so searching the turn
    // must find it too. Only a non-Step event carries one prefix.
    if (event.kind === 'step') continue;
    const prefixed = event.read;
    event.search = () => {
      const text = prefixed('search');
      return text === '' ? [] : [{ source: event.role ?? event.kind, text }];
    };
  }

  const controls: { id: string; reminder: string; anchor: HistoryEvent }[] = [];
  const controlState: {
    id: string;
    reminder: string;
    conversation: string;
    anchor?: HistoryEvent;
  }[] = [];
  const controlOwners = new Map<string, Set<string>>();
  for (const placement of placements) {
    if (placement.placement !== 'control') continue;
    const anchor = eventForPlacement(placement);
    if (placement.movedFrom !== undefined) {
      const oldAnchor =
        turnInfo.byKey.get(placement.movedFrom) ??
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
  const controlIds = new Set<string>();
  for (const event of events) {
    merged.push(event);
    const list = byAnchor.get(event);
    if (list === undefined) continue;
    for (const control of list) {
      merged.push({
        ids: [control.id],
        kind: 'other',
        role: 'developer',
        step: event.kind === 'step' ? event.step + 1 : event.step,
        read: () => control.reminder,
      });
      const message: AgentMessage = {
        role: 'developer',
        content: control.reminder,
        synthetic: true,
        timestamp: 0,
      };
      rawByEntry.set(control.id, [message]);
      controlIds.add(control.id);
    }
  }

  return { events: merged, rawByEntry, controlIds, skipped };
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

/**
 * A real user turn comes from its provenance, never from its text: a provider
 * adapter may turn a Harness marker into `role: "user"`, while a user who typed
 * a literal `<step-end ... />` still owns a leaf boundary.
 */
function isUserMessage(message: AgentMessage): boolean {
  return (
    message.role === 'user' &&
    message.synthetic !== true &&
    (message.attribution === undefined || message.attribution === 'user')
  );
}

function entryMessage(entry: SessionEntry): AgentMessage | undefined {
  const message = entrySource(entry);
  if (message === undefined) return undefined;
  if (message.role === 'assistant' && hiddenAssistant(message)) return undefined;
  if (message.role === 'custom') {
    if (message.excludeFromContext === true) return undefined;
    if (TRANSIENT_CUSTOM_TYPES.has(message.customType)) return undefined;
  }
  if (message.role === 'hookMessage' && TRANSIENT_CUSTOM_TYPES.has(message.customType)) {
    return undefined;
  }
  if (message.role === 'bashExecution' || message.role === 'pythonExecution') {
    if (message.excludeFromContext === true) return undefined;
  }
  if (entry.type === 'custom_message') {
    if (entry.excludeFromContext === true) return undefined;
    if (TRANSIENT_CUSTOM_TYPES.has(entry.customType)) return undefined;
  }
  return message;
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

function tokenCount(message: AssistantMessage): number | undefined {
  return message.usage.totalTokens ?? message.usage.contextTokens;
}

function datePlacements(entries: readonly SessionEntry[], start: number): OwnedPlacement[] {
  const placements: OwnedPlacement[] = [];
  for (let index = start; index < entries.length; index++) {
    const entry = entries[index]!;
    const placement = dateData(entry);
    if (placement === undefined) continue;
    placements.push({ entryId: entry.id, ...placement });
  }
  return placements;
}

function dateData(entry: SessionEntry): DatePlacement | undefined {
  if (entry.type !== 'custom' || entry.customType !== DATE_CWD_REMINDER_CUSTOM_TYPE) return undefined;
  const data = entry.data;
  if (!isRecord(data)) return undefined;
  const { conversation, turn, reminder, placement, firstTurn, movedFrom } = data;
  if (
    typeof conversation !== 'string' ||
    typeof turn !== 'string' ||
    typeof reminder !== 'string' ||
    (placement !== 'prefix' && placement !== 'control')
  ) {
    return undefined;
  }
  return {
    conversation,
    turn,
    reminder,
    placement,
    ...(typeof firstTurn === 'string' ? { firstTurn } : {}),
    ...(typeof movedFrom === 'string' ? { movedFrom } : {}),
  };
}

function turnKeys(
  events: readonly HistoryEvent[],
  rawByEntry: ReadonlyMap<string, AgentMessage[]>,
): TurnInfo {
  const counts = new Map<string, number>();
  const byKey = new Map<string, HistoryEvent>();
  const byDigest = new Map<string, HistoryEvent>();
  for (const event of events) {
    for (const id of event.ids) {
      const messages = rawByEntry.get(id) ?? [];
      for (const message of messages) {
        for (const key of messageKeys(message)) {
          const count = counts.get(key) ?? 0;
          counts.set(key, count + 1);
          byKey.set(count === 0 ? key : `${key}#${count}`, event);
        }
        if (message.role === 'user') {
          const digest = firstTurnDigest(message);
          if (digest !== undefined) byDigest.set(digest, event);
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
  collected: HistorySnapshot,
  events: readonly HistoryEvent[],
): Expected[] {
  const expected: Expected[] = [];
  for (const [eventIndex, event] of events.entries()) {
    for (const id of event.ids) {
      const messages = collected.rawByEntry.get(id);
      if (messages === undefined) continue;
      const control = collected.controlIds.has(id);
      for (const message of messages) {
        expected.push({ eventIndex, message, ...(control ? { control: true as const } : {}) });
      }
    }
  }
  return expected;
}

export function summaryMessage(node: SummaryNode, timestamp: number): AgentMessage {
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
    timestamp,
  };
}

function sameMessage(left: AgentMessage, right: AgentMessage): boolean {
  return sameTurn(left, right) && serializeMessage(left) === serializeMessage(right);
}

function sameTurn(left: AgentMessage, right: AgentMessage): boolean {
  if (left.role !== right.role) return false;
  if (left.role === 'user' && isUserMessage(left) !== isUserMessage(right)) return false;
  if (left.role === 'custom' || left.role === 'hookMessage') {
    if (!('customType' in right) || left.customType !== right.customType) return false;
  }
  if (left.role === 'toolResult') {
    if (!('toolCallId' in right) || left.toolCallId !== right.toolCallId) return false;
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
