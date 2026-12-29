import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import {
  decompress,
  renderSummary,
  restore,
  searchContext,
  type HistoryEvent,
  type Operation,
  type State,
  type SummaryNode,
} from "@linon/core";
import { history, project } from "../packages/omp/src/history.ts";
import { prompts } from "@linon/core/prompts";
import {
  assistantEntry,
  chain,
  customEntry,
  hookEntry,
  messageEntry,
  textBlock,
  toolCall,
  toolEntry,
  userEntry,
} from "./fixtures/session.ts";

function stepEnd(step: number): string {
  return `<step-end id="s${step}" />`;
}

function leaf(
  anchor: string,
  callId: string,
  id: string,
  start: number,
  end: number,
  summary: string,
): Operation {
  return { anchor, callId, node: { id, start, end, level: 1, summary } };
}

function summaryText(message: AgentMessage): string {
  if (!("content" in message)) return "";
  const content: unknown = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: unknown) => {
      if (block === null || typeof block !== "object" || !("text" in block)) return "";
      return typeof block.text === "string" ? block.text : "";
    })
    .join("");
}

function projectedText(messages: readonly AgentMessage[]): string {
  return messages
    .map((message) => {
      if (message.role === "developer" || message.role === "user" || message.role === "custom") {
        return typeof message.content === "string" ? message.content : summaryText(message);
      }
      return summaryText(message);
    })
    .join("\n");
}

function scenario() {
  const firstUser = userEntry("first");
  const assistant = assistantEntry([
    textBlock("calling"),
    toolCall("call_a", "read", { path: "a.txt" }),
  ]);
  const result = toolEntry("call_a", "read", "A");
  const secondUser = userEntry("second");
  const reply = assistantEntry([textBlock("reply")]);
  const note = hookEntry("background-task", "background done");
  return {
    firstUser,
    assistant,
    result,
    secondUser,
    reply,
    note,
    entries: chain([firstUser, assistant, result, secondUser, reply, note]),
  };
}

function entryMessages(entries: readonly SessionEntry[]): AgentMessage[] {
  return entries
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message as AgentMessage);
}

function projectEntries(
  entries: readonly SessionEntry[],
  operations: readonly Operation[] = [],
  visible?: SummaryNode[],
  live?: readonly AgentMessage[],
): { messages: AgentMessage[]; state: State; events: HistoryEvent[] } {
  const events = history(entries);
  const messages = live === undefined ? entryMessages(entries) : [...live];
  const state = restore(events, operations);
  if (visible !== undefined) state.visible = visible;
  return { messages: project(messages, events, state, entries), state, events };
}

function parallelScenario() {
  const assistant = assistantEntry([
    textBlock("calling both"),
    toolCall("call_a", "read", { path: "a.txt" }),
    toolCall("call_b", "read", { path: "b.txt" }),
  ]);
  const a = toolEntry("call_a", "read", "a body");
  const b = toolEntry("call_b", "read", "b body");
  const entries = chain([assistant, a, b]);
  const live = entryMessages(entries);
  return {
    assistant,
    a,
    b,
    entries,
    live,
    events: history(entries),
  };
}

