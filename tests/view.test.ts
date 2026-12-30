import { describe, expect, test } from 'bun:test';
import {
  adjustmentThreshold,
  applyView,
  defaultConfig,
  forceThreshold,
  prepareView,
  selectVisible,
  type ViewCheckpoint,
  type ViewConfig,
} from '@linon/core/view';
import {
  pendingMerges,
  restore,
  type Change,
  type HistoryEvent,
  type Operation,
  type PendingOperation,
  type State,
  type SummaryNode,
} from '@linon/core';
import { prompts } from '@linon/core/prompts';
import type { RetentionMeter } from '@linon/core/retention';

const HOUR = 3_600_000;
const TIGHT = { extraOriginalTokens: 0 };

function firstLeafIndex(id: string): number {
  return Number(id.slice(1).split('-')[0]);
}

function lastLeafIndex(id: string): number {
  const parts = id.slice(1).split('-');
  return Number(parts[1] ?? parts[0]);
}

function leaf(index: number, start: number, end: number): SummaryNode {
  return { id: `n${index}`, start, end, level: 1, summary: `leaf ${index}` };
}

function parent(left: SummaryNode, right: SummaryNode, level: number): SummaryNode {
  const start = firstLeafIndex(left.id);
  const end = lastLeafIndex(right.id);
  return {
    id: `n${start}-${end}`,
    start: left.start,
    end: right.end,
    level,
    summary: `parent n${start}-${end}`,
    children: [left.id, right.id],
  };
}

function buildLeaves(widths: readonly number[]): SummaryNode[] {
  const leaves: SummaryNode[] = [];
  let step = 0;
  widths.forEach((width, index) => {
    leaves.push(leaf(index, step, step + width - 1));
    step += width;
  });
  return leaves;
}

function complete(nodes: SummaryNode[]): SummaryNode[] {
  let level = nodes.filter((node) => node.level === 1);
  let height = 1;
  while (level.length > 1) {
    const next: SummaryNode[] = [];
    for (let index = 0; index + 1 < level.length; index += 2) {
      next.push(parent(level[index]!, level[index + 1]!, height + 1));
    }
    nodes.push(...next);
    level = next;
    height += 1;
  }
  return nodes;
}

function stateOf(
  nodes: readonly SummaryNode[],
  completedSteps: number,
  shown: readonly string[] = [],
): State {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return {
    nodes: byId,
    visible: shown.map((id) => {
      const node = byId.get(id);
      if (node === undefined) throw new Error(`missing node ${id}`);
      return node;
    }),
    reminders: [],
    tokens: 0,
    nextStep: completedSteps,
    nextLeaf: nodes.filter((node) => node.level === 1).length,
    ...(shown.length === 0 ? {} : { displayed: new Set(shown) }),
  } as State;
}

const ids = (nodes: readonly SummaryNode[]): string[] => nodes.map((node) => node.id);

const config = (overrides: Partial<ViewConfig> = {}): ViewConfig => ({ ...defaultConfig, ...overrides });

const totalSteps = (widths: readonly number[]): number => widths.reduce((sum, width) => sum + width, 0);

const DEFAULT_STEP_TOKENS = 100;

type MeterOptions = {
  tokens?: Readonly<Record<number, number>>;
  summaries?: Readonly<Record<string, number>>;
  gaps?: Readonly<Record<number, number>>;
  defaultTokens?: number;
  defaultSummary?: number;
  marker?: number;
};

function createMeter(options: MeterOptions = {}): RetentionMeter & {
  calls: { step: number; summary: number };
} {
  const calls = { step: 0, summary: 0 };
  const {
    tokens = {},
    summaries = {},
    gaps = {},
    defaultTokens = DEFAULT_STEP_TOKENS,
    defaultSummary = 0,
    marker = 0,
  } = options;
  return {
    calls,
    step(step, includeGap) {
      calls.step += 1;
      return {
        tokens: tokens[step] ?? defaultTokens,
        marker,
        gap: includeGap ? gaps[step] ?? 0 : 0,
      };
    },
    summary(node) {
      calls.summary += 1;
      return summaries[node.id] ?? defaultSummary;
    },
  };
}

type Request = {
  model: string;
  now: number;
  inputBudget: number;
  estimatedTokens: number;
  manual?: boolean;
  agent?: boolean;
  fileOperations?: () => string;
};

const request = (overrides: Partial<Request> = {}): Request => ({
  model: 'provider/model',
  now: 0,
  inputBudget: 128_000,
  estimatedTokens: 1_000,
  ...overrides,
});

function users(count: number, offset = 0): HistoryEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    ids: [`u${offset + index}`],
    kind: 'user' as const,
    step: offset + index,
    read: () => `user ${offset + index}`,
  }));
}

function timeline(count: number, tokensAt: Readonly<Record<number, number>> = {}): HistoryEvent[] {
  return Array.from({ length: count }, (_, step) => {
    const tokens = tokensAt[step];
    return {
      ids: [`r${step}`],
      kind: 'step',
      step,
      complete: true,
      ...(tokens === undefined ? {} : { tokens }),
      read: () => `step ${step}`,
    };
  });
}

function leafOp(id: string, start: number, end: number, anchor = 'r0', summary = `summary ${id}`): Operation {
  return { anchor, callId: `call-${id}`, node: { id, start, end, level: 1, summary } };
}

function mergeOp(
  id: string,
  left: SummaryNode,
  right: SummaryNode,
  anchor = 'r0',
  summary = `summary ${id}`,
): Operation {
  return {
    anchor,
    callId: `call-${id}`,
    node: {
      id,
      start: left.start,
      end: right.end,
      level: Math.max(left.level, right.level) + 1,
      summary,
      children: [left.id, right.id],
    },
  };
}

function mergeWith(
  stored: Map<string, SummaryNode>,
  leftId: string,
  rightId: string,
  anchor = 'r0',
): Operation {
  const op = mergeOp(
    `n${firstLeafIndex(leftId)}-${lastLeafIndex(rightId)}`,
    stored.get(leftId)!,
    stored.get(rightId)!,
    anchor,
  );
  stored.set(op.node.id, op.node);
  return op;
}

function revisionOp(node: SummaryNode, anchor: string, summary: string): Operation {
  return { anchor, callId: `revise-${node.id}`, node: { ...node, summary }, revision: true };
}

function pendingOp(
  start: number,
  end: number,
  anchor = 'r0',
  summary = `pending s${start}-${end}`,
): PendingOperation {
  return { anchor, callId: `call-pending-${start}`, pending: { start, end, summary } };
}

function stateFrom(ops: readonly Operation[], events: readonly HistoryEvent[]): State {
  const nodes = new Map<string, SummaryNode>();
  for (const op of ops) nodes.set(op.node.id, op.node);
  return {
    nodes,
    visible: [],
    reminders: [],
    tokens: 0,
    nextStep: events.length,
    nextLeaf: [...nodes.values()].filter((node) => node.level === 1).length,
  } as State;
}

function rename(state: State, id: string, summary: string): void {
  const node = state.nodes.get(id);
  if (node === undefined) throw new Error(`missing node ${id}`);
  state.nodes.set(id, { ...node, summary });
}

function run(
  ops: readonly Operation[],
  events: readonly HistoryEvent[],
  previous: ViewCheckpoint | undefined,
  overrides: Partial<Request> = {},
  viewConfig: ViewConfig = config(TIGHT),
  meter: RetentionMeter = createMeter(),
): { state: State; view: ViewCheckpoint } {
  const state = stateFrom(ops, events);
  const view = prepareView(state, events, ops, previous, request(overrides), viewConfig, meter);
  return { state, view };
}

/** Uses the real replay path so pending ranges come from `restore` itself. */
function runChanges(
  changes: readonly Change[],
  events: readonly HistoryEvent[],
  previous: ViewCheckpoint | undefined,
  overrides: Partial<Request> = {},
): { state: State; view: ViewCheckpoint } {
  const state = restore(events, changes);
  const view = prepareView(
    state,
    events,
    changes,
    previous,
    request(overrides),
    config(TIGHT),
    createMeter(),
  );
  return { state, view };
}

/**
 * A checkpoint that has observed fresh usage after its rebuild, so staged
 * reminders and forced rebuilds are no longer gated.
 */
function settled(
  overrides: Partial<Request> = {},
  steps = 10,
  viewConfig: ViewConfig = config(TIGHT),
): { view: ViewCheckpoint; events: HistoryEvent[] } {
  const { view: initial } = run([], timeline(steps), undefined, overrides, viewConfig);
  const events = timeline(steps + 1, { [steps]: 50_000 });
  const { view } = run([], events, initial, { ...overrides, now: 1_000 }, viewConfig);
  return { view, events };
}

const notice = prompts.rebuildNotice();
const reminderSteps = (view: ViewCheckpoint): number[] =>
  view.reminders
    .filter((reminder) => !reminder.text.startsWith(notice))
    .map((reminder) => reminder.after);
const noticeSteps = (view: ViewCheckpoint): number[] =>
  view.reminders
    .filter((reminder) => reminder.text.startsWith(notice))
    .map((reminder) => reminder.after);

