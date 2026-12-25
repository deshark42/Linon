import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { restore, type Operation } from "../src/core.ts";
import { history, project, projectPayload, type ProjectionScope } from "../src/omp/history.ts";
import { prompts } from "../src/prompts.ts";
import {
  assistantEntry,
  chain,
  customEntry,
  textBlock,
  toolCall,
  toolEntry,
  userEntry,
  userMessage,
} from "./fixtures/session.ts";

function eventsAndMessages(entries: SessionEntry[]) {
  const events = history(entries);
  const messages = entries
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message as AgentMessage);
  return { events, messages };
}

function payloadMessages(payload: unknown): unknown[] {
  if (payload === null || typeof payload !== "object" || !("messages" in payload)) return [];
  return Array.isArray(payload.messages) ? payload.messages : [];
}

function payloadText(payload: unknown): string {
  return payloadMessages(payload)
    .map((message) => {
      if (message === null || typeof message !== "object" || !("content" in message)) return "";
      const content = message.content;
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return "";
      return content
        .map((block) => {
          if (block === null || typeof block !== "object" || !("text" in block)) return "";
          return typeof block.text === "string" ? block.text : "";
        })
        .join("");
    })
    .join("\n");
}

function markerCount(text: string, index: number): number {
  return text.split(`[E${index}]`).length - 1;
}

function messageText(message: AgentMessage): string {
  if (message.role === "user" || message.role === "developer") {
    return typeof message.content === "string"
      ? message.content
      : message.content
          .map((block: { type: string; text?: string }) => (block.type === "text" ? block.text : ""))
          .join("");
  }
  if (message.role === "assistant") {
    return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  }
  if (message.role === "toolResult") {
    return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  }
  return "";
}

function leaf(anchor: string, start: number, end: number, summary: string): Operation[] {
  return [
    {
      anchor,
      callId: `call_${start}`,
      node: { id: "N0", start, end, level: 1, summary },
    },
  ];
}