describe("projection", () => {
  test("leaves native messages untouched and marks each completed step once", () => {
    const { assistant, result, reply, entries } = scenario();
    const events = history(entries);
    const messages = entries
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message as AgentMessage);
    const before = structuredClone(messages);
    const state = restore(events, []);

    const projected = project(messages, events, state, entries);

    expect(projected.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "developer",
      "user",
      "assistant",
      "developer",
      "custom",
    ]);
    const body = projectedText(projected);
    expect(body).toContain(stepEnd(0));
    expect(body).toContain(stepEnd(1));
    expect(body.split(stepEnd(0)).length - 1).toBe(1);
    expect(body.split(stepEnd(1)).length - 1).toBe(1);
    expect(body).not.toContain("[E");
    const markers = projected.filter(
      (message) => message.role === "developer" && summaryText(message).startsWith("<step-end"),
    );
    expect(markers.every((message) => message.role === "developer" && message.attribution === "agent")).toBe(true);

    expect(projected[1]).toEqual(before[1]!);
    expect(projected[2]).toEqual(before[2]!);
    expect(projected[4]).toEqual(before[3]!);
    expect(projected[5]).toEqual(before[4]!);
    expect(projected[7]).toEqual(before[5]!);
    expect(messages).toEqual(before);
    expect(projected.some((message) => message === messages[3] && message.role === "user")).toBe(true);
    expect(projected.find((message) => message.role === "assistant" && summaryText(message) === "calling")).toEqual(
      assistant.message,
    );
    expect(projected.find((message) => message.role === "toolResult") as AgentMessage | undefined).toEqual(
      result.message,
    );
    expect(projected.find((message) => message.role === "assistant" && summaryText(message) === "reply")).toEqual(
      reply.message,
    );
  });

  test("drops excluded context while keeping hidden and harness messages", () => {
    const user = userEntry("go");
    const reply = assistantEntry([textBlock("answer")]);
    const excluded = hookEntry("hook", "excluded note", true, true);
    const hidden = hookEntry("hook", "hidden note", false);
    const harness = hookEntry("background-task", "harness note");
    const entries = chain([user, reply, excluded, hidden, harness]);

    const projected = projectEntries(entries).messages;

    expect(projected.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "developer",
      "custom",
      "custom",
    ]);
    expect(projectedText(projected)).not.toContain("excluded note");
    expect(projectedText(projected)).toContain("hidden note");
    expect(projectedText(projected)).toContain("harness note");
  });

  test("a completed step at the end of the branch still gets its marker", () => {
    const reply = assistantEntry([textBlock("answer")]);
    const entries = chain([userEntry("go"), reply]);
    const projected = projectEntries(entries).messages;

    expect(projected.map((message) => message.role)).toEqual(["user", "assistant", "developer"]);
    expect(summaryText(projected.at(-1)!)).toBe(stepEnd(0));
  });

  test("a tool-only step gets its marker after the tool results", () => {
    const assistant = assistantEntry([toolCall("call_only", "read", { path: "a" })]);
    const result = toolEntry("call_only", "read", "contents");
    const later = userEntry("next");
    const entries = chain([assistant, result, later]);

    const projected = projectEntries(entries).messages;

    expect(projected.map((message) => message.role)).toEqual([
      "assistant",
      "toolResult",
      "developer",
      "user",
    ]);
    expect(summaryText(projected[2]!)).toBe(stepEnd(0));
    expect(projectedText(projected).split(stepEnd(0)).length - 1).toBe(1);
  });

  test("holds the marker while only part of a parallel batch is live", () => {
    const { entries, live, events } = parallelScenario();
    const state = restore(events, []);

    const projected = project(live.slice(0, 2), events, state, entries);
    const body = projectedText(projected);

    expect(body).toContain("a body");
    expect(body).not.toContain("b body");
    expect(body).not.toContain("<step-end");
  });

  test("puts one marker after the last out-of-order live result", () => {
    const { a, b, entries, live, events } = parallelScenario();
    const state = restore(events, []);
    const reordered = [live[0]!, entryMessages([b])[0]!, entryMessages([a])[0]!];

    const projected = project(reordered, events, state, entries);
    const body = projectedText(projected);

    expect(body).toContain("a body");
    expect(body).toContain("b body");
    expect(body.split("a body").length - 1).toBe(1);
    expect(body.split("b body").length - 1).toBe(1);
    expect(body.split(stepEnd(0)).length - 1).toBe(1);
    expect(body.indexOf(stepEnd(0))).toBeGreaterThan(body.indexOf("a body"));
    expect(body.indexOf(stepEnd(0))).toBeGreaterThan(body.indexOf("b body"));
  });

  test("keeps an unpersisted synthetic user before the covered genuine user", () => {
    const first = assistantEntry([textBlock("first")]);
    const genuineEntry = userEntry("same words");
    const genuine = genuineEntry.message as AgentMessage;
    const second = assistantEntry([textBlock("second")]);
    const entries = chain([first, genuineEntry, second]);
    const events = history(entries);
    const state = restore(events, []);
    state.visible = [
      { id: "n0-1", start: 0, end: 1, level: 2, summary: "covered turn" },
    ];

    for (const timestamp of [0, genuine.timestamp]) {
      const synthetic = { ...genuine, synthetic: true, timestamp } as AgentMessage;
      const live = entryMessages([first]);
      live.push(synthetic, genuine, ...entryMessages([second]));

      const projected = project(live, events, state, entries);
      const body = projectedText(projected);
      const summaryAt = projected.findIndex(
        (message) => message.role === "assistant" && summaryText(message).includes("covered turn"),
      );
      const genuineAt = projected.indexOf(genuine);

      const syntheticAt = projected.indexOf(synthetic);
      expect(projected).toContain(synthetic);
      expect(projected).toContain(genuine);
      expect(body).toContain("covered turn");
      expect(body.split("same words").length - 1).toBe(2);
      expect(syntheticAt).toBeGreaterThan(-1);
      expect(genuineAt).toBeGreaterThan(syntheticAt);
      expect(genuineAt).toBeLessThan(summaryAt);
      expect(body).not.toContain("first");
      expect(body).not.toContain("second");
    }
  });

  test("drops a journaled date control but keeps the first user's words", () => {
    const first = assistantEntry([textBlock("first")]);
    const user = userEntry("hello");
    const second = assistantEntry([textBlock("second")]);
    const stamp = (user as { message: { timestamp: number } }).message.timestamp;
    const control = customEntry("date-cwd-reminder", {
      conversation: `user:${stamp}:`,
      turn: `user:${stamp}:`,
      reminder: "date reminder",
      placement: "control",
    });
    const entries = chain([first, user, second, control]);
    const events = history(entries);
    const state = restore(events, []);
    state.visible = [
      { id: "n0-1", start: 0, end: 1, level: 2, summary: "covered turn" },
    ];
    const liveControl: AgentMessage = {
      role: "developer",
      content: "date reminder",
      synthetic: true,
      timestamp: Date.parse(control.timestamp),
    };
    const live = [
      ...entryMessages([first]),
      ...entryMessages([user]),
      liveControl,
      ...entryMessages([second]),
    ];

    const projected = project(live, events, state, entries);
    const body = projectedText(projected);

    const summaryAt = body.indexOf("covered turn");
    expect(body).toContain("covered turn");
    expect(body).not.toContain("date reminder");
    expect(body).toContain("hello");
    expect(body.split("hello").length - 1).toBe(1);
    expect(body.indexOf("hello")).toBeLessThan(summaryAt);
    expect(body).not.toContain("first");
    expect(body).not.toContain("second");
  });

  test("keeps the first and latest ten users but hides an older user under one parent", () => {
    const users: ReturnType<typeof userEntry>[] = [];
    const entries: SessionEntry[] = [];
    for (let index = 0; index < 12; index += 1) {
      const user = userEntry(`USER_${index}_MARK`);
      users.push(user);
      entries.push(user, assistantEntry([textBlock(`ANSWER_${index}_MARK`)]));
    }
    const events = history(chain(entries));
    const node: SummaryNode = {
      id: "n0-11",
      start: 0,
      end: 11,
      level: 2,
      summary: "covered every turn",
    };
    const state = restore(events, []);
    state.visible = [node];

    const projected = project(entryMessages(entries), events, state, entries);
    const body = projectedText(projected);
    const summaryAt = body.indexOf("covered every turn");

    expect(summaryAt).toBeGreaterThan(-1);
    expect(body.split("covered every turn").length - 1).toBe(1);
    expect(body).toContain("USER_0_MARK");
    expect(body).not.toContain("USER_1_MARK");
    for (let index = 2; index < 12; index += 1) {
      expect(body.split(`USER_${index}_MARK`).length - 1).toBe(1);
      expect(body.indexOf(`USER_${index}_MARK`)).toBeLessThan(summaryAt);
    }
    for (let index = 0; index < 12; index += 1) {
      expect(body).not.toContain(`ANSWER_${index}_MARK`);
    }
    expect(projected.filter((message) => message.role === "user")).toHaveLength(11);
  });

  test("hides a leading gap for L2 and above but leaves it raw for L1", () => {
    const build = () => {
      const firstUser = userEntry("FIRST_USER_MARK");
      const first = assistantEntry([textBlock("FIRST_REPLY_MARK")]);
      const secondUser = userEntry("SECOND_USER_MARK");
      const second = assistantEntry([textBlock("SECOND_REPLY_MARK")]);
      const leadUser = userEntry("LEAD_GAP_USER_MARK");
      const leadHarness = messageEntry({
        role: "developer",
        content: "LEAD_GAP_HARNESS_MARK",
        timestamp: 1,
      });
      const third = assistantEntry([textBlock("THIRD_REPLY_MARK")]);
      const innerUser = userEntry("INNER_GAP_USER_MARK");
      const fourth = assistantEntry([textBlock("FOURTH_REPLY_MARK")]);
      const entries = chain([
        firstUser,
        first,
        secondUser,
        second,
        leadUser,
        leadHarness,
        third,
        innerUser,
        fourth,
      ]);
      return { entries, events: history(entries) };
    };

    for (const level of [1, 2, 3]) {
      const { entries, events } = build();
      const state = restore(events, []);
      state.protectedUsers = [];
      state.nodes.set("n2", { id: "n2", start: 2, end: 2, level: 1, summary: "leaf two" });
      state.nodes.set("n3", { id: "n3", start: 3, end: 3, level: 1, summary: "leaf three" });
      const node: SummaryNode = {
        id: "n2-3",
        start: 2,
        end: 3,
        level,
        summary: "merged leaves",
        ...(level >= 2 ? { children: ["n2", "n3"] } : {}),
      };
      state.visible = [node];

      const body = projectedText(project(entryMessages(entries), events, state, entries));

      expect(body).toContain("FIRST_USER_MARK");
      expect(body).toContain("SECOND_USER_MARK");
      expect(body).toContain("FIRST_REPLY_MARK");
      expect(body).toContain("SECOND_REPLY_MARK");
      expect(body).toContain("merged leaves");
      expect(body).not.toContain("THIRD_REPLY_MARK");
      expect(body).not.toContain("FOURTH_REPLY_MARK");
      expect(body).not.toContain("INNER_GAP_USER_MARK");
      if (level === 1) {
        expect(body).toContain("LEAD_GAP_USER_MARK");
        expect(body).toContain("LEAD_GAP_HARNESS_MARK");
      } else {
        expect(body).not.toContain("LEAD_GAP_USER_MARK");
        expect(body).not.toContain("LEAD_GAP_HARNESS_MARK");
      }
    }
  });

  test("keeps the first genuine user when the protected list is stale", () => {
    const firstUser = userEntry("first request");
    const reply = assistantEntry([textBlock("first reply")]);
    const entries = chain([firstUser, reply]);
    const events = history(entries);
    const state = restore(events, [leaf(reply.id, "call_0", "n0", 0, 0, "covered reply")]);
    state.protectedUsers = [];
    state.visible = [state.nodes.get("n0")!];

    const projected = project(entryMessages(entries), events, state, entries);
    const body = projectedText(projected);

    expect(body).toContain("first request");
    expect(body).toContain("covered reply");
    expect(searchContext(state, events, "first request")).toBe(prompts.noResults);
    expect(decompress(state, events, "n0")).not.toContain("first request");
    expect(decompress(state, events, "g0")).toContain("first request");
  });

  test("does not leak covered parallel results beside the summary", () => {
    const { a, b, assistant, entries, live, events } = parallelScenario();
    const node: SummaryNode = {
      id: "n0",
      start: 0,
      end: 0,
      level: 1,
      summary: "covered both",
    };
    const state = restore(events, [leaf(assistant.id, "call_0", "n0", 0, 0, "covered both")]);
    state.visible = [node];

    const reordered = [live[0]!, entryMessages([b])[0]!, entryMessages([a])[0]!];
    const projected = project(reordered, events, state, entries);
    const body = projectedText(projected);

    expect(body).toContain("covered both");
    expect(body.split("covered both").length - 1).toBe(1);
    expect(body).not.toContain("calling both");
    expect(body).not.toContain("a body");
    expect(body).not.toContain("b body");
    expect(body).not.toContain("<step-end");
  });

  test("puts a summary before a new user after a partially live final covered step", () => {
    const first = userEntry("begin");
    const firstReply = assistantEntry([textBlock("first done")]);
    const final = assistantEntry([
      textBlock("working"),
      toolCall("call_late", "read", { path: "late.txt" }),
    ]);
    const late = toolEntry("call_late", "read", "late");
    const entries = chain([first, firstReply, final, late]);
    const operation: Operation = {
      anchor: final.id,
      callId: "call_0",
      node: { id: "n0-1", start: 0, end: 1, level: 2, summary: "covered work" },
    };
    const node = operation.node;
    const newUser = userEntry("brand new request");

    const projected = projectEntries(
      entries,
      [operation],
      [node],
      [first.message, firstReply.message, final.message, newUser.message],
    ).messages;
    const summaryAt = projected.findIndex(
      (message) => message.role === "assistant" && summaryText(message).includes("covered work"),
    );
    const newAt = projected.findIndex(
      (message) => message.role === "user" && summaryText(message) === "brand new request",
    );

    expect(summaryAt).toBeGreaterThanOrEqual(0);
    expect(newAt).toBeGreaterThan(summaryAt);
    expect(projected.at(-1)).toEqual(newUser.message);
    expect(projectedText(projected)).not.toContain("first done");
    expect(projectedText(projected)).not.toContain("working");
    expect(projectedText(projected)).not.toContain("<step-end");
  });

  test("a step with pending parallel tools has no marker yet", () => {
    const assistant = assistantEntry([
      toolCall("call_a", "read", {}),
      toolCall("call_b", "read", {}),
    ]);
    const first = toolEntry("call_a", "read", "A");
    const later = userEntry("next");
    const entries = chain([assistant, first, later]);

    const projected = projectEntries(entries).messages;

    expect(projected.some((message) => message.role === "developer")).toBe(false);
    expect(projectedText(projected)).not.toContain("<step-end");
  });

  test("compressed steps become one independent summary message", () => {
    const { firstUser, assistant, result, entries } = scenario();
    const events = history(entries);
    const ops = [leaf(assistant.id, "call_0", "n0", 0, 0, "compressed first")];
    const state = restore(events, ops);
    const node: SummaryNode = { id: "n0", start: 0, end: 0, level: 1, summary: "compressed first" };
    state.visible = [node];

    const projected = project(
      entries.filter((entry) => entry.type === "message").map((entry) => entry.message as AgentMessage),
      events,
      state,
      entries,
    );

    const summary = projected.find(
      (message) => message.role === "assistant" && summaryText(message).includes("compressed first"),
    );
    expect(summary).toBeDefined();
    expect(summary && summaryText(summary)).toBe(renderSummary(node));
    expect(summary && summaryText(summary)).not.toContain("<step-end");
    expect(projectedText(projected)).not.toContain("calling");
    expect(projectedText(projected)).not.toContain("call_a");
    expect(projectedText(projected)).not.toContain(stepEnd(0));
    expect(projectedText(projected)).toContain("first");
    expect(projectedText(projected)).toContain(stepEnd(1));
    expect(projected[0]).toEqual(firstUser.message);
    expect(projected.some((message) => message.role === "toolResult")).toBe(false);
    expect(projectedText(projected)).toContain("reply");
  });

  test("duplicate prompts stay distinct and compression keeps user words", () => {
    const first = messageEntry({ role: "user", content: "same words", timestamp: 1 });
    const reply = assistantEntry([textBlock("one")]);
    const second = messageEntry({ role: "user", content: "same words", timestamp: 2 });
    const later = assistantEntry([textBlock("two")]);
    const entries = chain([first, reply, second, later]);
    const events = history(entries);
    const ops = [leaf(reply.id, "call_0", "n0", 0, 0, "sum")];
    const state = restore(events, ops);
    state.visible = [{ id: "n0", start: 0, end: 0, level: 1, summary: "sum" }];

    const projected = project(
      entries.filter((entry) => entry.type === "message").map((entry) => entry.message as AgentMessage),
      events,
      state,
      entries,
    );
    const body = projectedText(projected);

    expect(body).not.toContain(stepEnd(0));
    expect(body).toContain(stepEnd(1));
    expect(body.split("same words").length - 1).toBe(2);
  });

  test("reminders follow the step-end marker before the next turn", () => {
    const { entries } = scenario();
    const events = history(entries);
    const state = restore(events, []);
    state.reminders = [{ after: 1, text: "periodic reminder" }];

    const projected = project(
      entries.filter((entry) => entry.type === "message").map((entry) => entry.message as AgentMessage),
      events,
      state,
      entries,
    );
    const marker = projected.find(
      (message) => message.role === "developer" && summaryText(message) === stepEnd(1),
    );
    const reminder = projected.find(
      (message) => message.role === "developer" && summaryText(message) === "periodic reminder",
    );

    expect(marker).toBeDefined();
    expect(reminder).toBeDefined();
    expect(projected.indexOf(marker!)).toBeLessThan(projected.indexOf(reminder!));
    expect(projected.indexOf(reminder!)).toBeLessThan(
      projected.indexOf(projected.find((message) => message.role === "custom")!),
    );
  });

  test("keeps a staged reminder at the start of its gap before the assistant", () => {
    const firstUser = userEntry("go");
    const firstReply = assistantEntry([textBlock("first")]);
    const next = userEntry("continue");
    const nextReply = assistantEntry([textBlock("second")]);
    const last = userEntry("last");
    const lastReply = assistantEntry([textBlock("third")]);
    const entries = chain([firstUser, firstReply, next, nextReply, last, lastReply]);
    const events = history(entries);
    const state = restore(events, []);
    state.reminders = [{ after: 1, text: "staged reminder", atGapEnd: true }];

    const projected = project(entryMessages(entries), events, state, entries);
    const reminder = projected.find(
      (message) => message.role === "developer" && summaryText(message) === "staged reminder",
    );

    expect(projected.indexOf(nextReply.message)).toBeLessThan(projected.indexOf(last.message));
    expect(projected.indexOf(last.message)).toBeLessThan(projected.indexOf(reminder!));
    expect(projected.indexOf(reminder!)).toBeLessThan(projected.indexOf(lastReply.message));
    expect(projected.indexOf(reminder!)).toBeLessThan(
      projected.findIndex(
        (message) => message.role === "developer" && summaryText(message) === stepEnd(2),
      ),
    );
  });

  test("keeps two staged reminders before successive assistant steps after tool results", () => {
    const firstUser = userEntry("go");
    const firstReply = assistantEntry([toolCall("call_first", "read", { path: "first.txt" })]);
    const firstResult = toolEntry("call_first", "read", "FIRST_RESULT_MARK");
    const secondReply = assistantEntry([toolCall("call_second", "read", { path: "second.txt" })]);
    const secondResult = toolEntry("call_second", "read", "SECOND_RESULT_MARK");
    const thirdReply = assistantEntry([textBlock("third")]);
    const entries = chain([
      firstUser,
      firstReply,
      firstResult,
      secondReply,
      secondResult,
      thirdReply,
    ]);
    const events = history(entries);
    const state = restore(events, []);
    state.reminders = [
      { after: 0, text: "first staged reminder", atGapEnd: true },
      { after: 1, text: "second staged reminder", atGapEnd: true },
    ];

    const projected = project(entryMessages(entries), events, state, entries);
    const firstReminder = projected.find(
      (message) =>
        message.role === "developer" && summaryText(message) === "first staged reminder",
    );
    const secondReminder = projected.find(
      (message) =>
        message.role === "developer" && summaryText(message) === "second staged reminder",
    );

    expect(projected.indexOf(firstResult.message)).toBeLessThan(projected.indexOf(firstReminder!));
    expect(projected.indexOf(firstReminder!)).toBeLessThan(projected.indexOf(secondReply.message));
    expect(projected.indexOf(secondResult.message)).toBeLessThan(
      projected.indexOf(secondReminder!),
    );
    expect(projected.indexOf(secondReminder!)).toBeLessThan(projected.indexOf(thirdReply.message));
  });

  test("keeps a staged reminder in its gap when a live prompt is persisted later", () => {
    const firstUser = userEntry("go");
    const firstReply = assistantEntry([textBlock("first")]);
    const live = userEntry("live prompt");
    const persisted = chain([firstUser, firstReply]);
    const state = restore(history(persisted), []);
    state.reminders = [{ after: 0, text: "staged reminder", atGapEnd: true }];

    const atEmission = project(
      [...entryMessages(persisted), live.message],
      history(persisted),
      state,
      persisted,
    );
    const emitted = atEmission.find(
      (message) => message.role === "developer" && summaryText(message) === "staged reminder",
    );
    expect(atEmission.indexOf(emitted!)).toBe(atEmission.length - 1);

    const liveReply = assistantEntry([textBlock("live answer")]);
    const later = chain([firstUser, firstReply, live, liveReply]);
    const laterEvents = history(later);
    const afterPersist = project(entryMessages(later), laterEvents, state, later);
    const persistedNotice = afterPersist.find(
      (message) => message.role === "developer" && summaryText(message) === "staged reminder",
    );

    expect(afterPersist.indexOf(live.message)).toBeLessThan(
      afterPersist.indexOf(persistedNotice!),
    );
    expect(afterPersist.indexOf(persistedNotice!)).toBeLessThan(
      afterPersist.indexOf(liveReply.message),
    );
  });

  test("keeps a staged zero-Step reminder in the first user gap", () => {
    const user = userEntry("go");
    const early = chain([user]);
    const state = restore(history(early), []);
    state.reminders = [{ after: -1, text: "staged reminder", atGapEnd: true }];

    const atEmission = project([user.message], history(early), state, early);
    expect(atEmission.map((message) => message.role)).toEqual(["user", "developer"]);

    const reply = assistantEntry([textBlock("reply")]);
    const later = chain([user, reply]);
    const laterEvents = history(later);
    const afterPersist = project(entryMessages(later), laterEvents, state, later);
    const reminder = afterPersist.find(
      (message) => message.role === "developer" && summaryText(message) === "staged reminder",
    );

    expect(afterPersist.indexOf(user.message)).toBeLessThan(
      afterPersist.indexOf(reminder!),
    );
    expect(afterPersist.indexOf(reminder!)).toBeLessThan(
      afterPersist.indexOf(reply.message),
    );
  });

  test("puts a rebuild notice before a lone user message when no step has completed", () => {
    const user = userEntry("go");
    const entries = chain([user]);
    const events = history(entries);
    const state = restore(events, []);
    state.reminders = [{ after: -1, text: prompts.rebuildNotice() }];

    const projected = project([user.message], events, state, entries);

    expect(projected.map((message) => message.role)).toEqual(["developer", "user"]);
    expect(projected[0]).toMatchObject({
      role: "developer",
      content: prompts.rebuildNotice(),
      synthetic: true,
    });
    expect(projectedText(projected)).not.toContain("<step-end");
  });

  test("keeps a rebuild notice in a zero-Step request", () => {
    const events = history([]);
    const state = restore(events, []);
    state.reminders = [{ after: -1, text: prompts.rebuildNotice() }];

    const projected = project([], events, state, []);

    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      role: "developer",
      content: prompts.rebuildNotice(),
      synthetic: true,
    });
  });

  test("keeps a rebuild notice at its step anchor after the branch grows", () => {
    const user = userEntry("go");
    const reply = assistantEntry([textBlock("reply")]);
    const next = userEntry("continue");
    const firstEntries = chain([user, reply, next]);
    const events = history(firstEntries);
    const state = restore(events, []);
    state.reminders = [{ after: 0, text: prompts.rebuildNotice() }];

    const before = project(
      firstEntries
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.message as AgentMessage),
      events,
      state,
      firstEntries,
    );
    const firstMarker = before.find(
      (message) => message.role === "developer" && summaryText(message) === stepEnd(0),
    );
    const firstNotice = before.find(
      (message) => message.role === "developer" && summaryText(message) === prompts.rebuildNotice(),
    );

    expect(before.indexOf(firstMarker!)).toBeLessThan(before.indexOf(firstNotice!));
    expect(before.indexOf(firstNotice!)).toBeLessThan(before.indexOf(next.message));

    const later = assistantEntry([textBlock("later")]);
    const secondEntries = chain([user, reply, next, later]);
    const laterEvents = history(secondEntries);
    const after = project(
      secondEntries
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.message as AgentMessage),
      laterEvents,
      state,
      secondEntries,
    );
    const marker = after.find(
      (message) => message.role === "developer" && summaryText(message) === stepEnd(0),
    );
    const laterMarker = after.find(
      (message) => message.role === "developer" && summaryText(message) === stepEnd(1),
    );
    const notice = after.find(
      (message) => message.role === "developer" && summaryText(message) === prompts.rebuildNotice(),
    );

    expect(laterMarker).toBeDefined();
    expect(after.indexOf(notice!)).toBe(after.indexOf(marker!) + 1);
    expect(after.indexOf(notice!)).toBeLessThan(after.indexOf(next.message));
  });

  test("keeps reminders appended together in push order", () => {
    const user = userEntry("go");
    const reply = assistantEntry([textBlock("reply")]);
    const next = userEntry("continue");
    const entries = chain([user, reply, next]);
    const events = history(entries);
    const state = restore(events, []);
    state.reminders = [
      { after: 0, text: "first reminder" },
      { after: 0, text: "second reminder" },
    ];

    const projected = project(
      entries.filter((entry) => entry.type === "message").map((entry) => entry.message as AgentMessage),
      events,
      state,
      entries,
    );
    const first = projected.findIndex(
      (message) => message.role === "developer" && summaryText(message) === "first reminder",
    );
    const second = projected.findIndex(
      (message) => message.role === "developer" && summaryText(message) === "second reminder",
    );

    const marker = projected.find(
      (message) => message.role === "developer" && summaryText(message) === stepEnd(0),
    );

    expect(projected.indexOf(marker!)).toBeLessThan(first);
    expect(first).toBeLessThan(projected.indexOf(next.message));
    expect(second).toBe(first + 1);
  });

  test("a rebuild notice follows the summary covering the last completed step", () => {
    const user = userEntry("go");
    const reply = assistantEntry([textBlock("reply")]);
    const entries = chain([user, reply]);
    const events = history(entries);
    const ops = [leaf(reply.id, "call_0", "n0", 0, 0, "covered reply")];
    const state = restore(events, ops);
    state.visible = [{ id: "n0", start: 0, end: 0, level: 1, summary: "covered reply" }];
    state.reminders = [{ after: 0, text: prompts.rebuildNotice() }];

    const projected = project(
      entries.filter((entry) => entry.type === "message").map((entry) => entry.message as AgentMessage),
      events,
      state,
      entries,
    );
    const summary = projected.find(
      (message) =>
        message.role === "assistant" && summaryText(message) === renderSummary(state.visible[0]!),
    );
    const notice = projected.find(
      (message) => message.role === "developer" && summaryText(message) === prompts.rebuildNotice(),
    );

    expect(summary).toBeDefined();
    expect(notice).toBeDefined();
    expect(projected.indexOf(notice!)).toBe(projected.indexOf(summary!) + 1);
    expect(projectedText(projected)).not.toContain("<step-end");
    expect(decompress(state, events, "n0")).toContain("reply");
    expect(decompress(state, events, "n0")).not.toContain(prompts.rebuildNotice());
  });

  test("embeds one file working set in a rebuild notice without exposing it to decompression", () => {
    const user = userEntry("go");
    const reply = assistantEntry([textBlock("reply")]);
    const entries = chain([user, reply]);
    const events = history(entries);
    const ops = [leaf(reply.id, "call_0", "n0", 0, 0, "covered reply")];
    const state = restore(events, ops);
    state.visible = [{ id: "n0", start: 0, end: 0, level: 1, summary: "covered reply" }];
    const workingSet = [
      prompts.fileOperation(18, "edit", "adjust session restore", [
        "src/session.ts",
        "tests/session.test.ts",
      ]),
      prompts.fileOperation(17, "read", "", ["src/session.ts:42-78,171-212"]),
    ].join("\n\n");
    const text = prompts.rebuildNotice(workingSet);
    state.reminders = [{ after: 0, text }];

    const projected = project(
      entries.filter((entry) => entry.type === "message").map((entry) => entry.message as AgentMessage),
      events,
      state,
      entries,
    );
    const notice = projected.find(
      (message) => message.role === "developer" && summaryText(message) === text,
    );
    const decompressed = decompress(state, events, "n0");

    expect(notice).toBeDefined();
    expect(projectedText(projected).split("<file-working-set>").length - 1).toBe(1);
    expect(summaryText(notice!)).toContain("[s18] edit — adjust session restore");
    expect(summaryText(notice!)).toContain("- src/session.ts\n- tests/session.test.ts");
    expect(summaryText(notice!)).toContain("[s17] read\n- src/session.ts:42-78,171-212");
    expect(decompressed).not.toContain("<file-working-set>");
    expect(decompressed).not.toContain("src/session.ts");
  });

  test("a correction leaves the displayed snapshot while decompression shows the new text", () => {
    const firstUser = userEntry("one");
    const firstReply = assistantEntry([textBlock("first answer")]);
    const secondUser = userEntry("two");
    const secondReply = assistantEntry([textBlock("second answer")]);
    const entries = chain([firstUser, firstReply, secondUser, secondReply]);
    const events = history(entries);
    const ops: Operation[] = [
      leaf(firstReply.id, "call_left", "n0", 0, 0, "left summary"),
      leaf(secondReply.id, "call_right", "n1", 1, 1, "old summary"),
      {
        anchor: secondReply.id,
        callId: "call_parent",
        node: {
          id: "n0-1",
          start: 0,
          end: 1,
          level: 2,
          summary: "merged summary",
          children: ["n0", "n1"],
        },
      },
      {
        anchor: secondReply.id,
        callId: "call_revise",
        revision: true,
        node: { id: "n1", start: 1, end: 1, level: 1, summary: "new summary" },
      },
    ];
    const displayed: SummaryNode = { id: "n1", start: 1, end: 1, level: 1, summary: "old summary" };
    const state = restore(events, ops);
    state.visible = [displayed];

    const projected = project(
      entries.filter((entry) => entry.type === "message").map((entry) => entry.message as AgentMessage),
      events,
      state,
      entries,
    );

    expect(projectedText(projected)).toContain("old summary");
    expect(projectedText(projected)).not.toContain("new summary");
    expect(decompress(state, events, "n0-1")).toContain("left summary");
    expect(decompress(state, events, "n0-1")).toContain("new summary");
    expect(decompress(state, events, "n0-1")).not.toContain("old summary");
    expect(state.visible[0]?.summary).toBe("old summary");
  });

  test("keeps native assistant provider payloads byte-identical", () => {
    for (const provider of ["openai", "openai-codex"] as const) {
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
      const user = userEntry("first");
      const assistant = assistantEntry([textBlock("signed")], {
        providerPayload: payload,
        api: provider === "openai-codex" ? "openai-codex-responses" : "openai-responses",
        provider,
      });
      const later = userEntry("later");
      const entries = chain([user, assistant, later]);
      const events = history(entries);
      const state = restore(events, []);
      const before = structuredClone(payload);

      const projected = project(
        entries.filter((entry) => entry.type === "message").map((entry) => entry.message as AgentMessage),
        events,
        state,
        entries,
      );
      const assistantOut = projected.find((message) => message.role === "assistant");

      expect(assistantOut?.role).toBe("assistant");
      expect(assistantOut?.role === "assistant" && assistantOut.providerPayload).toEqual(before);
    }
  });

  test("fills no markers into user or harness text and injects no date prefix", () => {
    const user = userEntry("see literal <system-reminder> text");
    const note = hookEntry("background-task", "harness note");
    const entries = chain([user, note]);
    const events = history(entries);
    const state = restore(events, []);

    const projected = project(
      entries.filter((entry) => entry.type === "message").map((entry) => entry.message as AgentMessage),
      events,
      state,
      entries,
    );

    expect(projected[0]).toEqual(user.message);
    expect(projected[1]).toEqual(note.message);
    expect(projectedText(projected)).not.toContain("<step-end");
    expect(projectedText(projected)).not.toContain("[E");
  });
});
