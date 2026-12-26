import { pendingMerges, status } from './core.ts';
import type { HistoryEvent, Operation, Reminder, State, SummaryNode } from './core.ts';
import { prompts } from './prompts.ts';
import { selectOriginals, type RetentionMeter } from './retention.ts';

/** How much raw history and how many summary nodes to display. */
export type ViewConfig = {
  /** Extra tokens allowed for replacing visible leaf summaries with originals. */
  extraOriginalTokens: number;
  /** Completed Steps after which a leaf original expires from selection. */
  retentionHorizon: number;
  /** Soft budget for visible leaf and parent summaries. */
  visibleSummaries: number;
  /** Completed Steps between leaf-summary reminders. */
  reminderSteps: number;
  /** Fraction of the available input budget that triggers an adjustment. */
  thresholdRatio: number;
  /** Absolute token cap for the adjustment threshold. */
  thresholdTokens: number;
  /** Successful file operations listed in a rebuild notice. */
  fileOperations: number;
};

export const defaultConfig: ViewConfig = {
  extraOriginalTokens: 8_000,
  retentionHorizon: 100,
  visibleSummaries: 96,
  reminderSteps: 25,
  thresholdRatio: 0.75,
  thresholdTokens: 128_000,
  fileOperations: 32,
};

export type ViewRebuildReason =
  | 'initial'
  | 'model'
  | 'resume'
  | 'threshold'
  | 'compression'
  | 'manual';

/**
 * Serializable snapshot of the displayed history plus the policy state needed to
 * decide the next display. `visible` and `reminders` are frozen copies: a later
 * revision of a node changes the tree, never the text captured here.
 */
export type ViewCheckpoint = {
  version: 1;
  /** Provider and model identity, as supplied by the caller. */
  model: string;
  /** Time of the main-session request in milliseconds. */
  timestamp: number;
  /** Completed Step count the display was selected for. */
  consumedSteps: number;
  /** Adjustment threshold used for this request. */
  threshold: number;
  /** Frozen summary nodes currently displayed, chronological. */
  visible: readonly SummaryNode[];
  /** Frozen reminders currently displayed, by Step number. */
  reminders: readonly Reminder[];
  /** Last threshold evaluation (estimate or post-rebuild usage) was over the threshold. */
  pressure: boolean;
  /** A pressure reminder was sent; wait for a durable compression batch with an empty merge path. */
  waiting: boolean;
  /** The display was rebuilt; the first new completed Step's usage has not been observed yet. */
  awaitingUsage: boolean;
  /** First Step ordinal whose usage is new after the latest rebuild. */
  usageFloor: number;
  /** Completed Step count at which leaf-reminder counting restarted. */
  reminderAnchor: number;
  /** Number of operations included when this checkpoint was made. */
  operations: number;
  /** Why the current displayed prefix was built. */
  rebuiltBy: ViewRebuildReason;
};

const IDLE_LIMIT_MS = 72 * 60 * 60 * 1000;
const COVER_STEPS = 60;

/** `min(available input budget × trigger ratio, absolute token cap)`. */
export function adjustmentThreshold(inputBudget: number, config: ViewConfig): number {
  return Math.min(inputBudget * config.thresholdRatio, config.thresholdTokens);
}

type CoverNode = {
  first: number;
  last: number;
  left?: CoverNode;
  right?: CoverNode;
};

function block(first: number, size: number): CoverNode {
  if (size === 1) return { first, last: first };
  const half = size / 2;
  return {
    first,
    last: first + size - 1,
    left: block(first, half),
    right: block(first + half, half),
  };
}

/** The complete binary-summary forest for leaves `0..count-1`, in order. */
function coverRoots(count: number): CoverNode[] {
  const roots: CoverNode[] = [];
  let first = 0;
  while (first < count) {
    let size = 1;
    while (size * 2 <= count - first && first % (size * 2) === 0) size *= 2;
    roots.push(block(first, size));
    first += size;
  }
  return roots;
}

/**
 * Compute the logical cover first: the summary tree is laid out from leaf
 * ordinals alone, so a missing parent never changes the shape chosen for its
 * siblings. Selected missing nodes are expanded afterwards.
 */
