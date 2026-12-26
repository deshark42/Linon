import { describe, expect, test } from "bun:test";
import type { HistoryEvent } from "../src/core.ts";
import { history } from "../src/omp/history.ts";
import {
  assistantEntry,
  chain,
  compactionEntry,
  customEntry,
  hookEntry,
  messageEntry,
  resetEntry,
  textBlock,
  toolCall,
  toolEntry,
  userEntry,
  userMessage,
} from "./fixtures/session.ts";

function steps(events: readonly HistoryEvent[]): HistoryEvent[] {
  return events.filter((event) => event.kind === "step");
}

function complete(event: HistoryEvent): boolean {
  return event.complete !== false;
}

describe("steps", () => {
  test("one assistant response and all its tool results form one step", () => {
    const user = userEntry("read please");
    const assistant = assistantEntry([
      textBlock("calling"),
      toolCall("call_a", "read", { path: "a.txt" }),
      toolCall("call_b", "read", { path: "b.txt" }),
    ]);
    const first = toolEntry("call_a", "read", "A");
    const second = toolEntry("call_b", "read", "B");
    const after = assistantEntry([textBlock("done")]);
    const entries = chain([user, assistant, first, second, after]);

    const events = history(entries);

    expect(events.map((event) => event.kind)).toEqual(["user", "step", "step"]);
    expect(events[0]!.ids).toEqual([user.id]);
    expect(events[1]!.ids).toEqual([assistant.id, first.id, second.id]);
    expect(events[2]!.ids).toEqual([after.id]);
    expect(events[1]!.read()).toContain("calling");
    expect(events[1]!.read()).toContain("A");
    expect(events[1]!.read()).toContain("B");
    expect(steps(events).map((event) => event.step)).toEqual([0, 1]);
    expect(complete(events[1]!)).toBe(true);
    expect(complete(events[2]!)).toBe(true);
    expect(events[0]!.step).toBe(0);
  });

  test("step numbers continue across user turns", () => {
    const firstUser = userEntry("first");
    const firstReply = assistantEntry([textBlock("one")]);
    const secondUser = userEntry("second");
    const secondReply = assistantEntry([textBlock("two")]);
    const thirdUser = userEntry("third");
    const events = history(chain([firstUser, firstReply, secondUser, secondReply, thirdUser]));

    expect(events.map((event) => [event.kind, event.step])).toEqual([
      ["user", 0],
      ["step", 0],
      ["user", 1],
      ["step", 1],
      ["user", 2],
    ]);
  });

  test("results stay with their call owner even when a newer assistant arrives first", () => {
    const assistant = assistantEntry([toolCall("call_a", "read", {})]);
    const after = assistantEntry([textBlock("later")]);
    const result = toolEntry("call_a", "read", "late result");
    const events = history(chain([assistant, after, result]));

    expect(events).toHaveLength(2);
    expect(events[0]!.ids).toEqual([assistant.id, result.id]);
    expect(events[1]!.ids).toEqual([after.id]);
    expect(steps(events).map((event) => event.step)).toEqual([0, 1]);
  });

  test("a pure text reply is one complete step", () => {
    const reply = assistantEntry([textBlock("answer")]);
    const events = history(chain([userEntry("question"), reply]));

    expect(events).toHaveLength(2);
    expect(events[1]!.kind).toBe("step");
    expect(events[1]!.ids).toEqual([reply.id]);
    expect(complete(events[1]!)).toBe(true);
  });

  test("parallel calls stay incomplete until the last result arrives", () => {
    const assistant = assistantEntry([
      toolCall("call_a", "read", {}),
      toolCall("call_b", "read", {}),
    ]);
    const first = toolEntry("call_a", "read", "A");
    const second = toolEntry("call_b", "read", "B");

    const pending = steps(history(chain([assistant, first])));
    expect(pending).toHaveLength(1);
    expect(pending[0]!.ids).toEqual([assistant.id, first.id]);
    expect(pending[0]!.complete).toBe(false);

    const done = steps(history(chain([assistant, first, second])));
    expect(done).toHaveLength(1);
    expect(done[0]!.ids).toEqual([assistant.id, first.id, second.id]);
    expect(complete(done[0]!)).toBe(true);
  });

  test("a dangling tool result never consumes a step number", () => {
    const orphan = toolEntry("call_missing", "read", "stray");
    const reply = assistantEntry([textBlock("after")]);
    const events = history(chain([orphan, reply]));

    expect(events.map((event) => event.kind)).toEqual(["other", "step"]);
    expect(events[0]!.step).toBe(0);
    expect(events[1]!.step).toBe(0);
    expect(steps(events).map((event) => event.step)).toEqual([0]);
  });

  test("assistant usage tokens attach to the step", () => {
    const reply = assistantEntry([textBlock("done")]);
    const events = history(chain([userEntry("go"), reply]));

    expect(events[1]!.tokens).toBe(15);
  });
});

