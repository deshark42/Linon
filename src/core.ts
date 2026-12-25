import { mergeThreshold, prompts } from './prompts.ts';

export type RecordInput = {
  id: string;
  kind: 'assistant' | 'toolResult' | 'other';
  calls?: string[];
  callId?: string;
  tokens?: number;
  read: () => string;
};

export type HistoryEvent = {
  ids: string[];
  tokens?: number;
  read: () => string;
};

export type SummaryNode = {
  id: string;
  start: number;
  end: number;
  level: number;
  summary: string;
  children?: [string, string];
};

export type Operation = {
  anchor: string;
  callId: string;
  node: SummaryNode;
};

export type Reminder = {
  after: number;
  text: string;
};

export type State = {
  nodes: Map<string, SummaryNode>;
  visible: SummaryNode[];
  reminders: Reminder[];
  tokens: number;
  nextEvent: number;
  nextLeaf: number;
  threshold: number;
  compressionPending: boolean;
  pendingAfter: number;
};

export type CompressResult = { node: SummaryNode } | { error: string };

const LENGTH_BASE = 96_000;
const LENGTH_STEP = 16_000;
const SEARCH_PAGE_SIZE = 10;
const SEARCH_RESULT_LIMIT = 200;
const SUMMARY_SEPARATOR = '\n\n';
const ELLIPSIS = '…';

export function groupEvents(records: readonly RecordInput[]): HistoryEvent[] {
  type Builder = { ids: string[]; records: RecordInput[]; tokens?: number };
  const events: Builder[] = [];
  const callOwners = new Map<string, Builder>();

  for (const record of records) {
    if (record.callId !== undefined) {
      const owner = callOwners.get(record.callId);
      if (owner !== undefined) {
        owner.ids.push(record.id);
        owner.records.push(record);
        continue;
      }
    }

    const builder: Builder = { ids: [record.id], records: [record] };
    if (record.kind === 'assistant' && record.tokens !== undefined) {
      builder.tokens = record.tokens;
    }
    events.push(builder);

    if (record.kind === 'assistant' && record.calls !== undefined) {
      for (const callId of record.calls) {
        callOwners.set(callId, builder);
      }
    }
  }

  return events.map((builder) => ({
    ids: builder.ids,
    ...(builder.tokens !== undefined ? { tokens: builder.tokens } : {}),
    read: () => builder.records.map((record) => record.read()).join(SUMMARY_SEPARATOR),
  }));
}

export function restore(events: readonly HistoryEvent[], operations: readonly Operation[]): State {
  const state = createState();
  const opsByIndex = new Map<number, Operation[]>();
  const anchorIndex = new Map<string, number>();

  events.forEach((event, index) => {
    for (const id of event.ids) {
      if (!anchorIndex.has(id)) anchorIndex.set(id, index);
    }
  });

  for (const op of operations) {
    const index = anchorIndex.get(op.anchor);
    if (index === undefined) continue;
    const list = opsByIndex.get(index);
    if (list === undefined) opsByIndex.set(index, [op]);
    else list.push(op);
  }

  events.forEach((event, index) => {
    let suppress = false;
    if (state.compressionPending && event.tokens !== undefined && index >= state.pendingAfter) {
      suppress = true;
      state.compressionPending = false;
    }
    if (event.tokens !== undefined) observeUsage(state, event.tokens, index, suppress);
    const list = opsByIndex.get(index);
    if (list !== undefined) {
      for (const op of list) applyOp(state, op, index);
    }
  });

  return state;
}