function selectCover(
  node: CoverNode,
  alpha: number,
  rangeEnd: number,
  out: CoverNode[],
): void {
  const width = node.last - node.first + 1;
  const age = rangeEnd - node.first;
  if (width <= alpha * age) {
    out.push(node);
    return;
  }
  if (node.left !== undefined && node.right !== undefined) {
    selectCover(node.left, alpha, rangeEnd, out);
    selectCover(node.right, alpha, rangeEnd, out);
    return;
  }
  out.push(node);
}

function materialize(
  node: CoverNode,
  state: State,
  out: SummaryNode[],
): void {
  const id =
    node.first === node.last
      ? `n${node.first}`
      : `n${node.first}-${node.last}`;
  const existing = state.nodes.get(id);
  if (existing !== undefined) {
    out.push(existing);
    return;
  }
  if (node.left !== undefined && node.right !== undefined) {
    materialize(node.left, state, out);
    materialize(node.right, state, out);
    return;
  }
  out.push(state.nodes.get(`n${node.first}`)!);
}

function cover(state: State, rangeEnd: number, budget: number): SummaryNode[] {
  if (rangeEnd <= 0 || budget <= 0) return [];
  // Every leaf fits the soft budget, so no parent can improve the cover.
  if (rangeEnd <= budget) {
    const visible: SummaryNode[] = [];
    for (let index = 0; index < rangeEnd; index += 1) {
      visible.push(state.nodes.get(`n${index}`)!);
    }
    return visible;
  }
  const roots = coverRoots(rangeEnd);
  const choose = (alpha: number): CoverNode[] => {
    const selected: CoverNode[] = [];
    for (const root of roots) selectCover(root, alpha, rangeEnd, selected);
    return selected;
  };

  let low = 0;
  let high = 1;
  for (let iteration = 0; iteration < COVER_STEPS; iteration += 1) {
    const middle = (low + high) / 2;
    if (choose(middle).length > budget) low = middle;
    else high = middle;
  }

  let selected = choose(high);
  if (selected.length > budget) selected = choose(1);

  // Spend spare slots on the most recent logical parents before expanding any
  // missing summaries. Expanding after materialization would coarsen the wrong
  // part of the tree whenever a selected parent is absent.
  while (selected.length < budget) {
    let index = -1;
    for (let cursor = selected.length - 1; cursor >= 0; cursor -= 1) {
      if (selected[cursor]!.left !== undefined) {
        index = cursor;
        break;
      }
    }
    if (index < 0) break;
    const node = selected[index]!;
    selected.splice(index, 1, node.left!, node.right!);
  }

  const visible: SummaryNode[] = [];
  for (const node of selected) materialize(node, state, visible);
  return visible;
}

/**
 * Choose summary nodes to display.
 *
 * The cover spans every generated leaf and leaves uncovered Steps raw. The
 * retention policy then chooses which visible leaf originals stay raw, and
 * those leaf summaries are removed from the same cover once.
 */
export function selectVisible(
  state: State,
  completedSteps: number,
  config: ViewConfig,
  meter: RetentionMeter,
  previous?: ViewCheckpoint,
): SummaryNode[] {
  if (completedSteps <= 0 || state.nextLeaf <= 0) return [];

  const base = cover(state, state.nextLeaf, config.visibleSummaries);
  const originals = selectOriginals(base, completedSteps, config, meter, previous);
  if (originals.size === 0) return base;
  return base.filter((node) => !originals.has(node.id));
}

function completedStepCount(events: readonly HistoryEvent[]): number {
  let count = 0;
  for (const event of events) {
    if (event.kind !== 'step' || event.complete === false) continue;
    count = Math.max(count, event.step + 1);
  }
  return count;
}

function firstUsageAfter(
  events: readonly HistoryEvent[],
  floor: number,
): { step: number; tokens: number } | undefined {
  let found: { step: number; tokens: number } | undefined;
  for (const event of events) {
    if (event.kind !== 'step' || event.complete === false) continue;
    if (typeof event.tokens !== 'number' || event.step < floor) continue;
    if (found === undefined || event.step < found.step) {
      found = { step: event.step, tokens: event.tokens };
    }
  }
  return found;
}

function latestLeafReset(
  operations: readonly Operation[],
  events: readonly HistoryEvent[],
): number | undefined {
  let reset: number | undefined;
  for (const operation of operations) {
    if (operation.revision === true) continue;
    if (operation.node.children !== undefined) continue;
    const event = events.find((entry) => entry.ids.includes(operation.anchor));
    if (event === undefined) continue;
    const at = event.step + 1;
    reset = reset === undefined ? at : Math.max(reset, at);
  }
  return reset;
}

