import { describe, expect, test } from "bun:test";
import type { AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { Tokenizer as RealTokenizer } from "@oh-my-pi/pi-agent-core";
import type {
  AgentSession,
  SessionEntry,
  SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent";
import { estimateContextToolSchemaTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import {
  convertToLlm,
  wrapSteeringForModel,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import type { Model } from "@oh-my-pi/pi-ai";
import { restore, type HistoryEvent, type Operation } from "@linon/core";
import { estimateContext } from "../packages/omp/src/estimate.ts";
import { collectHistory, project } from "../packages/omp/src/history.ts";
import { ManualMeter } from "../packages/omp/src/meter.ts";
import { prompts } from "@linon/core/prompts";
import { scriptedModel } from "./fixtures/responses-server.ts";
import {
  assistantEntry,
  chain,
  textBlock,
  toolCall,
  toolEntry,
  userEntry,
  userMessage,
} from "./fixtures/session.ts";

type ContextTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

type StubOptions = {
  tokenizer: Tokenizer;
  model: Model;
  systemPrompt?: string[];
  tools?: readonly ContextTool[];
  messages?: AgentMessage[];
  branch?: readonly SessionEntry[];
  usage?: number;
  revision?: number;
  cwd?: string;
};

function stubSession(options: StubOptions): AgentSession {
  return {
    agent: { tokenizer: options.tokenizer, state: { tools: options.tools ?? [] } },
    systemPrompt: options.systemPrompt ?? [],
    messages: options.messages ?? [],
    settings: { revision: options.revision ?? 0 },
    model: options.model,
    sessionManager: {
      getBranchView: () => options.branch ?? [],
      getCwd: () => options.cwd ?? "/tmp/work",
      getSessionId: () => "test",
      getLeafId: () => null,
      getEntry: () => undefined,
      appendCustomEntry: () => "test",
    },
    getContextUsage: () => ({
      tokens: options.usage ?? 0,
      contextWindow: 100_000,
      percent: ((options.usage ?? 0) / 100_000) * 100,
    }),
    getContextBreakdown: () => undefined,
  } as unknown as AgentSession;
}

function expectedTokens(
  session: AgentSession,
  messages: readonly AgentMessage[],
  threshold: number,
  forceThreshold: number,
): number {
  const tokenizer = session.agent.tokenizer;
  const guidance = prompts.system(threshold, forceThreshold);
  const promptParts = [...(session.systemPrompt ?? [])];
  const plugin = promptParts.includes(guidance) ? 0 : tokenizer.countTokens(guidance);
  const tools = session.agent.state?.tools ?? [];
  return (
    tokenizer.countTokens(promptParts) +
    plugin +
    estimateContextToolSchemaTokens(tools, tokenizer, session.model) +
    tokenizer.countMessages(
      convertToLlm(wrapSteeringForModel([...messages]), session.model),
    )
  );
}

function leaf(anchor: string, callId: string, id: string, step: number, summary: string): Operation {
  return { anchor, callId, node: { id, start: step, end: step, level: 1, summary } };
}

function selectedState(operations: readonly Operation[], events: readonly HistoryEvent[]) {
  const state = restore(events, operations);
  state.visible = operations.map((operation) => operation.node);
  return state;
}

describe("estimateContext", () => {
  test("counts projected visible tool output but not a summarized hidden step", () => {
    const oldText = "old tool contents ".repeat(300);
    const newText = "new tool contents ".repeat(300);
    const oldUser = userEntry("inspect the old file");
    const oldAssistant = assistantEntry([toolCall("call_old", "read", { path: "old.txt" })]);
    const oldResult = toolEntry("call_old", "read", oldText);
    const newUser = userEntry("inspect the new file");
    const newAssistant = assistantEntry([toolCall("call_new", "read", { path: "new.txt" })]);
    const newResult = toolEntry("call_new", "read", newText);
    const entries = chain([oldUser, oldAssistant, oldResult, newUser, newAssistant, newResult]);
    const snapshot = collectHistory(entries);
    const events = snapshot.events;
    const model = scriptedModel("http://127.0.0.1:1");
    const tokenizer = new RealTokenizer(model);
    const threshold = 96_000;
    const force = 192_000;
    const session = stubSession({
      tokenizer,
      model,
      messages: entries
        .filter((entry): entry is SessionMessageEntry => entry.type === "message")
        .map((entry) => entry.message),
      branch: entries,
    });

    const fullProjection = project(
      session.messages,
      events,
      restore(events, []),
      entries,
      snapshot,
    );
    const full = estimateContext(session, entries, snapshot, restore(events, []), threshold, force);

    const oldOnlyOps = [leaf(oldAssistant.id, "call_old", "n0", 0, "old summary")];
    const oldOnlyState = selectedState(oldOnlyOps, events);
    const oldOnlyProjection = project(session.messages, events, oldOnlyState, entries, snapshot);
    const oldOnly = estimateContext(session, entries, snapshot, oldOnlyState, threshold, force);

    const bothOps = [oldOnlyOps[0]!, leaf(newAssistant.id, "call_new", "n1", 1, "new summary")];
    const bothState = selectedState(bothOps, events);
    const both = estimateContext(session, entries, snapshot, bothState, threshold, force);

    expect(full).toBe(expectedTokens(session, fullProjection, threshold, force));
    expect(oldOnly).toBe(expectedTokens(session, oldOnlyProjection, threshold, force));
    expect(full - oldOnly).toBeGreaterThan(tokenizer.countTokens(oldText) / 2);
    expect(oldOnly - both).toBeGreaterThan(tokenizer.countTokens(newText) / 2);
  });

  test("counts a frozen file working set in the projected estimate", () => {
    const user = userEntry("go");
    const reply = assistantEntry([textBlock("reply")]);
    const entries = chain([user, reply]);
    const snapshot = collectHistory(entries);
    const events = snapshot.events;
    const model = scriptedModel("http://127.0.0.1:1");
    const tokenizer = new RealTokenizer(model);
    const threshold = 96_000;
    const force = 192_000;
    const session = stubSession({
      tokenizer,
      model,
      messages: [user.message, reply.message],
      branch: entries,
    });
    const operations = [leaf(reply.id, "call_0", "n0", 0, "covered reply")];
    const state = restore(events, operations);
    state.visible = operations.map((operation) => operation.node);
    const working = [
      prompts.fileOperation(1, "read", "", ["src/large.ts:1-4096"]),
      prompts.fileOperation(0, "edit", "wire the estimate", ["src/omp/estimate.ts"]),
    ].join("\n\n");
    state.reminders = [{ after: 0, text: prompts.rebuildNotice(working) }];

    const withSet = estimateContext(session, entries, snapshot, state, threshold, force);
    const projected = project(session.messages, events, state, entries, snapshot);
    expect(withSet).toBe(expectedTokens(session, projected, threshold, force));

    state.reminders = [{ after: 0, text: prompts.rebuildNotice() }];
    const withoutSet = estimateContext(session, entries, snapshot, state, threshold, force);
    expect(withSet - withoutSet).toBe(
      tokenizer.countTokens(prompts.rebuildNotice(working)) -
        tokenizer.countTokens(prompts.rebuildNotice()),
    );
    expect(withSet - withoutSet).toBeGreaterThan(0);
  });

  test("counts the system and plugin prompts and tool schemas exactly once", () => {
    const model = scriptedModel("http://127.0.0.1:1");
    const tokenizer = new RealTokenizer(model);
    const basePrompt = "You are a concise coding assistant.";
    const threshold = 96_000;
    const force = 192_000;
    const description = "Return the requested file exactly as it appears on disk. ".repeat(120);
    const tool: ContextTool = {
      name: "inspect",
      description,
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    };

    const withoutTools = stubSession({ tokenizer, model, systemPrompt: [basePrompt] });
    const withTool = stubSession({ tokenizer, model, systemPrompt: [basePrompt], tools: [tool] });
    const embeddedPlugin = stubSession({
      tokenizer,
      model,
      systemPrompt: [basePrompt, prompts.system(threshold, force)],
      tools: [tool],
    });

    const empty = collectHistory([]);
    const promptOnly = estimateContext(withoutTools, [], empty, restore([], []), threshold, force);
    expect(promptOnly).toBe(
      tokenizer.countTokens([basePrompt]) +
        tokenizer.countTokens(prompts.system(threshold, force)),
    );

    const withSchema = estimateContextToolSchemaTokens([tool], tokenizer, model);
    expect(withSchema).toBeGreaterThan(tokenizer.countTokens(description) / 2);
    expect(estimateContext(withTool, [], empty, restore([], []), threshold, force)).toBe(
      promptOnly + withSchema,
    );
    expect(
      estimateContext(embeddedPlugin, [], empty, restore([], []), threshold, force),
    ).toBe(promptOnly + withSchema);
  });

  test("counts the active guidance exactly once when present, absent, or stale", () => {
    const model = scriptedModel("http://127.0.0.1:1");
    const tokenizer = new RealTokenizer(model);
    const basePrompt = "You are a concise coding assistant.";
    const threshold = 96_000;
    const force = 192_000;
    const previous = prompts.system(128_000, force);
    const empty = collectHistory([]);
    const estimate = (systemPrompt: string[], previousGuidance?: string): number =>
      estimateContext(
        stubSession({ tokenizer, model, systemPrompt }),
        [],
        empty,
        restore([], []),
        threshold,
        force,
        previousGuidance,
      );

    const current = prompts.system(threshold, force);
    const absent = estimate([basePrompt]);
    const present = estimate([basePrompt, current]);
    const stale = estimate([basePrompt, previous], previous);
    const reset = estimate([basePrompt], previous);

    expect(absent).toBe(tokenizer.countTokens([basePrompt]) + tokenizer.countTokens(current));
    expect(present).toBe(absent);
    expect(stale).toBe(present);
    expect(reset).toBe(absent);
  });

  test("prices a manual estimate with the provided forced cap", () => {
    const model = scriptedModel("http://127.0.0.1:1");
    const tokenizer = new RealTokenizer(model);
    const basePrompt = "You are a concise coding assistant.";
    const session = stubSession({ tokenizer, model, systemPrompt: [basePrompt] });
    const empty = collectHistory([]);

    const estimate = estimateContext(session, [], empty, restore([], []), 60_000, 72_000);

    expect(estimate).toBe(expectedTokens(session, [], 60_000, 72_000));
  });

  test("uses the session tokenizer rather than stale provider usage", () => {
    const stale = assistantEntry([textBlock("short answer")], {
      usage: {
        input: 1_799_999,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1_800_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    const entries = chain([stale]);
    const snapshot = collectHistory(entries);
    const events = snapshot.events;
    const state = restore(events, []);
    state.tokens = 1_800_000;
    const model = scriptedModel("http://127.0.0.1:1");
    const tokenizer = new RealTokenizer(model);
    const threshold = 96_000;
    const session = stubSession({
      tokenizer,
      model,
      messages: entries
        .filter((entry): entry is SessionMessageEntry => entry.type === "message")
        .map((entry) => entry.message),
      branch: entries,
      usage: 1_800_000,
    });

    const projected = project(session.messages, events, state, entries, snapshot);
    const estimated = estimateContext(
      session,
      entries,
      snapshot,
      state,
      threshold,
      192_000,
    );

    expect(estimated).toBe(expectedTokens(session, projected, threshold, 192_000));
    expect(estimated).toBeLessThan(10_000);
  });
});

const meterTokenizer = new RealTokenizer(scriptedModel("http://127.0.0.1:1"));

class MeterSession {
  readonly model = { contextWindow: 100_000 };
  readonly agent = { tokenizer: meterTokenizer };
  readonly notices: string[] = [];
  readonly sessionManager = {};
  usage = 10;
  getContextUsage = () => ({
    tokens: this.usage,
    contextWindow: 100_000,
    percent: (this.usage / 100_000) * 100,
  });
  getContextBreakdown = (options?: { pendingMessages?: AgentMessage[] }) => {
    const pending = options?.pendingMessages?.length ? 30 : 0;
    return {
      contextWindow: 100_000,
      anchored: true,
      usedTokens: 100 + pending,
      systemPromptTokens: 40,
      systemToolsTokens: 0,
      systemContextTokens: 0,
      instructionFilesTokens: 0,
      skillsTokens: 0,
      messagesTokens: 60 + pending,
    };
  };
  emitNotice = (_level: string, message: string) => {
    this.notices.push(message);
  };
}

describe("ManualMeter", () => {
  test("keeps the latest estimate, applies pending deltas, and restores across sessions", () => {
    const meter = new ManualMeter();
    const first = new MeterSession();
    const second = new MeterSession();
    const firstUsage = first.getContextUsage;
    const secondUsage = second.getContextUsage;

    meter.show(first as unknown as AgentSession, 500, "first");
    expect(first.getContextUsage()).toEqual({
      tokens: 500,
      contextWindow: 100_000,
      percent: 0.5,
    });
    expect(first.getContextBreakdown()?.usedTokens).toBe(500);
    expect(first.getContextBreakdown()?.messagesTokens).toBe(460);
    const pending = [userMessage("pending")];
    const pendingTokens = meterTokenizer.countMessages(pending);
    expect(first.getContextBreakdown({ pendingMessages: pending })).toMatchObject({
      usedTokens: 500 + pendingTokens,
      messagesTokens: 460 + pendingTokens,
    });

    meter.show(second as unknown as AgentSession, 700, "second");
    expect(first.getContextUsage).toBe(firstUsage);
    expect(first.getContextUsage().tokens).toBe(10);
    expect(second.getContextUsage().tokens).toBe(700);

    meter.show(second as unknown as AgentSession, 800, "newer");
    expect(second.getContextUsage().tokens).toBe(800);

    meter.clear();
    expect(second.getContextUsage).toBe(secondUsage);
    expect(second.getContextUsage().tokens).toBe(10);
    expect(first.getContextUsage().tokens).toBe(10);
    expect(second.notices).toEqual(["second", "newer"]);
  });
});
