import { Tokenizer, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { getReadableCompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { isSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { outputFitHeadway } from "@oh-my-pi/pi-catalog/compat/output-limits";
import {
  compressBatch,
  pendingMerges,
  restore,
  type Change,
  type CompressResult,
  type HistoryEvent,
  type State,
} from "@linon/core";
import type { RetentionMeter } from "@linon/core/retention";
import { prompts } from "@linon/core/prompts";
import {
  adjustmentThreshold,
  applyView,
  forceThreshold,
  prepareView,
  type ViewCheckpoint,
} from "@linon/core/view";
import { cleanupSessions, Store } from "./store.ts";
import { CONTEXT_TOOLS } from "./context-tools.ts";
import { estimateContext } from "./estimate.ts";
import { fileOperations } from "./file-operations.ts";
import { collectHistory, history, project, type HistorySnapshot } from "./history.ts";
import { ManualMeter } from "./meter.ts";
import { ompPrompts } from "./prompts.ts";
import { createRetentionMeter } from "./retention.ts";
import { NativeCompactionPolicy, nativeCompactionCommand, readViewConfig } from "./settings.ts";
import { registerStats } from "./stats.ts";
import { registerTools, type QuerySnapshot, type RebuildResult, type ToolHost } from "./tools.ts";

/**
 * A host can bind these hooks without admitting any extension-contributed
 * tool. `ctx_note` is the base capability: without it this extension cannot
 * write a summary or repair one, so it must leave the host's compaction path
 * alone rather than advertise commands it cannot serve.
 */
function contextToolsAvailable(pi: ExtensionAPI): boolean {
  try {
    return pi.getActiveTools().includes("ctx_note");
  } catch {
    return false;
  }
}

function hasSystemGuidance(parts: readonly string[], guidance: string): boolean {
  return parts.includes(guidance);
}

interface CompressArguments {
  source: unknown;
  summary: unknown;
  revision?: true;
  signal: AbortSignal | undefined;
}

interface BatchCall {
  callId: string;
  source: unknown;
  summary: unknown;
  revision?: true;
}

class PendingResponse {
  readonly calls = new Set<string>();
  readonly allCalls = new Set<string>();
  readonly names = new Map<string, string>();
  readonly failed = new Map<string, string>();
  readonly anchorCalls = new Set<string>();
  readonly compressOrder: string[] = [];
  readonly entered = new Map<string, CompressArguments>();
  readonly rebuilds = new Set<string>();
  readonly ended = new Set<string>();
  readonly work = Promise.withResolvers<{ error: unknown } | undefined>();
  readonly #waiters: (() => void)[] = [];
  snapshot?: Promise<QuerySnapshot>;
  batch?: Promise<Map<string, CompressResult>>;
  resolveBatch?: (results: Map<string, CompressResult>) => void;
  rejectBatch?: (error: unknown) => void;
  started = false;
  wanted = false;
  cancelled = false;

  constructor(
    readonly generation: number,
    readonly parentCallId: string | undefined,
    readonly ctx: ExtensionContext,
  ) {}

  get complete(): boolean {
    return this.allCalls.size > 0 && [...this.allCalls].every((id) => this.ended.has(id));
  }

  notify(): void {
    for (const resolve of this.#waiters.splice(0)) resolve();
  }

  cancel(): void {
    this.cancelled = true;
    this.notify();
  }

  #peers(callId: string): string[] {
    return [...this.allCalls].filter(
      (id) => id !== callId && this.names.get(id) !== "ctx_rebuild",
    );
  }

  async waitForOtherCalls(callId: string): Promise<void> {
    while (!this.cancelled) {
      if (this.#peers(callId).every((id) => this.ended.has(id))) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#waiters.push(resolve);
      await promise;
    }
  }

  failedPeers(callId: string): string[] {
    const failed = new Set<string>();
    for (const id of this.#peers(callId)) {
      const name = this.failed.get(id);
      if (name !== undefined) failed.add(name);
    }
    return [...failed];
  }
}

function assistantToolCallIds(entry: SessionEntry): string[] {
  if (entry.type !== "message") return [];
  const message = entry.message as { role?: unknown; content?: unknown };
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  const ids: string[] = [];
  for (const block of message.content) {
    if (typeof block !== "object" || block === null) continue;
    const candidate = block as { type?: unknown; id?: unknown };
    if (candidate.type === "toolCall" && typeof candidate.id === "string") ids.push(candidate.id);
  }
  return ids;
}

/**
 * Imported sessions can carry native compactions that the active model cannot
 * replay. omp selects the newest readable one as its boundary; align projection
 * with that view without touching message ids.
 */
function readableBranch(ctx: ExtensionContext): SessionEntry[] {
  const entries = ctx.sessionManager.getBranch();
  let newest = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.type === "compaction") {
      newest = index;
      break;
    }
  }
  if (newest < 0) return entries;
  const readable = getReadableCompactionEntry(entries, ctx.model);
  if (readable === null) return entries.filter((entry) => entry.type !== "compaction");
  const readableIndex = entries.indexOf(readable);
  if (readableIndex < 0) return entries.filter((entry) => entry.type !== "compaction");
  if (readableIndex === newest) return entries;
  return entries.filter((entry, index) => entry.type !== "compaction" || index <= readableIndex);
}

function assistantIndex(entries: readonly SessionEntry[], callIds: ReadonlySet<string>): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (assistantToolCallIds(entries[index]!).some((id) => callIds.has(id))) return index;
  }
  return -1;
}

