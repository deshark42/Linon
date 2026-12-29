import type { Server } from "bun";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ResolvedOpenAIResponsesCompat } from "@oh-my-pi/pi-catalog/types";

export type ScriptedText = { type: "text"; text: string };
export type ScriptedReasoning = { type: "reasoning"; encrypted: string; text?: string; id?: string };
export type ScriptedToolCall = {
  type: "toolCall";
  name: string;
  arguments?: Record<string, unknown>;
  id?: string;
};
export type ScriptedItem = ScriptedText | ScriptedReasoning | ScriptedToolCall;

export type ScriptedReply = {
  items: ScriptedItem[];
  usage?: { input?: number; output?: number; reasoning?: number; cached?: number };
};

export type ReplyFactory = (body: Record<string, unknown>, index: number) => ScriptedReply | Promise<ScriptedReply>;

function textId(responseId: string, index: number): string {
  return `${responseId}_msg_${index}`;
}

function reasoningId(item: ScriptedReasoning, responseId: string, index: number): string {
  return item.id ?? `${responseId}_rs_${index}`;
}

function functionItemId(item: ScriptedToolCall, responseId: string, index: number): string {
  return item.id ?? `${responseId}_fc_${index}`;
}

function functionCallId(item: ScriptedToolCall, responseId: string, index: number): string {
  return item.id ?? `${responseId}_call_${index}`;
}

function wireItem(item: ScriptedItem, index: number, responseId: string): Record<string, unknown> {
  if (item.type === "text") {
    return {
      id: textId(responseId, index),
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: item.text, annotations: [] }],
    };
  }
  if (item.type === "reasoning") {
    return {
      id: reasoningId(item, responseId, index),
      type: "reasoning",
      status: "completed",
      summary: item.text === undefined ? [] : [{ type: "summary_text", text: item.text }],
      encrypted_content: item.encrypted,
    };
  }
  return {
    id: functionItemId(item, responseId, index),
    type: "function_call",
    status: "completed",
    call_id: functionCallId(item, responseId, index),
    name: item.name,
    arguments: JSON.stringify(item.arguments ?? {}),
  };
}

function addedItem(item: ScriptedItem, index: number, responseId: string): Record<string, unknown> {
  if (item.type === "text") {
    return {
      id: textId(responseId, index),
      type: "message",
      role: "assistant",
      status: "in_progress",
      content: [],
    };
  }
  if (item.type === "reasoning") {
    return {
      id: reasoningId(item, responseId, index),
      type: "reasoning",
      status: "in_progress",
      summary: [],
    };
  }
  return {
    id: functionItemId(item, responseId, index),
    type: "function_call",
    status: "in_progress",
    call_id: functionCallId(item, responseId, index),
    name: item.name,
    arguments: "",
  };
}

function sseBody(reply: ScriptedReply, responseId: string): string {
  const output = reply.items.map((item, index) => wireItem(item, index, responseId));
  const usage = {
    input_tokens: reply.usage?.input ?? 100,
    output_tokens: reply.usage?.output ?? 20,
    total_tokens: (reply.usage?.input ?? 100) + (reply.usage?.output ?? 20),
    input_tokens_details: { cached_tokens: reply.usage?.cached ?? 0 },
    output_tokens_details: { reasoning_tokens: reply.usage?.reasoning ?? 0 },
  };
  const events: Record<string, unknown>[] = [
    { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } },
  ];
  reply.items.forEach((item, index) => {
    events.push({
      type: "response.output_item.added",
      output_index: index,
      item: addedItem(item, index, responseId),
    });
    if (item.type === "text" && item.text.length > 0) {
      events.push({
        type: "response.output_text.delta",
        output_index: index,
        item_id: textId(responseId, index),
        content_index: 0,
        delta: item.text,
      });
    }
    if (item.type === "toolCall") {
      events.push({
        type: "response.function_call_arguments.delta",
        output_index: index,
        item_id: functionItemId(item, responseId, index),
        delta: JSON.stringify(item.arguments ?? {}),
      });
    }
    events.push({
      type: "response.output_item.done",
      output_index: index,
      item: wireItem(item, index, responseId),
    });
  });
  events.push({
    type: "response.completed",
    response: { id: responseId, status: "completed", output, usage },
  });
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