describe("user and harness provenance", () => {
  test("a real user message is a boundary, not a step", () => {
    const user = userEntry("mine");
    const events = history(chain([user, assistantEntry([textBlock("reply")])]));

    expect(events[0]!.kind).toBe("user");
    expect(events[0]!.step).toBe(0);
    expect(events[0]!.ids).toEqual([user.id]);
  });

  test("synthetic user messages do not cut a range", () => {
    const assistant = assistantEntry([toolCall("call_a", "read", {})]);
    const result = toolEntry("call_a", "read", "A");
    const synthetic = messageEntry({ ...userMessage("auto continue"), synthetic: true });
    const events = history(chain([assistant, result, synthetic]));

    expect(events.map((event) => event.kind)).toEqual(["step", "other"]);
    expect(events[1]!.step).toBe(1);
    expect(steps(events)).toHaveLength(1);
  });

  test("a synthetic provider marker is provenance, not a user boundary", () => {
    const reply = assistantEntry([textBlock("answer")]);
    const marker = messageEntry({ ...userMessage('<step-end id="s0" />'), synthetic: true });
    const later = assistantEntry([textBlock("later")]);
    const events = history(chain([userEntry("go"), reply, marker, later]));

    expect(events.map((event) => event.kind)).toEqual(["user", "step", "other", "step"]);
    expect(events[2]!.step).toBe(1);
    expect(events[2]!.read()).toContain('<step-end id="s0" />');
    expect(steps(events).map((event) => event.step)).toEqual([0, 1]);
  });

  test("a genuine user message with literal marker text is still a boundary", () => {
    const reply = assistantEntry([textBlock("answer")]);
    const marker = messageEntry(userMessage('<step-end id="s0" />'));
    const later = assistantEntry([textBlock("later")]);
    const events = history(chain([userEntry("go"), reply, marker, later]));

    expect(events.map((event) => event.kind)).toEqual(["user", "step", "user", "step"]);
    expect(events[2]!.step).toBe(1);
    expect(events[2]!.ids).toEqual([marker.id]);
    expect(steps(events).map((event) => event.step)).toEqual([0, 1]);
  });

  test("harness messages take the preceding step count as their gap", () => {
    const first = assistantEntry([textBlock("one")]);
    const second = assistantEntry([textBlock("two")]);
    const message = hookEntry("background-task", "background done");
    const events = history(chain([userEntry("go"), first, second, message]));

    expect(events.at(-1)!.kind).toBe("other");
    expect(events.at(-1)!.step).toBe(2);
  });

  test("identical user texts keep distinct identities and the same gap", () => {
    const first = userEntry("same words");
    const second = userEntry("same words");
    const events = history(chain([first, second]));

    expect(events).toHaveLength(2);
    expect(events[0]!.ids).toEqual([first.id]);
    expect(events[1]!.ids).toEqual([second.id]);
    expect(events[0]!.ids[0]).not.toBe(events[1]!.ids[0]);
    expect(events.map((event) => [event.kind, event.step])).toEqual([
      ["user", 0],
      ["user", 0],
    ]);
  });

  test("hidden custom messages count, excluded ones do not", () => {
    const user = userEntry("hello");
    const hidden = hookEntry("hook", "hidden", false);
    const excluded = hookEntry("hook", "excluded", true, true);
    const visible = hookEntry("hook", "visible");
    const events = history(chain([user, hidden, excluded, visible]));

    expect(events).toHaveLength(3);
    expect(events.map((event) => event.ids[0])).toEqual([user.id, hidden.id, visible.id]);
    expect(events.slice(1).every((event) => event.kind === "other")).toBe(true);
  });

  test("journal-only custom entries never become events", () => {
    const user = userEntry("hello");
    const reminder = customEntry("date-cwd-reminder", { reminder: "Today: x" });
    const events = history(chain([user, reminder]));

    expect(events).toHaveLength(1);
    expect(events[0]!.ids).toEqual([user.id]);
  });

  test("a prefix date reminder stays user provenance without an extra event", () => {
    const literal = "literal <system-reminder> stays here";
    const payload = userMessage(literal);
    const user = messageEntry(payload);
    const answer = assistantEntry([textBlock("answer")]);
    const reminder = "Today: 2026-12-25; cwd: /tmp/work";
    const placement = customEntry("date-cwd-reminder", {
      conversation: `user:${payload.timestamp}:`,
      turn: `user:${payload.timestamp}:`,
      reminder,
      placement: "prefix",
    });
    const events = history(chain([placement, user, answer]));

    expect(events).toHaveLength(2);
    expect(events[0]!.kind).toBe("user");
    expect(events[0]!.ids).toEqual([user.id]);
    const provenance = events[0]!.read();
    expect(provenance).toContain(reminder);
    expect(provenance).toContain(literal);
    expect(provenance.indexOf(reminder)).toBeLessThan(provenance.indexOf(literal));
  });

  test("plan and vibe transient instructions do not become events", () => {
    const user = userEntry("hello");
    const plan = hookEntry("plan-mode-context", "plan only");
    const vibe = hookEntry("vibe-mode-context", "vibe only");
    const visible = hookEntry("background-task", "background done");
    const events = history(chain([user, plan, vibe, visible]));

    expect(events).toHaveLength(2);
    expect(events[0]!.ids).toEqual([user.id]);
    expect(events[1]!.ids).toEqual([visible.id]);
  });
});

