import type { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { RetentionMeter } from "@linon/core/retention";
import {
  type HistorySnapshot,
  stepMarkerMessage,
  summaryMessage,
} from "./history.ts";

/** Measures the original text a retention node would keep. */
export function createRetentionMeter(
  snapshot: HistorySnapshot,
  model: ExtensionContext["model"],
  tokenizer: Tokenizer,
): RetentionMeter {
  const { events, rawByEntry } = snapshot;
  let positions: Map<number, number> | undefined;

  const replyTokens = (reply: AssistantMessage): number => {
    if (
      model === undefined ||
      reply.provider !== model.provider ||
      reply.model !== model.id
    ) {
      return tokenizer.countMessage(reply);
    }
    const output = reply.usage.output;
    return Number.isSafeInteger(output) && output > 0
      ? output
      : tokenizer.countMessage(reply);
  };

  const stepPositions = (): Map<number, number> => {
    if (positions !== undefined) return positions;
    const found = new Map<number, number>();
    for (let position = 0; position < events.length; position++) {
      const event = events[position]!;
      if (event.kind === "step") found.set(event.step, position);
    }
    positions = found;
    return found;
  };

  return {
    step(step, includeGap) {
      const position = stepPositions().get(step);
      if (position === undefined) {
        throw new Error(`retention step ${step} is not in the branch history`);
      }
      const event = events[position]!;
      const first = rawByEntry.get(event.ids[0] ?? "")?.[0];
      const reply = first?.role === "assistant" ? first : undefined;
      let tokens = reply === undefined ? 0 : replyTokens(reply);
      for (let index = reply === undefined ? 0 : 1; index < event.ids.length; index++) {
        const result = rawByEntry.get(event.ids[index]!)?.[0];
        if (result !== undefined) tokens += tokenizer.countMessage(result);
      }
      let gap = 0;
      if (includeGap) {
        for (let index = position - 1; index >= 0; index--) {
          const prior = events[index]!;
          if (prior.kind === "step") break;
          if (prior.kind !== "other") continue;
          for (const id of prior.ids) {
            const independent = rawByEntry.get(id)?.[0];
            if (independent !== undefined) gap += tokenizer.countMessage(independent);
          }
        }
      }
      return {
        tokens,
        marker: tokenizer.countMessage(stepMarkerMessage(step, 0)),
        gap,
      };
    },
    summary(node) {
      return tokenizer.countMessage(summaryMessage(node, 0));
    },
  };
}
