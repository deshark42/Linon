import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

let tokenizer: Tokenizer | undefined;

function summaryTokens(body: string): number {
  tokenizer ??= new Tokenizer();
  return tokenizer.countTokens(body);
}

function summaryBody(block: unknown): string | undefined {
  if (typeof block !== "object" || block === null) return undefined;
  if (!("type" in block) || block.type !== "toolCall") return undefined;
  if (!("name" in block) || (block.name !== "ctx_note" && block.name !== "ctx_revise")) {
    return undefined;
  }
  if (!("arguments" in block) || typeof block.arguments !== "object" || block.arguments === null) {
    return undefined;
  }
  if (!("summary" in block.arguments)) return undefined;
  return typeof block.arguments.summary === "string" ? block.arguments.summary : undefined;
}

/** First entry after the active context's last `/clear` boundary. */
function resetStart(entries: readonly SessionEntry[]): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.type === "reset_boundary") return index + 1;
  }
  return 0;
}

/**
 * Summary work and prompt-cache health since the last reset. `tokens` is the
 * estimated output of ctx_note/ctx_revise bodies; `hitRate` is undefined only
 * when no prompt usage was recorded. Only this session's assistant turns
 * count: child `task` rollups and auxiliary `model_usage` requests are
 * deliberately excluded so a main agent does not inherit its subagents' usage.
 */
export function contextStatistics(entries: readonly SessionEntry[]): {
  tokens: number;
  hitRate: number | undefined;
} {
  let tokens = 0;
  let input = 0;
  let cacheRead = 0;
  let cacheWrite = 0;

  for (let index = resetStart(entries); index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "assistant") continue;

    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        const summary = summaryBody(block);
        if (summary !== undefined) tokens += summaryTokens(summary);
      }
    }

    const usage = message.usage;
    if (usage === undefined) continue;
    input += usage.input;
    cacheRead += usage.cacheRead;
    cacheWrite += usage.cacheWrite;
  }

  const promptTokens = input + cacheWrite + cacheRead;
  const hitRate = promptTokens > 0 ? cacheRead / promptTokens : undefined;
  return { tokens, hitRate };
}
