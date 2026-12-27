import { describe, expect, test } from 'bun:test';
import type { State, SummaryNode } from '../src/core.ts';
import { defaultVisibleSummaries, planCover } from '../src/plan.ts';

function leaf(index: number): SummaryNode {
  return { id: `n${index}`, start: index, end: index, level: 1, summary: `leaf ${index}` };
}

function parentOf(left: SummaryNode, right: SummaryNode, level = 2): SummaryNode {
  return {
    id: `n${left.start}-${right.end}`,
    start: left.start,
    end: right.end,
    level,
    summary: `parent n${left.start}-${right.end}`,
    children: [left.id, right.id],
  };
}

/** Aligned parent for the pair starting at `first`, from an existing child level. */
function pair(level: readonly SummaryNode[], first: number): SummaryNode {
  return parentOf(level[first]!, level[first + 1]!, level[first]!.level + 1);
}

function mergeAll(level: readonly SummaryNode[]): SummaryNode[] {
  const next: SummaryNode[] = [];
  for (let index = 0; index + 1 < level.length; index += 2) {
    next.push(pair(level, index));
  }
  return next;
}

function leaves(count: number): SummaryNode[] {
  return Array.from({ length: count }, (_, index) => leaf(index));
}

type Options = {
  visible?: readonly string[];
  displayed?: ReadonlySet<string>;
  nextStep?: number;
};

function stateOf(nodes: readonly SummaryNode[], options: Options = {}): State {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const visible = (options.visible ?? []).map((id) => {
    const node = byId.get(id);
    if (node === undefined) throw new Error(`missing node ${id}`);
    return node;
  });
  const state: State = {
    nodes: byId,
    visible,
    reminders: [],
    tokens: 0,
    nextStep: options.nextStep ?? Math.max(0, ...nodes.map((node) => node.end + 1)),
    nextLeaf: nodes.filter((node) => node.children === undefined).length,
  };
  if (options.displayed !== undefined) state.displayed = options.displayed;
  return state;
}

function ids(nodes: readonly SummaryNode[]): string[] {
  return nodes.map((node) => node.id);
}

const rangeIds = (first: number, last: number): string[] =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index).map((index) => `n${index}`);

