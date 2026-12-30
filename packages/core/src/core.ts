import { defaultVisibleSummaries, planCover } from './plan.ts';
import { prompts, summaryTokenLimit } from './prompts.ts';

/**
 * An explicit read mode. `search` drops harness-internal tool traffic from the
 * text; callers that omit it keep the complete event.
 */
export type ReadMode = 'search';

export type RecordInput = {
  id: string;
  kind: 'assistant' | 'user' | 'toolResult' | 'other';
  calls?: string[];
  callId?: string;
  tokens?: number;
  role?: string;
  read: (mode?: ReadMode) => string;
  /** Labeled slices of this record for search, in original order. */
  search?: () => Iterable<{ source: string; text: string }>;
};

export type HistoryEvent = {
  ids: string[];
  kind: 'step' | 'user' | 'other';
  step: number;
  complete?: boolean;
  tokens?: number;
  role?: string;
  read: (mode?: ReadMode) => string;
  /** Labeled slices of this event for search, in original order. */
  search?: () => Iterable<{ source: string; text: string }>;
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
  revision?: true;
};

export type PendingSummary = {
  start: number;
  end: number;
  summary: string;
};

export type PendingOperation = {
  anchor: string;
  callId: string;
  pending: {
    start: number;
    end: number;
    summary: string | null;
  };
  revision?: true;
};

export type Change = Operation | PendingOperation;

export type Reminder = {
  /**
   * Position by completed Step: an anchored reminder flushes after Step
   * `after`; a gap-end reminder targets the gap before Step `after + 1`, with
   * -1 for the gap before s0.
   */
  after: number;
  /**
   * Place a staged reminder at the end of the current message gap instead of
   * directly after the Step marker, so it stays after later user input and
   * before the next assistant message.
   */
  atGapEnd?: boolean;
  text: string;
};

export type State = {
  nodes: Map<string, SummaryNode>;
  visible: SummaryNode[];
  reminders: Reminder[];
  tokens: number;
  nextStep: number;
  nextLeaf: number;
  /** Leaf summaries waiting for the formal coverage to reach their range. */
  pending?: Map<number, PendingSummary>;
  /** IDs displayed by a real request; defaults to the current visible IDs. */
  displayed?: ReadonlySet<string>;
  /** Soft budget for the summary display, when a view froze one. */
  visibleBudget?: number;
  /** User message IDs protected at the last rebuild. */
  protectedUsers?: readonly string[];
};

export type CompressResult =
  | { node: SummaryNode; tokens: number; exact: boolean; report?: string }
  | { pending: string; tokens: number; exact: boolean; report?: string }
  | { discarded: string; report?: string }
  | { error: string; report?: string };

export type CompressCall = {
  callId: string;
  source: unknown;
  summary: unknown;
  revision?: true;
};

/** Hard-cap probe for a summary body; the runtime supplies its model tokenizer. */
export type SummaryBudget = {
  checkTokenBudget(
    text: string,
    budget: number,
  ): { fits: boolean; tokens: number; exact: boolean };
};

const SEARCH_PAGE_SIZE = 10;
const SEARCH_RESULT_LIMIT = 200;
const SUMMARY_SEPARATOR = '\n\n';
const ELLIPSIS = '…';
const REMINDER_OPEN = '<context-reminder>';
const REMINDER_CLOSE = '</context-reminder>';

export function groupEvents(records: readonly RecordInput[]): HistoryEvent[] {
  type Builder = {
    kind: 'step' | 'user' | 'other';
    ids: string[];
    records: RecordInput[];
    calls?: Set<string>;
    resolved?: Set<string>;
    tokens?: number;
    role?: string;
  };
  const builders: Builder[] = [];
  const callOwners = new Map<string, Builder>();
  const resolvedCalls = new Map<Builder, Set<string>>();

  for (const record of records) {
    if (record.kind === 'toolResult' && record.callId !== undefined) {
      const owner = callOwners.get(record.callId);
      if (owner !== undefined) {
        owner.ids.push(record.id);
        owner.records.push(record);
        resolvedCalls.get(owner)?.add(record.callId);
        continue;
      }
      builders.push({
        kind: 'other',
        ids: [record.id],
        records: [record],
        ...(record.role !== undefined ? { role: record.role } : {}),
      });
      continue;
    }

    if (record.kind === 'assistant') {
      const builder: Builder = { kind: 'step', ids: [record.id], records: [record] };
      if (record.tokens !== undefined) builder.tokens = record.tokens;
      if (record.role !== undefined) builder.role = record.role;
      if (record.calls !== undefined && record.calls.length > 0) {
        const calls = new Set(record.calls);
        builder.calls = calls;
        resolvedCalls.set(builder, new Set());
        for (const callId of calls) callOwners.set(callId, builder);
      }
      builders.push(builder);
      continue;
    }

    builders.push({
      kind: record.kind === 'user' ? 'user' : 'other',
      ids: [record.id],
      records: [record],
      ...(record.role !== undefined ? { role: record.role } : {}),
    });
  }

  let step = 0;
  return builders.map((builder) => {
    const kind = builder.kind;
    const ordinal = kind === 'step' ? step++ : step;
    let complete: boolean | undefined;
    if (kind === 'step' && builder.calls !== undefined) {
      const resolved = resolvedCalls.get(builder);
      for (const callId of builder.calls) {
        if (resolved?.has(callId) === true) continue;
        complete = false;
        break;
      }
    }
    return {
      ids: builder.ids,
      kind,
      step: ordinal,
      ...(complete === false ? { complete } : {}),
      ...(builder.tokens !== undefined ? { tokens: builder.tokens } : {}),
      ...(builder.role !== undefined ? { role: builder.role } : {}),
      search: () => searchRecords(builder.records),
      read: (mode?: ReadMode) => {
        if (mode === undefined) {
          return builder.records.map((record) => record.read()).join(SUMMARY_SEPARATOR);
        }
        const parts: string[] = [];
        for (const record of builder.records) {
          const text = record.read(mode);
          if (text.length > 0) parts.push(text);
        }
        return parts.join(SUMMARY_SEPARATOR);
      },
    };
  });
}