function hasDurableCreate(operations: readonly Operation[]): boolean {
  for (const operation of operations) {
    if (operation.revision !== true) return true;
  }
  return false;
}

function freezeNode(node: SummaryNode): SummaryNode {
  const copy = {
    id: node.id,
    start: node.start,
    end: node.end,
    level: node.level,
    summary: node.summary,
  } as SummaryNode;
  if (node.children !== undefined) {
    copy.children = [node.children[0], node.children[1]];
  }
  return Object.freeze(copy);
}

function freezeReminder(reminder: Reminder): Reminder {
  return Object.freeze({ after: reminder.after, text: reminder.text });
}

function displayedNodes(
  selected: readonly SummaryNode[],
  previous: ViewCheckpoint | undefined,
): readonly SummaryNode[] {
  const visible: SummaryNode[] = [];
  let reusePrefix = previous !== undefined;
  for (const node of selected) {
    if (reusePrefix && previous !== undefined) {
      const old = previous.visible[visible.length];
      if (
        old !== undefined &&
        old.id === node.id &&
        old.start === node.start &&
        old.end === node.end &&
        old.level === node.level &&
        old.summary === node.summary
      ) {
        visible.push(old);
        continue;
      }
      reusePrefix = false;
    }
    visible.push(freezeNode(node));
  }
  return Object.freeze(visible);
}

/**
 * Apply a previously prepared display, or clear the display, without deciding
 * anything. Query helpers use this to read the model-visible history.
 */
export function applyView(state: State, view: ViewCheckpoint | undefined): void {
  if (view === undefined) {
    state.visible = [];
    state.reminders = [];
    return;
  }
  state.visible = [...view.visible];
  state.reminders = [...view.reminders];
}

/**
 * Decide whether to reuse or rebuild the displayed history, then apply the
 * result to `state` for projection and return the checkpoint to persist.
 *
 * `estimatedTokens` is the projected size of the next request; `inputBudget` is
 * the model's available input capacity. Both are supplied by the caller.
 *
 * `manual` marks a user-triggered rebuild, which happens outside a request: it
 * skips the pressure wait and always rebuilds, but keeps the previous real
 * request's timestamp while that timestamp can still be reused, so the idle
 * rule is not reset by the command itself.
 *
 * `fileOperations` formats the file working set embedded in a rebuild notice.
 * It is called at most once, only when this call emits a notice, so an ordinary
 * request never reads or formats file history.
 */
