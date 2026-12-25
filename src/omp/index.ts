import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { getReadableCompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
  compressBatch,
  restore,
  type CompressResult,
  type HistoryEvent,
  type Operation,
  type State,
} from "../core.ts";
import { prompts } from "../prompts.ts";
import { cleanupSessions, Store } from "../store.ts";
import { history, project, projectPayload, type ProjectionScope } from "./history.ts";
import { applySessionSettings, nativeCompactionCommand } from "./settings.ts";
import { registerTools, type QuerySnapshot, type ToolHost } from "./tools.ts";

const CONTEXT_TOOLS: Record<string, true> = {
  compress: true,
  decompress: true,
  search_context: true,
  context_status: true,
};

interface CompressArguments {
  source: unknown;
  summary: unknown;
  signal: AbortSignal | undefined;
}

class PendingResponse {
  readonly calls = new Set<string>();
  readonly anchorCalls = new Set<string>();
  readonly compressOrder: string[] = [];
  readonly entered = new Map<string, CompressArguments>();
  readonly ended = new Set<string>();
  snapshot?: Promise<QuerySnapshot>;
  batch?: Promise<Map<string, CompressResult>>;
  resolveBatch?: (results: Map<string, CompressResult>) => void;
  rejectBatch?: (error: unknown) => void;
  started = false;
  scheduled = false;
  wanted = false;

  constructor(
    readonly generation: number,
    readonly parentCallId: string | undefined,
    readonly ctx: ExtensionContext,
  ) {}

