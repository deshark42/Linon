import { describe, expect, test } from 'bun:test';
import type { SummaryNode } from '@linon/core';
import { selectOriginals, type RetentionMeter } from '@linon/core/retention';
import type { ViewCheckpoint, ViewConfig } from '@linon/core/view';

const leaf = (index: number, start: number, end = start): SummaryNode => ({
  id: `n${index}`,
  start,
  end,
  level: 1,
  summary: `leaf ${index}`,
});

const leaves = (...ranges: Array<[number, number]>): SummaryNode[] =>
  ranges.map(([start, end], index) => leaf(index, start, end));

const config = (
  overrides: Partial<Pick<ViewConfig, 'extraOriginalTokens' | 'retentionHorizon'>> = {},
): Pick<ViewConfig, 'extraOriginalTokens' | 'retentionHorizon'> => ({
  extraOriginalTokens: 8_000,
  retentionHorizon: 100,
  ...overrides,
});

// At H=2 consecutive steps score sqrt(16) * 0.25 = 1 and sqrt(1) = 1.
const tieConfig = (
  budget: number,
): Pick<ViewConfig, 'extraOriginalTokens' | 'retentionHorizon'> =>
  config({ extraOriginalTokens: budget, retentionHorizon: 2 });

function tieMeter(start: number, olderMarker = 0, newerMarker = 15): MeterOptions {
  return {
    tokens: { [start]: 16, [start + 1]: 1 },
    markers: { [start]: olderMarker, [start + 1]: newerMarker },
  };
}

type MeterOptions = {
  tokens?: Readonly<Record<number, number>>;
  markers?: Readonly<Record<number, number>>;
  gaps?: Readonly<Record<number, number>>;
  summaries?: Readonly<Record<string, number>>;
  defaultTokens?: number;
  defaultSummary?: number;
};

function createMeter(options: MeterOptions = {}): RetentionMeter & {
  calls: { step: number; summary: number };
} {
  const calls = { step: 0, summary: 0 };
  const {
    tokens = {},
    markers = {},
    gaps = {},
    summaries = {},
    defaultTokens = 0,
    defaultSummary = 0,
  } = options;
  return {
    calls,
    step(step, includeGap) {
      calls.step += 1;
      return {
        tokens: tokens[step] ?? defaultTokens,
        marker: markers[step] ?? 0,
        gap: includeGap ? gaps[step] ?? 0 : 0,
      };
    },
    summary(node) {
      calls.summary += 1;
      return summaries[node.id] ?? defaultSummary;
    },
  };
}

const chosen = (result: ReadonlySet<string>): string[] => [...result].sort();

const prior = (
  visible: readonly SummaryNode[],
  reminders: ViewCheckpoint['reminders'] = [],
  consumedSteps = 0,
): Pick<ViewCheckpoint, 'visible' | 'reminders' | 'consumedSteps'> => ({
  visible: [...visible],
  reminders,
  consumedSteps,
});

