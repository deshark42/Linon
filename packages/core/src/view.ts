import { protectedUsers, status } from './core.ts';
import type { Change, HistoryEvent, Reminder, State, SummaryNode } from './core.ts';
import { defaultVisibleSummaries, planCover } from './plan.ts';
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
  /** Fraction of the available input budget at which rebuild reminders begin. */
  thresholdRatio: number;
  /** Absolute token cap for the first rebuild reminder. */
  thresholdTokens: number;
  /** Successful file operations listed in a rebuild notice. */
  fileOperations: number;
};

export const defaultConfig: ViewConfig = {
  extraOriginalTokens: 8_000,
  retentionHorizon: 100,
  visibleSummaries: defaultVisibleSummaries,
  reminderSteps: 25,
  thresholdRatio: 0.75,
  thresholdTokens: 128_000,
  fileOperations: 32,
};

export type ViewRebuildReason =
  | 'initial'
  | 'model'
  | 'resume'
  | 'agent'
  | 'forced'
  | 'manual';

/**
 * Serializable snapshot of the displayed history plus the policy state needed to
 * decide the next display. `visible` and `reminders` are frozen copies: a later
 * revision of a node changes the tree, never the text captured here.
 */
export type ViewCheckpoint = {
  version: 2;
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
  /**
   * Summary IDs a real request actually displayed, cumulative and branch
   * scoped. A manual preview does not extend this list.
   */
  displayed: readonly string[];
  /** User message IDs protected when the display was last rebuilt. */
  protectedUsers: readonly string[];
  /** Highest rebuild reminder stage emitted for the current display (0 none, 1-4). */
  stage: number;
  /** Token estimate at which the next request rebuilds without waiting for a request. */
  forceThreshold: number;
  /** The display was rebuilt; the next Step's usage has not been observed yet. */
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
const FORCE_RATIO = 0.9;
const FORCE_TOKENS = 192_000;
const REMINDER_STAGES = 4;

/** `min(available input budget × trigger ratio, absolute token cap)`. */
export function adjustmentThreshold(inputBudget: number, config: ViewConfig): number {
  return Math.min(inputBudget * config.thresholdRatio, config.thresholdTokens);
}

/** `min(available input budget × forced ratio, absolute forced cap)`. */
export function forceThreshold(inputBudget: number): number {
  return Math.min(inputBudget * FORCE_RATIO, FORCE_TOKENS);
}

/**
 * Highest reminder stage the estimate has reached. Stage 1 sits at the first
 * reminder threshold and each later stage bisects the gap to the forced
 * threshold. Each point is evaluated exactly once and compared as a ceiling,
 * so repeated bisection never accumulates rounding.
 */
function reminderStage(estimatedTokens: number, threshold: number, limit: number): number {
  if (limit <= threshold) return 0;
  let stage = 0;
  for (let candidate = 1; candidate <= REMINDER_STAGES; candidate += 1) {
    const point = threshold + (limit - threshold) * (1 - 2 ** (1 - candidate));
    if (estimatedTokens < Math.ceil(point)) break;
    stage = candidate;
  }
  return stage;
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

  const base = planCover(state, config.visibleSummaries).visible;
  if (base.length === 0) return [];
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

function hasUsageAfter(
  events: readonly HistoryEvent[],
  floor: number,
): boolean {
  for (const event of events) {
    if (event.kind !== 'step' || event.complete === false) continue;
    if (typeof event.tokens === 'number' && event.step >= floor) return true;
  }
  return false;
}

function latestLeafReset(
  operations: readonly Change[],
  events: readonly HistoryEvent[],
): number | undefined {
  let reset: number | undefined;
  for (const operation of operations) {
    // Pending summaries advance neither the visible range nor the reminder
    // anchor; only a formal leaf creation resets the periodic reminder count.
    if ('pending' in operation || operation.revision === true) continue;
    if (operation.node.children !== undefined) continue;
    const event = events.find((entry) => entry.ids.includes(operation.anchor));
    if (event === undefined) continue;
    const at = event.step + 1;
    reset = reset === undefined ? at : Math.max(reset, at);
  }
  return reset;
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
  const copy: Reminder = { after: reminder.after, text: reminder.text };
  if (reminder.atGapEnd === true) copy.atGapEnd = true;
  return Object.freeze(copy);
}

function sameIdSet(ids: readonly string[], values: ReadonlySet<string>): boolean {
  if (ids.length !== values.size) return false;
  for (const id of ids) if (!values.has(id)) return false;
  return true;
}

function sameIdList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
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
    state.displayed = undefined;
    state.protectedUsers = undefined;
    return;
  }
  state.visible = [...view.visible];
  state.reminders = [...view.reminders];
  const displayed = new Set<string>(view.displayed);
  // A non-manual checkpoint is saved only after its projection succeeded, so
  // its current visible nodes were sent even though the checkpoint's
  // `displayed` deliberately excludes the request that just selected them.
  // Query/compression snapshots in that same response must still see them.
  if (view.rebuiltBy !== 'manual') {
    for (const node of view.visible) displayed.add(node.id);
  }
  state.displayed = displayed;
  state.protectedUsers = [...view.protectedUsers];
}

