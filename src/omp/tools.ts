import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { State } from "../core.ts";
import {
  decompress,
  searchContext,
  status,
  type CompressResult,
  type HistoryEvent,
  type Operation,
} from "../core.ts";
import { prompts } from "../prompts.ts";
import { imagesForEvents } from "./media.ts";

export interface QuerySnapshot {
  /** Branch entries before the invoking assistant response; their ids are `event.ids`. */
  entries: SessionEntry[];
  events: HistoryEvent[];
  ops: Operation[];
  state: State;
}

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

export function registerTools(pi: ExtensionAPI, host: ToolHost): void {
  const z = pi.zod;
  const compressParameters = z.object({
    source: z
      .union([z.string(), z.array(z.string())])
      .describe(prompts.source),
    summary: z.string().describe(prompts.summary),
  });
  const reviseParameters = z.object({
    node: z.string().describe(prompts.node),
    summary: z.string().describe(prompts.replacementSummary),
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
        const text = withReport(prompts.success(result.node.id, result.tokens, result.exact), result);
        return textResult(text, { node: result.node.id, report: result.report });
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
          params.node,
          params.summary,
          true,
          signal,
          ctx,
        );
        if ("error" in result) {
          const text = withReport(result.error, result);
          return textResult(text, { error: result.error, report: result.report }, true);
        }
        const text = withReport(
          prompts.revised(result.node.id, result.tokens, result.exact),
          result,
        );
        return textResult(text, { node: result.node.id, report: result.report });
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
    async execute() {
      return textResult(prompts.rebuildRequested, { rebuild: "queued" });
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