describe("projection", () => {
  test("marks every event once and keeps tool pairing", () => {
    const user = userEntry("first");
    const assistant = assistantEntry([
      textBlock("calling"),
      toolCall("call_a", "read", { path: "a.txt" }),
    ]);
    const result = toolEntry("call_a", "read", "A");
    const entries = chain([user, assistant, result]);
    const { events, messages } = eventsAndMessages(entries);
    const state = restore(events, []);

    const projected = project(messages, events, state, [], entries);

    const userText = projected.map(messageText).join("\n");
    expect(userText).toContain("first");
    expect(userText).toContain("calling");
    expect(userText).toContain("A");
    expect(userText.split("[E0]").length - 1).toBe(1);
    expect(userText.split("[E1]").length - 1).toBe(1);
    const toolResults = projected.filter((message) => message.role === "toolResult");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].role === "toolResult" && toolResults[0].toolCallId).toBe("call_a");
  });

  test("replaces compressed events with one summary message and keeps later markers", () => {
    const first = userEntry("first");
    const reply = assistantEntry([textBlock("reply")]);
    const second = userEntry("second");
    const entries = chain([first, reply, second]);
    const { events, messages } = eventsAndMessages(entries);
    const ops = leaf(reply.id, 0, 1, "compressed first");
    const state = restore(events, ops);

    const projected = project(messages, events, state, ops, entries);
    const text = projected.map(messageText).join("\n");

    expect(text).toContain("[N0 | E0-1]");
    expect(text).toContain("compressed first");
    expect(text).not.toContain("reply");
    expect(text).toContain("second");
    expect(text).toContain("[E2]");
    expect(text).not.toContain(prompts.reference("N0"));
  });

  test("compressing one duplicate identity leaves the other in place", () => {
    const first = userEntry("same words");
    const second = userEntry("same words");
    const entries = chain([first, second]);
    const { events, messages } = eventsAndMessages(entries);
    const ops = leaf(second.id, 0, 0, "only the first");
    const state = restore(events, ops);

    const projected = project(messages, events, state, ops, entries);
    const text = projected.map(messageText).join("\n");

    expect(text).toContain("only the first");
    expect(text).toContain("same words");
    expect(text.split("same words").length - 1).toBe(1);
    expect(text).toContain("[E1]");
  });

  for (const provider of ["openai", "openai-codex"] as const) {
    test(`preserves encrypted ${provider} reasoning while marking the event`, () => {
      const user = userEntry("first");
      const payload = {
        type: "openaiResponsesHistory" as const,
        provider,
        items: [
          { type: "reasoning", id: "rs_1", encrypted_content: "gAAAA-bytes", summary: [] },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "signed" }],
          },
        ],
      };
      const assistant = assistantEntry([textBlock("signed")], {
        providerPayload: payload,
        api: provider === "openai-codex" ? "openai-codex-responses" : "openai-responses",
        provider,
      });
      const later = userEntry("later");
      const entries = chain([user, assistant, later]);
      const { events, messages } = eventsAndMessages(entries);
      const state = restore(events, []);
      const before = structuredClone(payload);

      const projected = project(messages, events, state, [], entries);
      const assistantOut = projected.find((message) => message.role === "assistant");

      expect(assistantOut?.role).toBe("assistant");
      expect(assistantOut?.role === "assistant" && assistantOut.providerPayload?.type).toBe(
        "openaiResponsesHistory",
      );
      if (assistantOut?.role === "assistant" && assistantOut.providerPayload?.type === "openaiResponsesHistory") {
        expect(assistantOut.providerPayload.provider).toBe(provider);
        expect(assistantOut.providerPayload.items.map((item) => item.type)).toEqual([
          "reasoning",
          "message",
        ]);
        expect(assistantOut.providerPayload.items[0]).toEqual(before.items[0]);
        expect(assistantOut.providerPayload.items[1]).toEqual({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "[E1] signed" }],
        });
      }
    });
  }

  test("a summary is not marked as an event", () => {
    const user = userEntry("first");
    const reply = assistantEntry([textBlock("reply")]);
    const entries = chain([user, reply]);
    const { events, messages } = eventsAndMessages(entries);
    const ops = leaf(reply.id, 0, 0, "sum");
    const state = restore(events, ops);

    const projected = project(messages, events, state, ops, entries);
    const text = projected.map(messageText).join("\n");

    expect(text).toContain("[N0 | E0]");
    expect(text).not.toContain("[E0]");
    expect(text).toContain("[E1]");
  });

  test("dynamic persistent-thinking developer messages stay unnumbered", () => {
    const user = userEntry("hello");
    const reminder: AgentMessage = {
      role: "developer",
      content: "persistent thinking control",
      timestamp: 1,
    };
    const entries = chain([user]);
    const { events, messages } = eventsAndMessages(entries);
    const state = restore(events, []);

    const projected = project([...messages, reminder], events, state, [], entries);
    const text = projected.map(messageText).join("\n");

    expect(text).toContain("persistent thinking control");
    expect(text).not.toContain("[E1]");
  });
});