/** Reminder text for every non-notice marker in display order. */
const reminderTexts = (view: ViewCheckpoint): string[] =>
  view.reminders
    .filter((reminder) => !reminder.text.startsWith(notice))
    .map((reminder) => reminder.text);

describe('adjustmentThreshold', () => {
  test('uses the smaller of the ratio budget and the absolute cap', () => {
    expect(adjustmentThreshold(128_000, defaultConfig)).toBe(96_000);
    expect(adjustmentThreshold(256_000, defaultConfig)).toBe(128_000);
    expect(adjustmentThreshold(64_000, defaultConfig)).toBe(48_000);
    expect(adjustmentThreshold(512_000, defaultConfig)).toBe(128_000);
  });

  test('honors a custom ratio and cap', () => {
    const custom = config({ thresholdRatio: 0.5, thresholdTokens: 10_000 });
    expect(adjustmentThreshold(6_000, custom)).toBe(3_000);
    expect(adjustmentThreshold(100_000, custom)).toBe(10_000);
  });
});

describe('selectVisible', () => {
  test('returns nothing without generated summaries', () => {
    const meter = createMeter();
    expect(selectVisible(stateOf([], 5), 5, config(), meter)).toEqual([]);
    expect(meter.calls).toEqual({ step: 0, summary: 0 });
  });

  test('covers every generated leaf before choosing originals', () => {
    const nodes = complete(buildLeaves(Array(8).fill(1)));
    const state = stateOf(nodes, 8);
    expect(ids(selectVisible(state, 8, config(TIGHT), createMeter()))).toEqual([
      'n0',
      'n1',
      'n2',
      'n3',
      'n4',
      'n5',
      'n6',
      'n7',
    ]);
  });

  test('shows every leaf as a summary when originals exceed the budget', () => {
    const nodes = complete(buildLeaves(Array(4).fill(1)));
    const state = stateOf(nodes, 4);
    expect(ids(selectVisible(state, 4, config(TIGHT), createMeter()))).toEqual([
      'n0',
      'n1',
      'n2',
      'n3',
    ]);
  });

  test('keeps every leaf raw when the budget allows it', () => {
    const nodes = complete(buildLeaves(Array(4).fill(1)));
    const state = stateOf(nodes, 4);
    const meter = createMeter({ defaultSummary: 1 });
    expect(
      ids(selectVisible(state, 4, config({ extraOriginalTokens: 1_000 }), meter)),
    ).toEqual([]);
  });

  test('mixes originals and summaries chronologically', () => {
    const nodes = complete(buildLeaves([1, 1, 1, 1, 1]));
    const state = stateOf(nodes, 5);
    const meter = createMeter({
      tokens: { 0: 25, 2: 25, 4: 25, 1: 1_000, 3: 1_000 },
      summaries: { n1: 10, n3: 10 },
    });
    expect(
      ids(selectVisible(state, 5, config({ extraOriginalTokens: 1_980 }), meter)),
    ).toEqual(['n0', 'n2', 'n4']);
  });

  test('picks whole subtrees for an even cover budget', () => {
    const nodes = complete(buildLeaves(Array(16).fill(1)));
    const state = stateOf(nodes, 16, [
      ...Array.from({ length: 16 }, (_, index) => `n${index}`),
      ...Array.from({ length: 8 }, (_, index) => `n${index * 2}-${index * 2 + 1}`),
    ]);
    expect(
      ids(
        selectVisible(
          state,
          16,
          config({ visibleSummaries: 8, extraOriginalTokens: 0 }),
          createMeter(),
        ),
      ),
    ).toEqual(['n0-3', 'n4-7', 'n8-9', 'n10-11', 'n12', 'n13', 'n14', 'n15']);
  });

  test('shows only the children when their logical parent cannot display yet', () => {
    const nodes = complete(buildLeaves(Array(4).fill(1)));
    const state = stateOf(nodes, 4, ['n0', 'n1', 'n2', 'n3']);
    expect(
      ids(
        selectVisible(
          state,
          4,
          config({ visibleSummaries: 1, extraOriginalTokens: 0 }),
          createMeter(),
        ),
      ),
    ).toEqual(['n0-1', 'n2-3']);
  });

  test('does not reopen leaves under a displayed parent for originals', () => {
    const nodes = complete(buildLeaves(Array(4).fill(1)));
    const state = stateOf(nodes, 4, [
      'n0',
      'n1',
      'n2',
      'n3',
      'n0-1',
      'n2-3',
    ]);
    const meter = createMeter({ defaultSummary: 1 });
    expect(
      ids(
        selectVisible(
          state,
          4,
          config({ visibleSummaries: 1, extraOriginalTokens: 1_000 }),
          meter,
        ),
      ),
    ).toEqual(['n0-3']);
    expect(meter.calls).toEqual({ step: 0, summary: 0 });
  });

  test('keeps a selected parent and never its descendants', () => {
    const nodes = complete(buildLeaves([1, 1]));
    const state = stateOf(nodes, 2, ['n0', 'n1']);
    const meter = createMeter({ defaultSummary: 1 });
    expect(ids(selectVisible(state, 2, config({ visibleSummaries: 1 }), meter))).toEqual([
      'n0-1',
    ]);
    expect(meter.calls.step).toBe(0);
  });

  test('expands a missing selected parent after choosing the cover', () => {
    const nodes = complete(buildLeaves(Array(8).fill(1)));
    const state = stateOf(
      nodes.filter(
        (node) => node.id !== 'n6-7' && node.id !== 'n4-7' && node.id !== 'n0-7',
      ),
      8,
      [
        'n0',
        'n1',
        'n2',
        'n3',
        'n4',
        'n5',
        'n6',
        'n7',
        'n0-1',
        'n2-3',
        'n4-5',
      ],
    );
    const selected = selectVisible(
      state,
      8,
      config({ visibleSummaries: 3, extraOriginalTokens: 0 }),
      createMeter(),
    );
    expect(ids(selected)).toEqual(['n0-3', 'n4-5', 'n6', 'n7']);
  });

  test('spends logical slots before materializing missing parents', () => {
    const nodes = complete(buildLeaves(Array(8).fill(1)));
    const state = stateOf(
      nodes.filter((node) => node.id !== 'n0-3' && node.id !== 'n0-7'),
      8,
      [
        'n0',
        'n1',
        'n2',
        'n3',
        'n4',
        'n5',
        'n6',
        'n7',
        'n0-1',
        'n2-3',
        'n4-5',
        'n6-7',
      ],
    );
    const selected = selectVisible(
      state,
      8,
      config({ visibleSummaries: 3, extraOriginalTokens: 0 }),
      createMeter(),
    );
    expect(ids(selected)).toEqual(['n0-1', 'n2-3', 'n4-7']);
  });

  test('descends through missing parents instead of dropping history', () => {
    const leaves = buildLeaves([1, 1, 1, 1]);
    const partial = [...leaves];
    partial.push({
      id: 'n2-3',
      start: 2,
      end: 3,
      level: 2,
      summary: 'parent n2-3',
      children: ['n2', 'n3'],
    });
    const state = stateOf(partial, 4, ['n0', 'n1', 'n2', 'n3']);
    const selected = selectVisible(
      state,
      4,
      config({ visibleSummaries: 1, extraOriginalTokens: 0 }),
      createMeter(),
    );
    expect(ids(selected)).toEqual(['n0', 'n1', 'n2-3']);
  });

  test('keeps chronological order when parents are available', () => {
    const nodes = complete(buildLeaves(Array(8).fill(1)));
    const state = stateOf(nodes, 8, [
      'n0',
      'n1',
      'n2',
      'n3',
      'n4',
      'n5',
      'n6',
      'n7',
      'n0-1',
      'n2-3',
      'n4-5',
      'n6-7',
    ]);
    expect(
      ids(
        selectVisible(
          state,
          8,
          config({ visibleSummaries: 3, extraOriginalTokens: 0 }),
          createMeter(),
        ),
      ),
    ).toEqual(['n0-3', 'n4-5', 'n6-7']);
  });
});

describe('forceThreshold', () => {
  test('takes a share of the input budget below the absolute cap', () => {
    expect(forceThreshold(100_000)).toBe(90_000);
    expect(forceThreshold(128_000)).toBe(115_200);
    expect(forceThreshold(200_000)).toBe(180_000);
  });

  test('stops at the absolute forced cap', () => {
    expect(forceThreshold(256_000)).toBe(192_000);
    expect(forceThreshold(400_000)).toBe(192_000);
  });
});

