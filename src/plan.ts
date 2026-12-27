import type { State, SummaryNode } from './core.ts';

/** Default soft cap on displayed summary nodes. */
export const defaultVisibleSummaries = 96;

const COVER_STEPS = 60;

/** An aligned power-of-two leaf range; children are derived from ordinals. */
type Block = { first: number; last: number };

type Entry = { first: number; last: number; node: SummaryNode };

type Plan = {
  visible: SummaryNode[];
  pending: [string, string, string][];
};

function idOf(first: number, last: number): string {
  return first === last ? `n${first}` : `n${first}-${last}`;
}

/** The complete binary-summary forest for leaves `0..count-1`, in order. */
function coverRoots(count: number): Block[] {
  const roots: Block[] = [];
  let first = 0;
  while (first < count) {
    let size = 1;
    while (size * 2 <= count - first && first % (size * 2) === 0) size *= 2;
    roots.push({ first, last: first + size - 1 });
    first += size;
  }
  return roots;
}

/**
 * Compute the logical cover: the summary tree is laid out from leaf ordinals
 * alone, so a missing parent never changes the shape chosen for its siblings.
 */
function selectCover(
  first: number,
  last: number,
  alpha: number,
  rangeEnd: number,
  out: Block[],
): void {
  const size = last - first + 1;
  if (size === 1 || size <= alpha * (rangeEnd - first)) {
    out.push({ first, last });
    return;
  }
  const half = size / 2;
  selectCover(first, first + half - 1, alpha, rangeEnd, out);
  selectCover(first + half, last, alpha, rangeEnd, out);
}

/**
 * The finest logical cover that fits the soft budget: parents are preferred
 * for ranges old enough that one summary costs less than its width in slots.
 * Spare slots go to the most recent logical parents.
 */
function idealCover(rangeEnd: number, budget: number): Block[] {
  if (rangeEnd <= 0 || budget <= 0) return [];
  if (rangeEnd <= budget) {
    const leaves: Block[] = [];
    for (let index = 0; index < rangeEnd; index += 1) {
      leaves.push({ first: index, last: index });
    }
    return leaves;
  }

  const roots = coverRoots(rangeEnd);
  const choose = (alpha: number): Block[] => {
    const selected: Block[] = [];
    for (const root of roots) {
      selectCover(root.first, root.last, alpha, rangeEnd, selected);
    }
    return selected;
  };

  let low = 0;
  let high = 1;
  for (let iteration = 0; iteration < COVER_STEPS; iteration += 1) {
    const middle = (low + high) / 2;
    if (choose(middle).length > budget) low = middle;
    else high = middle;
  }

  const selected = choose(high);
  while (selected.length < budget) {
    let index = selected.length - 1;
    while (index >= 0 && selected[index].first === selected[index].last) {
      index -= 1;
    }
    if (index < 0) break;
    const node = selected[index];
    const half = (node.last - node.first + 1) / 2;
    selected.splice(
      index,
      1,
      { first: node.first, last: node.first + half - 1 },
      { first: node.first + half, last: node.last },
    );
  }
  return selected;
}

/**
 * A parent may only display after both direct children displayed before it.
 * A leaf summary is displayable as soon as it exists; a parent that already
 * displayed stays available without rechecking its children.
 */
function displayable(node: SummaryNode, displayed: ReadonlySet<string>): boolean {
  const children = node.children;
  if (children === undefined) return true;
  return (
    displayed.has(node.id) ||
    (displayed.has(children[0]) && displayed.has(children[1]))
  );
}

/**
 * Expand a block down to displayable nodes. Missing leaves stay raw; nothing
 * is fabricated for them.
 */
function expand(
  block: Block,
  nodes: ReadonlyMap<string, SummaryNode>,
  displayed: ReadonlySet<string>,
  out: Entry[],
): void {
  const node = nodes.get(idOf(block.first, block.last));
  if (node !== undefined && displayable(node, displayed)) {
    out.push({ first: block.first, last: block.last, node });
    return;
  }
  if (block.last > block.first) {
    const half = (block.last - block.first + 1) / 2;
    expand({ first: block.first, last: block.first + half - 1 }, nodes, displayed, out);
    expand({ first: block.first + half, last: block.last }, nodes, displayed, out);
  }
}

/** The id of the parent shared by two adjacent, aligned entries. */
function siblingParent(left: Entry, right: Entry): string | undefined {
  const size = left.last - left.first + 1;
  if (right.last - right.first + 1 !== size) return undefined;
  if (right.first !== left.last + 1) return undefined;
  if (left.first % (size * 2) !== 0) return undefined;
  return idOf(left.first, right.last);
}