function modelIdentity(ctx: ExtensionContext): string {
  const model = ctx.model;
  return model === undefined ? "unknown" : `${model.provider}/${model.id}`;
}

function approximateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

function messageTokens(message: AgentMessage): number {
  if (!("content" in message)) return 0;
  const content: unknown = message.content;
  if (typeof content === "string") return approximateTokens(content);
  if (!Array.isArray(content)) return 0;
  let text = "";
  for (const block of content) {
    if (typeof block === "string") {
      text += block;
      continue;
    }
    if (typeof block !== "object" || block === null) continue;
    if ("type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
      text += block.text;
    }
  }
  return approximateTokens(text);
}

/**
 * Usage attached to the latest completed assistant message is the one figure
 * measured against the actual projected request. The latest Step's tool
 * results and the next user message happened after that response, so they are
 * counted from the request messages rather than from `read()` (which would
 * also count the assistant text already included in the usage). When the host
 * has not materialized those messages, late history is estimated from its
 * serialized size instead. `getContextUsage().tokens` is only a fallback when
 * no request usage exists: it may describe the raw persisted branch, which is
 * exactly what a view exists to replace.
 */
function estimateTokens(
  events: readonly HistoryEvent[],
  ctx: ExtensionContext,
  messages: readonly AgentMessage[] | undefined,
): number {
  let latest = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.tokens !== undefined) {
      latest = index;
      break;
    }
  }
  if (latest < 0) {
    if (messages !== undefined && messages.length > 0) {
      let total = 0;
      for (const message of messages) total += messageTokens(message);
      return Math.max(total, ctx.getContextUsage()?.tokens ?? 0);
    }
    const usage = ctx.getContextUsage();
    if (usage !== undefined && Number.isFinite(usage.tokens)) return Math.max(0, usage.tokens);
    let total = 0;
    for (const event of events) total += approximateTokens(event.read());
    return total;
  }
  let total = Math.max(0, events[latest]!.tokens!);
  if (messages !== undefined) {
    let lastAssistant = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.role === "assistant") {
        lastAssistant = index;
        break;
      }
    }
    if (lastAssistant >= 0) {
      for (let index = lastAssistant + 1; index < messages.length; index += 1) {
        total += messageTokens(messages[index]!);
      }
    } else {
      for (const message of messages) total += messageTokens(message);
    }
    return total;
  }
  for (let index = latest + 1; index < events.length; index += 1) {
    total += approximateTokens(events[index]!.read());
  }
  return total;
}

/** The model's context window, or 0 when the host cannot report one. */
function modelWindow(ctx: ExtensionContext): number {
  const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
  return Number.isFinite(window) && window > 0 ? window : 0;
}

/**
 * omp does not publish a per-request output reservation. Its request fitting
 * keeps `model.maxTokens` only when it fits and otherwise shrinks output down
 * to a small floor, using the model's public output-fit headway (64 by
 * default). Using the advertised maximum instead would make the threshold
 * collapse for large-output models; using half the window was arbitrary.
 * Reserve the headway the host actually enforces. Without a reported window,
 * an unbounded budget leaves both absolute caps in force.
 */
function inputBudget(ctx: ExtensionContext, window = modelWindow(ctx)): number {
  if (window === 0) {
    return Infinity;
  }
  const model = ctx.model;
  const headway = model === undefined ? undefined : outputFitHeadway(model);
  const reserve = headway !== undefined && Number.isFinite(headway) && headway >= 0 ? headway : 64;
  return Math.max(0, window - reserve);
}

/** Whether a completed Step at or after `consumedSteps` holds a queued request. */
function hasRebuildRequest(snapshot: HistorySnapshot, consumedSteps: number): boolean {
  for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
    const event = snapshot.events[index]!;
    if (event.kind !== 'step' || event.complete === false) continue;
    // Events follow branch order; older Steps cannot hold a new request.
    if (event.step < consumedSteps) return false;
    for (const id of event.ids) {
      for (const message of snapshot.rawByEntry.get(id) ?? []) {
        if (message.role !== 'toolResult' || message.toolName !== 'ctx_rebuild') continue;
        if (message.isError === true) continue;
        const details: unknown = message.details;
        if (details === null || typeof details !== 'object') continue;
        if (!('rebuild' in details) || details.rebuild !== 'queued') continue;
        return true;
      }
    }
  }
  return false;
}