describe("date injection and status expiry", () => {
  test("prefix reminder rides the user event and a late control is its own event", () => {
    const reminder = "Today: 2026-12-25; cwd: /tmp/work";
    const user = userEntry("see literal <system-reminder> text");
    const reply = assistantEntry([textBlock("answer")]);
    const userKey = `user:${(user.message as { timestamp: number }).timestamp}:`;
    const assistantKey = `assistant:${(reply.message as { timestamp: number }).timestamp}`;
    const prefix = customEntry("date-cwd-reminder", {
      conversation: userKey,
      turn: userKey,
      reminder,
      placement: "prefix",
    });
    const control = customEntry("date-cwd-reminder", {
      conversation: userKey,
      turn: assistantKey,
      reminder,
      placement: "control",
    });
    const entries = chain([prefix, user, reply, control]);
    const { events, messages } = eventsAndMessages(entries);
    expect(events).toHaveLength(3);
    expect(events[0].read()).toContain(reminder);
    expect(events[0].read()).toContain("literal <system-reminder>");
    expect(events[2].read()).toBe(reminder);

    const state = restore(events, []);
    const marked = project(messages, events, state, [], entries);
    const lateControl: AgentMessage = { role: "developer", content: reminder, timestamp: 1 };
    const projected = projectPayload(
      {
        messages: [
          ...marked.map((message) => ({ role: message.role, content: messageText(message) })),
          { role: lateControl.role, content: lateControl.content },
        ],
      },
      events,
      state,
      entries,
    ) as { messages: { role: string; content: unknown }[] };
    const userOut = projected.messages.find((message) => message.role === "user");
    const controlOut = projected.messages.filter(
      (message) => message.role === "developer" && String(message.content).includes(reminder),
    );
    expect(String(userOut?.content)).toContain("literal <system-reminder>");
    expect(String(userOut?.content)).toContain("[E0]");
    expect(controlOut).toHaveLength(1);
    expect(String(controlOut[0]?.content)).toContain("[E2]");
  });

  test("an old status result expires after a later compression", () => {
    const user = userEntry("status please");
    const assistant = assistantEntry([toolCall("call_status", "context_status", {})]);
    const status = toolEntry("call_status", "context_status", "<context-reminder>old</context-reminder>");
    const later = userEntry("continue");
    const entries = chain([user, assistant, status, later]);
    const { events, messages } = eventsAndMessages(entries);
    const ops: Operation[] = [
      {
        anchor: later.id,
        callId: "call_1",
        node: { id: "N0", start: 0, end: 0, level: 1, summary: "compressed" },
      },
    ];
    const state = restore(events, ops);

    const projected = project(messages, events, state, ops, entries);
    const statusOut = projected.find(
      (message) => message.role === "toolResult" && message.toolName === "context_status",
    );
    if (statusOut === undefined || statusOut.role !== "toolResult") throw new Error("status missing");
    expect(messageText(statusOut)).toContain(prompts.expired);
    expect(events[1]?.read()).toContain("<context-reminder>old");
  });

  test("a tool-only assistant response still gets one event marker", () => {
    const user = userEntry("run it");
    const assistant = assistantEntry([toolCall("call_only", "read", { path: "a" })]);
    const result = toolEntry("call_only", "read", "contents");
    const entries = chain([user, assistant, result]);
    const { events, messages } = eventsAndMessages(entries);
    const state = restore(events, []);

    const projected = project(messages, events, state, [], entries);
    const text = projected.map(messageText).join("\n");

    expect(events[1]?.read()).toContain("call_only");
    expect(text.split("[E1]").length - 1).toBe(1);
    expect(projected.some((message) => message.role === "toolResult")).toBe(true);
  });
});