describe("branches and recovery", () => {
  test("a reset boundary restarts step numbering and hides the old branch", () => {
    const oldUser = userEntry("old");
    const boundary = resetEntry();
    const newUser = userEntry("new");
    const newReply = assistantEntry([textBlock("new answer")]);
    const events = history(chain([oldUser, boundary, newUser, newReply]));

    expect(events.map((event) => [event.kind, event.step])).toEqual([
      ["user", 0],
      ["step", 0],
    ]);
    expect(events[0]!.ids).toEqual([newUser.id]);
    expect(events[1]!.ids).toEqual([newReply.id]);
    expect(events.map((event) => event.read()).join("\n")).not.toContain("old");
  });

  test("retry recovery records leave the same steps untouched", () => {
    const first = userEntry("same");
    const failed = assistantEntry([textBlock("rate limited")], {
      stopReason: "error",
      retryRecovery: {
        kind: "auto-retry",
        status: "superseded",
        attempt: 1,
        recovery: "wait",
        note: "rate limited",
      },
    });
    const firstReply = assistantEntry([textBlock("one")]);
    const second = userEntry("same");
    const secondReply = assistantEntry([textBlock("two")]);
    const branch = chain([first, failed, firstReply, second, secondReply]);

    const events = history(branch);
    const cut = history(branch.slice(0, 3));

    expect(events.map((event) => event.ids)).toEqual([
      [first.id],
      [firstReply.id],
      [second.id],
      [secondReply.id],
    ]);
    expect(events.map((event) => [event.kind, event.step])).toEqual([
      ["user", 0],
      ["step", 0],
      ["user", 1],
      ["step", 1],
    ]);
    expect(cut.map((event) => event.ids)).toEqual([[first.id], [firstReply.id]]);
    expect(events.map((event) => event.read()).join("\n")).not.toContain("rate limited");
  });

  test("a pre-existing compaction starts after its kept entry", () => {
    const dropped = userEntry("discarded before compaction");
    const kept = userEntry("kept after compaction");
    const reply = assistantEntry([textBlock("kept reply")]);
    const compaction = compactionEntry("native prior summary", kept.id);
    const events = history(chain([dropped, kept, reply, compaction]));

    expect(events.map((event) => event.ids)).toEqual([
      [compaction.id],
      [kept.id],
      [reply.id],
    ]);
    expect(events.map((event) => event.kind)).toEqual(["other", "user", "step"]);
    expect(events[0]!.read()).toContain("native prior summary");
    expect(events.map((event) => event.read()).join("\n")).not.toContain("discarded before compaction");
  });
});
