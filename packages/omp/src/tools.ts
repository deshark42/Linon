import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { State } from "@linon/core";
import {
  decompress,
  searchContext,
  status,
  type Change,
  type CompressResult,
  type HistoryEvent,
} from "@linon/core";
import { prompts } from "@linon/core/prompts";
import { imagesForEvents } from "./media.ts";

export interface QuerySnapshot {
  /** Branch entries before the invoking assistant response; their ids are `event.ids`. */
  entries: SessionEntry[];
  events: HistoryEvent[];
  ops: Change[];
  state: State;
}

export type RebuildResult =
  | { queued: true }
  | { pending: [string, string, string][] }
  | { error: string };

export interface ToolHost {
  snapshot(callId: string, ctx: ExtensionContext): Promise<QuerySnapshot>;
  compress(
    callId: string,
    source: unknown,
    summary: unknown,
    revision: boolean | undefined,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
  ): Promise<CompressResult>;
  requestRebuild(callId: string, ctx: ExtensionContext): Promise<RebuildResult>;
}

type ToolResult = AgentToolResult<unknown>;

function textResult(
  text: string,
  details?: unknown,
  isError = false,
  images: readonly ImageContent[] = [],
): ToolResult {
  return {
    content: [{ type: "text", text }, ...images],
    ...(details === undefined ? {} : { details }),
    ...(isError ? { isError: true } : {}),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : prompts.error(String(error));
}

function failure(error: unknown): ToolResult {
  const text = errorText(error);
  return textResult(text, { error: text }, true);
}

function withReport(text: string, result: CompressResult): string {
  return result.report === undefined || result.report.length === 0
    ? text
    : `${text}\n\n${result.report}`;
}

/**
 * Render a successful compression receipt. Formal summaries, pending summaries
 * and discarded pending summaries each report their own identity; the pending
 * body itself is never echoed back.
 */
function receipt(
  result: Exclude<CompressResult, { error: string }>,
  saved: (id: string, tokens: number, exact: boolean) => string,
  pendingText: (range: string, tokens: number, exact: boolean) => string,
): ToolResult {
  if ("node" in result) {
    return textResult(withReport(saved(result.node.id, result.tokens, result.exact), result), {
      node: result.node.id,
      report: result.report,
    });
  }
  if ("pending" in result) {
    return textResult(withReport(pendingText(result.pending, result.tokens, result.exact), result), {
      pending: result.pending,
      report: result.report,
    });
  }
  return textResult(withReport(prompts.discarded(result.discarded), result), {
    discarded: result.discarded,
    report: result.report,
  });
}

export function registerTools(pi: ExtensionAPI, host: ToolHost): void {
  const z = pi.zod;
  const compressParameters = z.object({
    source: z
      .union([z.string(), z.array(z.string())])
      .describe(prompts.source),
    summary: z.string().describe(prompts.summary),
  });
  const reviseParameters = z.object({
    target: z.string().describe(prompts.reviseTarget),
    // Required and nullable: an omitted `summary` is invalid input, while an
    // explicit `null` is the deliberate discard signal.
    summary: z.string().nullable().describe(prompts.replacementSummary),
  });
  const decompressParameters = z.object({
    target: z.string().describe(prompts.target),
  });
  const searchParameters = z.object({
    keyword: z.string().describe(prompts.keyword),
    page: z.number().int().positive().optional().describe(prompts.page),
  });
  const statusParameters = z.object({});
  const rebuildParameters = z.object({});

  pi.registerTool<typeof compressParameters>({
    name: "ctx_note",
    label: prompts.labels.note,
    description: prompts.note,
    loadMode: "essential",
    approval: "write",
    parameters: compressParameters,
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const result = await host.compress(
          toolCallId,
          params.source,
          params.summary,
          undefined,
          signal,
          ctx,
        );
        if ("error" in result) {
          const text = withReport(result.error, result);
          return textResult(text, { error: result.error, report: result.report }, true);
        }
        return receipt(result, prompts.success, prompts.pending);
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool<typeof reviseParameters>({
    name: "ctx_revise",
    label: prompts.labels.revise,
    description: prompts.revise,
    loadMode: "essential",
    approval: "write",
    parameters: reviseParameters,
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const result = await host.compress(
          toolCallId,
          params.target,
          params.summary,
          true,
          signal,
          ctx,
        );
        if ("error" in result) {
          const text = withReport(result.error, result);
          return textResult(text, { error: result.error, report: result.report }, true);
        }
        return receipt(result, prompts.revised, prompts.pendingUpdated);
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool<typeof decompressParameters>({
    name: "ctx_zoom",
    label: prompts.labels.zoom,
    description: prompts.zoom,
    loadMode: "essential",
    approval: "read",
    parameters: decompressParameters,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        const snapshot = await host.snapshot(toolCallId, ctx);
        const produced: HistoryEvent[] = [];
        const text = decompress(snapshot.state, snapshot.events, params.target, (event) => {
          produced.push(event);
        });
        return textResult(text, undefined, false, imagesForEvents(produced, snapshot.entries));
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool<typeof searchParameters>({
    name: "ctx_search",
    label: prompts.labels.search,
    description: prompts.search,
    loadMode: "essential",
    approval: "read",
    parameters: searchParameters,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        const snapshot = await host.snapshot(toolCallId, ctx);
        return textResult(searchContext(snapshot.state, snapshot.events, params.keyword, params.page));
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool<typeof rebuildParameters>({
    name: "ctx_rebuild",
    label: prompts.labels.rebuild,
    description: prompts.rebuild,
    loadMode: "essential",
    approval: "write",
    parameters: rebuildParameters,
    async execute(toolCallId, _params, _signal, _onUpdate, ctx) {
      try {
        const result = await host.requestRebuild(toolCallId, ctx);
        if ("error" in result) {
          return textResult(result.error, { error: result.error }, true);
        }
        if ("pending" in result) {
          const text = prompts.errors.pendingMerges(result.pending);
          return textResult(text, { error: text, pending: result.pending }, true);
        }
        return textResult(prompts.rebuildRequested, { rebuild: "queued" });
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool<typeof statusParameters>({
    name: "ctx_status",
    label: prompts.labels.status,
    description: prompts.status,
    loadMode: "essential",
    approval: "read",
    parameters: statusParameters,
    async execute(toolCallId, _params, _signal, _onUpdate, ctx) {
      try {
        const snapshot = await host.snapshot(toolCallId, ctx);
        return textResult(status(snapshot.state));
      } catch (error) {
        return failure(error);
      }
    },
  });
}