describe('selectOriginals', () => {
  test('selects nothing without completed steps or candidates', () => {
    const meter = createMeter();
    expect(chosen(selectOriginals([], 5, config(), meter))).toEqual([]);
    expect(chosen(selectOriginals(leaves([0, 0]), 0, config(), meter))).toEqual([]);
    expect(
      chosen(
        selectOriginals(
          [
            {
              id: 'n0-1',
              start: 0,
              end: 1,
              level: 2,
              summary: 'parent',
              children: ['n0', 'n1'],
            },
          ],
          2,
          config(),
          meter,
        ),
      ),
    ).toEqual([]);
    expect(meter.calls).toEqual({ step: 0, summary: 0 });
  });

  test('keeps every eligible original when the total debit fits', () => {
    const base = leaves([0, 0], [1, 1], [2, 2]);
    const meter = createMeter({ defaultTokens: 100, summaries: { n0: 10, n1: 10, n2: 10 } });
    expect(
      chosen(selectOriginals(base, 3, config({ extraOriginalTokens: 270 }), meter)),
    ).toEqual(['n0', 'n1', 'n2']);
  });

  test('trades budget for the highest total value', () => {
    const base = leaves([0, 0], [1, 1], [2, 2]);
    const meter = createMeter({ defaultTokens: 100, summaries: { n0: 10, n1: 10, n2: 10 } });
    expect(
      chosen(selectOriginals(base, 3, config({ extraOriginalTokens: 269 }), meter)),
    ).toEqual(['n1', 'n2']);
  });

  test('squares the horizon weight to a quarter at half life', () => {
    const base = leaves([0, 0], [50, 50]);
    const meter = createMeter({
      tokens: { 0: 400, 50: 25 },
      markers: { 0: 100, 50: 100 },
    });
    // age 50 at H=100 scores 20 * 0.25 = 5, the same as age 0 with sqrt 25.
    expect(
      chosen(selectOriginals(base, 51, config({ extraOriginalTokens: 500 }), meter)),
    ).toEqual(['n1']);
  });

  test('scores each step with its own root instead of the leaf total', () => {
    const base = leaves([0, 1], [2, 2]);
    const meter = createMeter({
      tokens: { 0: 400, 1: 900, 2: 1_300 },
      summaries: { n0: 100, n1: 100 },
    });
    // 20 * 0.81 + 30 * 0.9025 = 43.275 beats sqrt(1300) = 36.06.
    expect(
      chosen(
        selectOriginals(
          base,
          3,
          config({ extraOriginalTokens: 1_200, retentionHorizon: 20 }),
          meter,
        ),
      ),
    ).toEqual(['n0']);
  });

  test('drops a leaf whose latest step is past the horizon', () => {
    const base = leaves([0, 0], [100, 100]);
    const meter = createMeter({
      tokens: { 0: 10, 100: 100 },
      summaries: { n0: 100, n1: 10 },
    });
    expect(
      chosen(selectOriginals(base, 101, config({ extraOriginalTokens: 0 }), meter)),
    ).toEqual([]);
    expect(
      chosen(
        selectOriginals(base, 101, config({ extraOriginalTokens: 1_000_000 }), meter),
      ),
    ).toEqual(['n1']);
    expect(
      chosen(
        selectOriginals(
          base,
          101,
          config({ extraOriginalTokens: 0, retentionHorizon: 101 }),
          meter,
        ),
      ),
    ).toEqual(['n0']);
  });

  test('charges the whole raw span even when only its latest step survives', () => {
    const base = leaves([0, 50]);
    const meter = createMeter({ tokens: { 0: 1_000_000_000, 50: 100 } });
    expect(
      chosen(selectOriginals(base, 150, config({ extraOriginalTokens: 1_000 }), meter)),
    ).toEqual([]);
    expect(
      chosen(selectOriginals(base, 150, config({ extraOriginalTokens: 1_000_000_100 }), meter)),
    ).toEqual(['n0']);
  });

  test('keeps a straddling leaf until its latest step expires', () => {
    const base = leaves([99, 100]);
    const meter = createMeter({ tokens: { 99: 1_000_000, 100: 10_000 } });
    expect(
      chosen(selectOriginals(base, 200, config({ extraOriginalTokens: 1_010_000 }), meter)),
    ).toEqual(['n0']);
    expect(
      chosen(selectOriginals(base, 200, config({ extraOriginalTokens: 1_009_999 }), meter)),
    ).toEqual([]);
    expect(
      chosen(
        selectOriginals(base, 201, config({ extraOriginalTokens: 1_000_000_000 }), meter),
      ),
    ).toEqual([]);
  });

  test('charges step markers but not the incoming gap', () => {
    const base = leaves([0, 0]);
    const meter = createMeter({ tokens: { 0: 100 }, markers: { 0: 50 } });
    expect(selectOriginals(base, 1, config({ extraOriginalTokens: 100 }), meter)).toEqual(
      new Set(),
    );
    expect(chosen(selectOriginals(base, 1, config({ extraOriginalTokens: 150 }), meter))).toEqual([
      'n0',
    ]);
  });

  test('charges internal gaps and keeps a leaf incoming gap free', () => {
    const base = leaves([0, 1], [2, 2]);
    const meter = createMeter({
      tokens: { 0: 100, 1: 100, 2: 100 },
      markers: { 0: 10, 1: 10 },
      gaps: { 1: 50, 2: 500 },
      summaries: { n0: 20, n1: 20 },
    });
    // n0 costs (100+10) + (100+10+50) = 270, n1 costs 100.
    expect(
      chosen(selectOriginals(base, 3, config({ extraOriginalTokens: 200 }), meter)),
    ).toEqual(['n1']);
    expect(
      chosen(selectOriginals(base, 3, config({ extraOriginalTokens: 80 }), meter)),
    ).toEqual(['n1']);
  });

  test('adds the internal gap before taking the square root', () => {
    const base = leaves([0, 1], [2, 2]);
    const meter = createMeter({ tokens: { 1: 9, 2: 1 }, gaps: { 1: 8 } });
    // At H=2 the second step of n0 scores sqrt(9 + 8) / 4 = 1.03, ahead of
    // the newest leaf's sqrt(1) = 1; adding the gap flat would score 0.75.
    expect(
      chosen(
        selectOriginals(
          base,
          3,
          config({ extraOriginalTokens: 17, retentionHorizon: 2 }),
          meter,
        ),
      ),
    ).toEqual(['n0']);
  });

  test('clamps a negative debit to zero and still requires no budget', () => {
    const base = leaves([0, 0], [1, 1], [2, 2]);
    const meter = createMeter({
      tokens: { 0: 10, 1: 20, 2: 5 },
      summaries: { n0: 10, n1: 20, n2: 50 },
    });
    expect(
      chosen(selectOriginals(base, 3, config({ extraOriginalTokens: 0 }), meter)),
    ).toEqual(['n0', 'n1', 'n2']);
  });

  test('does not spend one leaf saved debit on another leaf', () => {
    const base = leaves([0, 0], [1, 1]);
    const meter = createMeter({
      tokens: { 0: 10, 1: 30 },
      summaries: { n0: 40 },
    });
    expect(chosen(selectOriginals(base, 2, config({ extraOriginalTokens: 20 }), meter))).toEqual([
      'n0',
    ]);
  });

  test('keeps an original that exactly fits the extra-token budget', () => {
    const base = leaves([0, 0]);
    const meter = createMeter({ tokens: { 0: 8_120 }, summaries: { n0: 120 } });
    expect(
      chosen(selectOriginals(base, 1, config({ extraOriginalTokens: 8_000 }), meter)),
    ).toEqual(['n0']);
    expect(
      chosen(selectOriginals(base, 1, config({ extraOriginalTokens: 7_999 }), meter)),
    ).toEqual([]);
  });

  test('skips candidates whose debit exceeds the whole budget', () => {
    const base = leaves([0, 0], [1, 1], [2, 2]);
    const meter = createMeter({ tokens: { 0: 1_000, 1: 100, 2: 100 } });
    expect(
      chosen(selectOriginals(base, 3, config({ extraOriginalTokens: 200 }), meter)),
    ).toEqual(['n1', 'n2']);
  });

  test('prefers a globally better noncontiguous subset', () => {
    const base = leaves([0, 0], [1, 1], [2, 2]);
    const meter = createMeter({
      tokens: { 0: 3_902, 1: 10_408, 2: 3_600 },
      summaries: { n0: 3_852, n1: 10_348, n2: 3_550 },
    });
    // {n0, n2} costs 100 and scores 59.99 + 60, ahead of n1 alone (60, 99.99).
    expect(
      chosen(selectOriginals(base, 3, config({ extraOriginalTokens: 100 }), meter)),
    ).toEqual(['n0', 'n2']);
  });

  test('matches an exhaustive search on small deterministic inputs', () => {
    const base = leaves([0, 0], [1, 1], [2, 2], [3, 3]);
    const tokens = [100, 400, 900, 1_600];
    const markers = [0, 10, 20, 30];
    const summaries = [10, 20, 30, 40];
    const meter = createMeter({
      tokens: { 0: 100, 1: 400, 2: 900, 3: 1_600 },
      markers: { 0: 0, 1: 10, 2: 20, 3: 30 },
      summaries: { n0: 10, n1: 20, n2: 30, n3: 40 },
    });

    for (const budget of [100, 400, 1_000, 2_000, 2_959, 2_960]) {
      let bestMask = 0;
      let bestScore = -1;
      let bestDebit = Number.POSITIVE_INFINITY;
      for (let mask = 0; mask < 1 << 4; mask += 1) {
        let score = 0;
        let debit = 0;
        for (let index = 0; index < 4; index += 1) {
          if ((mask & (1 << index)) === 0) continue;
          const weight = Math.max(0, 1 - (3 - index) / 100);
          score += Math.sqrt(tokens[index]!) * weight * weight;
          debit += Math.max(0, tokens[index]! + markers[index]! - summaries[index]!);
        }
        if (debit > budget) continue;
        if (
          score > bestScore ||
          (score === bestScore &&
            (debit < bestDebit || (debit === bestDebit && mask > bestMask)))
        ) {
          bestMask = mask;
          bestScore = score;
          bestDebit = debit;
        }
      }
      const expected: string[] = [];
      for (let index = 0; index < 4; index += 1) {
        if ((bestMask & (1 << index)) !== 0) expected.push(`n${index}`);
      }
      expect(
        chosen(selectOriginals(base, 4, config({ extraOriginalTokens: budget }), meter)),
      ).toEqual(expected);
    }
  });

  test('keeps a large set together when the budget exceeds the total debit', () => {
    const base = Array.from({ length: 100 }, (_, index) => leaf(index, index, index));
    const meter = createMeter({ defaultTokens: 1 });
    const result = selectOriginals(
      base,
      100,
      config({ extraOriginalTokens: 1_000_000 }),
      meter,
    );
    expect(result.size).toBe(100);
    expect(result.has('n0')).toBe(true);
    expect(result.has('n99')).toBe(true);
  });

  test('does not measure leaves already closed by the previous display', () => {
    const base = leaves([0, 0], [1, 1]);
    const meter = createMeter({ defaultTokens: 100 });
    selectOriginals(base, 2, config({ extraOriginalTokens: 0 }), meter, prior([base[0]!]));
    expect(meter.calls).toEqual({ step: 1, summary: 1 });
  });

  test('does not measure expired leaves', () => {
    const base = leaves([0, 0], [100, 100]);
    const meter = createMeter({ defaultTokens: 100 });
    selectOriginals(base, 101, config({ extraOriginalTokens: 0 }), meter);
    expect(meter.calls).toEqual({ step: 1, summary: 1 });
  });

  test('closes every interval a previous summary already covers', () => {
    const base = leaves([0, 0], [1, 1], [2, 2]);
    const meter = createMeter({ defaultTokens: 100 });
    const loose = prior([base[0]!], [], 3);
    expect(
      chosen(
        selectOriginals(base, 3, config({ extraOriginalTokens: 1_000_000 }), meter, loose),
      ),
    ).toEqual(['n1', 'n2']);
    const parent: SummaryNode = {
      id: 'n0-1',
      start: 0,
      end: 1,
      level: 2,
      summary: 'parent',
      children: ['n0', 'n1'],
    };
    const collapsed = prior([parent], [], 3);
    expect(
      chosen(
        selectOriginals(base, 3, config({ extraOriginalTokens: 1_000_000 }), meter, collapsed),
      ),
    ).toEqual(['n2']);
  });

  test('prefers a higher value over a longer previous prefix', () => {
    const base = leaves([0, 0], [1, 1], [2, 2]);
    const meter = createMeter({ defaultTokens: 100 });
    // {n0, n2} matches the previous raw display longer, {n1, n2} scores higher.
    expect(
      chosen(
        selectOriginals(
          base,
          3,
          config({ extraOriginalTokens: 200 }),
          meter,
          prior([], [], 3),
        ),
      ),
    ).toEqual(['n1', 'n2']);
  });

  test('prefers the previous prefix over a lower debit', () => {
    const base = leaves([0, 0], [1, 1]);
    const meter = createMeter(tieMeter(0, 10, 0));
    expect(
      chosen(selectOriginals(base, 2, tieConfig(26), meter, prior([], [], 2))),
    ).toEqual(['n0']);
  });

  test('prefers a lower debit when the prefix is tied', () => {
    const base = leaves([0, 0], [1, 1]);
    const meter = createMeter(tieMeter(0, 10, 0));
    expect(chosen(selectOriginals(base, 2, tieConfig(26), meter))).toEqual(['n1']);
  });

  test('does not extend a prefix that both sides already broke', () => {
    const base = leaves([0, 0], [1, 1], [2, 2]);
    const meter = createMeter({
      tokens: { 0: 4, 1: 256, 2: 81 },
      markers: { 2: 19 },
      summaries: { n1: 156 },
    });
    // Scores are 0.5, 9 and 9; debits are 4, 100 and 100 at H=4. Every
    // combination shows a summary at n0 where the previous display was raw,
    // so the prefix is tied and the newest tied leaf decides.
    expect(
      chosen(
        selectOriginals(
          base,
          3,
          config({ extraOriginalTokens: 100, retentionHorizon: 4 }),
          meter,
          prior([], [], 3),
        ),
      ),
    ).toEqual(['n2']);
  });

  test('prefers the newest leaf when score, prefix and debit tie', () => {
    const base = leaves([0, 0], [1, 1]);
    const meter = createMeter(tieMeter(0));
    expect(chosen(selectOriginals(base, 2, tieConfig(16), meter))).toEqual(['n1']);
  });

  test('caps the prefix at a changed summary text', () => {
    const base = leaves([0, 0], [1, 1], [2, 2]);
    const meter = createMeter(tieMeter(1));
    const unchanged = prior([base[0]!], [], 3);
    expect(
      chosen(selectOriginals(base, 3, tieConfig(16), meter, unchanged)),
    ).toEqual(['n1']);
    const changed = prior([{ ...base[0]!, summary: 'rewritten' }], [], 3);
    expect(
      chosen(selectOriginals(base, 3, tieConfig(16), meter, changed)),
    ).toEqual(['n2']);
  });

  test('caps the prefix when the previous display coarsened the interval', () => {
    const base = leaves([0, 0], [1, 1], [2, 2], [3, 3]);
    const meter = createMeter(tieMeter(2));
    const parent: SummaryNode = {
      id: 'n0-1',
      start: 0,
      end: 1,
      level: 2,
      summary: 'parent',
      children: ['n0', 'n1'],
    };
    expect(
      chosen(
        selectOriginals(base, 4, tieConfig(16), meter, prior([base[0]!, base[1]!], [], 4)),
      ),
    ).toEqual(['n2']);
    expect(
      chosen(
        selectOriginals(base, 4, tieConfig(16), meter, prior([parent], [], 4)),
      ),
    ).toEqual(['n3']);
  });

  test('caps the prefix at a removed reminder', () => {
    const base = leaves([0, 0], [1, 1], [2, 2]);
    const meter = createMeter(tieMeter(1));
    expect(
      chosen(
        selectOriginals(base, 3, tieConfig(16), meter, prior([base[0]!], [], 3)),
      ),
    ).toEqual(['n1']);
    const reminded = prior([base[0]!], [{ after: 0, text: 'reminder' }], 3);
    expect(
      chosen(selectOriginals(base, 3, tieConfig(16), meter, reminded)),
    ).toEqual(['n2']);
  });

  test('caps the prefix at the end of the previous view', () => {
    const base = leaves([5, 5], [6, 6]);
    const meter = createMeter(tieMeter(5));
    expect(
      chosen(
        selectOriginals(base, 7, tieConfig(16), meter, prior([], [], 7)),
      ),
    ).toEqual(['n0']);
    expect(
      chosen(
        selectOriginals(base, 7, tieConfig(16), meter, prior([], [], 3)),
      ),
    ).toEqual(['n1']);
  });
});