export function restore(events: readonly HistoryEvent[], operations: readonly Change[]): State {
  const state = createState();
  const anchorIndex = new Map<string, number>();
  events.forEach((event, index) => {
    for (const id of event.ids) {
      if (!anchorIndex.has(id)) anchorIndex.set(id, index);
    }
  });

  const opsByIndex = new Map<number, Change[]>();
  for (const op of operations) {
    const index = anchorIndex.get(op.anchor);
    if (index === undefined) continue;
    const list = opsByIndex.get(index);
    if (list === undefined) opsByIndex.set(index, [op]);
    else list.push(op);
  }

  events.forEach((event, index) => {
    if (event.tokens !== undefined) state.tokens = event.tokens;
    const list = opsByIndex.get(index);
    if (list !== undefined) {
      for (const op of list) {
        if ('pending' in op) replayPendingOp(state, op);
        else replayOp(state, op);
      }
    }
  });

  return state;
}

export function compressBatch(
  state: State,
  events: readonly HistoryEvent[],
  anchor: string,
  calls: readonly CompressCall[],
  save: (op: Change) => void,
  budget: SummaryBudget,
): Map<string, CompressResult> {
  const anchorIndex = findAnchorIndex(events, anchor);
  const results = new Map<string, CompressResult>();

  if (anchorIndex < 0) {
    const error = prompts.errors.anchorMissing;
    const ordered = new Map<string, CompressResult>();
    for (const call of calls) ordered.set(call.callId, { error });
    const lastKey = [...ordered.keys()].at(-1);
    if (lastKey !== undefined) {
      const report = buildReport(state, [], {
        gap: firstPendingGap(state, events),
      });
      if (report.length > 0) ordered.set(lastKey, { error, report });
    }
    return ordered;
  }

  const anchorStep = events[anchorIndex].step;
  const stepEvents = new Map<number, HistoryEvent>();
  for (const event of events) {
    if (event.kind === 'step' && !stepEvents.has(event.step)) stepEvents.set(event.step, event);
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

  let persisted = false;
  let lastCallId: string | undefined;
  const markPersisted = (callId: string): void => {
    persisted = true;
    lastCallId = callId;
  };

  const revised: string[] = [];
  const automatic: { id: string; range: string }[] = [];
  const displaced: string[] = [];
  const autoFailures: { range: string; detail: string }[] = [];
  const failedPromotions = new Set<number>();

  const fail = (callId: string, detail: string): void => {
    results.set(callId, { error: detail });
  };

  const measure = (summary: string): { tokens: number; exact: boolean } =>
    summary.length === 0
      ? { tokens: 0, exact: true }
      : budget.checkTokenBudget(summary, 0);

  type Measured = { tokens: number; exact: boolean };
  type Deferred = {
    callId: string;
    start: number;
    end: number;
    summary: string;
    measured: Measured;
  };
  type DeferredMerge = {
    callId: string;
    source: [string, string];
    summary: string;
    measured: Measured;
  };
  type DeferredRevision = {
    callId: string;
    source: string;
    summary: string;
    measured: Measured;
  };
  const deferred: Deferred[] = [];
  const deferredMerges: (DeferredMerge | undefined)[] = [];
  const deferredRevisions: (DeferredRevision | undefined)[] = [];

  const createLeaf = (request: Deferred): boolean => {
    const node: SummaryNode = {
      id: `n${working.nextLeaf}`,
      start: request.start,
      end: request.end,
      level: 1,
      summary: request.summary,
    };
    const op: Operation = { anchor, callId: request.callId, node };
    const failure = persist(save, op);
    if (failure !== undefined) {
      failedPromotions.add(request.start);
      results.set(request.callId, { error: `${prompts.errors.persist} ${node.id}: ${failure}` });
      return false;
    }
    markPersisted(request.callId);
    const consumed = applyCreated(ensureWorking(), op);
    for (const entry of consumed) displaced.push(formatStepRange(entry.start, entry.end));
    results.set(request.callId, { node, ...request.measured });
    return true;
  };

  const promote = (entry: PendingSummary, callId: string): boolean => {
    const node: SummaryNode = {
      id: `n${working.nextLeaf}`,
      start: entry.start,
      end: entry.end,
      level: 1,
      summary: entry.summary,
    };
    const op: Operation = { anchor, callId, node };
    const failure = persist(save, op);
    if (failure !== undefined) {
      const range = formatStepRange(entry.start, entry.end);
      autoFailures.push({ range, detail: failure });
      failedPromotions.add(entry.start);
      return false;
    }
    markPersisted(callId);
    const consumed = applyCreated(ensureWorking(), op);
    for (const item of consumed) {
      if (
        item.start === entry.start &&
        item.end === entry.end &&
        item.summary === entry.summary
      ) {
        automatic.push({ id: node.id, range: formatStepRange(item.start, item.end) });
      } else {
        displaced.push(formatStepRange(item.start, item.end));
      }
    }
    return true;
  };

  const mergeRequest = (
    callId: string,
    source: readonly unknown[],
    summary: string,
    measured: Measured,
    deferrable: boolean,
  ): void => {
    const rawLeft = source[0];
    const rawRight = source[1];
    if (
      source.length !== 2 ||
      typeof rawLeft !== 'string' ||
      typeof rawRight !== 'string'
    ) {
      fail(callId, prompts.errors.mergeShape);
      return;
    }
    const leftId = rawLeft.trim();
    const rightId = rawRight.trim();
    const left = working.nodes.get(leftId);
    const right = working.nodes.get(rightId);
    if (left === undefined || right === undefined) {
      if (deferrable) {
        deferredMerges.push({ callId, source: [leftId, rightId], summary, measured });
        return;
      }
      const missing: string[] = [];
      if (left === undefined) missing.push(leftId);
      if (right === undefined) missing.push(rightId);
      fail(callId, prompts.errors.missingChildren(missing));
      return;
    }
    const leftBounds = leafBounds(leftId);
    const rightBounds = leafBounds(rightId);
    if (leftBounds === undefined || rightBounds === undefined) {
      fail(callId, prompts.errors.metadata);
      return;
    }
    if (left.end + 1 !== right.start) {
      fail(callId, prompts.errors.notAligned(leftId, rightId));
      return;
    }
    const leftSize = leftBounds[1] - leftBounds[0] + 1;
    const rightSize = rightBounds[1] - rightBounds[0] + 1;
    const aligned =
      left.level === right.level &&
      leftSize === rightSize &&
      leftSize > 0 &&
      (leftSize & (leftSize - 1)) === 0 &&
      leftBounds[0] % (leftSize * 2) === 0 &&
      rightBounds[0] === leftBounds[0] + leftSize &&
      rightBounds[1] === rightBounds[0] + rightSize - 1;
    if (!aligned) {
      fail(callId, prompts.errors.notAligned(leftId, rightId));
      return;
    }
    const parentId = `n${leftBounds[0]}-${rightBounds[1]}`;
    if (working.nodes.has(parentId)) {
      fail(callId, prompts.errors.duplicate(parentId));
      return;
    }
    // Only merges the next display can use may be created. L2 pairs are always
    // allowed so leaves are summarized early; higher parents must be pending on
    // the working state at this point, so a leaf committed earlier in the same
    // batch can make a dependent L3+ parent newly necessary.
    if (left.level >= 2) {
      const pendingParents = new Set(
        planCover(working, working.visibleBudget ?? defaultVisibleSummaries).pending.map(
          ([, , parent]) => parent,
        ),
      );
      if (!pendingParents.has(parentId)) {
        fail(callId, prompts.errors.notNeeded);
        return;
      }
    }
    const node: SummaryNode = {
      id: parentId,
      start: left.start,
      end: right.end,
      level: left.level + 1,
      summary,
      children: [leftId, rightId],
    };
    const op: Operation = { anchor, callId, node };
    const failure = persist(save, op);
    if (failure !== undefined) {
      results.set(callId, { error: `${prompts.errors.persist} ${node.id}: ${failure}` });
      return;
    }
    markPersisted(callId);
    applyCreated(ensureWorking(), op);
    results.set(callId, { node, ...measured });
  };

  const reviseRequest = (
    callId: string,
    source: unknown,
    summary: string,
    measured: Measured,
    deferrable: boolean,
  ): void => {
    const nodeId = typeof source === 'string' ? source.trim() : '';
    if (!/^n\d+(?:-\d+)?$/.test(nodeId)) {
      const detail = nodeId.length > 0 ? nodeId : String(source);
      fail(callId, `${prompts.errors.invalidTarget} ${detail}`);
      return;
    }
    const existing = working.nodes.get(nodeId);
    if (existing === undefined) {
      if (deferrable) {
        deferredRevisions.push({ callId, source: nodeId, summary, measured });
        return;
      }
      fail(callId, `${prompts.errors.unknownNode} ${nodeId}`);
      return;
    }
    const node: SummaryNode = { ...existing, summary };
    const op: Operation = { anchor, callId, node, revision: true };
    const failure = persist(save, op);
    if (failure !== undefined) {
      results.set(callId, { error: `${prompts.errors.persist} ${node.id}: ${failure}` });
      return;
    }
    markPersisted(callId);
    ensureWorking().nodes.set(node.id, node);
    if (!revised.includes(node.id)) revised.push(node.id);
    results.set(callId, { node, ...measured });
  };

  const resolveDeferred = (): void => {
    let progressed = true;
    while (progressed) {
      progressed = false;
      deferredRevisions.forEach((request, index) => {
        if (request === undefined || !working.nodes.has(request.source)) return;
        deferredRevisions[index] = undefined;
        reviseRequest(request.callId, request.source, request.summary, request.measured, false);
        progressed = true;
      });
      deferredMerges.forEach((request, index) => {
        if (request === undefined) return;
        if (!working.nodes.has(request.source[0]) || !working.nodes.has(request.source[1])) {
          return;
        }
        deferredMerges[index] = undefined;
        mergeRequest(request.callId, request.source, request.summary, request.measured, false);
        progressed = true;
      });
    }
  };

  const finalized = new Set<Deferred>();
  const settle = (): void => {
    while (true) {
      const request = deferred.find(
        (entry) => !finalized.has(entry) && entry.start === working.nextStep,
      );
      if (request !== undefined) {
        finalized.add(request);
        if (!createLeaf(request)) return;
        continue;
      }
      if (!persisted || lastCallId === undefined) return;
      const entry = working.pending?.get(working.nextStep);
      if (entry === undefined || failedPromotions.has(entry.start)) return;
      if (!promote(entry, lastCallId)) return;
    }
  };

  const finalizeDeferred = (): void => {
    for (const request of deferredRevisions) {
      if (request === undefined) continue;
      reviseRequest(request.callId, request.source, request.summary, request.measured, false);
    }
    for (const request of deferredMerges) {
      if (request === undefined) continue;
      mergeRequest(request.callId, request.source, request.summary, request.measured, false);
    }
  };

  const handled = new Set<CompressCall>();
  type PendingEdit = { call: CompressCall; start: number; end: number };
  const pendingEdits = new Map<string, PendingEdit[]>();
  for (const call of calls) {
    if (call.revision !== true || typeof call.source !== 'string') continue;
    const parsed = parseStepRange(call.source);
    if (parsed === undefined) continue;
    const key = `${parsed.start}:${parsed.end}`;
    const edit = { call, ...parsed };
    const group = pendingEdits.get(key);
    if (group === undefined) pendingEdits.set(key, [edit]);
    else group.push(edit);
  }

  for (const group of [...pendingEdits.values()].sort(
    (left, right) => left[0]!.start - right[0]!.start || left[0]!.end - right[0]!.end,
  )) {
    const first = group[0]!;
    const range = formatStepRange(first.start, first.end);
    const existing = working.pending?.get(first.start);
    const present = existing !== undefined && existing.end === first.end;
    if (present && group.length > 1) {
      for (const edit of group) {
        handled.add(edit.call);
        fail(edit.call.callId, prompts.errors.pendingConflict(range));
      }
      continue;
    }
    if (!present) {
      for (const edit of group) {
        handled.add(edit.call);
        fail(edit.call.callId, prompts.errors.pendingMissing(range));
      }
      continue;
    }
    const edit = first;
    handled.add(edit.call);
    const summary = edit.call.summary;
    if (summary === null) {
      const op: PendingOperation = {
        anchor,
        callId: edit.call.callId,
        pending: { start: edit.start, end: edit.end, summary: null },
        revision: true,
      };
      const failure = persist(save, op);
      if (failure !== undefined) {
        fail(edit.call.callId, prompts.errors.pendingPersist(range, failure));
        continue;
      }
      markPersisted(edit.call.callId);
      applyPendingOperation(ensureWorking(), op);
      results.set(edit.call.callId, { discarded: range });
      continue;
    }
    if (typeof summary !== 'string') {
      fail(edit.call.callId, prompts.errors.summaryType);
      continue;
    }
    const measured = measure(summary);
    if (measured.tokens > summaryTokenLimit) {
      fail(
        edit.call.callId,
        prompts.errors.summaryTooLong(measured.tokens, measured.exact),
      );
      continue;
    }
    const op: PendingOperation = {
      anchor,
      callId: edit.call.callId,
      pending: { start: edit.start, end: edit.end, summary },
      revision: true,
    };
    const failure = persist(save, op);
    if (failure !== undefined) {
      fail(edit.call.callId, prompts.errors.pendingPersist(range, failure));
      continue;
    }
    markPersisted(edit.call.callId);
    applyPendingOperation(ensureWorking(), op);
    results.set(edit.call.callId, { pending: range, ...measured });
  }

  for (const call of calls) {
    if (handled.has(call)) continue;
    const { callId } = call;

    if (call.revision === true) {
      if (typeof call.source !== 'string') {
        fail(callId, prompts.errors.invalidRevision);
        continue;
      }
      const target = call.source.trim();
      if (!/^n\d+(?:-\d+)?$/.test(target)) {
        const detail = target.length > 0 ? target : String(call.source);
        fail(callId, `${prompts.errors.invalidTarget} ${detail}`);
        continue;
      }
      if (call.summary === null) {
        fail(callId, prompts.errors.formalDelete(target));
        continue;
      }
      if (typeof call.summary !== 'string') {
        fail(callId, prompts.errors.summaryType);
        continue;
      }
      const measured = measure(call.summary);
      if (measured.tokens > summaryTokenLimit) {
        fail(callId, prompts.errors.summaryTooLong(measured.tokens, measured.exact));
        continue;
      }
      reviseRequest(callId, target, call.summary, measured, true);
      continue;
    }

    if (typeof call.summary !== 'string') {
      fail(callId, prompts.errors.summaryType);
      continue;
    }
    const summary = call.summary;
    const measured = measure(summary);
    if (measured.tokens > summaryTokenLimit) {
      fail(callId, prompts.errors.summaryTooLong(measured.tokens, measured.exact));
      continue;
    }

    if (typeof call.source === 'string') {
      const source = call.source.trim();
      const range = parseStepRange(source);
      if (range === undefined) {
        fail(callId, `${prompts.errors.invalidRange} ${source}`);
        continue;
      }
      if (range.end >= anchorStep) {
        fail(callId, prompts.errors.notBeforeAnchor(anchorStep));
        continue;
      }
      if (range.start < working.nextStep) {
        fail(callId, prompts.errors.overlap(working.nextStep));
        continue;
      }
      let incomplete: number | undefined;
      let missing: number | undefined;
      for (let step = range.start; step <= range.end; step += 1) {
        const event = stepEvents.get(step);
        if (event === undefined) {
          missing = step;
          break;
        }
        if (event.complete === false) {
          incomplete = step;
          break;
        }
      }
      if (missing !== undefined) {
        fail(callId, `${prompts.errors.outsideBranch} s${missing}`);
        continue;
      }
      if (incomplete !== undefined) {
        fail(callId, prompts.errors.incomplete(incomplete));
        continue;
      }
      const boundaries = userBoundaries(events, range.start, range.end);
      if (boundaries.length > 0) {
        const original = formatStepRange(range.start, range.end);
        fail(
          callId,
          prompts.errors.userBoundary(
            boundaries,
            original,
            splitRange(range.start, range.end, boundaries),
          ),
        );
        continue;
      }
      const request: Deferred = {
        callId,
        start: range.start,
        end: range.end,
        summary,
        measured,
      };
      if (request.start > working.nextStep) {
        deferred.push(request);
        continue;
      }
      createLeaf(request);
      continue;
    }

    if (Array.isArray(call.source)) {
      mergeRequest(callId, call.source, summary, measured, true);
      continue;
    }

    fail(callId, prompts.errors.sourceType);
  }

  resolveDeferred();
  settle();
  resolveDeferred();

  const pendingCandidates = deferred
    .filter((request) => {
      if (finalized.has(request)) return false;
      if (request.start < working.nextStep) {
        fail(request.callId, prompts.errors.overlap(working.nextStep));
        return false;
      }
      return true;
    })
    .sort((left, right) => left.start - right.start);

  const peers = new Map<Deferred, Set<string>>();
  for (let left = 0; left < pendingCandidates.length; left += 1) {
    for (let right = left + 1; right < pendingCandidates.length; right += 1) {
      const first = pendingCandidates[left]!;
      const second = pendingCandidates[right]!;
      if (second.start > first.end) break;
      const firstRange = formatStepRange(first.start, first.end);
      const secondRange = formatStepRange(second.start, second.end);
      const firstPeers = peers.get(first);
      if (firstPeers === undefined) peers.set(first, new Set([secondRange]));
      else firstPeers.add(secondRange);
      const secondPeers = peers.get(second);
      if (secondPeers === undefined) peers.set(second, new Set([firstRange]));
      else secondPeers.add(firstRange);
    }
  }

  for (const request of pendingCandidates) {
    const range = formatStepRange(request.start, request.end);
    const conflicts = peers.get(request);
    if (conflicts !== undefined && conflicts.size > 0) {
      fail(request.callId, prompts.errors.pendingOverlap(range, [...conflicts]));
      continue;
    }
    const overlapping = overlappingPending(working, request.start, request.end);
    if (overlapping.length > 0) {
      const exact = overlapping.find(
        (entry) => entry.start === request.start && entry.end === request.end,
      );
      if (exact !== undefined) {
        fail(request.callId, prompts.errors.pendingDuplicate(range));
      } else {
        fail(
          request.callId,
          prompts.errors.pendingOverlap(
            range,
            overlapping.map((entry) => formatStepRange(entry.start, entry.end)),
          ),
        );
      }
      continue;
    }
    const op: PendingOperation = {
      anchor,
      callId: request.callId,
      pending: { start: request.start, end: request.end, summary: request.summary },
    };
    const failure = persist(save, op);
    if (failure !== undefined) {
      fail(request.callId, prompts.errors.pendingPersist(range, failure));
      continue;
    }
    markPersisted(request.callId);
    applyPendingOperation(ensureWorking(), op);
    results.set(request.callId, { pending: range, ...request.measured });
  }

  // These leaves are now pending, rejected, or already settled. The final pass
  // may only promote stored pending entries; replaying a deferred request here
  // would displace the pending entry just written for it.
  deferred.length = 0;
  if (persisted && lastCallId !== undefined) {
    settle();
    resolveDeferred();
  }
  finalizeDeferred();

  const ordered = new Map<string, CompressResult>();
  for (const call of calls) {
    const result = results.get(call.callId);
    if (result !== undefined) ordered.set(call.callId, result);
  }

  const lastKey = [...ordered.keys()].at(-1);
  if (lastKey !== undefined) {
    const last = ordered.get(lastKey);
    if (last !== undefined) {
      const report = buildReport(working, revised, {
        automatic,
        displaced,
        autoFailures,
        gap: firstPendingGap(working, events),
      });
      if (report.length > 0) {
        ordered.set(
          lastKey,
          'error' in last ? { error: last.error, report } : { ...last, report },
        );
      }
    }
  }

  return ordered;
}

export function pendingMerges(state: State): [string, string, string][] {
  return planCover(state, state.visibleBudget ?? defaultVisibleSummaries).pending;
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
    if (node.children === undefined) return readStepRange(events, node.start, node.end, onEvent);
    const left = state.nodes.get(node.children[0]);
    const right = state.nodes.get(node.children[1]);
    if (left === undefined || right === undefined) {
      const missing: string[] = [];
      if (left === undefined) missing.push(node.children[0]);
      if (right === undefined) missing.push(node.children[1]);
      throw new Error(prompts.error(prompts.errors.missingChildren(missing)));
    }
    // Child raw steps never leak into a parent read; only the child summaries
    // and the gap messages the summaries do not already own (including their
    // media). L2 restores both preceding gaps, except the true first user; a
    // higher zoom shows only its two direct child summaries.
    const firstUser = firstUserId(events);
    const parts: string[] = [];
    if (node.level === 2) {
      parts.push(...gapMessages(events, left.start, onEvent, firstUser));
    }
    parts.push(renderSummary(left));
    if (node.level === 2) {
      parts.push(...gapMessages(events, right.start, onEvent, firstUser));
    }
    parts.push(renderSummary(right));
    return parts.join(SUMMARY_SEPARATOR);
  }

  const gap = parseGapId(value);
  if (gap !== undefined) {
    const parts = gapMessages(events, gap, onEvent);
    if (parts.length === 0) {
      throw new Error(prompts.error(`${prompts.errors.emptyGap} ${value}`));
    }
    return parts.join(SUMMARY_SEPARATOR);
  }

  const range = parseStepRange(value);
  if (range !== undefined) return readStepRange(events, range.start, range.end, onEvent);

  if (/^n\d+(?:-\d+)?$/.test(value)) {
    throw new Error(prompts.error(`${prompts.errors.unknownNode} ${value}`));
  }
  throw new Error(prompts.error(`${prompts.errors.invalidTarget} ${value}`));
}