export function compressBatch(
  state: State,
  events: readonly HistoryEvent[],
  anchor: string,
  calls: readonly { callId: string; source: unknown; summary: unknown }[],
  save: (op: Operation) => void,
): Map<string, CompressResult> {
  const anchorIndex = findAnchorIndex(events, anchor);
  const results = new Map<string, CompressResult>();

  if (anchorIndex < 0) {
    const error = prompts.error(`${prompts.errors.anchorMissing} ${anchor}`);
    for (const call of calls) results.set(call.callId, { error });
    return results;
  }

  let working = state;
  let copied = false;
  const ensureWorking = (): State => {
    if (!copied) {
      working = cloneState(state);
      copied = true;
    }
    return working;
  };
  type Deferred = { callId: string; start: number; end: number; summary: string };
  const deferred: Deferred[] = [];
  const settled = new Set<Deferred>();

  const createLeaf = (request: Deferred): void => {
    const node: SummaryNode = {
      id: `N${working.nextLeaf}`,
      start: request.start,
      end: request.end,
      level: 1,
      summary: request.summary,
    };
    const op: Operation = { anchor, callId: request.callId, node };
    const failure = persist(save, op);
    if (failure !== undefined) {
      results.set(request.callId, {
        error: prompts.error(`${prompts.errors.persist} ${node.id}: ${failure}`),
      });
      return;
    }
    applyOp(ensureWorking(), op, anchorIndex);
    results.set(request.callId, { node });
  };

  const settleOverlap = (request: Deferred): void => {
    settled.add(request);
    results.set(request.callId, {
      error: prompts.error(`${prompts.errors.overlap} E${request.start}-E${request.end}`),
    });
  };

  const drain = (): void => {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const request of deferred) {
        if (settled.has(request)) continue;
        if (request.start < working.nextEvent) {
          settleOverlap(request);
        } else if (request.start === working.nextEvent) {
          settled.add(request);
          createLeaf(request);
          progressed = true;
          break;
        }
      }
    }
  };

  for (const call of calls) {
    if (typeof call.summary !== 'string') {
      results.set(call.callId, { error: prompts.error(prompts.errors.summaryType) });
      continue;
    }

    if (typeof call.source === 'string') {
      const range = parseEventRange(call.source);
      if (range === undefined) {
        results.set(call.callId, {
          error: prompts.error(`${prompts.errors.invalidRange} ${String(call.source)}`),
        });
        continue;
      }
      if (range.end >= anchorIndex) {
        results.set(call.callId, {
          error: prompts.error(`${prompts.errors.notBeforeAnchor} E${range.start}-E${range.end}`),
        });
        continue;
      }
      if (range.start < working.nextEvent) {
        settleOverlap({ ...range, callId: call.callId, summary: call.summary });
        continue;
      }
      const request: Deferred = {
        callId: call.callId,
        start: range.start,
        end: range.end,
        summary: call.summary,
      };
      if (request.start > working.nextEvent) {
        deferred.push(request);
        continue;
      }
      createLeaf(request);
      drain();
      continue;
    }

    if (!Array.isArray(call.source)) {
      results.set(call.callId, {
        error: prompts.error(prompts.errors.sourceType),
      });
      continue;
    }

    attemptMerge(
      working,
      anchor,
      call.callId,
      call.source,
      call.summary,
      anchorIndex,
      save,
      results,
      ensureWorking,
    );
  }

  for (const request of deferred) {
    if (settled.has(request)) continue;
    settled.add(request);
    results.set(request.callId, {
      error: prompts.error(
        `${prompts.errors.gap} E${working.nextEvent}; E${request.start}-E${request.end}`,
      ),
    });
  }

  const ordered = new Map<string, CompressResult>();
  for (const call of calls) {
    const result = results.get(call.callId);
    if (result !== undefined) ordered.set(call.callId, result);
  }
  return ordered;
}

function attemptMerge(
  state: State,
  anchor: string,
  callId: string,
  source: unknown[],
  summary: string,
  anchorIndex: number,
  save: (op: Operation) => void,
  results: Map<string, CompressResult>,
  ensureWorking: () => State,
): void {
  if (source.length !== 2 || typeof source[0] !== 'string' || typeof source[1] !== 'string') {
    results.set(callId, {
      error: prompts.error(prompts.errors.mergeShape),
    });
    return;
  }
  const leftIndex = state.visible.findIndex((node) => node.id === source[0]);
  const rightIndex = state.visible.findIndex((node) => node.id === source[1]);
  if (leftIndex < 0 || rightIndex < 0) {
    results.set(callId, {
      error: prompts.error(prompts.errors.notVisible),
    });
    return;
  }
  if (rightIndex !== leftIndex + 1) {
    results.set(callId, {
      error: prompts.error(prompts.errors.notAdjacent),
    });
    return;
  }
  const left = state.visible[leftIndex];
  const right = state.visible[rightIndex];
  if (left.level !== right.level) {
    results.set(callId, {
      error: prompts.error(prompts.errors.levelMismatch),
    });
    return;
  }
  // The requested pair is visible, adjacent, and same-level, so only the count gate can leave no candidate.
  const candidate = mergeCandidate(state.visible);
  if (candidate === undefined) {
    results.set(callId, {
      error: prompts.error(prompts.errors.mergeCount),
    });
    return;
  }
  if (candidate[0].id !== left.id || candidate[1].id !== right.id) {
    results.set(callId, {
      error: prompts.error(
        `${prompts.errors.mergeEarliest} ${candidate[0].id} and ${candidate[1].id}.`,
      ),
    });
    return;
  }
  const leftBounds = leafBounds(left.id);
  const rightBounds = leafBounds(right.id);
  if (leftBounds === undefined || rightBounds === undefined) {
    results.set(callId, {
      error: prompts.error(prompts.errors.metadata),
    });
    return;
  }
  const node: SummaryNode = {
    id: `N${leftBounds[0]}-${rightBounds[1]}`,
    start: left.start,
    end: right.end,
    level: left.level + 1,
    summary,
    children: [left.id, right.id],
  };
  const op: Operation = { anchor, callId, node };
  const failure = persist(save, op);
  if (failure !== undefined) {
    results.set(callId, {
      error: prompts.error(`${prompts.errors.persist} ${node.id}: ${failure}`),
    });
    return;
  }
  applyOp(ensureWorking(), op, anchorIndex);
  results.set(callId, { node });
}