export class ScriptedResponsesServer {
  readonly requests: Record<string, unknown>[] = [];
  #server: Server<undefined> | undefined;
  #url = "";
  #factory: ReplyFactory;
  #index = 0;

  constructor(replies: ScriptedReply[] | ReplyFactory) {
    this.#factory =
      typeof replies === "function"
        ? replies
        : (() => {
            const list: ScriptedReply[] =
              replies.length > 0 ? replies : [{ items: [{ type: "text", text: "ok" }] }];
            return (_body, index) => list[Math.min(index, list.length - 1)] ?? list[0]!;
          })();
  }

  get url(): string {
    if (this.#url === "") throw new Error("scripted responses server is not started");
    return this.#url;
  }

  get requestCount(): number {
    return this.requests.length;
  }

  bodies(): Record<string, unknown>[] {
    return this.requests;
  }

  clear(): void {
    this.requests.length = 0;
    this.#index = 0;
  }

  start(): void {
    if (this.#server !== undefined) return;
    this.#server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (request.method !== "POST" || !url.pathname.endsWith("/responses")) {
          return new Response("not found", { status: 404 });
        }
        const body = (await request.json()) as Record<string, unknown>;
        this.requests.push(body);
        const index = this.#index++;
        let reply: ScriptedReply;
        try {
          reply = await this.#factory(body, index);
        } catch (error) {
          return new Response(String(error), { status: 500 });
        }
        return new Response(sseBody(reply, `resp_${index}`), {
          headers: {
            "content-type": "text/event-stream",
            "x-request-id": `req_${index}`,
          },
        });
      },
    });
    this.#url = `http://127.0.0.1:${this.#server.port}`;
  }

  stop(): void {
    this.#server?.stop(true);
    this.#server = undefined;
    this.#url = "";
  }
}

export function scriptedModel(url: string): Model<"openai-responses"> {
  const model = getBundledModel<"openai-responses">("openai", "gpt-4.1");
  const compat = model.compat as ResolvedOpenAIResponsesCompat;
  return {
    ...model,
    api: "openai-responses",
    baseUrl: `${url}/v1`,
    preferWebsockets: false,
    compat: {
      ...compat,
      officialEndpoint: false,
      statefulResponses: false,
      storeResponses: false,
    },
  };
}

/** Same scripted endpoint, but without provider strict-mode schema rewriting. */
export function scriptedLooseModel(url: string): Model<"openai-responses"> {
  const model = scriptedModel(url);
  return {
    ...model,
    id: "gpt-4.1-loose",
    name: "Scripted Loose",
    compat: { ...model.compat, supportsStrictMode: false },
  };
}

export function scriptedVariantModel(url: string): Model<"openai-responses"> {
  const model = scriptedModel(url);
  return {
    ...model,
    id: "gpt-4.1-alt",
    name: "Scripted Alternate",
  };
}

export function scriptedCodexModel(url: string): Model<"openai-codex-responses"> {
  const model = getBundledModel<"openai-codex-responses">("openai", "gpt-4.1");
  const compat = model.compat as ResolvedOpenAIResponsesCompat;
  return {
    ...model,
    id: "gpt-5-codex",
    name: "Scripted Codex",
    api: "openai-codex-responses",
    provider: "openai",
    baseUrl: `${url}/v1`,
    preferWebsockets: false,
    compat: {
      ...compat,
      officialEndpoint: false,
      statefulResponses: false,
      storeResponses: false,
    },
  } as Model<"openai-codex-responses">;
}