export function prepareView(
  state: State,
  events: readonly HistoryEvent[],
  operations: readonly Operation[],
  previous: ViewCheckpoint | undefined,
  request: {
    model: string;
    now: number;
    inputBudget: number;
    estimatedTokens: number;
    manual?: boolean;
    fileOperations?: () => string;
  },
  config: ViewConfig,
  meter: RetentionMeter,
): ViewCheckpoint {
  const completedSteps = completedStepCount(events);
  const threshold = adjustmentThreshold(request.inputBudget, config);
  const operationCount = operations.length;
  const reminderEvery = config.reminderSteps;

  const stale =
    previous !== undefined &&
    (previous.operations > operationCount ||
      previous.consumedSteps > completedSteps ||
      previous.visible.some((node) => {
        const current = state.nodes.get(node.id);
        return (
          current === undefined ||
          current.start !== node.start ||
          current.end !== node.end
        );
      }));

  const reusable = previous !== undefined && !stale;
  const newOperations = reusable ? operations.slice(previous.operations) : [];
  const leafReset = reusable
    ? latestLeafReset(newOperations, events)
    : undefined;

  let reminderAnchor = reusable ? previous.reminderAnchor : completedSteps;
  if (leafReset !== undefined) {
    reminderAnchor = Math.max(reminderAnchor, leafReset);
  }
  if (reminderAnchor > completedSteps) reminderAnchor = completedSteps;

  let awaitingUsage = reusable ? previous.awaitingUsage : true;
  let usageFloor = reusable ? previous.usageFloor : completedSteps;
  let pressure = reusable ? previous.pressure : false;
  let waiting = reusable ? previous.waiting : false;

  let observed: { step: number; tokens: number } | undefined;
  if (reusable && previous.awaitingUsage) {
    observed = firstUsageAfter(events, previous.usageFloor);
  }
  // Existing history or a displayed summary means a view was actually
  // selected. Only the empty bootstrap, created before any history exists, has
  // no display to adjust and therefore cannot enter the waiting state.
  const adjusted =
    reusable &&
    previous !== undefined &&
    (previous.consumedSteps > 0 || previous.visible.length > 0);
  if (observed !== undefined) {
    awaitingUsage = false;
    pressure = observed.tokens > previous!.threshold;
    waiting = pressure && adjusted;
  }

  const waitingBefore = reusable ? previous.waiting : false;
  const manual = request.manual === true;
  let reason: ViewRebuildReason | undefined;
  if (manual) {
    reason = 'manual';
  } else if (!reusable) {
    reason = request.estimatedTokens >= threshold ? 'threshold' : 'initial';
  } else if (previous.model !== request.model) {
    reason = 'model';
  } else if (request.now - previous.timestamp > IDLE_LIMIT_MS) {
    reason = 'resume';
  } else if (
    waitingBefore &&
    hasDurableCreate(newOperations) &&
    pendingMerges(state).length === 0
  ) {
    reason = 'compression';
  } else if (
    !waiting &&
    !awaitingUsage &&
    (request.estimatedTokens >= threshold ||
      (observed !== undefined && pressure && !adjusted))
  ) {
    reason = 'threshold';
  }

  if (reason !== undefined) {
    const selected = selectVisible(
      state,
      completedSteps,
      config,
      meter,
      reusable ? previous : undefined,
    );
    const visible = displayedNodes(selected, reusable ? previous : undefined);

    awaitingUsage = true;
    usageFloor = completedSteps;
    waiting = false;
    pressure = reason === 'threshold';

    state.visible = [...visible];

    const reminders: Reminder[] = [];
    if (reason !== 'initial') {
      // Only a notice displays the working set; initial rebuilds and ordinary
      // requests must not format it.
      const fileOperations = request.fileOperations?.() ?? '';
      reminders.push(
        freezeReminder({
          after: completedSteps - 1,
          text: prompts.rebuildNotice(fileOperations),
        }),
      );
    }
    if (completedSteps - reminderAnchor >= reminderEvery) {
      reminders.push(
        freezeReminder({
          after: Math.max(0, completedSteps - 1),
          text: status(state, false),
        }),
      );
      reminderAnchor = completedSteps;
    }
    state.reminders = [...reminders];

    // A manual rebuild is not a real request. Keep the last request's timestamp
    // so the idle rule still measures real requests, unless that timestamp is
    // already past the limit: then the command itself is the freshest activity
    // and the next prompt must not immediately rebuild again.
    const timestamp =
      manual &&
      previous !== undefined &&
      request.now - previous.timestamp <= IDLE_LIMIT_MS
        ? previous.timestamp
        : request.now;

    return {
      version: 1,
      model: request.model,
      timestamp,
      consumedSteps: completedSteps,
      threshold,
      visible,
      reminders: Object.freeze(reminders),
      pressure,
      waiting,
      awaitingUsage,
      usageFloor,
      reminderAnchor,
      operations: operationCount,
      rebuiltBy: reason,
    };
  }

  // Reuse the displayed prefix. Projection appends new raw content after it.
  const base = previous!;
  applyView(state, base);
  const reminders = [...base.reminders];

  if (observed !== undefined && pressure) {
    reminders.push(
      freezeReminder({ after: observed.step, text: status(state, true) }),
    );
    reminderAnchor = completedSteps;
  } else if (completedSteps - reminderAnchor >= reminderEvery) {
    reminders.push(
      freezeReminder({
        after: Math.max(0, completedSteps - 1),
        text: status(state, false),
      }),
    );
    reminderAnchor = completedSteps;
  }
  state.reminders = [...reminders];

  return {
    version: 1,
    model: request.model,
    timestamp: request.now,
    consumedSteps: completedSteps,
    threshold,
    visible: base.visible,
    reminders: Object.freeze(reminders),
    pressure,
    waiting,
    awaitingUsage,
    usageFloor,
    reminderAnchor,
    operations: operationCount,
    rebuiltBy: base.rebuiltBy,
  };
}