/**
 * Whether a displayed summary node hides a history event from the projection.
 *
 * A Step is hidden across the node's whole range. A gap event at step K sits
 * between Steps K - 1 and K. L2 and higher summaries consume their leading gap;
 * L1 summaries consume only gaps strictly inside their range.
 */
function nodeCovers(
  node: Pick<SummaryNode, 'start' | 'end' | 'level'>,
  step: number,
  kind: HistoryEvent['kind'],
): boolean {
  if (step > node.end) return false;
  if (kind === 'step') return node.start <= step;
  return node.level >= 2 ? step >= node.start : step > node.start;
}

/**
 * The displayed summary hiding each history event, if any.
 *
 * Steps are hidden across a node's whole range. L2+ summaries also hide the gap
 * before their first Step; L1 summaries hide only internal gaps. Protected user
 * messages always stay visible.
 */
export function eventCoverage(
  events: readonly HistoryEvent[],
  state: State,
): (SummaryNode | undefined)[] {
  const coverage = new Array<SummaryNode | undefined>(events.length);
  const nodes = orderedVisibleNodes(state.visible);
  if (nodes.length === 0 || events.length === 0) return coverage;
  const protectedIds = protectedIdSet(state, events);
  let at = 0;
  let firstUserSeen = false;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    const step = event.step;
    const firstUser = event.kind === 'user' && !firstUserSeen;
    if (firstUser) firstUserSeen = true;
    while (at < nodes.length && nodes[at].end < step) at += 1;
    const node = at < nodes.length ? nodes[at] : undefined;
    if (node === undefined || node.start > step) continue;
    if (firstUser || protectedIds.has(event.ids[0])) continue;
    if (nodeCovers(node, step, event.kind)) coverage[index] = node;
  }
  return coverage;
}