describe("live main prompt projection", () => {
  const scope = (): ProjectionScope => ({});
  const markedPrior = () => [
    { role: "user", content: "[E0] same prompt" },
    { role: "assistant", content: "[E1] reply" },
  ];
  const splitPrompt = (text: string, prior: unknown[] = []) => ({
    messages: [
      ...prior,
      {
        role: "user",
        content: [
          { type: "input_text", text: "<system-reminder>Today</system-reminder>" },
          { type: "input_text", text },
        ],
      },
    ],
  });

  test("marks the first prompt before and after it is persisted", () => {
    const contextScope = scope();
    const live = userMessage("first live prompt");
    const context = project([live], [], restore([], []), [], [], contextScope);
    expect(markerCount(context.map(messageText).join("\n"), 0)).toBe(1);

    const unpersisted = payloadText(projectPayload(splitPrompt("first live prompt"), [], restore([], []), [], contextScope));
    expect(unpersisted).toContain("first live prompt");
    expect(markerCount(unpersisted, 0)).toBe(1);

    const persistedScope = scope();
    project([userMessage("first live prompt")], [], restore([], []), [], [], persistedScope);
    const saved = userEntry("first live prompt");
    const entries = chain([saved]);
    const { events } = eventsAndMessages(entries);
    expect(events).toHaveLength(1);
    const persisted = payloadText(
      projectPayload(splitPrompt("first live prompt"), events, restore(events, []), entries, persistedScope),
    );
    expect(persisted).toContain("first live prompt");
    expect(markerCount(persisted, 0)).toBe(1);
  });

  test("restores only the current same-text prompt at the later provider history", () => {
    const first = userEntry("same prompt");
    const reply = assistantEntry([textBlock("reply")]);
    const earlier = chain([first, reply]);
    const contextState = eventsAndMessages(earlier);
    const live = userMessage("same prompt");
    const contextScope = scope();
    const context = project(
      [...contextState.messages, live],
      contextState.events,
      restore(contextState.events, []),
      [],
      earlier,
      contextScope,
    );
    const contextText = context.map(messageText).join("\n");
    expect(markerCount(contextText, 0)).toBe(1);
    expect(markerCount(contextText, 1)).toBe(1);
    expect(markerCount(contextText, 2)).toBe(1);

    const unpersisted = payloadText(
      projectPayload(
        splitPrompt("same prompt", markedPrior()),
        contextState.events,
        restore(contextState.events, []),
        earlier,
        contextScope,
      ),
    );
    expect(markerCount(unpersisted, 0)).toBe(1);
    expect(markerCount(unpersisted, 1)).toBe(1);
    expect(markerCount(unpersisted, 2)).toBe(1);

    const persistedScope = scope();
    project(
      [...contextState.messages, userMessage("same prompt")],
      contextState.events,
      restore(contextState.events, []),
      [],
      earlier,
      persistedScope,
    );
    const later = userEntry("same prompt");
    const full = chain([first, reply, later]);
    const { events } = eventsAndMessages(full);
    expect(events).toHaveLength(3);
    const persisted = payloadText(
      projectPayload(splitPrompt("same prompt", markedPrior()), events, restore(events, []), full, persistedScope),
    );
    expect(markerCount(persisted, 0)).toBe(1);
    expect(markerCount(persisted, 1)).toBe(1);
    expect(markerCount(persisted, 2)).toBe(1);
  });

  test("keeps identical live prompts in independent request scopes", () => {
    const liveFirst = userMessage("same prompt");
    const firstScope = scope();
    const firstContext = project([liveFirst], [], restore([], []), [], [], firstScope);
    expect(markerCount(firstContext.map(messageText).join("\n"), 0)).toBe(1);

    const first = userEntry("same prompt");
    const reply = assistantEntry([textBlock("reply")]);
    const earlier = chain([first, reply]);
    const contextState = eventsAndMessages(earlier);
    const secondScope = scope();
    project(
      [...contextState.messages, userMessage("same prompt")],
      contextState.events,
      restore(contextState.events, []),
      [],
      earlier,
      secondScope,
    );

    const second = payloadText(
      projectPayload(
        splitPrompt("same prompt", markedPrior()),
        contextState.events,
        restore(contextState.events, []),
        earlier,
        secondScope,
      ),
    );
    const firstPayload = payloadText(
      projectPayload(splitPrompt("same prompt"), [], restore([], []), [], firstScope),
    );

    expect(markerCount(firstPayload, 0)).toBe(1);
    expect(markerCount(firstPayload, 1)).toBe(0);
    expect(markerCount(firstPayload, 2)).toBe(0);
    expect(markerCount(second, 0)).toBe(1);
    expect(markerCount(second, 1)).toBe(1);
    expect(markerCount(second, 2)).toBe(1);
  });
});

describe("outbound payload projection", () => {
  test("marks a late control reminder and keeps the user's literal reminder text", () => {
    const reminder = "Today: 2026-12-25; cwd: /tmp/work";
    const user = userEntry("literal <system-reminder> text");
    const reply = assistantEntry([textBlock("answer")]);
    const userKey = `user:${(user.message as { timestamp: number }).timestamp}:`;
    const prefix = customEntry("date-cwd-reminder", {
      conversation: userKey,
      turn: userKey,
      reminder,
      placement: "prefix",
    });
    const control = customEntry("date-cwd-reminder", {
      conversation: userKey,
      turn: `assistant:${(reply.message as { timestamp: number }).timestamp}`,
      reminder,
      placement: "control",
    });
    const entries = chain([prefix, user, reply, control]);
    const { events, messages } = eventsAndMessages(entries);
    const state = restore(events, []);
    const marked = project(messages, events, state, [], entries);
    const payload = {
      messages: [
        ...marked.map((message) => ({ role: message.role, content: messageText(message) })),
        { role: "developer", content: reminder },
      ],
    };

    const projected = projectPayload(payload, events, state, entries) as {
      messages: { role: string; content: unknown }[];
    };
    const userPart = projected.messages.find((message) => message.role === "user");
    const controlPart = projected.messages.at(-1);

    expect(String(userPart?.content)).toContain("literal <system-reminder>");
    expect(String(userPart?.content)).toContain("[E0]");
    expect(String(controlPart?.content)).toContain("[E2]");
  });
});
