import { describe, expect, test } from 'bun:test';
import {
  adjustmentThreshold,
  applyView,
  defaultConfig,
  prepareView,
  selectVisible,
  type ViewCheckpoint,
  type ViewConfig,
} from '../src/view.ts';
import {
  pendingMerges,
  type HistoryEvent,
  type Operation,
  type State,
  type SummaryNode,
} from '../src/core.ts';
import { prompts } from '../src/prompts.ts';
import type { RetentionMeter } from '../src/retention.ts';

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

const notice = prompts.rebuildNotice();
const reminderSteps = (view: ViewCheckpoint): number[] =>
  view.reminders
    .filter((reminder) => !reminder.text.startsWith(notice))
    .map((reminder) => reminder.after);
const noticeSteps = (view: ViewCheckpoint): number[] =>
  view.reminders
    .filter((reminder) => reminder.text.startsWith(notice))
    .map((reminder) => reminder.after);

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
      version: 1,
      model: 'provider/model',
      timestamp: 0,
      consumedSteps: 4,
      threshold: 96_000,
      visible: [left.node, right.node],
      reminders: [],
      displayed: [],
      protectedUsers: [],
      pressure: false,
      waiting: false,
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

  test('rebuilds at the adjustment threshold but not one token below', () => {
    const base = leafOp('n0', 0, 3);
    const { view: initial } = run([base], timeline(10), undefined);
    const events = timeline(11, { 10: 50_000 });
    const seen = run([base], events, initial);
    expect(seen.view.awaitingUsage).toBe(false);
    const ops = [base, revisionOp(base.node, 'r10', 'revised text')];
    const below = run(ops, events, seen.view, { now: 1_000, estimatedTokens: 95_999 });
    expect(below.view.rebuiltBy).toBe('initial');
    expect(noticeSteps(below.view)).toEqual([]);
    expect(below.state.visible[0]!.summary).toBe('summary n0');
    const at = run(ops, events, seen.view, { now: 1_000, estimatedTokens: 96_000 });
    expect(at.view.rebuiltBy).toBe('threshold');
    expect(noticeSteps(at.view)).toEqual([10]);
    expect(at.state.visible[0]!.summary).toBe('revised text');
  });

  test('treats usage exactly at the threshold as not under pressure', () => {
    const first = run([], timeline(10), undefined);
    const events = timeline(11, { 10: 96_000 });
    const second = run([], events, first.view);
    expect(second.view.pressure).toBe(false);
    expect(second.view.waiting).toBe(false);
    expect(second.view.reminders).toEqual([]);
  });

  test('keeps reminders across reuse and clears them on a rebuild', () => {
    const first = run([], timeline(0), undefined);
    const warned = run([], timeline(25), first.view);
    expect(reminderSteps(warned.view)).toEqual([24]);
    expect(noticeSteps(warned.view)).toEqual([]);
    const reused = run([], timeline(25), warned.view, { now: 1_000 });
    expect(reminderSteps(reused.view)).toEqual([24]);
    expect(noticeSteps(reused.view)).toEqual([]);
    const switched = run([], timeline(25), reused.view, {
      model: 'other/model',
      now: 2_000,
    });
    expect(reminderSteps(switched.view)).toEqual([]);
    expect(noticeSteps(switched.view)).toEqual([24]);
    expect(switched.view.reminders.map((reminder) => reminder.text)).toEqual([notice]);
  });

  test('does not backfill a periodic reminder onto an existing session', () => {
    const events = timeline(30);
    const { view, state } = run([], events, undefined);
    expect(view.reminderAnchor).toBe(30);
    expect(state.reminders).toEqual([]);
  });

  test('reminds every configured number of completed steps', () => {
    const first = run([], timeline(0), undefined);
    const at25 = run([], timeline(25), first.view);
    expect(reminderSteps(at25.view)).toEqual([24]);
    const at50 = run([], timeline(50), at25.view);
    expect(reminderSteps(at50.view)).toEqual([24, 49]);
  });

  test('restarts the reminder count after a leaf summary', () => {
    const first = run([], timeline(0), undefined);
    const leaf = leafOp('n0', 0, 18, 'r19');
    const created = run([leaf], timeline(20), first.view);
    expect(created.view.reminders).toEqual([]);
    const quiet = run([leaf], timeline(40), created.view);
    expect(quiet.view.reminders).toEqual([]);
    const at44 = run([leaf], timeline(44), quiet.view);
    expect(at44.view.reminders).toEqual([]);
    const later = run([leaf], timeline(45), at44.view);
    expect(reminderSteps(later.view)).toEqual([44]);
  });

  test('does not restart the reminder count after a parent merge', () => {
    const first = run([], timeline(0), undefined);
    const n0 = leafOp('n0', 0, 9, 'r19').node;
    const n1 = leafOp('n1', 10, 18, 'r19').node;
    const leaves = [leafOp('n0', 0, 9, 'r19'), leafOp('n1', 10, 18, 'r19')];
    const created = run(leaves, timeline(20), first.view);
    const mergedOps = [...leaves, mergeOp('n0-1', n0, n1, 'r30')];
    const merged = run(mergedOps, timeline(31), created.view);
    const later = run(mergedOps, timeline(45), merged.view);
    expect(reminderSteps(later.view)).toEqual([44]);
  });

  test('ignores usage that predates the displayed rebuild', () => {
    const events = timeline(10, { 9: 132_000 });
    const { view, state } = run([], events, undefined, { estimatedTokens: 1_000 });
    expect(view.awaitingUsage).toBe(true);
    expect(state.reminders).toEqual([]);
  });

  test('does not rebuild from a stale high estimate while awaiting new usage', () => {
    const events = timeline(10, { 9: 132_000 });
    const first = run([], events, undefined, { estimatedTokens: 1_000 });
    const second = run([], events, first.view, { now: 1_000, estimatedTokens: 132_000 });
    expect(second.view.rebuiltBy).toBe('initial');
    expect(second.view.waiting).toBe(false);
    expect(second.state.reminders).toEqual([]);
  });

  test('turns the first new usage above the threshold into one pressure reminder', () => {
    const base = leafOp('n0', 0, 9);
    const first = run([base], timeline(10), undefined);
    const events = timeline(11, { 10: 132_000 });
    const second = run([base], events, first.view, { now: 1_000, estimatedTokens: 132_000 });
    expect(second.view.rebuiltBy).toBe('initial');
    expect(second.view.pressure).toBe(true);
    expect(second.view.waiting).toBe(true);
    expect(reminderSteps(second.view)).toEqual([10]);
    expect(second.state.visible[0]!.summary).toBe('summary n0');
    rename(second.state, 'n0', 'newer text');
    const third = run([base], events, second.view, { now: 2_000, estimatedTokens: 132_000 });
    expect(third.view.rebuiltBy).toBe('initial');
    expect(third.state.visible[0]!.summary).toBe('summary n0');
    expect(reminderSteps(third.view)).toEqual([10]);
  });

  test('does not rebuild for a revision while waiting for compression', () => {
    const base = leafOp('n0', 0, 9);
    const first = run([base], timeline(10), undefined);
    const events = timeline(11, { 10: 132_000 });
    const pressured = run([base], events, first.view, { now: 1_000, estimatedTokens: 132_000 });
    const ops = [base, revisionOp(base.node, 'r10', 'revised text')];
    const revised = run(ops, events, pressured.view, { now: 2_000, estimatedTokens: 132_000 });
    expect(revised.view.rebuiltBy).toBe('initial');
    expect(revised.state.visible[0]!.summary).toBe('summary n0');
    expect(reminderSteps(revised.view)).toEqual([10]);
    const unchanged = run(ops, events, revised.view, { now: 3_000, estimatedTokens: 132_000 });
    expect(unchanged.state.visible[0]!.summary).toBe('summary n0');
    expect(reminderSteps(unchanged.view)).toEqual([10]);
  });

  test('waits for the remaining merge path before rebuilding', () => {
    const first = run([], timeline(24), undefined);
    const events = timeline(25, { 24: 132_000 });
    const pressured = run([], events, first.view, { now: 1_000, estimatedTokens: 132_000 });
    expect(reminderSteps(pressured.view)).toEqual([24]);
    const n0 = leafOp('n0', 0, 9, 'r24').node;
    const n1 = leafOp('n1', 10, 18, 'r24').node;
    const leaves = [leafOp('n0', 0, 9, 'r24'), leafOp('n1', 10, 18, 'r24')];
    const partial = run(leaves, events, pressured.view, { now: 2_000, estimatedTokens: 132_000 });
    expect(partial.view.rebuiltBy).toBe('initial');
    expect(partial.state.visible).toEqual([]);
    expect(reminderSteps(partial.view)).toEqual([24]);
    const ops = [...leaves, mergeOp('n0-1', n0, n1, 'r24')];
    const rebuilt = run(ops, events, partial.view, { now: 3_000, estimatedTokens: 132_000 });
    expect(rebuilt.view.rebuiltBy).toBe('compression');
    expect(noticeSteps(rebuilt.view)).toEqual([24]);
    expect(reminderSteps(rebuilt.view)).toEqual([]);
    expect(rebuilt.state.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    expect(ids(rebuilt.state.visible)).toEqual(['n0', 'n1']);
  });

  test('rebuilds once a durable create leaves no pending merges', () => {
    const first = run([], timeline(24), undefined);
    const events = timeline(25, { 24: 132_000 });
    const pressured = run([], events, first.view, { now: 1_000, estimatedTokens: 132_000 });
    const ops = [leafOp('n0', 0, 23, 'r24')];
    const rebuilt = run(ops, events, pressured.view, { now: 2_000, estimatedTokens: 132_000 });
    expect(rebuilt.view.rebuiltBy).toBe('compression');
    expect(noticeSteps(rebuilt.view)).toEqual([24]);
    expect(reminderSteps(rebuilt.view)).toEqual([]);
    expect(ids(rebuilt.state.visible)).toEqual(['n0']);
    const unchanged = run(ops, events, rebuilt.view, { now: 3_000, estimatedTokens: 132_000 });
    expect(unchanged.view.rebuiltBy).toBe('compression');
    expect(ids(unchanged.state.visible)).toEqual(['n0']);
    expect(noticeSteps(unchanged.view)).toEqual([24]);
    expect(unchanged.state.reminders.map((reminder) => reminder.text)).toEqual([notice]);
  });

  test('merges a due periodic reminder with the pressure reminder', () => {
    const first = run([], timeline(24), undefined);
    const events = timeline(49, { 48: 132_000 });
    const warned = run([], events, first.view, { now: 1_000, estimatedTokens: 132_000 });
    expect(warned.view.waiting).toBe(true);
    expect(reminderSteps(warned.view)).toEqual([48]);
    const repeat = run([], events, warned.view, { now: 2_000, estimatedTokens: 132_000 });
    expect(reminderSteps(repeat.view)).toEqual([48]);
  });

  test('evaluates usage from new steps after a rebuild, not the old request', () => {
    const first = run([], timeline(24), undefined);
    const events = timeline(25, { 24: 132_000 });
    const pressured = run([], events, first.view, { now: 1_000, estimatedTokens: 132_000 });
    const ops = [leafOp('n0', 0, 23, 'r24')];
    const rebuilt = run(ops, events, pressured.view, { now: 2_000, estimatedTokens: 132_000 });
    const quiet = run(ops, events, rebuilt.view, { now: 3_000, estimatedTokens: 132_000 });
    expect(quiet.view.waiting).toBe(false);
    expect(noticeSteps(quiet.view)).toEqual([24]);
    expect(quiet.state.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    const next = timeline(26, { 24: 132_000, 25: 132_000 });
    const observed = run(ops, next, quiet.view, { now: 4_000, estimatedTokens: 132_000 });
    expect(reminderSteps(observed.view)).toEqual([25]);
    expect(noticeSteps(observed.view)).toEqual([24]);
    expect(observed.view.waiting).toBe(true);
  });

  test('judges new usage after a threshold rebuild against the new threshold', () => {
    const first = run([], timeline(10), undefined, { inputBudget: 256_000 });
    const seen = run([], timeline(11, { 10: 50_000 }), first.view, { inputBudget: 256_000 });
    const below = run([], timeline(11), seen.view, {
      inputBudget: 256_000,
      estimatedTokens: 127_999,
    });
    expect(below.view.rebuiltBy).toBe('initial');
    expect(noticeSteps(below.view)).toEqual([]);
    const rebuilt = run([], timeline(11), seen.view, {
      inputBudget: 256_000,
      estimatedTokens: 128_000,
    });
    expect(rebuilt.view.rebuiltBy).toBe('threshold');
    expect(rebuilt.view.pressure).toBe(true);
    expect(rebuilt.view.waiting).toBe(false);
    expect(noticeSteps(rebuilt.view)).toEqual([10]);
    const high = run([], timeline(12, { 11: 132_000 }), rebuilt.view, { inputBudget: 256_000 });
    expect(high.view.pressure).toBe(true);
    expect(high.view.waiting).toBe(true);
    expect(reminderSteps(high.view)).toEqual([11]);
    expect(high.view.reminders.find((reminder) => reminder.after === 11)!.text).toContain(
      prompts.pressureHint,
    );
    expect(noticeSteps(high.view)).toEqual([10]);
    const low = run([], timeline(12, { 11: 60_000 }), rebuilt.view, { inputBudget: 256_000 });
    expect(low.view.pressure).toBe(false);
    expect(low.view.waiting).toBe(false);
    expect(reminderSteps(low.view)).toEqual([]);
    expect(noticeSteps(low.view)).toEqual([10]);
  });

  test('rebuilds as soon as every aligned L2 exists, before the root merge', () => {
    const first = run([], timeline(24), undefined);
    const events = timeline(25, { 24: 132_000 });
    const pressured = run([], events, first.view, { now: 1_000, estimatedTokens: 132_000 });
    expect(pressured.view.waiting).toBe(true);
    const leaves = Array.from({ length: 8 }, (_, index) => leafOp(`n${index}`, index, index, 'r24'));
    const stored = new Map(leaves.map((op) => [op.node.id, op.node]));
    const ops = [
      ...leaves,
      mergeWith(stored, 'n0', 'n1', 'r24'),
      mergeWith(stored, 'n2', 'n3', 'r24'),
      mergeWith(stored, 'n4', 'n5', 'r24'),
      mergeWith(stored, 'n6', 'n7', 'r24'),
      mergeWith(stored, 'n0-1', 'n2-3', 'r24'),
      mergeWith(stored, 'n4-5', 'n6-7', 'r24'),
    ];
    const staged = run(ops, events, pressured.view, { now: 2_000, estimatedTokens: 132_000 });
    expect(staged.view.rebuiltBy).toBe('compression');
    expect(noticeSteps(staged.view)).toEqual([24]);
    expect(reminderSteps(staged.view)).toEqual([]);
    expect(ids(staged.state.visible)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7']);
    const root = mergeWith(stored, 'n0-3', 'n4-7', 'r24');
    const later = run([...ops, root], events, staged.view, {
      now: 3_000,
      estimatedTokens: 132_000,
    });
    expect(later.view.rebuiltBy).toBe('compression');
    expect(ids(later.state.visible)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7']);
  });

  test('rebuilds once when one response creates the whole summary tree', () => {
    const first = run([], timeline(24), undefined);
    const events = timeline(25, { 24: 132_000 });
    const pressured = run([], events, first.view, { now: 1_000, estimatedTokens: 132_000 });
    const leaves = Array.from({ length: 4 }, (_, index) => leafOp(`n${index}`, index, index, 'r24'));
    const stored = new Map(leaves.map((op) => [op.node.id, op.node]));
    const ops = [
      ...leaves,
      mergeWith(stored, 'n0', 'n1', 'r24'),
      mergeWith(stored, 'n2', 'n3', 'r24'),
      mergeWith(stored, 'n0-1', 'n2-3', 'r24'),
    ];
    const rebuilt = run(ops, events, pressured.view, { now: 2_000, estimatedTokens: 132_000 });
    expect(rebuilt.view.rebuiltBy).toBe('compression');
    expect(ids(rebuilt.state.visible)).toEqual(['n0', 'n1', 'n2', 'n3']);
    const repeat = run(ops, events, rebuilt.view, { now: 3_000, estimatedTokens: 132_000 });
    expect(repeat.view.rebuiltBy).toBe('compression');
    expect(ids(repeat.state.visible)).toEqual(['n0', 'n1', 'n2', 'n3']);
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
    const observed = run(ops, next, switched.view, {
      model: 'provider/b',
      inputBudget: 128_000,
      now: 2_000,
      estimatedTokens: 100_000,
    });
    expect(reminderSteps(observed.view)).toEqual([10]);
    expect(noticeSteps(observed.view)).toEqual([9]);
    expect(observed.view.waiting).toBe(true);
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
    expect(manual.view.pressure).toBe(false);
    expect(manual.view.waiting).toBe(false);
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

  test('does not turn saved usage into duplicate pressure after a manual rebuild', () => {
    const base = leafOp('n0', 0, 9);
    const first = run([base], timeline(10), undefined);
    const events = timeline(11, { 10: 132_000 });
    const pressured = run([base], events, first.view, { now: 1_000, estimatedTokens: 132_000 });
    expect(pressured.view.waiting).toBe(true);
    const manual = run([base], events, pressured.view, {
      now: 2_000,
      estimatedTokens: 132_000,
      manual: true,
    });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(manual.view.waiting).toBe(false);
    expect(manual.view.pressure).toBe(false);
    expect(manual.view.awaitingUsage).toBe(true);
    expect(manual.view.usageFloor).toBe(11);
    expect(noticeSteps(manual.view)).toEqual([10]);
    expect(manual.state.reminders.map((reminder) => reminder.text)).toEqual([notice]);
    const stale = run([base], events, manual.view, { now: 3_000, estimatedTokens: 132_000 });
    expect(stale.view.rebuiltBy).toBe('manual');
    expect(stale.view.pressure).toBe(false);
    expect(stale.view.waiting).toBe(false);
    expect(stale.view.awaitingUsage).toBe(true);
    expect(stale.state.reminders.map((reminder) => reminder.text)).toEqual([notice]);
  });

  test('applies fresh usage after a manual rebuild', () => {
    const base = leafOp('n0', 0, 9);
    const first = run([base], timeline(10), undefined);
    const events = timeline(11, { 10: 60_000 });
    const seen = run([base], events, first.view, { now: 1_000 });
    expect(seen.view.awaitingUsage).toBe(false);
    const manual = run([base], events, seen.view, {
      now: 2_000,
      estimatedTokens: 132_000,
      manual: true,
    });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(manual.view.awaitingUsage).toBe(true);
    expect(manual.view.usageFloor).toBe(11);
    expect(noticeSteps(manual.view)).toEqual([10]);
    const high = timeline(12, { 10: 60_000, 11: 132_000 });
    const pressured = run([base], high, manual.view, { now: 3_000, estimatedTokens: 132_000 });
    expect(pressured.view.rebuiltBy).toBe('manual');
    expect(pressured.view.pressure).toBe(true);
    expect(pressured.view.waiting).toBe(true);
    expect(reminderSteps(pressured.view)).toEqual([11]);
    expect(noticeSteps(pressured.view)).toEqual([10]);
    const low = timeline(12, { 10: 60_000, 11: 60_000 });
    const quiet = run([base], low, manual.view, { now: 3_000, estimatedTokens: 60_000 });
    expect(quiet.view.pressure).toBe(false);
    expect(quiet.view.waiting).toBe(false);
    expect(quiet.view.awaitingUsage).toBe(false);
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
    const manual = run([], timeline(55), first.view, { now: 1_000, manual: true });
    expect(manual.view.rebuiltBy).toBe('manual');
    expect(manual.view.reminders.map((reminder) => reminder.text)).toEqual([
      notice,
      expect.stringContaining('<context-reminder>'),
    ]);
    expect(manual.view.reminders[1]!.text).toContain(prompts.hint);
    expect(noticeSteps(manual.view)).toEqual([54]);
    expect(reminderSteps(manual.view)).toEqual([54]);
    expect(manual.view.reminderAnchor).toBe(55);
    const later = run([], timeline(80), manual.view, { now: 2_000 });
    expect(noticeSteps(later.view)).toEqual([54]);
    expect(reminderSteps(later.view)).toEqual([54, 79]);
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