class ContextRuntime implements ToolHost {
  readonly #pi: ExtensionAPI;
  readonly #native: NativeCompactionPolicy;
  readonly #meter = new ManualMeter();
  /**
   * Token measurement (retention costs and summary limits) uses one SDK
   * tokenizer per model, built with the tokenizer's own defaults rather than
   * the live session's replay state. Automatic and manual rebuilds of the same
   * view then measure identically, and a repeated rebuild reuses the counts
   * its predecessor already memoized.
   */
  #tokenizerCache: { key: string; tokenizer: Tokenizer } | undefined;
  #store: Store | undefined;
  #storeFile: string | undefined;
  #hasStore = false;
  #previousSessionFile: string | undefined;
  #cleanupDone = false;
  #generation = 0;
  #current: PendingResponse | undefined;
  #byCall = new Map<string, PendingResponse>();
  #byParent = new Map<string, PendingResponse>();
  #pendingBatches = new Set<PendingResponse>();
  #batchChain: Promise<void> = Promise.resolve();
  /**
   * A checkpoint prepared before the branch had any history cannot be saved by
   * Store. Keep it here so the initial request time and empty selection survive
   * until the first completed response attaches it to a real branch prefix.
   */
  #pendingView: ViewCheckpoint | undefined;
  /** Set between agent_start and agent_end for the main interactive agent. */
  #mainRun = false;
  /** Set between agent_start and agent_end for this session's own agent. */
  #activeRun = false;
  /** Whether this session's host admitted `ctx_note`; checked per session. */
  #managed = false;
  /**
   * The guidance block this session's latest prompt turn registered. Turn-end
   * leaves the override on the agent, so an idle `/compact` still measures it.
   */
  #guidance = new Map<string, string>();

  constructor(pi: ExtensionAPI) {
    this.#pi = pi;
    this.#native = new NativeCompactionPolicy(pi);
  }

  async snapshot(callId: string, ctx: ExtensionContext): Promise<QuerySnapshot> {
    const response = this.#response(callId, ctx);
    response.anchorCalls.add(callId);
    if (!response.entered.has(callId)) {
      response.entered.set(callId, { source: undefined, summary: undefined, signal: undefined });
    }
    return this.#snapshotFor(response, ctx);
  }

  async compress(
    callId: string,
    source: unknown,
    summary: unknown,
    revision: boolean | undefined,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
  ): Promise<CompressResult> {
    const response = this.#response(callId, ctx);
    if (response.generation !== this.#generation) {
      return { error: prompts.errors.outsideBranch };
    }
    if (response.started) {
      return { error: prompts.errors.outsideBranch };
    }
    response.calls.add(callId);
    response.anchorCalls.add(callId);
    response.entered.set(callId, {
      source,
      summary,
      ...(revision === true ? { revision: true as const } : {}),
      signal,
    });
    if (!response.compressOrder.includes(callId)) response.compressOrder.push(callId);
    response.wanted = true;
    // Reads in the same model response must see the pre-response history even
    // if this compress commits first. The batch itself snapshots again at
    // dequeue, after earlier batches in the queue have committed.
    if (response.snapshot === undefined) {
      const snapshot = this.#buildSnapshot(response, ctx);
      response.snapshot = snapshot;
      void snapshot.catch(() => undefined);
    }
    const results = await this.#batch(response);
    return results.get(callId) ?? { error: prompts.errors.outsideBranch };
  }

  async requestRebuild(callId: string, ctx: ExtensionContext): Promise<RebuildResult> {
    const response = this.#response(callId, ctx);
    if (response.generation !== this.#generation) {
      return { error: prompts.errors.outsideBranch };
    }
    response.allCalls.add(callId);
    response.names.set(callId, "ctx_rebuild");
    response.rebuilds.add(callId);
    this.#maybeStart(response);
    const outcome = await response.work.promise;
    if (outcome !== undefined && "error" in outcome) throw outcome.error;
    if (response.generation !== this.#generation) {
      return { error: prompts.errors.outsideBranch };
    }
    await response.waitForOtherCalls(callId);
    if (response.cancelled || response.generation !== this.#generation) {
      return { error: prompts.errors.outsideBranch };
    }
    const failures = response.failedPeers(callId);
    if (failures.length > 0) {
      return { error: prompts.errors.otherToolFailures(failures) };
    }
    const anchor = this.#anchor(response);
    const ops = this.#load(response.ctx, anchor.events);
    const state = restore(anchor.events, ops);
    this.#applyView(state, this.#viewFor());
    const pending = pendingMerges(state);
    return pending.length > 0 ? { pending } : { queued: true };
  }

