import type { SummaryNode } from './core.ts';
import type { ViewCheckpoint, ViewConfig } from './view.ts';

/**
 * Token measurements for original-context selection.
 *
 * `step.tokens` excludes the Step's end marker and the independent Harness
 * messages before it; `step.gap` is that incoming gap and `step.marker` is the
 * end marker. `summary` counts the whole displayed summary message.
 */
export interface RetentionMeter {
  step(step: number, includeGap: boolean): { tokens: number; marker: number; gap: number };
  summary(node: SummaryNode): number;
}

type Candidate = {
  node: SummaryNode;
  /** `max(0, original - summary)` for the whole leaf. */
  debit: number;
  /** Time-weighted value of the leaf's scored steps. */
  score: number;
};

type Choice = {
  score: number;
  /** Leading candidates kept as originals while matching the previous prefix. */
  prefix: number;
  debit: number;
  /** Bit `i` set means candidate `i` keeps its original. */
  picked: bigint;
};

/**
 * Choose which leaves of the summary cover keep their original messages.
 *
 * `base` is the chronological cover of every summarized leaf. Leaves already
 * hidden by a summary in `previous` stay hidden, expired leaves are dropped,
 * and the remainder is solved exactly as a 0/1 knapsack: maximum weighted
 * value, then the longest projected prefix shared with `previous`, then the
 * smallest debit, then the newest leaves.
 */
export function selectOriginals(
  base: readonly SummaryNode[],
  completedSteps: number,
  config: Pick<ViewConfig, 'extraOriginalTokens' | 'retentionHorizon'>,
  meter: RetentionMeter,
  previous?: Pick<ViewCheckpoint, 'visible' | 'reminders' | 'consumedSteps'>,
): ReadonlySet<string> {
  if (completedSteps <= 0 || base.length === 0) return new Set();

  const horizon = config.retentionHorizon;
  const budget = config.extraOriginalTokens;
  const visible = previous?.visible ?? [];

  // `visible` is chronological, so one pass decides every leaf overlap.
  let shown = 0;
  const candidates: Candidate[] = [];
  for (const node of base) {
    if (node.children !== undefined) continue;
    // A leaf whose latest Step is already past the horizon never comes back.
    if (completedSteps - 1 - node.end >= horizon) continue;
    while (shown < visible.length && visible[shown]!.end < node.start) shown += 1;
    if (shown < visible.length && visible[shown]!.start <= node.end) continue;
    candidates.push(measure(node, completedSteps, horizon, meter));
  }
  if (candidates.length === 0) return new Set();

  let total = 0;
  let allUseful = true;
  for (const candidate of candidates) {
    total += candidate.debit;
    // A free, worthless leaf is still preferred for the prefix or newest tie.
    if (candidate.score === 0 && candidate.debit > 0) allUseful = false;
  }
  if (total <= budget && allUseful) {
    const all = new Set<string>();
    for (const candidate of candidates) all.add(candidate.node.id);
    return all;
  }

  // A leaf whose debit exceeds the whole budget can never be restored. The
  // first such leaf is a fixed projected difference, so it also ends the
  // prefix that later choices can extend.
  let firstUnaffordable = candidates.length;
  for (let index = 0; index < candidates.length; index += 1) {
    if (candidates[index]!.debit > budget) {
      firstUnaffordable = index;
      break;
    }
  }

  // Remove unaffordable leaves individually; later cheap leaves stay eligible.
  const affordable = candidates.filter((candidate) => candidate.debit <= budget);
  if (affordable.length === 0) return new Set();

  // Every candidate before the first unaffordable leaf is affordable, so the
  // prefix run and the DP's affordable indices line up there.
  const prefixCount = previous === undefined
    ? 0
    : Math.min(firstUnaffordable, prefixEligibleCount(base, candidates, previous));
  const states = new Map<number, Choice>();
  states.set(0, { score: 0, prefix: 0, debit: 0, picked: 0n });

  for (let index = 0; index < affordable.length; index += 1) {
    const candidate = affordable[index]!;
    const bit = 1n << BigInt(index);
    // Snapshot the choices this item may extend; new costs are not sources.
    const snapshot = [...states];

    for (const [spent, state] of snapshot) {
      const next = spent + candidate.debit;
      if (next > budget) continue;

      const score = state.score + candidate.score;
      const prefix = index < prefixCount && state.prefix === index
        ? index + 1
        : state.prefix;
      const known = states.get(next);

      let picked: bigint;
      if (known === undefined || score > known.score) {
        picked = state.picked | bit;
      } else if (score < known.score) {
        continue;
      } else if (prefix > known.prefix) {
        picked = state.picked | bit;
      } else if (prefix < known.prefix) {
        continue;
      } else {
        picked = state.picked | bit;
        if (picked <= known.picked) continue;
      }
      states.set(next, { score, prefix, debit: next, picked });
    }
  }

  let best: Choice | undefined;
  for (const choice of states.values()) {
    if (best === undefined || better(choice, best)) best = choice;
  }
  if (best === undefined) return new Set();

  const kept = new Set<string>();
  let bit = 1n;
  for (const candidate of affordable) {
    if ((best.picked & bit) !== 0n) kept.add(candidate.node.id);
    bit <<= 1n;
  }
  return kept;
}