  get complete(): boolean {
    return this.calls.size > 0 && [...this.calls].every((id) => this.ended.has(id));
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

class ContextRuntime implements ToolHost {
  readonly #pi: ExtensionAPI;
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
  #scope: ProjectionScope = {};

  constructor(pi: ExtensionAPI) {
    this.#pi = pi;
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
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
  ): Promise<CompressResult> {
    const response = this.#response(callId, ctx);
    if (response.generation !== this.#generation) {
      return { error: prompts.error(prompts.errors.outsideBranch) };
    }
    if (response.started) {
      return { error: prompts.error(prompts.errors.outsideBranch) };
    }
    response.calls.add(callId);
    response.anchorCalls.add(callId);
    response.entered.set(callId, { source, summary, signal });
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
    return results.get(callId) ?? { error: prompts.error(prompts.errors.outsideBranch) };
  }

  onToolCall(callId: string, toolName: string, parentCallId: string | undefined, ctx: ExtensionContext): void {
    if (CONTEXT_TOOLS[toolName] !== true) return;
    let response = parentCallId === undefined ? this.#current : this.#byParent.get(parentCallId);
    if (response === undefined || response.complete) {
      response = new PendingResponse(this.#generation, parentCallId, ctx);
      if (parentCallId === undefined) this.#current = response;
      else this.#byParent.set(parentCallId, response);
    }
    response.calls.add(callId);
    response.anchorCalls.add(callId);
    if (parentCallId !== undefined) response.anchorCalls.add(parentCallId);
    if (toolName === "compress") response.compressOrder.push(callId);
    this.#byCall.set(callId, response);
  }

  onToolEnd(callId: string): void {
    const response = this.#byCall.get(callId);
    if (response === undefined) return;
    response.ended.add(callId);
    this.#maybeStart(response);
    if (!response.complete) return;
    for (const id of response.calls) this.#byCall.delete(id);
    if (this.#current === response) this.#current = undefined;
  }

  onAssistant(): void {
    const current = this.#current;
    this.#current = undefined;
    this.#byParent.clear();
    for (const [id, response] of this.#byCall) {
      if (response === current) continue;
      if (response.entered.has(id) || response.ended.has(id)) this.#byCall.delete(id);
    }
    if (current?.complete) {
      for (const id of current.calls) this.#byCall.delete(id);
    }
  }

  activate(ctx: ExtensionContext, previousSessionFile: string | undefined): void {
    this.#scope = {};
    const file = ctx.sessionManager.getSessionFile();
    if (previousSessionFile === undefined && this.#hasStore && file === this.#storeFile) {
      applySessionSettings(this.#pi, ctx.cwd);
      return;
    }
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
      applySessionSettings(this.#pi, ctx.cwd);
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
    applySessionSettings(this.#pi, ctx.cwd);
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
    this.#settlePendingBatches();
    this.#generation += 1;
    this.#scope = {};
    this.#current = undefined;
    this.#byCall.clear();
    this.#byParent.clear();
    this.#batchChain = Promise.resolve();
  }

  shutdown(): void {
    this.#settlePendingBatches();
    this.#generation += 1;
    this.#scope = {};
    this.#current = undefined;
    this.#byCall.clear();
    this.#byParent.clear();
    this.#batchChain = Promise.resolve();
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
    for (const response of responses) response.resolveBatch?.(new Map());
  }

  projection(ctx: ExtensionContext): {
    entries: SessionEntry[];
    events: HistoryEvent[];
    ops: Operation[];
    state: State;
    scope: ProjectionScope;
  } {
    const entries = readableBranch(ctx);
    const events = history(entries);
    const ops = this.#load(ctx, events);
    return { entries, events, ops, state: restore(events, ops), scope: this.#scope };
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

  #batch(response: PendingResponse): Promise<Map<string, CompressResult>> {
    if (response.batch === undefined) {
      let resolve!: (results: Map<string, CompressResult>) => void;
      let reject!: (error: unknown) => void;
      response.batch = new Promise<Map<string, CompressResult>>((ok, fail) => {
        resolve = ok;
        reject = fail;
      });
      this.#pendingBatches.add(response);
      const settle = (): void => {
        this.#pendingBatches.delete(response);
        if (response.parentCallId !== undefined) {
          if (this.#byParent.get(response.parentCallId) === response) {
            this.#byParent.delete(response.parentCallId);
          }
        }
        for (const id of response.calls) {
          // Keep mappings for calls whose approval gate has not opened yet.
          // If they execute late, they must find this started response and be
          // rejected with outsideBranch instead of starting a second batch.
          if (response.entered.has(id) || response.ended.has(id)) {
            if (this.#byCall.get(id) === response) this.#byCall.delete(id);
          }
        }
        if (this.#current === response) this.#current = undefined;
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
    if (response.started || response.scheduled || !response.wanted) return;
    response.scheduled = true;
    // A tool batch dispatches all of its calls in one synchronous loop. Defer
    // one task so inline tool_call delivery and already-queued microtasks
    // cannot split the batch.
    setTimeout(() => {
      response.scheduled = false;
      if (response.generation !== this.#generation) {
        response.resolveBatch?.(new Map());
        return;
      }
      if (response.started || !response.wanted) return;
      this.#startBatch(response);
    }, 0);
  }

  #startBatch(response: PendingResponse): void {
    if (response.generation !== this.#generation) {
      response.resolveBatch?.(new Map());
      return;
    }
    response.started = true;
    const calls = response.compressOrder
      .filter((id) => response.entered.has(id) && response.entered.get(id)?.signal?.aborted !== true)
      .map((id) => {
        const entry = response.entered.get(id)!;
        return { callId: id, source: entry.source, summary: entry.summary };
      });
    if (calls.length === 0) {
      response.resolveBatch?.(new Map());
      return;
    }
    void this.#runCompress(response, calls).then(
      (results) => response.resolveBatch?.(results),
      (error) => response.rejectBatch?.(error),
    );
  }

  #runCompress(
    response: PendingResponse,
    calls: readonly { callId: string; source: unknown; summary: unknown }[],
  ): Promise<Map<string, CompressResult>> {
    const generation = response.generation;
    const run = this.#batchChain.then(async () => {
      if (generation !== this.#generation) {
        throw new Error(prompts.error(prompts.errors.outsideBranch));
      }
      // Snapshot only after earlier batches in this generation have committed,
      // so every batch sees the leaves and next-event cursor they created.
      const snapshot = await this.#buildSnapshot(response, response.ctx);
      if (generation !== this.#generation) {
        throw new Error(prompts.error(prompts.errors.outsideBranch));
      }
      const anchor = this.#anchor(response);
      this.#load(response.ctx, anchor.events);
      return compressBatch(snapshot.state, anchor.events, anchor.id, calls, (operation) => {
        this.#store!.commit(operation);
      });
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
    throw new Error(prompts.error(prompts.errors.anchorMissing));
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

  #load(ctx: ExtensionContext, events: readonly HistoryEvent[]): Operation[] {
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

  pi.on("session_before_compact", () => ({ cancel: true }));

  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || !ctx.hasUI) return undefined;
    if (nativeCompactionCommand(event.text) === undefined) return undefined;
    ctx.ui?.notify?.(prompts.blocked, "warning");
    return { handled: true };
  });

  pi.on("assistant_message", () => {
    runtime.onAssistant();
  });

  pi.on("tool_call", (event, ctx) => {
    runtime.onToolCall(event.toolCallId, event.toolName, event.parentToolCallId, ctx);
  });

  pi.on("tool_execution_end", (event) => {
    runtime.onToolEnd(event.toolCallId);
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (event.reason !== "prompt") return undefined;
    applySessionSettings(pi, ctx.cwd);
    if (event.systemPrompt.includes(prompts.system)) return undefined;
    return { systemPrompt: [...event.systemPrompt, prompts.system] };
  });

  pi.on("before_provider_request", (event, ctx) => {
    try {
      const { entries, events, state, scope } = runtime.projection(ctx);
      return projectPayload(event.payload, events, state, entries, scope);
    } catch (error) {
      pi.logger.error(`memory: provider payload projection failed: ${String(error)}`);
      return undefined;
    }
  });

  pi.on("context", (event, ctx) => {
    try {
      const { entries, events, ops, state, scope } = runtime.projection(ctx);
      return { messages: project(event.messages, events, state, ops, entries, scope) };
    } catch (error) {
      pi.logger.error(`memory: context projection failed: ${String(error)}`);
      return undefined;
    }
  });
}