describe('prepareView', () => {
  test('rebuilds on the first view and displays summaries', () => {
    const events = timeline(6);
    const ops = [leafOp('n0', 0, 2), leafOp('n1', 3, 5)];
    const { state, view } = run(ops, events, undefined);
    expect(view.rebuiltBy).toBe('initial');
    expect(ids(state.visible)).toEqual(['n0', 'n1']);
    expect(state.reminders).toEqual([]);
    expect(noticeSteps(view)).toEqual([]);
  });

  test('reuses the displayed history on a plain next request', () => {
    const events = timeline(6);
    const ops = [leafOp('n0', 0, 2)];
    const first = run(ops, events, undefined);
    const second = run(ops, events, first.view, { now: 10 * 60_000 });
    expect(second.view.rebuiltBy).toBe('initial');
    expect(ids(second.state.visible)).toEqual(['n0']);
    expect(second.state.visible[0]!.summary).toBe('summary n0');
  });

  test('reuses selected originals without measuring them again', () => {
    const events = timeline(3);
    const ops = [leafOp('n0', 0, 0), leafOp('n1', 1, 1), leafOp('n2', 2, 2)];
    const firstMeter = createMeter({ summaries: { n0: 10, n1: 10, n2: 10 } });
    const first = run(
      ops,
      events,
      undefined,
      {},
      config({ extraOriginalTokens: 90 }),
      firstMeter,
    );
    expect(ids(first.state.visible)).toEqual(['n0', 'n1']);

    const later = createMeter();
    const reused = run(
      ops,
      events,
      first.view,
      {},
      config({ extraOriginalTokens: 1_000_000, retentionHorizon: 2 }),
      later,
    );
    expect(reused.view.rebuiltBy).toBe('initial');
    expect(ids(reused.state.visible)).toEqual(['n0', 'n1']);
    expect(later.calls).toEqual({ step: 0, summary: 0 });
  });

  test('does not reopen collapsed summaries when a manual rebuild raises the budget', () => {
    const events = timeline(3);
    const ops = [leafOp('n0', 0, 0), leafOp('n1', 1, 1), leafOp('n2', 2, 2)];
    const first = run(
      ops,
      events,
      undefined,
      {},
      config({ extraOriginalTokens: 90 }),
      createMeter({ summaries: { n0: 10, n1: 10, n2: 10 } }),
    );
    const manual = run(
      ops,
      events,
      first.view,
      { now: 1_000, manual: true },
      config({ extraOriginalTokens: 1_000_000 }),
      createMeter(),
    );
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(ids(manual.state.visible)).toEqual(['n0', 'n1']);
  });

  test('chooses the same originals for a manual and an automatic rebuild', () => {
    const events = timeline(40);
    const first = run([], events, undefined);
    const leaves = [
      leafOp('n0', 0, 0),
      leafOp('n1', 1, 1),
      leafOp('n2', 2, 2),
      leafOp('n3', 3, 3),
    ];
    const viewConfig = config({ extraOriginalTokens: 160 });
    const summaries = { n0: 20, n1: 20, n2: 20, n3: 20 };
    const auto = run(
      leaves,
      events,
      first.view,
      { model: 'provider/other', now: 1_000 },
      viewConfig,
      createMeter({ summaries }),
    );
    const manual = run(
      leaves,
      events,
      first.view,
      { now: 1_000, manual: true },
      viewConfig,
      createMeter({ summaries }),
    );
    expect(auto.view.rebuiltBy).toBe('model');
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(ids(auto.state.visible)).toEqual(['n0', 'n1']);
    expect(ids(manual.state.visible)).toEqual(ids(auto.state.visible));
  });

  test('keeps a previous display loadable through JSON', () => {
    const events = timeline(4);
    const ops = [leafOp('n0', 0, 3)];
    const { view } = run(ops, events, undefined);
    const loaded = JSON.parse(JSON.stringify(view)) as ViewCheckpoint;
    const state = stateFrom(ops, events);
    applyView(state, loaded);
    expect(ids(state.visible)).toEqual(['n0']);
    expect(state.reminders).toEqual([...view.reminders]);
  });

  test('clears a prepared display when applied without a checkpoint', () => {
    const node = leaf(0, 0, 3);
    const state = stateOf([node], 4);
    state.visible = [node];
    state.reminders = [{ after: 0, text: 'reminder' }];
    applyView(state, undefined);
    expect(state.visible).toEqual([]);
    expect(state.reminders).toEqual([]);
  });

  test('applyView only restores display and never triggers a rebuild', () => {
    const events = timeline(4);
    const ops = [leafOp('n0', 0, 3)];
    const { view } = run(ops, events, undefined);
    const state = stateFrom(ops, events);
    rename(state, 'n0', 'revised text');
    applyView(state, view);
    expect(state.visible[0]!.summary).toBe('summary n0');
    expect(state.reminders).toEqual([...view.reminders]);
  });

  test('counts a real response display for pending work but a manual one only when sent', () => {
    const events = timeline(4);
    const n0 = leafOp('n0', 0, 1);
    const n1 = leafOp('n1', 2, 3);
    const n2 = leafOp('n2', 4, 5);
    const n3 = leafOp('n3', 6, 7);
    const left = mergeOp('n0-1', n0.node, n1.node);
    const right = mergeOp('n2-3', n2.node, n3.node);
    const ops = [n0, n1, n2, n3, left, right];
    const state = stateFrom(ops, events);
    state.visibleBudget = 1;
    const rebuilt: ViewCheckpoint = {
      version: 2,
      model: 'provider/model',
      timestamp: 0,
      consumedSteps: 4,
      threshold: 96_000,
      stage: 0,
      forceThreshold: 115_200,
      visible: [left.node, right.node],
      reminders: [],
      displayed: [],
      protectedUsers: [],
      awaitingUsage: false,
      usageFloor: 4,
      reminderAnchor: 4,
      operations: ops.length,
      rebuiltBy: 'initial',
    };

    applyView(state, rebuilt);
    expect([...(state.displayed ?? [])].sort()).toEqual(['n0-1', 'n2-3']);
    expect(pendingMerges(state)).toEqual([['n0-1', 'n2-3', 'n0-3']]);

    applyView(state, { ...rebuilt, rebuiltBy: 'manual' });
    expect(state.displayed).toEqual(new Set());
    expect(pendingMerges(state)).toEqual([]);
  });

  test('reuses the display after exactly 72 hours', () => {
    const events = timeline(10);
    const base = [leafOp('n0', 0, 2), leafOp('n1', 3, 9)];
    const { view: first } = run(base, events, undefined, { now: 0 });
    const ops = [...base, revisionOp(base[1]!.node, 'r9', 'revised text')];
    const boundary = run(ops, events, first, { now: 72 * HOUR });
    expect(boundary.view.rebuiltBy).toBe('initial');
    expect(noticeSteps(boundary.view)).toEqual([]);
    expect(boundary.state.visible[1]!.summary).toBe('summary n1');
    const past = run(ops, events, first, { now: 72 * HOUR + 1 });
    expect(past.view.rebuiltBy).toBe('resume');
    expect(noticeSteps(past.view)).toEqual([9]);
    expect(past.state.visible[1]!.summary).toBe('revised text');
  });

  test('rebuilds when the model changes even far below the threshold', () => {
    const events = timeline(4);
    const base = leafOp('n0', 0, 3);
    const { view: first } = run([base], events, undefined, { model: 'provider/a' });
    const ops = [base, revisionOp(base.node, 'r3', 'revised text')];
    const switched = run(ops, events, first, {
      model: 'provider/b',
      now: 60_000,
      estimatedTokens: 1_000,
    });
    expect(switched.view.rebuiltBy).toBe('model');
    expect(noticeSteps(switched.view)).toEqual([3]);
    expect(switched.state.visible[0]!.summary).toBe('revised text');
  });

  test('rebuilds a cold request whose estimate already reaches the force threshold', () => {
    const { view } = run([], timeline(10), undefined, { estimatedTokens: 115_200 });
    expect(view.rebuiltBy).toBe('forced');
    expect(noticeSteps(view)).toEqual([9]);
    expect(reminderSteps(view)).toEqual([]);
    expect(view.stage).toBe(0);
    expect(view.awaitingUsage).toBe(true);
    expect(view.usageFloor).toBe(10);
    expect(view.forceThreshold).toBe(115_200);
  });

  test('honors an agent rebuild request before the first display', () => {
    const { view } = run([], timeline(4), undefined, { agent: true });
    expect(view.rebuiltBy).toBe('agent');
    expect(noticeSteps(view)).toEqual([3]);
    expect(view.stage).toBe(0);
    expect(view.awaitingUsage).toBe(true);
  });

  test('warns on a cold estimate between the reminder and force thresholds', () => {
    const { view } = run([], timeline(10), undefined, { estimatedTokens: 105_600 });
    expect(view.rebuiltBy).toBe('initial');
    expect(noticeSteps(view)).toEqual([]);
    expect(reminderSteps(view)).toEqual([9]);
    expect(view.reminders).toHaveLength(1);
    expect(view.reminders[0]!.atGapEnd).toBe(true);
    expect(view.reminders[0]!.text).toContain('Context: 105,600 tokens');
    expect(view.reminders[0]!.text).toContain(prompts.rebuildHint(2, 115_200));
    expect(view.stage).toBe(2);
    expect(view.awaitingUsage).toBe(true);

    const empty = run([], [], undefined, { estimatedTokens: 105_600 });
    expect(reminderSteps(empty.view)).toEqual([-1]);
    expect(empty.view.reminders[0]!.atGapEnd).toBe(true);
    expect(empty.view.stage).toBe(2);
  });

  test('shows no reminder on a low cold estimate', () => {
    const { view } = run([], timeline(3), undefined);
    expect(view.rebuiltBy).toBe('initial');
    expect(view.reminders).toEqual([]);
    expect(view.stage).toBe(0);
    expect(view.awaitingUsage).toBe(true);
    expect(view.usageFloor).toBe(3);
    expect(view.forceThreshold).toBe(115_200);
  });

  test('reminds at each stage point without rebuilding below the force threshold', () => {
    const { view: base, events } = settled();
    const below = run([], events, base, { now: 2_000, estimatedTokens: 95_999 });
    expect(below.view.stage).toBe(0);
    expect(reminderSteps(below.view)).toEqual([]);
    let view = below.view;
    const points = [96_000, 105_600, 110_400, 112_800];
    const labels = ['96,000', '105,600', '110,400', '112,800'];
    points.forEach((estimatedTokens, index) => {
      const next = run([], events, view, { now: 3_000 + index, estimatedTokens });
      expect(next.view.rebuiltBy).toBe('initial');
      expect(next.view.stage).toBe(index + 1);
      expect(reminderSteps(next.view)).toHaveLength(index + 1);
      expect(noticeSteps(next.view)).toEqual([]);
      const text = reminderTexts(next.view)[index]!;
      expect(text).toContain(prompts.rebuildHint(index + 1, 115_200));
      expect(text).toContain(`Context: ${labels[index]} tokens`);
      const last = next.view.reminders[next.view.reminders.length - 1]!;
      expect(last.atGapEnd).toBe(true);
      view = next.view;
    });
  });

  test('skips to the highest reached stage and emits it only once', () => {
    const { view: base, events } = settled({ inputBudget: 256_000 });
    const jumped = run([], events, base, {
      now: 2_000,
      inputBudget: 256_000,
      estimatedTokens: 178_000,
    });
    expect(jumped.view.rebuiltBy).toBe('initial');
    expect(jumped.view.stage).toBe(3);
    expect(reminderSteps(jumped.view)).toEqual([10]);
    expect(reminderTexts(jumped.view)).toHaveLength(1);
    expect(reminderTexts(jumped.view)[0]).toContain(prompts.rebuildHint(3, 192_000));
    expect(reminderTexts(jumped.view)[0]).not.toContain(prompts.rebuildHint(2, 192_000));
    expect(reminderTexts(jumped.view)[0]).not.toContain(prompts.rebuildHint(4, 192_000));
    const again = run([], events, jumped.view, {
      now: 3_000,
      inputBudget: 256_000,
      estimatedTokens: 178_000,
    });
    expect(again.view.stage).toBe(3);
    expect(again.view.reminders).toEqual(jumped.view.reminders);
    expect(Object.isFrozen(again.view.reminders[0]!)).toBe(true);
    const below = run([], events, again.view, {
      now: 4_000,
      inputBudget: 256_000,
      estimatedTokens: 110_400,
    });
    expect(below.view.stage).toBe(3);
    expect(below.view.reminders).toEqual(jumped.view.reminders);
    const final = run([], events, below.view, {
      now: 5_000,
      inputBudget: 256_000,
      estimatedTokens: 184_000,
    });
    expect(final.view.stage).toBe(4);
    expect(reminderSteps(final.view)).toEqual([10, 10]);
    expect(reminderTexts(final.view)[1]).toContain(prompts.rebuildHint(4, 192_000));
  });

  test('keeps earlier stage markers through ordinary requests', () => {
    const { view: base, events } = settled();
    const stage1 = run([], events, base, { now: 2_000, estimatedTokens: 96_000 });
    expect(reminderTexts(stage1.view)).toHaveLength(1);
    const again = run([], events, stage1.view, { now: 3_000, estimatedTokens: 96_000 });
    expect(again.view.stage).toBe(1);
    expect(reminderTexts(again.view)).toEqual(reminderTexts(stage1.view));
  });

  test('does not reset stage progress for summary writes', () => {
    const { view: base, events } = settled();
    const stage1 = run([], events, base, { now: 2_000, estimatedTokens: 96_000 });
    const leaf = leafOp('n0', 0, 9, 'r10');
    const created = run([leaf], events, stage1.view, { now: 3_000, estimatedTokens: 100_000 });
    expect(created.view.stage).toBe(1);
    expect(reminderSteps(created.view)).toHaveLength(1);
    const ops = [leaf, revisionOp(leaf.node, 'r10', 'revised')];
    const revised = run(ops, events, created.view, { now: 4_000, estimatedTokens: 100_000 });
    expect(revised.view.stage).toBe(1);
    expect(reminderSteps(revised.view)).toHaveLength(1);
    const stage2 = run(ops, events, revised.view, { now: 5_000, estimatedTokens: 105_600 });
    expect(stage2.view.stage).toBe(2);
    expect(reminderSteps(stage2.view)).toHaveLength(2);
  });

  test('clears stage progress and staged reminders on a manual rebuild', () => {
    const { view: base, events } = settled();
    const stage1 = run([], events, base, { now: 2_000, estimatedTokens: 96_000 });
    const stage2 = run([], events, stage1.view, { now: 3_000, estimatedTokens: 105_600 });
    expect(reminderSteps(stage2.view)).toHaveLength(2);
    const manual = run([], events, stage2.view, {
      now: 4_000,
      estimatedTokens: 105_600,
      manual: true,
    });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(manual.view.stage).toBe(0);
    expect(manual.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    expect(noticeSteps(manual.view)).toEqual([10]);
    expect(manual.view.awaitingUsage).toBe(true);
    const fresh = timeline(12, { 10: 50_000, 11: 50_000 });
    const next = run([], fresh, manual.view, { now: 5_000, estimatedTokens: 96_000 });
    expect(next.view.stage).toBe(1);
    expect(next.view.rebuiltBy).toBe('manual');
    expect(reminderSteps(next.view)).toEqual([11]);
    expect(noticeSteps(next.view)).toEqual([10]);
  });

  test('forces at the exact threshold and warns one token below', () => {
    const { view: base, events } = settled({ inputBudget: 200_000 });
    const below = run([], events, base, {
      now: 2_000,
      inputBudget: 200_000,
      estimatedTokens: 179_999,
    });
    expect(below.view.rebuiltBy).toBe('initial');
    expect(below.view.stage).toBe(4);
    expect(noticeSteps(below.view)).toEqual([]);
    const at = run([], events, below.view, {
      now: 3_000,
      inputBudget: 200_000,
      estimatedTokens: 180_000,
    });
    expect(at.view.rebuiltBy).toBe('forced');
    expect(noticeSteps(at.view)).toEqual([10]);
    expect(at.view.stage).toBe(0);
    expect(at.view.forceThreshold).toBe(180_000);
    expect(at.view.threshold).toBe(128_000);
  });

  test('stops forcing at the absolute cap even for a larger window', () => {
    const { view: base, events } = settled({ inputBudget: 400_000 });
    const below = run([], events, base, {
      now: 2_000,
      inputBudget: 400_000,
      estimatedTokens: 191_999,
    });
    expect(below.view.rebuiltBy).toBe('initial');
    expect(below.view.stage).toBe(4);
    const at = run([], events, below.view, {
      now: 3_000,
      inputBudget: 400_000,
      estimatedTokens: 192_000,
    });
    expect(at.view.rebuiltBy).toBe('forced');
    expect(at.view.forceThreshold).toBe(192_000);
    expect(at.view.threshold).toBe(128_000);
  });

  test('compares fractional stage and force levels a whole token at a time', () => {
    const budget = 128_001;
    const below = run([], timeline(10), undefined, {
      inputBudget: budget,
      estimatedTokens: 96_000,
    });
    expect(below.view.threshold).toBeCloseTo(96_000.75);
    expect(below.view.forceThreshold).toBeCloseTo(115_200.9);
    expect(below.view.stage).toBe(0);

    const levels: Array<[number, number]> = [
      [96_001, 1],
      [105_600, 1],
      [105_601, 2],
      [110_400, 2],
      [110_401, 3],
      [112_800, 3],
      [112_801, 4],
    ];
    for (const [estimatedTokens, stage] of levels) {
      const { view } = run([], timeline(10), undefined, {
        inputBudget: budget,
        estimatedTokens,
      });
      expect(view.rebuiltBy).toBe('initial');
      expect(view.stage).toBe(stage);
    }

    const gap = run([], timeline(10), undefined, {
      inputBudget: budget,
      estimatedTokens: 115_200,
    });
    expect(gap.view.rebuiltBy).toBe('initial');
    expect(gap.view.stage).toBe(4);
    expect(reminderTexts(gap.view)).toHaveLength(1);

    const at = run([], timeline(10), undefined, {
      inputBudget: budget,
      estimatedTokens: 115_201,
    });
    expect(at.view.rebuiltBy).toBe('forced');
    expect(at.view.forceThreshold).toBeCloseTo(115_200.9);
  });

  test('forces without staged reminders when the reminder point is not below the force point', () => {
    const viewConfig = config({ thresholdRatio: 1, thresholdTokens: 1_000_000 });
    const { view: base, events } = settled({}, 10, viewConfig);
    const below = run([], events, base, { now: 2_000, estimatedTokens: 115_199 }, viewConfig);
    expect(below.view.rebuiltBy).toBe('initial');
    expect(below.view.stage).toBe(0);
    expect(reminderSteps(below.view)).toEqual([]);
    const at = run([], events, below.view, { now: 3_000, estimatedTokens: 115_200 }, viewConfig);
    expect(at.view.rebuiltBy).toBe('forced');
    expect(noticeSteps(at.view)).toEqual([10]);
    expect(at.view.threshold).toBe(128_000);
    expect(at.view.forceThreshold).toBe(115_200);
  });

  test('never turns a high estimate into an automatic rebuild', () => {
    const initial = run([], timeline(24), undefined).view;
    const leaves = Array.from({ length: 8 }, (_, index) =>
      leafOp(`n${index}`, index * 3, index * 3 + 2, `r${index * 3 + 2}`),
    );
    const stored = new Map(leaves.map((op) => [op.node.id, op.node]));
    const ops = [
      ...leaves,
      mergeWith(stored, 'n0', 'n1', 'r23'),
      mergeWith(stored, 'n2', 'n3', 'r23'),
      mergeWith(stored, 'n4', 'n5', 'r23'),
      mergeWith(stored, 'n6', 'n7', 'r23'),
      mergeWith(stored, 'n0-1', 'n2-3', 'r23'),
      mergeWith(stored, 'n4-5', 'n6-7', 'r23'),
    ];
    const events = timeline(25, { 24: 1_000 });
    const base = run(ops, events, initial, { now: 1_000, inputBudget: 200_000 });
    expect(base.state.nodes.has('n0-7')).toBe(false);
    let view = base.view;
    for (const now of [2_000, 3_000, 4_000]) {
      const next = run(ops, events, view, {
        now,
        inputBudget: 200_000,
        estimatedTokens: 179_999,
      });
      expect(next.view.rebuiltBy).toBe('initial');
      expect(noticeSteps(next.view)).toEqual([]);
      view = next.view;
    }
    expect(view.stage).toBe(4);
    expect(reminderSteps(view)).toEqual([24]);
    expect(reminderTexts(view)).toHaveLength(1);
    expect(reminderTexts(view)[0]).toContain(prompts.rebuildHint(4, 180_000));
  });

  test('rebuilds for an agent request below every automatic trigger', () => {
    const events = timeline(10);
    const base = leafOp('n0', 0, 9);
    const first = run([base], events, undefined);
    const ops = [base, revisionOp(base.node, 'r9', 'revised text')];
    const agent = run(ops, events, first.view, {
      now: 1_000,
      estimatedTokens: 1_000,
      agent: true,
    });
    expect(agent.view.rebuiltBy).toBe('agent');
    expect(noticeSteps(agent.view)).toEqual([9]);
    expect(agent.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    expect(agent.view.stage).toBe(0);
    expect(agent.view.awaitingUsage).toBe(true);
    expect(agent.view.usageFloor).toBe(10);
    expect(agent.state.visible[0]!.summary).toBe('revised text');
    const reused = run(ops, events, agent.view, { now: 2_000 });
    expect(reused.view.rebuiltBy).toBe('agent');
    expect(reused.view.reminders).toEqual(agent.view.reminders);
    expect(noticeSteps(reused.view)).toEqual([9]);
  });

  test('lets other rebuild triggers win over an agent request', () => {
    const { view: base, events } = settled();
    const forced = run([], events, base, {
      now: 2_000,
      estimatedTokens: 115_200,
      agent: true,
    });
    expect(forced.view.rebuiltBy).toBe('forced');
    expect(noticeSteps(forced.view)).toEqual([10]);
    const manual = run([], events, base, { now: 2_000, manual: true, agent: true });
    expect(manual.view.rebuiltBy).toBe('manual');
    const manualForced = run([], events, base, {
      now: 2_000,
      estimatedTokens: 115_200,
      manual: true,
    });
    expect(manualForced.view.rebuiltBy).toBe('manual');
    const model = run([], events, base, {
      now: 2_000,
      model: 'provider/other',
      agent: true,
    });
    expect(model.view.rebuiltBy).toBe('model');
    expect(noticeSteps(model.view)).toEqual([10]);
    const idle = run([], events, base, {
      now: base.timestamp + 72 * HOUR + 1,
      agent: true,
    });
    expect(idle.view.rebuiltBy).toBe('resume');
    const cold = run([], timeline(3), undefined, {
      estimatedTokens: 115_200,
      agent: true,
    });
    expect(cold.view.rebuiltBy).toBe('forced');
  });

  test('clears staged reminders when an agent rebuilds', () => {
    const { view: base, events } = settled();
    const stage1 = run([], events, base, { now: 2_000, estimatedTokens: 96_000 });
    const stage2 = run([], events, stage1.view, { now: 3_000, estimatedTokens: 105_600 });
    expect(reminderSteps(stage2.view)).toHaveLength(2);
    const agent = run([], events, stage2.view, {
      now: 4_000,
      estimatedTokens: 105_600,
      agent: true,
    });
    expect(agent.view.rebuiltBy).toBe('agent');
    expect(agent.view.stage).toBe(0);
    expect(agent.view.awaitingUsage).toBe(true);
    expect(agent.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);

    const again = run([], events, agent.view, {
      now: 5_000,
      estimatedTokens: 105_600,
      agent: true,
    });
    expect(again.view.rebuiltBy).toBe('agent');
    expect(again.view.awaitingUsage).toBe(true);
    expect(again.view.usageFloor).toBe(11);
    expect(noticeSteps(again.view)).toEqual([10]);
    expect(reminderSteps(again.view)).toEqual([]);
    expect(again.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
  });

  test('waits for fresh usage before forcing again and warns while it waits', () => {
    const { view: base, events } = settled();
    const forced = run([], events, base, { now: 2_000, estimatedTokens: 115_200 });
    expect(forced.view.rebuiltBy).toBe('forced');
    expect(forced.view.awaitingUsage).toBe(true);
    expect(forced.view.usageFloor).toBe(11);
    expect(forced.view.stage).toBe(0);
    expect(forced.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    const stale = run([], events, forced.view, { now: 3_000, estimatedTokens: 115_200 });
    expect(stale.view.rebuiltBy).toBe('forced');
    expect(stale.view.awaitingUsage).toBe(true);
    expect(stale.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    const seen = timeline(12, { 10: 50_000, 11: 50_000 });
    const warned = run([], seen, stale.view, { now: 4_000, estimatedTokens: 112_800 });
    expect(warned.view.rebuiltBy).toBe('forced');
    expect(warned.view.awaitingUsage).toBe(false);
    expect(warned.view.stage).toBe(4);
    expect(reminderSteps(warned.view)).toEqual([11]);
    const again = run([], seen, warned.view, { now: 5_000, estimatedTokens: 115_200 });
    expect(again.view.rebuiltBy).toBe('forced');
    expect(again.view.stage).toBe(0);
    expect(again.view.awaitingUsage).toBe(true);
    expect(again.view.usageFloor).toBe(12);
    expect(again.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    expect(noticeSteps(again.view)).toEqual([11]);
  });

  test('clears stage progress when a resume rebuilds', () => {
    const { view: base, events } = settled();
    const stage1 = run([], events, base, { now: 2_000, estimatedTokens: 96_000 });
    const resumed = run([], timeline(12, { 11: 50_000 }), stage1.view, {
      now: stage1.view.timestamp + 72 * HOUR + 1,
      estimatedTokens: 1_000,
    });
    expect(resumed.view.rebuiltBy).toBe('resume');
    expect(resumed.view.stage).toBe(0);
    expect(resumed.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    expect(noticeSteps(resumed.view)).toEqual([11]);
  });

  test('reminds every 25 completed steps without a new leaf summary', () => {
    const { view: initial } = run([], timeline(0), undefined);
    const at24 = run([], timeline(24, { 23: 1_000 }), initial, { now: 1_000 });
    expect(reminderSteps(at24.view)).toEqual([]);
    const at25 = run([], timeline(25, { 24: 1_000 }), at24.view, { now: 2_000 });
    expect(reminderSteps(at25.view)).toEqual([24]);
    const text = reminderTexts(at25.view)[0]!;
    expect(text).toBe([
      '<context-reminder>',
      `${prompts.contextLabel} 0 ${prompts.tokenUnit}`,
      `${prompts.visibleSummariesLabel} 0`,
      `${prompts.nextStepLabel} s25`,
      '',
      prompts.hint,
      '</context-reminder>',
    ].join('\n'));
    expect(text).not.toContain('`ctx_rebuild`');
    expect(at25.view.reminders[0]!.atGapEnd).toBeUndefined();
    const at50 = run([], timeline(50, { 49: 1_000 }), at25.view, { now: 3_000 });
    expect(reminderSteps(at50.view)).toEqual([24, 49]);
  });

  test('includes pending leaf merges in a periodic reminder', () => {
    const ops = [
      leafOp('n0', 0, 9, 'r9'),
      leafOp('n1', 10, 19, 'r19'),
      leafOp('n2', 20, 29, 'r29'),
      leafOp('n3', 30, 39, 'r39'),
    ];
    const { view: first } = run(ops, timeline(40), undefined);
    const { view } = run(ops, timeline(80, { 79: 1_000 }), first, { now: 1_000 });
    expect(reminderSteps(view)).toEqual([79]);
    const text = reminderTexts(view)[0]!;
    const leafOne = prompts.merge('n0', 'n1');
    const leafTwo = prompts.merge('n2', 'n3');
    expect(text).toContain(`${prompts.pendingLabel}\n${leafOne}\n${leafTwo}`);
    expect(text.indexOf(leafOne)).toBeLessThan(text.indexOf(leafTwo));
    expect(text.split(leafOne)).toHaveLength(2);
    expect(text.split(leafTwo)).toHaveLength(2);
    expect(text).not.toContain('n0-1');
    expect(text).not.toContain('n2-3');
    expect(text).toContain('`ctx_note`');
    expect(text).not.toContain('→');
    expect(text).toContain(`${prompts.hint}\n${prompts.mergeHint}`);
  });

  test('includes the higher merge in a staged reminder', () => {
    const events = timeline(20);
    const n0 = leafOp('n0', 0, 4, 'r9');
    const n1 = leafOp('n1', 5, 9, 'r9');
    const n2 = leafOp('n2', 10, 14, 'r19');
    const n3 = leafOp('n3', 15, 19, 'r19');
    const ops = [
      n0,
      n1,
      n2,
      n3,
      mergeOp('n0-1', n0.node, n1.node, 'r9'),
      mergeOp('n2-3', n2.node, n3.node, 'r19'),
    ];
    const tight = config({ ...TIGHT, visibleSummaries: 1 });
    const initial = stateFrom(ops, events);
    initial.displayed = new Set(
      ops.filter(op => op.node.level === 1).map(op => op.node.id),
    );
    const first = prepareView(
      initial,
      events,
      ops,
      undefined,
      request({ now: 0 }),
      tight,
      createMeter(),
    );
    expect(ids(first.visible)).toEqual(['n0-1', 'n2-3']);
    const nextEvents = timeline(21, { 20: 50_000 });
    const nextState = stateFrom(ops, nextEvents);
    const view = prepareView(
      nextState,
      nextEvents,
      ops,
      first,
      request({ now: 1_000, estimatedTokens: 96_000 }),
      tight,
      createMeter(),
    );
    expect(view.stage).toBe(1);
    expect(reminderSteps(view)).toEqual([20]);
    const text = reminderTexts(view)[0]!;
    const higher = prompts.merge('n0-1', 'n2-3');
    expect(text).toContain(`${prompts.pendingLabel}\n${higher}`);
    expect(text.split(higher)).toHaveLength(2);
    expect(text).not.toContain('n0-3');
    expect(text).not.toContain(prompts.pendingSummariesLabel);
    expect(text).toContain('`ctx_note`');
    expect(text).toContain('`ctx_rebuild`');
    expect(text).not.toContain('→');
    expect(text).toContain(prompts.rebuildHint(1, 115_200));
    expect(text).toContain(`Context: 96,000 tokens`);
    expect(text.startsWith('<context-reminder>\n')).toBe(true);
    expect(text.endsWith(`\n\n${prompts.rebuildHint(1, 115_200)}\n</context-reminder>`)).toBe(
      true,
    );
  });

  test('lists pending ranges in a staged reminder', () => {
    const { view: base, events } = settled({}, 30);
    const ops = [pendingOp(21, 25), pendingOp(13, 20)];
    const { view } = runChanges(ops, events, base, { now: 2_000, estimatedTokens: 96_000 });
    expect(view.stage).toBe(1);
    const text = reminderTexts(view)[0]!;
    expect(text).toContain(
      `${prompts.nextStepLabel} s0\n\n${prompts.pendingSummariesLabel}\ns13-20\ns21-25`,
    );
    expect(text).toContain('Context: 96,000 tokens');
    expect(text.endsWith(`\n\n${prompts.rebuildHint(1, 115_200)}\n</context-reminder>`)).toBe(
      true,
    );
  });

  test('lists pending ranges in a periodic reminder', () => {
    const ops = [pendingOp(21, 25), pendingOp(13, 20)];
    const { view: initial } = run([], timeline(0), undefined);
    const { view } = runChanges(ops, timeline(40, { 39: 1_000 }), initial, { now: 1_000 });
    expect(reminderSteps(view)).toEqual([39]);
    const text = reminderTexts(view)[0]!;
    expect(text).toContain(
      `${prompts.nextStepLabel} s0\n\n${prompts.pendingSummariesLabel}\ns13-20\ns21-25`,
    );
    expect(text).not.toContain('pending s13');
    expect(text).toContain(prompts.hint);
  });

  test('does not backfill a periodic reminder onto an existing session', () => {
    const { view: first } = run([], timeline(30), undefined);
    expect(first.reminderAnchor).toBe(30);
    const next = run([], timeline(40, { 39: 1_000 }), first, { now: 1_000 });
    expect(reminderSteps(next.view)).toEqual([]);
  });

  test('restarts the periodic count after a leaf summary', () => {
    const { view: initial } = run([], timeline(0), undefined);
    const leaf = leafOp('n0', 0, 18, 'r19');
    const created = run([leaf], timeline(20, { 19: 1_000 }), initial, { now: 1_000 });
    expect(created.view.reminderAnchor).toBe(20);
    const at44 = run([leaf], timeline(44, { 43: 1_000 }), created.view, { now: 2_000 });
    expect(reminderSteps(at44.view)).toEqual([]);
    const at45 = run([leaf], timeline(45, { 44: 1_000 }), at44.view, { now: 3_000 });
    expect(reminderSteps(at45.view)).toEqual([44]);
  });

  test('does not restart the periodic count after a parent merge', () => {
    const { view: initial } = run([], timeline(0), undefined);
    const left = leafOp('n0', 0, 9, 'r19');
    const right = leafOp('n1', 10, 18, 'r19');
    const created = run([left, right], timeline(20, { 19: 1_000 }), initial, { now: 1_000 });
    expect(created.view.reminderAnchor).toBe(20);
    const ops = [left, right, mergeOp('n0-1', left.node, right.node, 'r30')];
    const merged = run(ops, timeline(31, { 30: 1_000 }), created.view, { now: 2_000 });
    expect(merged.view.reminderAnchor).toBe(20);
    const at45 = run(ops, timeline(45, { 44: 1_000 }), merged.view, { now: 3_000 });
    expect(reminderSteps(at45.view)).toEqual([44]);
  });

  test('does not restart the periodic count after a pending write', () => {
    const { view: initial } = run([], timeline(0), undefined);
    const ops = [pendingOp(13, 20, 'r19')];
    const staged = runChanges(ops, timeline(20, { 19: 1_000 }), initial, { now: 1_000 });
    expect(staged.view.reminderAnchor).toBe(0);
    expect(reminderSteps(staged.view)).toEqual([]);
    const due = runChanges(ops, timeline(25, { 24: 1_000 }), staged.view, { now: 2_000 });
    expect(due.view.reminderAnchor).toBe(25);
    expect(reminderSteps(due.view)).toEqual([24]);
  });

  test('keeps the periodic count when only a stage reminder fires', () => {
    const { view: initial } = run([], timeline(0), undefined);
    const events = timeline(11, { 10: 1_000 });
    const base = run([], events, initial, { now: 1_000 }).view;
    expect(base.reminderAnchor).toBe(0);
    const staged = run([], events, base, { now: 2_000, estimatedTokens: 96_000 });
    expect(staged.view.stage).toBe(1);
    expect(staged.view.reminderAnchor).toBe(0);
    expect(reminderSteps(staged.view)).toEqual([10]);
    const due = run([], timeline(25, { 24: 1_000 }), staged.view, { now: 3_000 });
    expect(reminderSteps(due.view)).toEqual([10, 24]);
  });

  test('emits only the staged reminder when a periodic reminder is due at the same time', () => {
    const { view: initial } = run([], timeline(0), undefined);
    const due = run([], timeline(25, { 24: 1_000 }), initial, {
      now: 1_000,
      estimatedTokens: 96_000,
    });
    expect(due.view.stage).toBe(1);
    expect(due.view.reminderAnchor).toBe(25);
    expect(reminderSteps(due.view)).toEqual([24]);
    expect(reminderTexts(due.view)).toHaveLength(1);
    expect(reminderTexts(due.view)[0]).toContain(prompts.rebuildHint(1, 115_200));
    const next = run([], timeline(26, { 25: 1_000 }), due.view, { now: 2_000 });
    expect(reminderSteps(next.view)).toEqual([24]);
    const later = run([], timeline(50, { 49: 1_000 }), next.view, { now: 3_000 });
    expect(reminderSteps(later.view)).toEqual([24, 49]);
  });

  test('applies the new model threshold when judging post-switch usage', () => {
    const events = timeline(10);
    const base = leafOp('n0', 0, 9);
    const first = run([base], events, undefined, {
      model: 'provider/a',
      inputBudget: 256_000,
    });
    const ops = [base, revisionOp(base.node, 'r9', 'revised text')];
    const switched = run(ops, events, first.view, {
      model: 'provider/b',
      inputBudget: 128_000,
      now: 1_000,
      estimatedTokens: 1_000,
    });
    expect(switched.view.rebuiltBy).toBe('model');
    expect(noticeSteps(switched.view)).toEqual([9]);
    expect(switched.state.visible[0]!.summary).toBe('revised text');
    const next = timeline(12, { 10: 100_000, 11: 100_000 });
    const warned = run(ops, next, switched.view, {
      model: 'provider/b',
      inputBudget: 128_000,
      now: 2_000,
      estimatedTokens: 100_000,
    });
    expect(warned.view.rebuiltBy).toBe('model');
    expect(warned.view.stage).toBe(1);
    expect(reminderSteps(warned.view)).toEqual([11]);
    expect(noticeSteps(warned.view)).toEqual([9]);
    const high = run(ops, next, warned.view, {
      model: 'provider/b',
      inputBudget: 128_000,
      now: 3_000,
      estimatedTokens: 115_200,
    });
    expect(high.view.rebuiltBy).toBe('forced');
    expect(high.view.threshold).toBe(96_000);
    expect(high.view.forceThreshold).toBe(115_200);
  });
});

describe('prepareView manual rebuild', () => {
  test('refreshes existing summaries below the threshold and keeps the real request timestamp', () => {
    const events = timeline(10);
    const base = leafOp('n0', 0, 9);
    const first = run([base], events, undefined, { now: 1_000_000 });
    const ops = [base, revisionOp(base.node, 'r9', 'revised text')];
    const manual = run(ops, events, first.view, {
      now: 2_000_000,
      estimatedTokens: 1_000,
      manual: true,
    });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(noticeSteps(manual.view)).toEqual([9]);
    expect(manual.view.timestamp).toBe(first.view.timestamp);
    expect(ids(manual.state.visible)).toEqual(['n0']);
    expect(manual.state.visible[0]!.summary).toBe('revised text');
    expect(manual.view.consumedSteps).toBe(10);
    expect(manual.view.stage).toBe(0);
    expect(manual.view.forceThreshold).toBe(115_200);
    expect(manual.view.awaitingUsage).toBe(true);
    expect(manual.view.usageFloor).toBe(10);
  });

  test('freezes the manual selection until the next rebuild', () => {
    const events = timeline(10);
    const base = leafOp('n0', 0, 9);
    const first = run([base], events, undefined);
    const revised = [base, revisionOp(base.node, 'r9', 'revised text')];
    const manual = run(revised, events, first.view, { now: 1_000, manual: true });
    expect(manual.state.visible[0]!.summary).toBe('revised text');
    expect(noticeSteps(manual.view)).toEqual([9]);
    const later = [...revised, revisionOp(base.node, 'r9', 'later text')];
    const reused = run(later, events, manual.view, { now: 2_000 });
    expect(reused.view.rebuiltBy).toBe('manual');
    expect(reused.state.visible[0]!.summary).toBe('revised text');
    expect(noticeSteps(reused.view)).toEqual([9]);
    const again = run(later, events, reused.view, { now: 3_000, manual: true });
    expect(again.view.rebuiltBy).toBe('manual');
    expect(noticeSteps(again.view)).toEqual([9]);
    expect(again.state.visible[0]!.summary).toBe('later text');
  });

  test('does not replay saved usage after a manual rebuild', () => {
    const base = leafOp('n0', 0, 9);
    const first = run([base], timeline(10), undefined);
    const events = timeline(11, { 10: 132_000 });
    const staged = run([base], events, first.view, { now: 1_000, estimatedTokens: 112_800 });
    expect(staged.view.awaitingUsage).toBe(false);
    expect(staged.view.stage).toBe(4);
    expect(reminderSteps(staged.view)).toEqual([10]);
    const manual = run([base], events, staged.view, {
      now: 2_000,
      estimatedTokens: 112_800,
      manual: true,
    });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(manual.view.stage).toBe(0);
    expect(manual.view.awaitingUsage).toBe(true);
    expect(manual.view.usageFloor).toBe(11);
    expect(noticeSteps(manual.view)).toEqual([10]);
    expect(reminderSteps(manual.view)).toEqual([]);
    expect(manual.state.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    const stale = run([base], events, manual.view, { now: 3_000, estimatedTokens: 112_800 });
    expect(stale.view.rebuiltBy).toBe('manual');
    expect(stale.view.stage).toBe(0);
    expect(stale.view.awaitingUsage).toBe(true);
    expect(reminderSteps(stale.view)).toEqual([]);
    expect(stale.state.reminders.map((reminder) => reminder.text)).toEqual([notice]);
  });

  test('applies fresh usage after a manual rebuild', () => {
    const base = leafOp('n0', 0, 9);
    const first = run([base], timeline(10), undefined);
    const seenEvents = timeline(11, { 10: 60_000 });
    const seen = run([base], seenEvents, first.view, { now: 1_000 });
    expect(seen.view.awaitingUsage).toBe(false);
    const manual = run([base], seenEvents, seen.view, {
      now: 2_000,
      estimatedTokens: 112_800,
      manual: true,
    });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(manual.view.stage).toBe(0);
    expect(manual.view.awaitingUsage).toBe(true);
    expect(manual.view.usageFloor).toBe(11);
    expect(noticeSteps(manual.view)).toEqual([10]);
    const high = timeline(12, { 10: 60_000, 11: 112_800 });
    const warned = run([base], high, manual.view, { now: 3_000, estimatedTokens: 112_800 });
    expect(warned.view.rebuiltBy).toBe('manual');
    expect(warned.view.stage).toBe(4);
    expect(reminderSteps(warned.view)).toEqual([11]);
    expect(noticeSteps(warned.view)).toEqual([10]);
    const forcedEvents = timeline(12, { 10: 60_000, 11: 132_000 });
    const forced = run([base], forcedEvents, manual.view, { now: 3_000, estimatedTokens: 115_200 });
    expect(forced.view.rebuiltBy).toBe('forced');
    expect(forced.view.stage).toBe(0);
    expect(forced.view.awaitingUsage).toBe(true);
    expect(noticeSteps(forced.view)).toEqual([11]);
    const low = timeline(12, { 10: 60_000, 11: 60_000 });
    const quiet = run([base], low, manual.view, { now: 3_000, estimatedTokens: 60_000 });
    expect(quiet.view.awaitingUsage).toBe(false);
    expect(quiet.view.stage).toBe(0);
    expect(reminderSteps(quiet.view)).toEqual([]);
    expect(noticeSteps(quiet.view)).toEqual([10]);
    expect(quiet.state.reminders.map((reminder) => reminder.text)).toEqual([notice]);
  });

  test('measures idle time from the last real request after a manual rebuild', () => {
    const events = timeline(10);
    const base = leafOp('n0', 0, 9);
    const first = run([base], events, undefined, { now: 0 });
    const manual = run([base], events, first.view, { now: 71 * HOUR, manual: true });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(manual.view.timestamp).toBe(0);
    const boundary = run([base], events, manual.view, { now: 72 * HOUR });
    expect(boundary.view.rebuiltBy).toBe('manual');
    const past = run([base], events, manual.view, { now: 72 * HOUR + 1 });
    expect(past.view.rebuiltBy).toBe('resume');
    const expired = run([base], events, first.view, { now: 80 * HOUR, manual: true });
    expect(expired.view.rebuiltBy).toBe('manual');
    expect(expired.view.timestamp).toBe(80 * HOUR);
    const reused = run([base], events, expired.view, { now: 152 * HOUR });
    expect(reused.view.rebuiltBy).toBe('manual');
  });

  test('applies the periodic reminder policy on a manual rebuild', () => {
    const first = run([], timeline(30), undefined);
    const manual = run([], timeline(70), first.view, { now: 1_000, manual: true });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(manual.view.reminders.map((reminder) => reminder.text)).toEqual([
      notice,
      expect.stringContaining('<context-reminder>'),
    ]);
    expect(manual.view.reminders[1]!.text).toContain(prompts.hint);
    expect(manual.view.reminders[1]!.text).not.toContain('`ctx_rebuild`');
    expect(noticeSteps(manual.view)).toEqual([69]);
    expect(reminderSteps(manual.view)).toEqual([69]);
    expect(manual.view.reminderAnchor).toBe(70);
    const later = run([], timeline(110), manual.view, { now: 2_000 });
    expect(noticeSteps(later.view)).toEqual([69]);
    expect(reminderSteps(later.view)).toEqual([69, 109]);
  });

  test('keeps one rebuild notice through reuse and replaces it on the next rebuild', () => {
    const first = run([], timeline(10), undefined);
    const manual = run([], timeline(10), first.view, { now: 1_000, manual: true });
    expect(manual.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    expect(Object.isFrozen(manual.view.reminders[0]!)).toBe(true);
    expect(noticeSteps(manual.view)).toEqual([9]);

    const reused = run([], timeline(10), manual.view, { now: 2_000 });
    expect(reused.view.rebuiltBy).toBe('manual');
    expect(reused.view.reminders).toEqual(manual.view.reminders);
    expect(noticeSteps(reused.view)).toEqual([9]);

    const grown = run([], timeline(20), manual.view, { now: 3_000 });
    expect(grown.view.rebuiltBy).toBe('manual');
    expect(noticeSteps(grown.view)).toEqual([9]);

    const again = run([], timeline(20), grown.view, { now: 4_000, manual: true });
    expect(again.view.rebuiltBy).toBe('manual');
    expect(again.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    expect(noticeSteps(again.view)).toEqual([19]);
  });

  test('places the notice at the start when no step has completed', () => {
    const first = run([], [], undefined);
    expect(first.view.rebuiltBy).toBe('initial');
    expect(noticeSteps(first.view)).toEqual([]);
    const manual = run([], [], first.view, { now: 1_000, manual: true });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(manual.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    expect(noticeSteps(manual.view)).toEqual([-1]);
  });
});

describe('prepareView file working set', () => {
  const workingSet = (label: string): string =>
    [
      prompts.fileOperation(18, 'edit', `adjust ${label}`, [
        'src/session.ts',
        'tests/session.test.ts',
      ]),
      prompts.fileOperation(17, 'read', '', ['src/session.ts:42-78,171-212']),
    ].join('\n\n');

  test('formats it at most once and only when a rebuild emits a notice', () => {
    const events = timeline(10);
    const ops = [leafOp('n0', 0, 9)];
    const calls: string[] = [];
    const initial = run([], events, undefined, {
      fileOperations: () => {
        calls.push('initial');
        return workingSet('initial');
      },
    });
    expect(initial.view.rebuiltBy).toBe('initial');
    expect(calls).toEqual([]);

    const ordinary = run(ops, events, initial.view, {
      now: 1_000,
      fileOperations: () => {
        calls.push('ordinary');
        return workingSet('ordinary');
      },
    });
    expect(ordinary.view.rebuiltBy).toBe('initial');
    expect(ordinary.state.reminders).toEqual([]);
    expect(calls).toEqual([]);

    const manual = run(ops, events, ordinary.view, {
      now: 2_000,
      manual: true,
      fileOperations: () => {
        calls.push('manual');
        return workingSet('manual');
      },
    });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(calls).toEqual(['manual']);
    expect(manual.state.reminders.map((reminder) => reminder.text)).toEqual([
      prompts.rebuildNotice(workingSet('manual')),
    ]);
    expect(manual.state.reminders[0]!.text.split('<file-working-set>').length - 1).toBe(1);
  });

  test('replaces the working set on each rebuild and keeps it between rebuilds', () => {
    const events = timeline(10);
    const ops = [leafOp('n0', 0, 9)];
    const initial = run(ops, events, undefined, { model: 'provider/a' });
    const manual = run(ops, events, initial.view, {
      now: 1_000,
      manual: true,
      fileOperations: () => workingSet('first'),
    });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(manual.view.reminders[0]!.text).toContain('adjust first');

    const stale = run(ops, events, manual.view, {
      now: 2_000,
      fileOperations: () => workingSet('unused'),
    });
    expect(stale.view.rebuiltBy).toBe('manual');
    expect(stale.view.reminders).toEqual(manual.view.reminders);
    expect(stale.view.reminders[0]!.text).not.toContain('unused');
    expect(Object.isFrozen(stale.view.reminders[0]!)).toBe(true);

    const automatic = run(ops, events, stale.view, {
      model: 'provider/b',
      now: 3_000,
      fileOperations: () => workingSet('second'),
    });
    expect(automatic.view.rebuiltBy).toBe('model');
    expect(automatic.view.reminders.map((reminder) => reminder.text)).toEqual([
      prompts.rebuildNotice(workingSet('second')),
    ]);
    expect(automatic.view.reminders[0]!.text).not.toContain('adjust first');

    const manualAgain = run(ops, events, automatic.view, {
      now: 4_000,
      manual: true,
      fileOperations: () => workingSet('third'),
    });
    expect(manualAgain.view.rebuiltBy).toBe('manual');
    expect(manualAgain.view.reminders[0]!.text).toContain('adjust third');
    expect(manualAgain.view.reminders[0]!.text).not.toContain('adjust second');
    expect(manualAgain.view.reminders[0]!.text.split('<file-working-set>').length - 1).toBe(1);

    const cleared = run(ops, events, manualAgain.view, {
      now: 5_000,
      manual: true,
      fileOperations: () => '',
    });
    expect(cleared.view.rebuiltBy).toBe('manual');
    expect(cleared.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    expect(cleared.view.reminders[0]!.text).not.toContain('<file-working-set>');
  });

  test('omits the working set when the formatter returns no operations', () => {
    const events = timeline(10);
    const ops = [leafOp('n0', 0, 9)];
    const initial = run(ops, events, undefined);
    const manual = run(ops, events, initial.view, {
      now: 1_000,
      manual: true,
      fileOperations: () => '',
    });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(noticeSteps(manual.view)).toEqual([9]);
    expect(manual.state.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    expect(manual.view.reminders[0]!.text).not.toContain('<file-working-set>');

    const elapsed = run(ops, events, manual.view, {
      now: 2_000,
      fileOperations: () => workingSet('late'),
    });
    expect(elapsed.view.rebuiltBy).toBe('manual');
    expect(elapsed.state.reminders.map((reminder) => reminder.text)).toEqual([notice]);
  });
});

describe('first display accounting', () => {
  const tight = config({ visibleSummaries: 1, extraOriginalTokens: 0 });

  function mergeOps(): Operation[] {
    const n0 = leafOp('n0', 0, 1);
    const n1 = leafOp('n1', 2, 3);
    return [n0, n1, mergeOp('n0-1', n0.node, n1.node)];
  }

  test('shows a parent in a manual preview without claiming it was displayed', () => {
    const events = timeline(4);
    const ops = mergeOps();
    const first = run(ops, events, undefined, {}, tight);
    expect(ids(first.state.visible)).toEqual(['n0', 'n1']);
    expect(first.view.displayed).toEqual([]);

    const real = run(ops, events, first.view, { now: 1_000 }, tight);
    expect(real.view.displayed).toEqual(['n0', 'n1']);

    const manual = run(ops, events, real.view, { now: 2_000, manual: true }, tight);
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(ids(manual.state.visible)).toEqual(['n0-1']);
    expect(manual.view.displayed).toEqual(['n0', 'n1']);
    expect([...(manual.state.displayed ?? [])].sort()).toEqual(['n0', 'n0-1', 'n1']);

    const sent = run(ops, events, manual.view, { now: 3_000 }, tight);
    expect(sent.view.displayed).toEqual(['n0', 'n1', 'n0-1']);
  });

  test('keeps first-display evidence through a model switch', () => {
    const events = timeline(4);
    const ops = mergeOps();
    const first = run(ops, events, undefined, { model: 'provider/a' }, tight);
    const before = run(ops, events, first.view, { model: 'provider/a', now: 1_000 }, tight);
    expect(before.view.displayed).toEqual(['n0', 'n1']);

    const switched = run(ops, events, before.view, { model: 'provider/b', now: 2_000 }, tight);
    expect(switched.view.rebuiltBy).toBe('model');
    expect(ids(switched.state.visible)).toEqual(['n0-1']);
    expect(switched.view.displayed).toEqual(['n0', 'n1']);
  });

  test('recomputes the first and latest ten user protections on a rebuild', () => {
    const events = users(12);
    const first = run([], events, undefined);
    expect(first.view.protectedUsers).toEqual([
      'u0',
      ...Array.from({ length: 10 }, (_, index) => `u${index + 2}`),
    ]);

    const grown = [...events, ...users(2, 12)];
    const again = run([], grown, first.view, { now: 1_000, manual: true });
    expect(again.view.rebuiltBy).toBe('manual');
    expect(again.view.protectedUsers).toEqual([
      'u0',
      ...Array.from({ length: 10 }, (_, index) => `u${index + 4}`),
    ]);

    const reused = run([], [...grown, ...users(1, 14)], again.view, { now: 2_000 });
    expect(reused.view.rebuiltBy).toBe('manual');
    expect(reused.view.protectedUsers).toEqual(again.view.protectedUsers);
  });

  test('round-trips display evidence and protected users through JSON', () => {
    const events = [...timeline(4), ...users(2, 4)];
    const ops = mergeOps();
    const first = run(ops, events, undefined, {}, tight);
    const real = run(ops, events, first.view, { now: 1_000 }, tight);
    const loaded = JSON.parse(JSON.stringify(real.view)) as ViewCheckpoint;
    expect(loaded.displayed).toEqual(['n0', 'n1']);
    expect(loaded.protectedUsers).toEqual(['u4', 'u5']);

    const state = stateFrom(ops, events);
    applyView(state, loaded);
    expect(state.displayed).toEqual(new Set(['n0', 'n1']));
    expect(state.protectedUsers).toEqual(['u4', 'u5']);
  });
});