function measure(
  node: SummaryNode,
  completedSteps: number,
  horizon: number,
  meter: RetentionMeter,
): Candidate {
  let original = 0;
  let score = 0;
  for (let step = node.start; step <= node.end; step += 1) {
    const inside = step > node.start;
    const measured = meter.step(step, inside);
    const gap = inside ? measured.gap : 0;
    original += measured.tokens + measured.marker + gap;

    const decay = Math.max(0, 1 - (completedSteps - 1 - step) / horizon);
    score += Math.sqrt(measured.tokens + gap) * decay * decay;
  }
  return {
    node,
    debit: Math.max(0, original - meter.summary(node)),
    score,
  };
}

/**
 * How many leading candidates can still extend the previous projected prefix.
 *
 * Everything up to the first fixed difference matches `previous` when those
 * candidates keep their originals; after that point no choice can lengthen the
 * prefix. Fixed differences are a differently displayed summary interval, a
 * changed summary text, a removed reminder, and the end of the previous view.
 */
function prefixEligibleCount(
  base: readonly SummaryNode[],
  candidates: readonly Candidate[],
  previous: Pick<ViewCheckpoint, 'visible' | 'reminders' | 'consumedSteps'>,
): number {
  let boundary = previous.consumedSteps;
  for (const reminder of previous.reminders) {
    if (reminder.after + 1 < boundary) boundary = reminder.after + 1;
  }

  const candidateIds = new Set<string>();
  for (const candidate of candidates) candidateIds.add(candidate.node.id);
  const previousById = new Map<string, SummaryNode>();
  for (const node of previous.visible) previousById.set(node.id, node);

  const fixed = new Map<string, SummaryNode>();
  for (const node of base) {
    if (candidateIds.has(node.id)) continue;
    fixed.set(node.id, node);
    const old = previousById.get(node.id);
    if ((old === undefined || !sameNode(node, old)) && node.start < boundary) {
      boundary = node.start;
    }
  }
  for (const old of previous.visible) {
    const current = fixed.get(old.id);
    if ((current === undefined || !sameNode(current, old)) && old.start < boundary) {
      boundary = old.start;
    }
  }

  let count = 0;
  for (const candidate of candidates) {
    if (candidate.node.start >= boundary) break;
    count += 1;
  }
  return count;
}

function sameNode(left: SummaryNode, right: SummaryNode): boolean {
  return (
    left.id === right.id &&
    left.start === right.start &&
    left.end === right.end &&
    left.summary === right.summary
  );
}

function better(left: Choice, right: Choice): boolean {
  if (left.score !== right.score) return left.score > right.score;
  if (left.prefix !== right.prefix) return left.prefix > right.prefix;
  if (left.debit !== right.debit) return left.debit < right.debit;
  return left.picked > right.picked;
}