/**
 * Decide whether to reuse or rebuild the displayed history, then apply the
 * result to `state` for projection and return the checkpoint to persist.
 *
 * `estimatedTokens` is the projected size of the next request; `inputBudget` is
 * the model's available input capacity. Both are supplied by the caller.
 *
 * `manual` marks a user-triggered rebuild, which happens outside a request: it
 * always rebuilds, but keeps the previous real request's timestamp while that
 * timestamp can still be reused, so the idle rule is not reset by the command
 * itself.
 *
 * `agent` marks a successful `ctx_rebuild` request from the model: the next
 * real request rebuilds before it is sent. A forced rebuild or a model change
 * takes precedence because it happens whether or not the tool was called.
 *
 * `fileOperations` formats the file working set embedded in a rebuild notice.
 * It is called at most once, only when this call emits a notice, so an ordinary
 * request never reads or formats file history.
 */
export function prepareView(
  state: State,
  events: readonly HistoryEvent[],
  operations: readonly Change[],
  previous: ViewCheckpoint | undefined,
  request: {
    model: string;
    now: number;
    inputBudget: number;
    estimatedTokens: number;
    manual?: boolean;
    agent?: boolean;
    fileOperations?: () => string;
  },
  config: ViewConfig,
  meter: RetentionMeter,
): ViewCheckpoint {
  const completedSteps = completedStepCount(events);
  const threshold = adjustmentThreshold(request.inputBudget, config);
  const forcedAt = forceThreshold(request.inputBudget);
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

  // The saved display is what the model saw. A manual checkpoint's visible
  // nodes have not been sent yet, so they become displayed only when a real
  // request reuses them. A stale checkpoint belongs to an incompatible branch
  // or generation and contributes no display evidence.
  const displayed = new Set<string>();
  if (previous === undefined) {
    if (state.displayed !== undefined) {
      for (const id of state.displayed) displayed.add(id);
    } else {
      for (const node of state.visible) displayed.add(node.id);
    }
  } else if (!stale) {
    for (const id of previous.displayed) {
      if (state.nodes.has(id)) displayed.add(id);
    }
    if (previous.rebuiltBy !== 'manual') {
      for (const node of previous.visible) displayed.add(node.id);
    }
  }

  state.visibleBudget = config.visibleSummaries;
  if (previous !== undefined && !stale) applyView(state, previous);
  state.displayed = displayed;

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
  let stage = reusable ? previous.stage : 0;

  if (
    reusable &&
    previous.awaitingUsage &&
    hasUsageAfter(events, previous.usageFloor)
  ) {
    awaitingUsage = false;
  }

  const manual = request.manual === true;
  const forced = request.estimatedTokens >= Math.ceil(forcedAt);
  let reason: ViewRebuildReason | undefined;
  if (manual) {
    reason = 'manual';
  } else if (!reusable) {
    // A cold display still honors an explicit request or an over-limit
    // estimate; only an ordinary bootstrap is labeled initial.
    reason = forced ? 'forced' : request.agent === true ? 'agent' : 'initial';
  } else if (previous.model !== request.model) {
    reason = 'model';
  } else if (request.now - previous.timestamp > IDLE_LIMIT_MS) {
    reason = 'resume';
  } else if (!awaitingUsage && forced) {
    reason = 'forced';
  } else if (request.agent === true) {
    reason = 'agent';
  }

  const protectedAtRebuild =
    reason !== undefined ? protectedUsers(events) : previous!.protectedUsers;
  if (reason === undefined && previous?.rebuiltBy === 'manual') {
    for (const node of previous.visible) displayed.add(node.id);
  }
  const displayedValue =
    previous !== undefined && sameIdSet(previous.displayed, displayed)
      ? previous.displayed
      : Object.freeze([...displayed]);
  const protectedValue =
    previous !== undefined &&
    sameIdList(previous.protectedUsers, protectedAtRebuild)
      ? previous.protectedUsers
      : Object.freeze([...protectedAtRebuild]);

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
    stage = 0;

    state.visible = [...visible];
    for (const node of visible) displayed.add(node.id);
    state.displayed = displayed;
    state.protectedUsers = protectedValue;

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
    // A cold display has no pre-rebuild usage to distrust, so a high initial
    // estimate still warns without pretending the bootstrap was forced.
    const initialStage =
      reason === 'initial'
        ? reminderStage(request.estimatedTokens, threshold, forcedAt)
        : 0;
    const periodicDue = completedSteps - reminderAnchor >= reminderEvery;
    if (initialStage > 0) {
      reminders.push(
        freezeReminder({
          after: completedSteps - 1,
          atGapEnd: true,
          text: status(state, {
            stage: initialStage,
            forceThreshold: forcedAt,
            estimatedTokens: request.estimatedTokens,
          }),
        }),
      );
      stage = initialStage;
      if (periodicDue) reminderAnchor = completedSteps;
    } else if (periodicDue) {
      reminders.push(
        freezeReminder({
          after: Math.max(0, completedSteps - 1),
          text: status(state, 'periodic'),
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
      version: 2,
      model: request.model,
      timestamp,
      consumedSteps: completedSteps,
      threshold,
      stage,
      forceThreshold: forcedAt,
      visible,
      reminders: Object.freeze(reminders),
      displayed: displayedValue,
      protectedUsers: protectedValue,
      awaitingUsage,
      usageFloor,
      reminderAnchor,
      operations: operationCount,
      rebuiltBy: reason,
    };
  }

  // Reuse the displayed prefix. Projection appends new raw content after it.
  const base = previous!;
  for (const node of base.visible) displayed.add(node.id);
  state.displayed = displayed;
  state.protectedUsers = protectedValue;
  const reminders = [...base.reminders];

  const reached = awaitingUsage
    ? stage
    : reminderStage(request.estimatedTokens, threshold, forcedAt);
  const periodicDue = completedSteps - reminderAnchor >= reminderEvery;
  if (reached > stage) {
    // One staged reminder absorbs a simultaneous periodic one; otherwise the
    // periodic count keeps running independently.
    reminders.push(
      freezeReminder({
        after: completedSteps - 1,
        atGapEnd: true,
        text: status(state, {
          stage: reached,
          forceThreshold: forcedAt,
          estimatedTokens: request.estimatedTokens,
        }),
      }),
    );
    stage = reached;
    if (periodicDue) reminderAnchor = completedSteps;
  } else if (periodicDue) {
    reminders.push(
      freezeReminder({
        after: Math.max(0, completedSteps - 1),
        text: status(state, 'periodic'),
      }),
    );
    reminderAnchor = completedSteps;
  }
  state.reminders = [...reminders];

  return {
    version: 2,
    model: request.model,
    timestamp: request.now,
    consumedSteps: completedSteps,
    threshold,
    stage,
    forceThreshold: forcedAt,
    visible: base.visible,
    reminders: Object.freeze(reminders),
    displayed: displayedValue,
    protectedUsers: protectedValue,
    awaitingUsage,
    usageFloor,
    reminderAnchor,
    operations: operationCount,
    rebuiltBy: base.rebuiltBy,
  };
}