/**
 * Replace the oldest adjacent siblings whose parent already displayed with
 * that parent, in one ordered sweep, until the soft limit is met.
 */
function mergeAvailable(
  entries: Entry[],
  nodes: ReadonlyMap<string, SummaryNode>,
  displayed: ReadonlySet<string>,
  limit: number,
): Entry[] {
  if (entries.length <= limit) return entries;
  const merged: Entry[] = [];
  let excess = entries.length - limit;
  let index = 0;
  while (index < entries.length) {
    const left = entries[index];
    if (excess > 0 && index + 1 < entries.length) {
      const right = entries[index + 1];
      const parent = siblingParent(left, right);
      if (parent !== undefined) {
        const node = nodes.get(parent);
        if (node !== undefined && displayable(node, displayed)) {
          merged.push({ first: left.first, last: right.last, node });
          excess -= 1;
          index += 2;
          continue;
        }
      }
    }
    merged.push(left);
    index += 1;
  }
  return merged;
}

/**
 * Name the oldest sibling pairs whose parent is missing. Pending L2 pairs are
 * credited first when both leaves displayed before; new L3+ pairs require both
 * children currently readable. Forecast leaves widen the deficit but never
 * enter `visible`.
 */
function noteNeededMerges(
  entries: readonly Entry[],
  nodes: ReadonlyMap<string, SummaryNode>,
  visibleIds: ReadonlySet<string>,
  displayed: ReadonlySet<string>,
  budget: number,
  newLeaves: number,
  pending: [string, string, string][],
  pendingParents: Set<string>,
): void {
  let deficit = entries.length + newLeaves - budget;
  if (deficit <= 0) return;

  // Pending L2 pairs whose leaves both displayed before replace those two
  // entries once generated, even if the leaves are not currently visible.
  let index = 0;
  while (index + 1 < entries.length && deficit > 0) {
    const left = entries[index];
    const right = entries[index + 1];
    const parent = siblingParent(left, right);
    if (
      parent !== undefined &&
      pendingParents.has(parent) &&
      displayed.has(left.node.id) &&
      displayed.has(right.node.id)
    ) {
      deficit -= 1;
      index += 2;
      continue;
    }
    index += 1;
  }
  if (deficit <= 0) return;

  index = 0;
  while (index + 1 < entries.length && deficit > 0) {
    const left = entries[index];
    const right = entries[index + 1];
    const parent = siblingParent(left, right);
    if (
      parent === undefined ||
      nodes.has(parent) ||
      pendingParents.has(parent) ||
      left.first === left.last ||
      !visibleIds.has(left.node.id) ||
      !visibleIds.has(right.node.id)
    ) {
      index += 1;
      continue;
    }
    pendingParents.add(parent);
    pending.push([left.node.id, right.node.id, parent]);
    deficit -= 1;
    index += 2;
  }
}

/**
 * Choose the summaries to display and the merges the next rebuild still needs.
 *
 * `leafCount` defaults to the generated leaves. A forecast passes
 * `nextLeaf + 1`; its extra leaf widens the deficit without entering `visible`.
 */
export function planCover(
  state: State,
  budget: number,
  leafCount = state.nextLeaf,
): Plan {
  const rangeEnd = Math.max(0, Math.trunc(leafCount));
  const pending: [string, string, string][] = [];
  const pendingParents = new Set<string>();

  // Aligned missing L2 pairs are always worth preparing early, including a
  // pair completed by the hypothetical next leaf during a forecast.
  for (let start = 0; start + 1 < rangeEnd; start += 2) {
    const parent = `n${start}-${start + 1}`;
    if (state.nodes.has(parent)) continue;
    pendingParents.add(parent);
    pending.push([`n${start}`, `n${start + 1}`, parent]);
  }

  if (state.nextStep === 0 || rangeEnd <= 0) return { visible: [], pending };

  const visibleIds = new Set(state.visible.map((node) => node.id));
  const displayed = state.displayed ?? visibleIds;
  const merged: Entry[] = [];
  for (const selected of idealCover(rangeEnd, budget)) {
    expand(selected, state.nodes, displayed, merged);
  }

  const newLeaves = Math.max(0, rangeEnd - state.nextLeaf);
  const entries = mergeAvailable(
    merged,
    state.nodes,
    displayed,
    budget - newLeaves,
  );
  noteNeededMerges(
    entries,
    state.nodes,
    visibleIds,
    displayed,
    budget,
    newLeaves,
    pending,
    pendingParents,
  );
  return { visible: entries.map((entry) => entry.node), pending };
}