  onToolCall(callId: string, toolName: string, parentCallId: string | undefined, ctx: ExtensionContext): void {
    const contextTool = CONTEXT_TOOLS[toolName] === true;
    let response = parentCallId === undefined ? this.#current : this.#byParent.get(parentCallId);
    // A started response already froze its call list. A late announcement gets
    // its own batch instead of being dropped; this also keeps a response's
    // executed siblings together whenever the host announces them together.
    if (response === undefined || response.complete || response.started) {
      response = new PendingResponse(this.#generation, parentCallId, ctx);
      if (parentCallId === undefined) this.#current = response;
      else this.#byParent.set(parentCallId, response);
    }
    response.allCalls.add(callId);
    response.names.set(callId, toolName);
    response.notify();
    if (contextTool) {
      response.calls.add(callId);
      response.anchorCalls.add(callId);
      if (parentCallId !== undefined) response.anchorCalls.add(parentCallId);
      if (toolName === "ctx_note" || toolName === "ctx_revise") response.compressOrder.push(callId);
    }
    this.#byCall.set(callId, response);
  }

  onToolEnd(callId: string, toolName: string, isError: boolean): void {
    const response = this.#byCall.get(callId);
    if (response === undefined) return;
    if (isError) response.failed.set(callId, toolName);
    response.ended.add(callId);
    response.notify();
    this.#maybeStart(response);
    if (!response.complete) return;
    this.#release(response);
    for (const id of response.allCalls) {
      if (this.#byCall.get(id) === response) this.#byCall.delete(id);
    }
    if (
      response.parentCallId !== undefined &&
      this.#byParent.get(response.parentCallId) === response
    ) {
      this.#byParent.delete(response.parentCallId);
    }
    if (this.#current === response) this.#current = undefined;
  }

  onAssistant(): void {
    this.#current = undefined;
    this.#byParent.clear();
  }

  onAgentStart(ctx: ExtensionContext): void {
    this.#activeRun = true;
    this.#mainRun = ctx.agent.kind === "main";
  }

  /**
   * Drop the manual display on the first assistant message of a main run,
   * before its tool calls execute, and let native estimation resume. An
   * aborted, failed, or usage-free response still ends the projection: keeping
   * it would misattribute later estimates to the frozen manual number.
   * Subagent and side requests never append an assistant message to this
   * session's main run.
   */
  onMessageEnd(message: AgentMessage): void {
    if (!this.#mainRun || message.role !== "assistant") return;
    this.#meter.clear();
  }

  onAgentEnd(willContinue: boolean): void {
    // A paused loop is not a run end: automatic continuation and background
    // work resume under the same agent_start.
    if (willContinue) return;
    // Also covers a main run that ended without any assistant message (an
    // abort or a failure before the response started); clear() is idempotent.
    if (this.#mainRun) this.#meter.clear();
    this.#mainRun = false;
    this.#activeRun = false;
  }

  onTurnEnd(ctx: ExtensionContext): void {
    this.#flushPendingView(ctx);
  }

  activate(ctx: ExtensionContext, previousSessionFile: string | undefined): void {
    this.#mainRun = false;
    this.#activeRun = false;
    this.#refreshNative(ctx);
    this.#meter.clear();
    const file = ctx.sessionManager.getSessionFile();
    if (previousSessionFile === undefined && this.#hasStore && file === this.#storeFile) {
      return;
    }
    this.#pendingView = undefined;
    this.#closeStore();
    this.#settlePendingBatches();
    this.#generation += 1;
    this.#current = undefined;
    this.#byCall.clear();
    this.#byParent.clear();
    this.#batchChain = Promise.resolve();
    this.#previousSessionFile = previousSessionFile;
    this.#storeFile = file;
    this.#hasStore = false;
    try {
      this.#store = new Store(
        file,
        previousSessionFile === undefined ? {} : { previousSessionFile },
      );
      this.#hasStore = true;
    } catch (error) {
      this.#store = undefined;
      this.#pi.logger.error(`memory: session database unavailable: ${String(error)}`);
      return;
    }
    if (previousSessionFile !== undefined) {
      // Inherit the parent database synchronously, before omp's fire-and-forget
      // artifact copy can leave a partial destination for our first load.
      try {
        this.#store.load(history(readableBranch(ctx)));
        this.#previousSessionFile = undefined;
      } catch (error) {
        this.#store.close();
        this.#store = undefined;
        this.#hasStore = false;
        this.#pi.logger.error(`memory: branch database inheritance failed: ${String(error)}`);
      }
    }
  }

  #refreshNative(ctx: ExtensionContext): boolean {
    this.#managed = contextToolsAvailable(this.#pi);
    if (this.#managed) this.#native.apply(ctx.cwd);
    else this.#native.release();
    return this.#managed;
  }

  /** Recheck the host's tool admission once per run and refresh native policy. */
  prepare(ctx: ExtensionContext): boolean {
    return this.#refreshNative(ctx);
  }

  noteGuidance(ctx: ExtensionContext, guidance: string): void {
    this.#guidance.set(ctx.sessionManager.getSessionId(), guidance);
  }

  lastGuidance(ctx: ExtensionContext): string | undefined {
    return this.#guidance.get(ctx.sessionManager.getSessionId());
  }

  needsProjectedGuidance(ctx: ExtensionContext, sideRequest: boolean, guidance: string): boolean {
    return (
      !sideRequest &&
      this.#managed &&
      this.#activeRun &&
      ctx.agent.kind === "sub" &&
      !hasSystemGuidance(ctx.getSystemPrompt(), guidance)
    );
  }

  cleanup(ctx: ExtensionContext): void {
    if (this.#cleanupDone) return;
    this.#cleanupDone = true;
    try {
      cleanupSessions(ctx.sessionManager.getSessionDir());
    } catch (error) {
      this.#pi.logger.warn(`memory: session cleanup failed: ${String(error)}`);
    }
  }

  invalidate(): void {
    this.#meter.clear();
    this.#settlePendingBatches();
    this.#generation += 1;
    this.#mainRun = false;
    this.#activeRun = false;
    this.#pendingView = undefined;
    this.#current = undefined;
    this.#byCall.clear();
    this.#byParent.clear();
    this.#batchChain = Promise.resolve();
  }

  shutdown(): void {
    this.#meter.clear();
    this.#settlePendingBatches();
    this.#generation += 1;
    this.#mainRun = false;
    this.#activeRun = false;
    this.#pendingView = undefined;
    this.#current = undefined;
    this.#byCall.clear();
    this.#byParent.clear();
    this.#guidance.clear();
    this.#batchChain = Promise.resolve();
    this.#native.release();
    this.#closeStore();
  }

  /** Release tool calls waiting on a batch that a branch reset will never run. */
  #settlePendingBatches(): void {
    const responses = new Set([
      ...this.#byCall.values(),
      ...this.#byParent.values(),
      ...this.#pendingBatches,
    ]);
    if (this.#current !== undefined) responses.add(this.#current);
    for (const response of responses) {
      response.cancel();
      response.resolveBatch?.(new Map());
      response.work.resolve(undefined);
      this.#release(response);
    }
  }

  /**
   * Selection costs are deferred until the policy actually measures a
   * candidate: on a non-rebuilding request this only allocates two closures,
   * and the tokenizer is created on the first `step`/`summary` call.
   */
  #retentionMeter(ctx: ExtensionContext, snapshot: HistorySnapshot): RetentionMeter {
    let meter: RetentionMeter | undefined;
    const measured = (): RetentionMeter => {
      meter ??= createRetentionMeter(
        snapshot,
        ctx.model,
        this.#tokenizer(ctx),
      );
      return meter;
    };
    return {
      step: (step, includeGap) => measured().step(step, includeGap),
      summary: (node) => measured().summary(node),
    };
  }

  #tokenizer(ctx: ExtensionContext): Tokenizer {
    const key = modelIdentity(ctx);
    const cached = this.#tokenizerCache;
    if (cached !== undefined && cached.key === key && cached.tokenizer.countsAlike(ctx.model)) {
      return cached.tokenizer;
    }
    const tokenizer = new Tokenizer(ctx.model);
    this.#tokenizerCache = { key, tokenizer };
    return tokenizer;
  }

  projection(ctx: ExtensionContext, messages: readonly AgentMessage[]): {
    messages: AgentMessage[];
    events: HistoryEvent[];
    /** A prepared display to persist once its projection has succeeded. */
    view: ViewCheckpoint | undefined;
  } {
    const entries = readableBranch(ctx);
    const snapshot = collectHistory(entries);
    const events = snapshot.events;
    const ops = this.#load(ctx, events);
    const state = restore(events, ops);
    const prior = this.#viewFor();
    let threshold: number | undefined;
    let force: number | undefined;
    let prepared: ViewCheckpoint | undefined;
    let failure: string | undefined;
    let agent = false;
    const sideRequest = messages.some((message) => isSideRequestStart(message)) === true;
    // `context` runs before the turn_start hook for its request; gate on this
    // session's own active run and exclude marked side requests.
    if (this.#activeRun && !sideRequest) {
      const config = readViewConfig();
      const budget = inputBudget(ctx);
      const estimated = estimateTokens(events, ctx, messages);
      // A request already reflected by the saved checkpoint is spent; a new
      // tool result in a later step asks again.
      agent = hasRebuildRequest(snapshot, prior?.consumedSteps ?? 0);
      try {
        const meter = this.#retentionMeter(ctx, snapshot);
        prepared = prepareView(
          state,
          events,
          ops,
          prior,
          {
            model: modelIdentity(ctx),
            now: Date.now(),
            inputBudget: budget,
            estimatedTokens: estimated,
            agent,
            fileOperations: () => fileOperations(snapshot, config.fileOperations),
          },
          config,
          meter,
        );
        threshold = prepared.threshold;
        force = prepared.forceThreshold;
      } catch (error) {
        this.#pi.logger.error(`memory: context view preparation failed: ${String(error)}`);
        // Without a prior display there is nothing trustworthy to project.
        if (prior === undefined) throw error;
        this.#applyView(state, prior);
        failure = prompts.rebuildRetry;
      }
    } else {
      this.#applyView(state, prior);
    }

    let projected: AgentMessage[];
    let view: ViewCheckpoint | undefined;
    try {
      projected = project(messages, events, state, entries, snapshot);
      if (failure === undefined) {
        view = prepared;
      } else {
        view = agent ? this.#spentView(prior, events) : undefined;
      }
    } catch (error) {
      // A selected display failed to project: put the prior display back and
      // report the retry, but spend an agent request only after that succeeds.
      if (failure !== undefined || prior === undefined) throw error;
      this.#pi.logger.error(`memory: context projection failed: ${String(error)}`);
      const fallback = restore(events, ops);
      this.#applyView(fallback, prior);
      projected = project(messages, events, fallback, entries, snapshot);
      threshold = prior.threshold;
      force = prior.forceThreshold;
      failure = prompts.rebuildRetry;
      view = agent ? this.#spentView(prior, events) : undefined;
    }

    if (threshold !== undefined && force !== undefined) {
      const guidance = prompts.system(threshold, force);
      if (this.needsProjectedGuidance(ctx, false, guidance)) {
        projected.unshift({
          role: 'developer',
          content: guidance,
          attribution: 'agent',
          timestamp: 0,
        });
      }
    }
    if (failure !== undefined) {
      projected.push({
        role: 'developer',
        content: failure,
        attribution: 'agent',
        timestamp: 0,
      });
    }
    return { messages: projected, events, view };
  }

  /**
   * Advance only the consumed counter of a prior display, making a queued
   * agent request one-off without replacing the selection it already sent.
   */
  #spentView(
    prior: ViewCheckpoint | undefined,
    events: readonly HistoryEvent[],
  ): ViewCheckpoint | undefined {
    if (prior === undefined) return undefined;
    const latest = events.findLast((event) => event.kind === 'step' && event.complete !== false);
    const consumed = Math.max(prior.consumedSteps, latest === undefined ? 0 : latest.step + 1);
    return consumed === prior.consumedSteps ? undefined : { ...prior, consumedSteps: consumed };
  }

  /**
   * Rebuild the displayed context once from saved summaries and persist the
   * selection for the next real request. Nothing is sent and nothing is
   * compacted: the host keeps the raw branch, and the next prompt projects
   * through it. The input hook only routes the interactive main session here,
   * and only while idle, because a checkpoint describes one live request.
   */
  rebuild(ctx: ExtensionContext): void {
    if (!ctx.isIdle()) {
      ctx.ui?.notify?.(ompPrompts.compactBusy, "warning");
      return;
    }
    try {
      const entries = readableBranch(ctx);
      const snapshot = collectHistory(entries);
      const events = snapshot.events;
      const ops = this.#load(ctx, events);
      const state = restore(events, ops);
      const config = readViewConfig();
      const model = modelIdentity(ctx);
      const window = modelWindow(ctx);
      const session = this.#meter.session(this.#pi, ctx);
      // Selection shares the automatic path's model tokenizer so the same view
      // keeps the same originals; the live tokenizer below only reports cost.
      const meter = this.#retentionMeter(ctx, snapshot);
      const view = prepareView(
        state,
        events,
        ops,
        this.#viewFor(),
        {
          model,
          now: Date.now(),
          inputBudget: inputBudget(ctx, window),
          // Manual selection ignores this; `state.tokens` is the last real
          // provider usage from the branch, never the displayed projection.
          estimatedTokens: state.tokens,
          manual: true,
          fileOperations: () => fileOperations(snapshot, config.fileOperations),
        },
        config,
        meter,
      );
      const estimated = estimateContext(
        session,
        entries,
        snapshot,
        state,
        view.threshold,
        view.forceThreshold,
        this.lastGuidance(ctx),
      );
      this.saveView(view, events);
      this.#meter.show(session, estimated, ompPrompts.rebuilt(estimated, window));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.#pi.logger.error(`memory: context rebuild failed: ${detail}`);
      ctx.ui?.notify?.(ompPrompts.rebuildFailed(detail), "error");
    }
  }

  #viewFor(): ViewCheckpoint | undefined {
    if (this.#pendingView !== undefined) return this.#pendingView;
    return this.#store!.loadView();
  }

  /**
   * Start from what the model actually saw. A fresh restore carries no display
   * metadata, so query snapshots and compression batches must apply the saved
   * checkpoint before any planner reads branch-local state (`displayed`,
   * protected users). The soft summary budget is configuration, not checkpoint
   * data, and the planner reads it from the state it is handed.
   */
  #applyView(state: State, view: ViewCheckpoint | undefined): void {
    applyView(state, view);
    state.visibleBudget = readViewConfig().visibleSummaries;
  }

  /** Persist a prepared display, or hold it until a real prefix exists. */
  saveView(view: ViewCheckpoint, events: readonly HistoryEvent[]): void {
    if (events.length === 0) {
      this.#pendingView = view;
      return;
    }
    try {
      this.#store!.saveView(view);
      this.#pendingView = undefined;
    } catch (error) {
      this.#pendingView = view;
      this.#pi.logger.error(`memory: context view checkpoint not saved: ${String(error)}`);
    }
  }

  /** Attach an initial, branch-less checkpoint once a real prefix exists. */
  #flushPendingView(ctx: ExtensionContext): void {
    if (this.#pendingView === undefined) return;
    try {
      const entries = readableBranch(ctx);
      const events = history(entries);
      if (events.length === 0) return;
      this.#load(ctx, events);
      this.saveView(this.#pendingView, events);
    } catch (error) {
      this.#pi.logger.warn(`memory: initial context view not saved: ${String(error)}`);
    }
  }

  #response(callId: string, ctx: ExtensionContext): PendingResponse {
    let response = this.#byCall.get(callId);
    if (response === undefined) {
      response = new PendingResponse(this.#generation, undefined, ctx);
      this.#current = response;
      this.#byCall.set(callId, response);
    }
    return response;
  }

  /** Drop response-scoped snapshots as soon as no call can still read them. */
  #release(response: PendingResponse): void {
    response.snapshot = undefined;
    response.entered.clear();
    response.ended.clear();
  }

  #batch(response: PendingResponse): Promise<Map<string, CompressResult>> {
    if (response.batch === undefined) {
      const { promise, resolve, reject } = Promise.withResolvers<Map<string, CompressResult>>();
      response.batch = promise;
      this.#pendingBatches.add(response);
      const settle = (): void => {
        this.#pendingBatches.delete(response);
      };
      response.resolveBatch = (results) => {
        settle();
        resolve(results);
      };
      response.rejectBatch = (error) => {
        settle();
        reject(error);
      };
    }
    this.#maybeStart(response);
    return response.batch;
  }