function orderedVisibleNodes(visible: readonly SummaryNode[]): readonly SummaryNode[] {
  for (let index = 1; index < visible.length; index += 1) {
    const previous = visible[index - 1];
    const current = visible[index];
    if (
      previous.start > current.start ||
      (previous.start === current.start && previous.end > current.end)
    ) {
      return [...visible].sort(
        (left, right) =>
          left.start - right.start ||
          left.end - right.end ||
          (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      );
    }
  }
  return visible;
}

export function protectedUsers(events: readonly HistoryEvent[]): string[] {
  let first: string | undefined;
  const tail: string[] = [];
  for (const event of events) {
    if (event.kind !== 'user') continue;
    const id = event.ids[0];
    if (id === undefined) continue;
    if (first === undefined) first = id;
    tail.push(id);
    if (tail.length > 10) tail.shift();
  }
  if (first === undefined) return [];
  const result = [first];
  for (const id of tail) {
    if (id !== first) result.push(id);
  }
  return result;
}

function protectedIdSet(
  state: State,
  events: readonly HistoryEvent[],
): ReadonlySet<string> {
  return state.protectedUsers !== undefined
    ? new Set(state.protectedUsers)
    : new Set(protectedUsers(events));
}

function firstUserId(events: readonly HistoryEvent[]): string | undefined {
  for (const event of events) {
    if (event.kind === 'user') return event.ids[0];
  }
  return undefined;
}

function eventSource(event: HistoryEvent): string {
  if (event.role !== undefined) return event.role;
  return event.kind === 'step' ? 'assistant' : event.kind;
}

function* searchRecords(
  records: readonly RecordInput[],
): IterableIterator<{ source: string; text: string }> {
  for (const record of records) {
    if (record.search !== undefined) {
      yield* record.search();
      continue;
    }
    yield { source: record.role ?? record.kind, text: record.read('search') };
  }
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
  if (state.visible.length === 0) return prompts.noResults;

  const offset = (page - 1) * SEARCH_PAGE_SIZE;
  const selected: string[] = [];
  let matches = 0;
  let done = false;

  const consider = (id: string, source: string, text: string): void => {
    if (done || !text.includes(keyword)) return;
    if (matches >= offset && selected.length < SEARCH_PAGE_SIZE) {
      selected.push(
        prompts.searchHit(id, source, truncateAround(text, keyword, SEARCH_RESULT_LIMIT)),
      );
    }
    matches += 1;
    if (selected.length >= SEARCH_PAGE_SIZE) done = true;
  };

  // Search descends only from each displayed summary. The displayed text is
  // already in context, ancestors are out of reach, and a stored revision of a
  // displayed node waits for the next rebuild. Hidden descendants below it are
  // eligible with their latest stored bodies.
  const descendants = new Map<number, SummaryNode[]>();
  for (const node of state.visible) {
    if (node.children === undefined) continue;
    const pending = [...node.children];
    for (let index = 0; index < pending.length; index += 1) {
      const child = state.nodes.get(pending[index]);
      if (child === undefined) continue;
      const bucket = descendants.get(child.end);
      if (bucket === undefined) descendants.set(child.end, [child]);
      else bucket.push(child);
      if (child.children !== undefined) pending.push(...child.children);
    }
  }
  const buckets = [...descendants.entries()].sort((left, right) => right[0] - left[0]);
  for (const [, bucket] of buckets) {
    if (bucket.length <= 1) continue;
    bucket.sort(
      (left, right) =>
        right.start - left.start || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  }
  const emitBucket = (bucket: readonly SummaryNode[]): void => {
    for (const node of bucket) {
      if (done) return;
      consider(node.id, 'summary', node.summary);
    }
  };

  const coverage = eventCoverage(events, state);
  let bucketAt = 0;
  for (let index = events.length - 1; index >= 0 && !done; index -= 1) {
    const event = events[index];
    const step = event.step;
    // Summaries whose end Step has no retained event still belong after the
    // newest event at or beyond that step.
    while (!done && bucketAt < buckets.length && buckets[bucketAt][0] > step) {
      emitBucket(buckets[bucketAt][1]);
      bucketAt += 1;
    }
    if (done) break;
    if (coverage[index] !== undefined) {
      const id = event.kind === 'step' ? `s${step}` : `g${step}`;
      if (event.search !== undefined) {
        for (const item of event.search()) {
          if (!item.text.includes(keyword)) continue;
          consider(id, item.source, item.text);
          break;
        }
      } else {
        consider(id, eventSource(event), event.read('search'));
      }
    }
    if (event.kind !== 'step' || done) continue;
    while (bucketAt < buckets.length && buckets[bucketAt][0] === step) {
      emitBucket(buckets[bucketAt][1]);
      bucketAt += 1;
      if (done) break;
    }
  }
  while (!done && bucketAt < buckets.length) {
    emitBucket(buckets[bucketAt][1]);
    bucketAt += 1;
  }

  if (selected.length === 0) return prompts.noResults;
  return selected.join('\n');
}

export type StatusReminder =
  | 'periodic'
  | {
      /** Reminder stage reached (1-4). */
      stage: number;
      /** Token estimate at which the harness rebuilds without a request. */
      forceThreshold: number;
      /** Estimated size of the request this reminder will accompany. */
      estimatedTokens: number;
    };

export function status(state: State, reminder?: StatusReminder): string {
  const staged = reminder !== undefined && reminder !== 'periodic' ? reminder : undefined;
  const tokens = staged === undefined ? state.tokens : staged.estimatedTokens;
  const lines = [
    `${prompts.contextLabel} ${formatCount(tokens)} ${prompts.tokenUnit}`,
    `${prompts.visibleSummariesLabel} ${state.visible.length}`,
    `${prompts.nextStepLabel} s${state.nextStep}`,
    `${prompts.nextLeafLabel} n${state.nextLeaf}`,
  ];
  const pendingStaged = pendingSummaries(state);
  if (pendingStaged.length > 0) {
    lines.push('', prompts.pendingSummariesLabel);
    for (const entry of pendingStaged) {
      lines.push(formatStepRange(entry.start, entry.end));
    }
  }
  const pending = pendingMerges(state);
  const planned = new Set(pending.map((pair) => pair.join('\u0000')));
  if (pending.length > 0) {
    lines.push('', prompts.pendingLabel);
    pushMergeLines(lines, pending);
  }
  const predicted = predictedMerges(state).filter(
    (pair) => !planned.has(pair.join('\u0000')),
  );
  if (predicted.length > 0) {
    lines.push('', prompts.predictedLabel(state.nextLeaf));
    pushMergeLines(lines, predicted);
  }
  if (reminder === undefined) return lines.join('\n');
  const hint =
    reminder === 'periodic'
      ? prompts.hint + (pending.length > 0 ? `\n${prompts.mergeHint}` : '')
      : prompts.rebuildHint(reminder.stage, reminder.forceThreshold);
  return `${REMINDER_OPEN}\n${lines.join('\n')}\n\n${hint}\n${REMINDER_CLOSE}`;
}

export function renderSummary(node: SummaryNode): string {
  return `[${node.id} | ${formatStepRange(node.start, node.end)}]${SUMMARY_SEPARATOR}${node.summary}`;
}

function createState(): State {
  return {
    nodes: new Map<string, SummaryNode>(),
    visible: [],
    reminders: [],
    tokens: 0,
    nextStep: 0,
    nextLeaf: 0,
  };
}

function cloneState(state: State): State {
  return {
    nodes: new Map(state.nodes),
    visible: [...state.visible],
    reminders: [...state.reminders],
    tokens: state.tokens,
    nextStep: state.nextStep,
    nextLeaf: state.nextLeaf,
    ...(state.pending !== undefined && state.pending.size > 0
      ? { pending: new Map(state.pending) }
      : {}),
    ...(state.displayed !== undefined ? { displayed: state.displayed } : {}),
    ...(state.visibleBudget !== undefined ? { visibleBudget: state.visibleBudget } : {}),
    ...(state.protectedUsers !== undefined ? { protectedUsers: state.protectedUsers } : {}),
  };
}

function replayOp(state: State, op: Operation): void {
  const node = op.node;
  if (op.revision === true) {
    const existing = state.nodes.get(node.id);
    if (existing === undefined) return;
    state.nodes.set(node.id, { ...existing, summary: node.summary });
    return;
  }
  if (state.nodes.has(node.id)) return;
  if (
    node.children !== undefined &&
    (!state.nodes.has(node.children[0]) || !state.nodes.has(node.children[1]))
  ) {
    return;
  }
  applyCreated(state, op);
}

function applyCreated(state: State, op: Operation): PendingSummary[] {
  const node = op.node;
  state.nodes.set(node.id, node);
  state.nextStep = Math.max(state.nextStep, node.end + 1);
  const bounds = leafBounds(node.id);
  if (bounds !== undefined) state.nextLeaf = Math.max(state.nextLeaf, bounds[1] + 1);
  if (node.children !== undefined) return [];
  return consumeOverlappingPending(state, node.start, node.end);
}

function replayPendingOp(state: State, op: PendingOperation): void {
  const { start, end, summary } = op.pending;
  if (op.revision === true) {
    applyPendingOperation(state, op);
    return;
  }
  if (summary === null) return;
  if (start < state.nextStep) return;
  if (overlappingPending(state, start, end).length > 0) return;
  applyPendingOperation(state, op);
}

function applyPendingOperation(state: State, op: PendingOperation): void {
  const { start, end, summary } = op.pending;
  if (op.revision === true) {
    const pending = state.pending;
    if (pending === undefined) return;
    const existing = pending.get(start);
    if (existing === undefined || existing.end !== end) return;
    if (summary === null) {
      pending.delete(start);
      if (pending.size === 0) state.pending = undefined;
      return;
    }
    pending.set(start, { start, end, summary });
    return;
  }
  if (summary === null) return;
  const pending = state.pending ?? new Map<number, PendingSummary>();
  state.pending = pending;
  pending.set(start, { start, end, summary });
}

function consumeOverlappingPending(
  state: State,
  start: number,
  end: number,
): PendingSummary[] {
  const pending = state.pending;
  if (pending === undefined) return [];
  const consumed: PendingSummary[] = [];
  for (const [key, entry] of pending) {
    if (entry.start > end || entry.end < start) continue;
    consumed.push(entry);
    pending.delete(key);
  }
  if (pending.size === 0) state.pending = undefined;
  return consumed.sort((left, right) => left.start - right.start);
}

function overlappingPending(
  state: State,
  start: number,
  end: number,
): PendingSummary[] {
  const result: PendingSummary[] = [];
  for (const entry of state.pending?.values() ?? []) {
    if (entry.start > end || entry.end < start) continue;
    result.push(entry);
  }
  return result.sort((left, right) => left.start - right.start);
}

function pendingSummaries(state: State): PendingSummary[] {
  const result = [...(state.pending?.values() ?? [])];
  return result.sort((left, right) => left.start - right.start);
}

function firstPendingGap(
  state: State,
  events: readonly HistoryEvent[],
): string | undefined {
  const entries = pendingSummaries(state);
  if (entries.length === 0) return undefined;
  const earliest = entries[0]!;
  if (earliest.start <= state.nextStep) return undefined;
  const start = state.nextStep;
  const end = earliest.start - 1;
  const boundaries = userBoundaries(events, start, end);
  if (boundaries.length === 0) return prompts.fillGap(formatStepRange(start, end));
  return prompts.fillGaps(splitRange(start, end, boundaries));
}

type ReportOptions = {
  automatic?: readonly { id: string; range: string }[];
  displaced?: readonly string[];
  autoFailures?: readonly { range: string; detail: string }[];
  gap?: string;
};

function buildReport(
  state: State,
  revisedIds: readonly string[],
  options: ReportOptions = {},
): string {
  const sections: string[] = [];
  const automatic = options.automatic ?? [];
  if (automatic.length > 0) {
    sections.push(
      [
        prompts.automaticLabel,
        ...automatic.map((entry) => prompts.automatic(entry.id, entry.range)),
      ].join('\n'),
    );
  }
  const displaced = options.displaced ?? [];
  if (displaced.length > 0) {
    sections.push(displaced.map((range) => prompts.displaced(range)).join('\n'));
  }
  const autoFailures = options.autoFailures ?? [];
  if (autoFailures.length > 0) {
    sections.push(
      autoFailures
        .map((entry) => prompts.autoFailed(entry.range, entry.detail))
        .join('\n'),
    );
  }
  if (options.gap !== undefined) sections.push(options.gap);
  const pending = pendingMerges(state);
  if (pending.length > 0) {
    const lines = [prompts.pendingLabel];
    pushMergeLines(lines, pending);
    sections.push(lines.join('\n'));
  }
  const ancestors = ancestorsOf(state, revisedIds);
  if (ancestors.length > 0) {
    const lines = [prompts.ancestorsLabel];
    for (const node of ancestors) lines.push(prompts.ancestor(node.id, node.summary));
    sections.push(lines.join('\n'));
  }
  return sections.join('\n\n');
}

function ancestorsOf(state: State, ids: readonly string[]): SummaryNode[] {
  const found = new Map<string, SummaryNode>();
  for (const id of ids) {
    let current = state.nodes.get(id);
    while (current !== undefined) {
      const parent = parentNode(state, current);
      if (parent === undefined || found.has(parent.id)) break;
      found.set(parent.id, parent);
      current = parent;
    }
  }
  return [...found.values()].sort(
    (left, right) =>
      left.start - right.start || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
}

function parentNode(state: State, node: SummaryNode): SummaryNode | undefined {
  const bounds = leafBounds(node.id);
  if (bounds === undefined) return undefined;
  const size = bounds[1] - bounds[0] + 1;
  if (size <= 0) return undefined;
  const start = bounds[0] % (size * 2) === 0 ? bounds[0] : bounds[0] - size;
  if (start < 0) return undefined;
  const end = start + size * 2 - 1;
  return state.nodes.get(`n${start}-${end}`);
}

/** Appends each remaining or predicted pair's merge instructions, in plan order. */
function pushMergeLines(
  lines: string[],
  pairs: readonly (readonly [string, string, string])[],
): void {
  for (const [left, right] of pairs) {
    lines.push(prompts.merge(left, right));
  }
}

function predictedMerges(state: State): [string, string, string][] {
  if (state.nextStep === 0) return [];
  return planCover(
    state,
    state.visibleBudget ?? defaultVisibleSummaries,
    state.nextLeaf + 1,
  ).pending;
}

function findAnchorIndex(events: readonly HistoryEvent[], anchor: string): number {
  const primary = events.findIndex((event) => event.ids[0] === anchor);
  if (primary >= 0) return primary;
  return events.findIndex((event) => event.ids.includes(anchor));
}

function persist(save: (op: Change) => void, op: Change): string | undefined {
  try {
    save(op);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function userBoundaries(
  events: readonly HistoryEvent[],
  start: number,
  end: number,
): number[] {
  const boundaries: number[] = [];
  for (const event of events) {
    if (event.kind !== 'user') continue;
    if (event.step <= start || event.step > end) continue;
    if (!boundaries.includes(event.step)) boundaries.push(event.step);
  }
  return boundaries.sort((left, right) => left - right);
}

/** Splits `start`-`end` around each user boundary, inclusive. */
function splitRange(
  start: number,
  end: number,
  boundaries: readonly number[],
): string[] {
  const parts: string[] = [];
  let from = start;
  for (const boundary of boundaries) {
    parts.push(formatStepRange(from, boundary - 1));
    from = boundary;
  }
  parts.push(formatStepRange(from, end));
  return parts;
}

function parseStepRange(source: string): { start: number; end: number } | undefined {
  const match = /^s(\d+)(?:-(\d+))?$/.exec(source.trim());
  if (match === null) return undefined;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return undefined;
  return { start, end };
}

function parseGapId(value: string): number | undefined {
  const match = /^g(\d+)$/.exec(value);
  if (match === null) return undefined;
  const gap = Number(match[1]);
  return Number.isSafeInteger(gap) ? gap : undefined;
}

function leafBounds(id: string): [number, number] | undefined {
  const match = /^n(\d+)(?:-(\d+))?$/.exec(id);
  if (match === null) return undefined;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return undefined;
  return [start, end];
}

function readStepRange(
  events: readonly HistoryEvent[],
  start: number,
  end: number,
  onEvent?: (event: HistoryEvent) => void,
): string {
  const indexes = new Map<number, number>();
  events.forEach((event, index) => {
    if (event.kind === 'step' && !indexes.has(event.step)) indexes.set(event.step, index);
  });
  const startIndex = indexes.get(start);
  const endIndex = indexes.get(end);
  if (startIndex === undefined || endIndex === undefined || end < start) {
    throw new Error(prompts.error(`${prompts.errors.outsideBranch} ${formatStepRange(start, end)}`));
  }
  const parts: string[] = [];
  for (let index = startIndex; index <= endIndex; index += 1) {
    const event = events[index];
    parts.push(event.kind === 'step' ? event.read() : labeled(event));
    onEvent?.(event);
  }
  return parts.join(SUMMARY_SEPARATOR);
}

function gapMessages(
  events: readonly HistoryEvent[],
  gap: number,
  onEvent?: (event: HistoryEvent) => void,
  excludeId?: string,
): string[] {
  const parts: string[] = [];
  for (const event of events) {
    if (event.kind === 'step' || event.step !== gap) continue;
    if (excludeId !== undefined && event.kind === 'user' && event.ids[0] === excludeId) {
      continue;
    }
    parts.push(labeled(event));
    onEvent?.(event);
  }
  return parts;
}

function labeled(event: HistoryEvent): string {
  return event.role === undefined ? event.read() : `[${event.role}]\n${event.read()}`;
}

function formatStepRange(start: number, end: number): string {
  return start === end ? `s${start}` : `s${start}-${end}`;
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