function persist(save: (op: Operation) => void, op: Operation): string | undefined {
  try {
    save(op);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function decompress(
  state: State,
  events: readonly HistoryEvent[],
  target: string,
  onEvent?: (event: HistoryEvent) => void,
): string {
  const value = typeof target === 'string' ? target.trim() : '';
  if (value.length === 0) throw new Error(prompts.error(prompts.errors.emptyTarget));

  const node = state.nodes.get(value);
  if (node !== undefined) {
    if (node.children === undefined) return readEvents(events, node.start, node.end, onEvent);
    const left = state.nodes.get(node.children[0]);
    const right = state.nodes.get(node.children[1]);
    if (left === undefined || right === undefined) {
      throw new Error(prompts.error(`${prompts.errors.missingChildren} ${node.id}`));
    }
    return `${renderSummary(left)}${SUMMARY_SEPARATOR}${renderSummary(right)}`;
  }

  const range = parseEventRange(value);
  if (range !== undefined) return readEvents(events, range.start, range.end, onEvent);

  if (/^N\d+(-\d+)?$/.test(value)) {
    throw new Error(prompts.error(`${prompts.errors.unknownNode} ${value}`));
  }
  throw new Error(prompts.error(`${prompts.errors.invalidTarget} ${value}`));
}

export function searchContext(
  state: State,
  events: readonly HistoryEvent[],
  keyword: string,
  page = 1,
): string {
  if (typeof keyword !== 'string' || keyword.length === 0) {
    throw new Error(prompts.error(prompts.errors.emptyKeyword));
  }
  if (!Number.isInteger(page) || page < 1) {
    throw new Error(prompts.error(prompts.errors.page));
  }

  const offset = (page - 1) * SEARCH_PAGE_SIZE;
  const selected: string[] = [];
  let matches = 0;
  let done = false;

  const consider = (label: string, text: string): void => {
    if (done || !text.includes(keyword)) return;
    if (matches >= offset && selected.length < SEARCH_PAGE_SIZE) {
      const prefix = `${label}: `;
      selected.push(prefix + truncateAround(text, keyword, SEARCH_RESULT_LIMIT - prefix.length));
    }
    matches += 1;
    if (selected.length >= SEARCH_PAGE_SIZE) done = true;
  };

  const nodesByEnd = new Map<number, SummaryNode[]>();
  for (const node of state.nodes.values()) {
    const bucket = nodesByEnd.get(node.end);
    if (bucket === undefined) nodesByEnd.set(node.end, [node]);
    else bucket.push(node);
  }
  for (const bucket of nodesByEnd.values()) {
    bucket.sort(
      (left, right) =>
        right.start - left.start ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  }

  for (let index = events.length - 1; index >= 0 && !done; index -= 1) {
    consider(`E${index}`, events[index].read());
    const bucket = nodesByEnd.get(index);
    if (bucket !== undefined) {
      for (const node of bucket) consider(node.id, node.summary);
    }
  }

  if (selected.length === 0) return prompts.noResults;
  return selected.join('\n');
}

export function status(state: State): string {
  return renderStatus(state, mergeCandidate(state.visible) !== undefined);
}

function renderStatus(state: State, mergeEligible: boolean): string {
  return [
    '<context-reminder>',
    `${prompts.contextLabel} ${formatCount(state.tokens)} ${prompts.tokenUnit}`,
    `${prompts.visibleSummariesLabel} ${state.visible.length}`,
    `${prompts.nextEventLabel} E${state.nextEvent}`,
    mergeEligible ? prompts.mergeHint : prompts.hint,
    '</context-reminder>',
  ].join('\n');
}

export function renderSummary(node: SummaryNode): string {
  return `[${node.id} | ${formatRange(node.start, node.end)}]${SUMMARY_SEPARATOR}${node.summary}`;
}

function createState(): State {
  return {
    nodes: new Map<string, SummaryNode>(),
    visible: [],
    reminders: [],
    tokens: 0,
    nextEvent: 0,
    nextLeaf: 0,
    threshold: LENGTH_BASE,
    compressionPending: false,
    pendingAfter: 0,
  };
}

function cloneState(state: State): State {
  return {
    nodes: new Map(state.nodes),
    visible: [...state.visible],
    reminders: state.reminders,
    tokens: state.tokens,
    nextEvent: state.nextEvent,
    nextLeaf: state.nextLeaf,
    threshold: state.threshold,
    compressionPending: state.compressionPending,
    pendingAfter: state.pendingAfter,
  };
}

function applyOp(state: State, op: Operation, after: number): void {
  const node = op.node;
  if (state.nodes.has(node.id)) return;

  if (node.children !== undefined) {
    const [leftId, rightId] = node.children;
    const leftIndex = state.visible.findIndex((item) => item.id === leftId);
    if (leftIndex < 0 || state.visible[leftIndex + 1]?.id !== rightId) return;
    state.nodes.set(node.id, node);
    state.visible.splice(leftIndex, 2, node);
  } else {
    state.nodes.set(node.id, node);
    insertVisible(state, node);
    state.nextEvent = node.end + 1;
    const leaf = leafNumber(node.id);
    if (leaf !== undefined) state.nextLeaf = leaf + 1;
  }

  state.reminders = [];
  state.compressionPending = true;
  state.pendingAfter = after + 1;

  if (node.children === undefined && mergeCandidate(state.visible) !== undefined) {
    state.reminders.push({ after, text: renderStatus(state, true) });
  }
}

function insertVisible(state: State, node: SummaryNode): void {
  let index = 0;
  while (index < state.visible.length && state.visible[index].start <= node.start) index += 1;
  state.visible.splice(index, 0, node);
}

function mergeCandidate(
  visible: readonly SummaryNode[],
): [SummaryNode, SummaryNode] | undefined {
  if (visible.length < mergeThreshold) return undefined;
  for (let index = 0; index + 1 < visible.length; index += 1) {
    if (visible[index].level === visible[index + 1].level) {
      return [visible[index], visible[index + 1]];
    }
  }
  return undefined;
}

function observeUsage(state: State, tokens: number, after: number, suppress: boolean): void {
  state.tokens = tokens;
  if (suppress) {
    state.threshold = thresholdAfter(tokens);
    return;
  }
  if (tokens >= state.threshold) {
    state.reminders.push({ after, text: status(state) });
    state.threshold = thresholdAfter(tokens);
  }
}

function thresholdAfter(tokens: number): number {
  if (tokens < LENGTH_BASE) return LENGTH_BASE;
  return LENGTH_BASE + (Math.floor((tokens - LENGTH_BASE) / LENGTH_STEP) + 1) * LENGTH_STEP;
}

function findAnchorIndex(events: readonly HistoryEvent[], anchor: string): number {
  const primary = events.findIndex((event) => event.ids[0] === anchor);
  if (primary >= 0) return primary;
  return events.findIndex((event) => event.ids.includes(anchor));
}

function parseEventRange(source: string): { start: number; end: number } | undefined {
  const match = /^E(\d+)(?:-(\d+))?$/.exec(source.trim());
  if (match === null) return undefined;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return undefined;
  return { start, end };
}

function leafNumber(id: string): number | undefined {
  const match = /^N(\d+)$/.exec(id);
  if (match === null) return undefined;
  return Number(match[1]);
}

function leafBounds(id: string): [number, number] | undefined {
  const match = /^N(\d+)(?:-(\d+))?$/.exec(id);
  if (match === null) return undefined;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return undefined;
  return [start, end];
}

function readEvents(
  events: readonly HistoryEvent[],
  start: number,
  end: number,
  onEvent?: (event: HistoryEvent) => void,
): string {
  if (start < 0 || end < start || end >= events.length) {
    throw new Error(prompts.error(`${prompts.errors.outsideBranch} E${start}-E${end}`));
  }
  const parts: string[] = [];
  for (let index = start; index <= end; index += 1) {
    const event = events[index];
    parts.push(event.read());
    onEvent?.(event);
  }
  return parts.join(SUMMARY_SEPARATOR);
}

function formatRange(start: number, end: number): string {
  return start === end ? `E${start}` : `E${start}-${end}`;
}

function formatCount(value: number): string {
  return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function truncateAround(text: string, keyword: string, budget: number): string {
  if (budget <= 0) return '';
  if (text.length <= budget) return text;
  const total = countCodePoints(text);
  if (total <= budget) return text;
  if (budget <= 2) return takeCodePoints(text, budget);

  const unitIndex = text.indexOf(keyword);
  if (unitIndex < 0) return takeCodePoints(text, budget);
  const anchorOffset =
    unitIndex > 0 &&
    isLowSurrogate(text.charCodeAt(unitIndex)) &&
    isHighSurrogate(text.charCodeAt(unitIndex - 1))
      ? unitIndex - 1
      : unitIndex;
  const index = countCodePoints(text, anchorOffset);
  const keywordLength = countCodePoints(keyword);

  let lead = index > 0;
  let size = budget - (lead ? 1 : 0) - 1;
  if (size < keywordLength || size < 1) {
    const available = Math.max(1, budget - (index > 0 ? 1 : 0) - 1);
    const end = Math.min(total, index + available);
    return `${index > 0 ? ELLIPSIS : ''}${sliceCodePoints(text, index, end, anchorOffset, index)}${ELLIPSIS}`;
  }

  let start = index - Math.floor((size - keywordLength) / 2);
  if (start < 0) start = 0;
  if (start + size > total) start = total - size;
  let end = start + size;
  lead = start > 0;
  let trail = end < total;

  const expanded = budget - (lead ? 1 : 0) - (trail ? 1 : 0);
  if (expanded > size) {
    size = expanded;
    start = index - Math.floor((size - keywordLength) / 2);
    if (start < 0) start = 0;
    if (start + size > total) start = total - size;
    end = start + size;
    lead = start > 0;
    trail = end < total;
  }

  return `${lead ? ELLIPSIS : ''}${sliceCodePoints(text, start, end, anchorOffset, index)}${trail ? ELLIPSIS : ''}`;
}

function countCodePoints(text: string, end = text.length): number {
  let count = 0;
  for (let offset = 0; offset < end; offset += 1) {
    count += 1;
    if (
      isHighSurrogate(text.charCodeAt(offset)) &&
      offset + 1 < end &&
      isLowSurrogate(text.charCodeAt(offset + 1))
    ) {
      offset += 1;
    }
  }
  return count;
}

function takeCodePoints(text: string, count: number): string {
  let offset = 0;
  let taken = 0;
  while (taken < count && offset < text.length) {
    offset += codePointSize(text, offset);
    taken += 1;
  }
  return Array.from(text.slice(0, offset)).join('');
}

function sliceCodePoints(
  text: string,
  start: number,
  end: number,
  anchorOffset: number,
  anchorIndex: number,
): string {
  let startOffset = start === 0 ? 0 : anchorOffset;
  let back = start === 0 ? 0 : anchorIndex - start;
  while (back > 0 && startOffset > 0) {
    startOffset -= 1;
    if (
      isLowSurrogate(text.charCodeAt(startOffset)) &&
      startOffset > 0 &&
      isHighSurrogate(text.charCodeAt(startOffset - 1))
    ) {
      startOffset -= 1;
    }
    back -= 1;
  }

  let endOffset = startOffset;
  let forward = end - start;
  while (forward > 0 && endOffset < text.length) {
    endOffset += codePointSize(text, endOffset);
    forward -= 1;
  }
  return Array.from(text.slice(startOffset, endOffset)).join('');
}

function codePointSize(text: string, offset: number): number {
  return isHighSurrogate(text.charCodeAt(offset)) &&
    offset + 1 < text.length &&
    isLowSurrogate(text.charCodeAt(offset + 1))
    ? 2
    : 1;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