  #maybeStart(response: PendingResponse): void {
    if (response.started) return;
    if (response.generation !== this.#generation) {
      response.resolveBatch?.(new Map());
      response.work.resolve(undefined);
      return;
    }
    // A response's context-tool calls are announced before dispatch, then
    // approval decides which execute. Wait until every announced call has
    // either entered our tool method or ended without doing so (denied,
    // invalid, skipped). A call that entered cannot emit tool_execution_end
    // until this batch returns, so entering is its readiness signal.
    for (const id of response.calls) {
      if (
        !response.entered.has(id) &&
        !response.rebuilds.has(id) &&
        !response.ended.has(id)
      ) {
        return;
      }
    }
    if (!response.wanted) {
      response.work.resolve(undefined);
      return;
    }
    this.#startBatch(response);
  }

  #startBatch(response: PendingResponse): void {
    if (response.generation !== this.#generation) {
      response.resolveBatch?.(new Map());
      response.work.resolve(undefined);
      return;
    }
    response.started = true;
    const calls: BatchCall[] = [];
    for (const id of response.compressOrder) {
      const entry = response.entered.get(id);
      if (entry === undefined || entry.signal?.aborted === true) continue;
      calls.push({
        callId: id,
        source: entry.source,
        summary: entry.summary,
        ...(entry.revision === true ? { revision: true as const } : {}),
      });
    }
    if (calls.length === 0) {
      response.resolveBatch?.(new Map());
      response.work.resolve(undefined);
      return;
    }
    void this.#runCompress(response, calls).then(
      (results) => {
        response.resolveBatch?.(results);
        response.work.resolve(undefined);
      },
      (error) => {
        response.rejectBatch?.(error);
        response.work.resolve({ error });
      },
    );
  }

  #runCompress(response: PendingResponse, calls: readonly BatchCall[]): Promise<Map<string, CompressResult>> {
    const generation = response.generation;
    const run = this.#batchChain.then(async () => {
      if (generation !== this.#generation) {
        throw new Error(prompts.errors.outsideBranch);
      }
      // The anchor and its operations are loaded only after earlier batches in
      // this generation have committed, so every batch sees their leaves.
      const anchor = this.#anchor(response);
      const ops = this.#load(response.ctx, anchor.events);
      const state = restore(anchor.events, ops);
      // Validation and the result forecast need the display the model actually
      // saw, not a freshly selected cover.
      this.#applyView(state, this.#viewFor());
      return compressBatch(
        state,
        anchor.events,
        anchor.id,
        calls,
        (operation: Change) => {
          this.#store!.commit(operation);
        },
        this.#tokenizer(response.ctx),
      );
    });
    this.#batchChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #snapshotFor(response: PendingResponse, ctx: ExtensionContext): Promise<QuerySnapshot> {
    if (response.snapshot !== undefined) return response.snapshot;
    response.snapshot = this.#buildSnapshot(response, ctx);
    return response.snapshot;
  }

  async #buildSnapshot(response: PendingResponse, ctx: ExtensionContext): Promise<QuerySnapshot> {
    const branch = readableBranch(ctx);
    const index = assistantIndex(branch, response.anchorCalls);
    const entries = index < 0 ? branch : branch.slice(0, index);
    const events = history(entries);
    const ops = this.#load(ctx, events);
    const state = restore(events, ops);
    const view = this.#viewFor();
    this.#applyView(state, view);
    if (index >= 0) {
      const latest = history(branch).findLast((event) => event.tokens !== undefined);
      if (latest?.tokens !== undefined) state.tokens = latest.tokens;
    }
    return { entries, events, ops, state };
  }

  #anchor(response: PendingResponse): { id: string; events: HistoryEvent[] } {
    const entries = readableBranch(response.ctx);
    const index = assistantIndex(entries, response.anchorCalls);
    if (index >= 0) {
      const events = history(entries);
      const entryId = entries[index]!.id;
      const event = events.find((candidate) => candidate.ids.includes(entryId));
      if (event !== undefined && event.ids[0] !== undefined) {
        return { id: event.ids[0], events };
      }
    }
    throw new Error(prompts.errors.anchorMissing);
  }

  #ensureStore(ctx: ExtensionContext): Store {
    const file = ctx.sessionManager.getSessionFile();
    if (!this.#hasStore || file !== this.#storeFile) {
      this.#store?.close();
      this.#store = new Store(
        file,
        this.#previousSessionFile === undefined
          ? {}
          : { previousSessionFile: this.#previousSessionFile },
      );
      this.#hasStore = true;
      this.#storeFile = file;
    }
    return this.#store!;
  }

  #load(ctx: ExtensionContext, events: readonly HistoryEvent[]): Change[] {
    try {
      const ops = this.#ensureStore(ctx).load(events);
      this.#previousSessionFile = undefined;
      return ops;
    } catch (error) {
      this.#store?.close();
      this.#store = undefined;
      this.#hasStore = false;
      throw error;
    }
  }

  #closeStore(): void {
    this.#store?.close();
    this.#store = undefined;
    this.#hasStore = false;
  }
}