describe('planCover', () => {
  test('defaults the displayed set to the current visible nodes', () => {
    const nodes = leaves(2);
    nodes.push(pair(nodes, 0));
    const state = stateOf(nodes, { visible: ['n0', 'n1'] });
    const plan = planCover(state, 1);
    expect(ids(plan.visible)).toEqual(['n0-1']);
    expect(plan.pending).toEqual([]);
  });

  test('treats an explicit empty displayed set as no display history', () => {
    const nodes = leaves(2);
    nodes.push(pair(nodes, 0));
    const state = stateOf(nodes, { visible: ['n0', 'n1'], displayed: new Set() });
    const plan = planCover(state, 1);
    expect(ids(plan.visible)).toEqual(['n0', 'n1']);
    expect(plan.pending).toEqual([]);
  });

  test('never shows a parent until both direct children displayed', () => {
    const nodes = leaves(2);
    nodes.push(pair(nodes, 0));
    const state = stateOf(nodes, { visible: ['n0'], displayed: new Set(['n0']) });
    expect(ids(planCover(state, 1).visible)).toEqual(['n0', 'n1']);
  });

  test('keeps a parent that already displayed without rechecking children', () => {
    const nodes = leaves(2);
    nodes.push(pair(nodes, 0));
    const state = stateOf(nodes, {
      visible: ['n0-1'],
      displayed: new Set(['n0-1']),
    });
    expect(ids(planCover(state, 1).visible)).toEqual(['n0-1']);
  });

  test('descends to existing nodes instead of fabricating a missing parent', () => {
    const nodes = leaves(4);
    const state = stateOf(nodes, { visible: rangeIds(0, 3) });
    const plan = planCover(state, 1);
    expect(ids(plan.visible)).toEqual(['n0', 'n1', 'n2', 'n3']);
    expect(plan.pending).toEqual([
      ['n0', 'n1', 'n0-1'],
      ['n2', 'n3', 'n2-3'],
    ]);
  });

  test('splits the rightmost old block to use the full soft budget', () => {
    const nodes = leaves(16);
    const l2 = mergeAll(nodes);
    nodes.push(...l2, ...mergeAll(l2));
    const displayed = new Set([...rangeIds(0, 15), ...l2.map((node) => node.id)]);
    const state = stateOf(nodes, { visible: rangeIds(0, 15), displayed });
    const plan = planCover(state, 8, 16);
    expect(ids(plan.visible)).toEqual([
      'n0-3',
      'n4-7',
      'n8-9',
      'n10-11',
      'n12',
      'n13',
      'n14',
      'n15',
    ]);
    expect(plan.pending).toEqual([]);
  });

  test('matches the demand-driven note: eight slots after four L2s were written', () => {
    const nodes = leaves(12);
    const l2 = mergeAll(nodes.slice(0, 8));
    nodes.push(...l2);
    const state = stateOf(nodes, { visible: rangeIds(0, 7) });
    const plan = planCover(state, 8, 12);
    expect(ids(plan.visible)).toEqual([
      'n0-1',
      'n2-3',
      'n4-5',
      'n6-7',
      'n8',
      'n9',
      'n10',
      'n11',
    ]);
    expect(plan.pending).toEqual([
      ['n8', 'n9', 'n8-9'],
      ['n10', 'n11', 'n10-11'],
    ]);
    expect(ids(plan.visible)).not.toContain('n0-3');
  });

  test('matches the demand-driven note: 145 leaves overflow 96 by one slot', () => {
    const nodes = leaves(145);
    const l2 = mergeAll(nodes.slice(0, 96));
    nodes.push(...l2);
    const state = stateOf(nodes, { visible: rangeIds(0, 95) });
    const plan = planCover(state, defaultVisibleSummaries, 145);
    expect(ids(plan.visible)).toEqual([
      ...l2.map((node) => node.id),
      ...rangeIds(96, 144),
    ]);
    expect(plan.visible).toHaveLength(97);
    expect(plan.pending).toHaveLength(24);
    expect(plan.pending[0]).toEqual(['n96', 'n97', 'n96-97']);
    expect(plan.pending.at(-1)).toEqual(['n142', 'n143', 'n142-143']);
    expect(plan.pending.some(([, , parent]) => parent === 'n0-3')).toBe(false);
  });

  test('forecast extends only the aligned missing pair for a hypothetical leaf', () => {
    const nodes = leaves(13);
    const state = stateOf(nodes, { visible: rangeIds(0, 12) });
    const current = planCover(state, defaultVisibleSummaries, 13);
    expect(ids(current.visible)).toEqual(rangeIds(0, 12));
    expect(current.pending).toHaveLength(6);

    const forecast = planCover(state, defaultVisibleSummaries, 14);
    expect(ids(forecast.visible)).toEqual(rangeIds(0, 12));
    expect(forecast.pending).toHaveLength(7);
    expect(forecast.pending.at(-1)).toEqual(['n12', 'n13', 'n12-13']);
  });

  test('credits pending L2 pairs whose leaves displayed before', () => {
    const nodes = leaves(8);
    nodes.push(pair(nodes, 0), pair(nodes, 2));
    const displayed = new Set(['n0-1', 'n2-3', 'n4', 'n5', 'n6', 'n7']);
    const state = stateOf(nodes, { visible: ['n0-1', 'n2-3'], displayed });
    const plan = planCover(state, 4, 8);
    expect(plan.pending).toEqual([
      ['n4', 'n5', 'n4-5'],
      ['n6', 'n7', 'n6-7'],
    ]);
    expect(plan.pending.some(([, , parent]) => parent === 'n0-3')).toBe(false);

    const bare = stateOf(nodes, { visible: ['n0-1', 'n2-3'] });
    expect(planCover(bare, 4, 8).pending).toEqual([
      ['n4', 'n5', 'n4-5'],
      ['n6', 'n7', 'n6-7'],
      ['n0-1', 'n2-3', 'n0-3'],
    ]);
  });

  test('names an L3 merge only when both displayed children are visible', () => {
    const nodes = leaves(4);
    nodes.push(...mergeAll(nodes));
    const before = stateOf(nodes, { visible: rangeIds(0, 3) });
    const expanded = planCover(before, 1);
    expect(ids(expanded.visible)).toEqual(['n0-1', 'n2-3']);
    expect(expanded.pending).toEqual([]);

    const displayed = new Set(['n0-1', 'n2-3']);
    const after = stateOf(nodes, { visible: ['n0-1', 'n2-3'], displayed });
    const plan = planCover(after, 1);
    expect(ids(plan.visible)).toEqual(['n0-1', 'n2-3']);
    expect(plan.pending).toEqual([['n0-1', 'n2-3', 'n0-3']]);
  });

  test('is pure and keeps the selected nodes chronological', () => {
    const nodes = leaves(145);
    nodes.push(...mergeAll(nodes.slice(0, 96)));
    const visible = rangeIds(0, 95);
    const state = stateOf(nodes, { visible });
    const before = new Set(visible);
    const plan = planCover(state, 96, 145);
    expect(new Set(ids(state.visible))).toEqual(before);
    expect(state.displayed).toBeUndefined();
    const starts = plan.visible.map((node) => node.start);
    expect([...starts].sort((left, right) => left - right)).toEqual(starts);
  });
});
