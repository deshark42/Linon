import { describe, expect, test } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { renderSummary, type HistoryEvent, type SummaryNode } from "@linon/core";
import { collectHistory, stepMarkerMessage, summaryMessage } from "../packages/omp/src/history.ts";
import { createRetentionMeter } from "../packages/omp/src/retention.ts";
import { scriptedModel } from "./fixtures/responses-server.ts";
import {
  assistantEntry,
  chain,
  hookEntry,
  textBlock,
  toolCall,
  toolEntry,
  userEntry,
} from "./fixtures/session.ts";

const model = scriptedModel("http://127.0.0.1:1");
const tokenizer = new Tokenizer(model);

function usage(output: number, overrides: Partial<{ input: number; totalTokens: number }> = {}) {
  const input = overrides.input ?? 1_000;
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: overrides.totalTokens ?? input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function stepEvents(events: readonly HistoryEvent[]): HistoryEvent[] {
  return events.filter((event) => event.kind === "step");
}

describe("createRetentionMeter step costs", () => {
  test("uses the provider output for the live model and counts every parallel result once", () => {
    const prompt = userEntry("inspect both files");
    const answer = assistantEntry(
      [
        textBlock("reading both"),
        toolCall("call_a", "read", { path: "a.txt" }),
        toolCall("call_b", "read", { path: "b.txt" }),
      ],
      { usage: usage(206, { input: 5_000, totalTokens: 9_999 }) },
    );
    const left = toolEntry("call_a", "read", "alpha ".repeat(400));
    const right = toolEntry("call_b", "read", "beta ".repeat(600));
    const snapshot = collectHistory(chain([prompt, answer, left, right]));
    const step = stepEvents(snapshot.events)[0]!;
    const meter = createRetentionMeter(snapshot, model, tokenizer);

    const measured = meter.step(step.step, true);
    expect(measured.tokens).toBe(
      206 + tokenizer.countMessage(left.message) + tokenizer.countMessage(right.message),
    );
    expect(measured.tokens).toBeLessThan(9_999);
    expect(measured.gap).toBe(0);
    expect(measured.marker).toBe(tokenizer.countMessage(stepMarkerMessage(step.step, 0)));
    expect(meter.step(step.step, false)).toEqual({ ...measured, gap: 0 });
  });

  test("counts the final step marker separately from the step's text", () => {
    const first = assistantEntry([textBlock("first reply")], { usage: usage(40) });
    const second = assistantEntry([textBlock("second reply")], { usage: usage(60) });
    const snapshot = collectHistory(chain([userEntry("one"), first, userEntry("two"), second]));
    const steps = stepEvents(snapshot.events);
    const meter = createRetentionMeter(snapshot, model, tokenizer);

    for (const step of steps) {
      const measured = meter.step(step.step, false);
      expect(measured.marker).toBe(tokenizer.countMessage(stepMarkerMessage(step.step, 0)));
      expect(measured.marker).toBeGreaterThan(0);
      expect(measured.gap).toBe(0);
    }
    expect(meter.step(steps[0]!.step, false).tokens).toBe(40);
    expect(meter.step(steps[1]!.step, false).tokens).toBe(60);
  });

  test("estimates the reply when the recording model or provider differs", () => {
    const answer = assistantEntry([textBlock("short reply with tool call"), toolCall("call", "read", {})], {
      usage: usage(206),
    });
    const result = toolEntry("call", "read", "result");
    const snapshot = collectHistory(chain([userEntry("go"), answer, result]));
    const step = stepEvents(snapshot.events)[0]!;
    const switchedModel = { ...model, id: "gpt-4.1-alt" };
    const switchedTokenizer = new Tokenizer(switchedModel);
    const switched = createRetentionMeter(snapshot, switchedModel, switchedTokenizer);
    expect(switched.step(step.step, true).tokens).toBe(
      switchedTokenizer.countMessage(answer.message) + switchedTokenizer.countMessage(result.message),
    );

    const foreignModel = { ...model, provider: "anthropic" };
    const foreignTokenizer = new Tokenizer(foreignModel);
    const foreign = createRetentionMeter(snapshot, foreignModel, foreignTokenizer);
    expect(foreign.step(step.step, true).tokens).toBe(
      foreignTokenizer.countMessage(answer.message) + foreignTokenizer.countMessage(result.message),
    );
  });

  test("estimates the reply when the provider output usage is missing or unusable", () => {
    const answer = assistantEntry([textBlock("reply")], { usage: usage(0) });
    const snapshot = collectHistory(chain([userEntry("go"), answer]));
    const step = stepEvents(snapshot.events)[0]!;
    const meter = createRetentionMeter(snapshot, model, tokenizer);

    expect(meter.step(step.step, true).tokens).toBe(tokenizer.countMessage(answer.message));
  });

  test("counts an independent Harness gap once for the following step only", () => {
    const leading = hookEntry("harness-before", "leading note");
    const first = assistantEntry([textBlock("first")], { usage: usage(30) });
    const note = hookEntry("harness-note", "independent note");
    const typed = userEntry("typed between steps");
    const second = assistantEntry([textBlock("second")], { usage: usage(50) });
    const snapshot = collectHistory(chain([userEntry("one"), leading, first, note, typed, second]));
    const steps = stepEvents(snapshot.events);
    const leadingMessage = snapshot.rawByEntry.get(leading.id)![0]!;
    const noteMessage = snapshot.rawByEntry.get(note.id)![0]!;
    const meter = createRetentionMeter(snapshot, model, tokenizer);

    const leadingGap = meter.step(steps[0]!.step, true);
    expect(leadingGap.tokens).toBe(30);
    expect(leadingGap.gap).toBe(tokenizer.countMessage(leadingMessage));
    expect(meter.step(steps[0]!.step, false).gap).toBe(0);

    const measured = meter.step(steps[1]!.step, true);
    expect(measured.tokens).toBe(50);
    expect(measured.gap).toBe(tokenizer.countMessage(noteMessage));
    expect(measured.gap).toBeGreaterThan(0);
    expect(meter.step(steps[1]!.step, false)).toEqual({ tokens: 50, marker: measured.marker, gap: 0 });
  });

  test("counts a spilled result by the preview stored in the context", () => {
    const preview = `full output saved at local://tmp/tool-output.txt\n\n${"z".repeat(4_000)}`;
    const answer = assistantEntry([textBlock("zoomed"), toolCall("call", "ctx_zoom", {})], {
      usage: usage(80),
    });
    const spilled = toolEntry("call", "ctx_zoom", preview);
    const snapshot = collectHistory(chain([userEntry("show it"), answer, spilled]));
    const step = stepEvents(snapshot.events)[0]!;
    const meter = createRetentionMeter(snapshot, model, tokenizer);

    expect(meter.step(step.step, true).tokens).toBe(80 + tokenizer.countMessage(spilled.message));
  });

  test("counts image blocks in a tool result that the model actually receives", () => {
    const answer = assistantEntry([textBlock("looking"), toolCall("call", "read", {})], {
      usage: usage(70),
    });
    const image = toolEntry("call", "read", "caption", {
      content: [textBlock("caption"), { type: "image", data: "IMAGE_DATA", mimeType: "image/png" }],
    });
    const snapshot = collectHistory(chain([userEntry("show it"), answer, image]));
    const step = stepEvents(snapshot.events)[0]!;
    const meter = createRetentionMeter(snapshot, model, tokenizer);

    expect(meter.step(step.step, true).tokens).toBe(70 + tokenizer.countMessage(image.message));
    const textOnly = toolEntry("call", "read", "caption");
    expect(tokenizer.countMessage(image.message)).toBeGreaterThan(
      tokenizer.countMessage(textOnly.message),
    );
  });

  test("rejects a step that is not on the branch", () => {
    const snapshot = collectHistory(chain([userEntry("only a prompt")]));
    const meter = createRetentionMeter(snapshot, model, tokenizer);

    expect(() => meter.step(7, true)).toThrow();
  });
});

describe("createRetentionMeter summary costs", () => {
  test("counts the rendered summary message, including its header", () => {
    const meter = createRetentionMeter(collectHistory([]), model, tokenizer);
    const node: SummaryNode = { id: "n0", start: 0, end: 4, level: 1, summary: "the summarized work" };
    const projection = summaryMessage(node, 0);

    expect(meter.summary(node)).toBe(tokenizer.countMessage(projection));
    expect(tokenizer.countTokens(renderSummary(node))).toBeGreaterThan(
      tokenizer.countTokens(node.summary),
    );
  });
});