export default function memoryContextExtension(pi: ExtensionAPI): void {
  const runtime = new ContextRuntime(pi);
  registerTools(pi, runtime);
  registerStats(pi);

  pi.on("session_start", (_event, ctx) => {
    runtime.cleanup(ctx);
    runtime.activate(ctx, undefined);
  });

  pi.on("session_switch", (event, ctx) => {
    runtime.activate(ctx, event.reason === "fork" ? event.previousSessionFile : undefined);
  });

  pi.on("session_branch", (event, ctx) => {
    runtime.activate(ctx, event.previousSessionFile);
  });

  pi.on("session_clear", () => {
    runtime.invalidate();
  });

  pi.on("session_tree", () => {
    runtime.invalidate();
  });

  pi.on("session_shutdown", () => {
    runtime.shutdown();
  });

  pi.on("session_before_compact", (_event, ctx) =>
    runtime.prepare(ctx) ? { cancel: true } : undefined,
  );

  pi.on("input", (event, ctx) => {
    // `interactive` is only emitted by the TUI input controller; subagent and
    // headless runs keep the host path.
    if (event.source !== "interactive" || !ctx.hasUI || ctx.agent.kind !== "main") {
      return undefined;
    }
    const command = nativeCompactionCommand(event.text);
    if (command === undefined || !runtime.prepare(ctx)) return undefined;
    if (command === "compact" && event.text.trim() === "/compact") {
      runtime.rebuild(ctx);
    } else {
      ctx.ui?.notify?.(ompPrompts.blocked, "warning");
    }
    return { handled: true };
  });

  pi.on("agent_start", (_event, ctx) => {
    runtime.onAgentStart(ctx);
  });

  pi.on("agent_end", (event) => {
    runtime.onAgentEnd(event.willContinue === true);
  });

  pi.on("message_end", (event) => {
    runtime.onMessageEnd(event.message);
  });

  pi.on("turn_end", (_event, ctx) => {
    runtime.onTurnEnd(ctx);
  });

  pi.on("assistant_message", () => {
    runtime.onAssistant();
  });

  pi.on("tool_call", (event, ctx) => {
    runtime.onToolCall(event.toolCallId, event.toolName, event.parentToolCallId, ctx);
  });

  pi.on("tool_execution_end", (event) => {
    runtime.onToolEnd(event.toolCallId, event.toolName, event.isError === true);
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (!runtime.prepare(ctx) || event.reason !== "prompt") return undefined;
    const config = readViewConfig();
    const budget = inputBudget(ctx);
    const guidance = prompts.system(adjustmentThreshold(budget, config), forceThreshold(budget));
    if (hasSystemGuidance(event.systemPrompt, guidance)) return undefined;
    runtime.noteGuidance(ctx, guidance);
    return { systemPrompt: [...event.systemPrompt, guidance] };
  });

  pi.on("context", (event, ctx) => {
    if (!runtime.prepare(ctx)) return undefined;
    try {
      const projected = runtime.projection(ctx, event.messages);
      // Persist only after projection succeeds: a failed projection never
      // becomes the basis for the next request's first-display accounting.
      if (projected.view !== undefined) runtime.saveView(projected.view, projected.events);
      return { messages: projected.messages };
    } catch (error) {
      pi.logger.error(`memory: context projection failed: ${String(error)}`);
      return {
        messages: [
          ...event.messages,
          {
            role: "developer",
            content: prompts.projectionFailed,
            attribution: "agent",
            timestamp: 0,
          },
        ],
      };
    }
  });
}
