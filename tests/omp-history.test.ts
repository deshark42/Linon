import { describe, expect, test } from "bun:test";
import { history } from "../src/omp/history.ts";
import {
  assistantEntry,
  chain,
  compactionEntry,
  customEntry,
  resetEntry,
  hookEntry,
  textBlock,
  toolCall,
  toolEntry,
  userEntry,
} from "./fixtures/session.ts";

describe("history", () => {
  test("assistant tool calls and their results form one event", () => {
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

    expect(events).toHaveLength(3);
    expect(events[0].ids).toEqual([user.id]);
    expect(events[1].ids).toEqual([assistant.id, first.id, second.id]);
    expect(events[2].ids).toEqual([after.id]);
    expect(events[1].read()).toContain("calling");
    expect(events[1].read()).toContain("A");
    expect(events[1].read()).toContain("B");
  });

  test("results stay with their call owner even when a newer assistant arrives first", () => {
    const assistant = assistantEntry([toolCall("call_a", "read", {})]);
    const after = assistantEntry([textBlock("later")]);
    const result = toolEntry("call_a", "read", "late result");
    const events = history(chain([assistant, after, result]));

    expect(events).toHaveLength(2);
    expect(events[0].ids).toEqual([assistant.id, result.id]);
    expect(events[1].ids).toEqual([after.id]);
  });

  test("identical user texts keep distinct event identities", () => {
    const first = userEntry("same words");
    const second = userEntry("same words");
    const events = history(chain([first, second]));

    expect(events).toHaveLength(2);
    expect(events[0].ids).toEqual([first.id]);
    expect(events[1].ids).toEqual([second.id]);
    expect(events[0].ids[0]).not.toBe(events[1].ids[0]);
  });

  test("hidden custom messages count, excluded ones do not", () => {
    const user = userEntry("hello");
    const hidden = hookEntry("hook", "hidden", false);
    const excluded = hookEntry("hook", "excluded", true, true);
    const visible = hookEntry("hook", "visible");
    const events = history(chain([user, hidden, excluded, visible]));

    expect(events).toHaveLength(3);
    expect(events.map((event) => event.ids[0])).toEqual([user.id, hidden.id, visible.id]);
  });

  test("journal-only custom entries never become events", () => {
    const user = userEntry("hello");
    const reminder = customEntry("date-cwd-reminder", { reminder: "Today: x" });
    const events = history(chain([user, reminder]));

    expect(events).toHaveLength(1);
    expect(events[0].ids).toEqual([user.id]);
  });
});

describe("date reminders and branches", () => {
  test("prefix reminder belongs to the user event and decompresses with it", () => {
    const literal = "literal <system-reminder> stays here";
    const user = userEntry(literal);
    const assistant = assistantEntry([textBlock("answer")]);
    const reminder = "Today: 2026-12-25; cwd: /tmp/work";
    const placement = customEntry("date-cwd-reminder", {
      conversation: `user:${(user.message as { timestamp: number }).timestamp}:`,
      turn: `user:${(user.message as { timestamp: number }).timestamp}:`,
      reminder,
      placement: "prefix",
    });
    const entries = chain([placement, user, assistant]);

    const events = history(entries);

    expect(events).toHaveLength(2);
    expect(events[0].read()).toContain(reminder);
    expect(events[0].read()).toContain("literal <system-reminder>");
    expect(events[0].read().indexOf(reminder)).toBeLessThan(
      events[0].read().indexOf("literal <system-reminder>"),
    );
  });

  test("control reminder is its own event even when injected late", () => {
    const user = userEntry("question");
    const assistant = assistantEntry([textBlock("answer")]);
    const reminder = "Today: 2026-12-25; cwd: /tmp/work";
    const placement = customEntry("date-cwd-reminder", {
      conversation: `user:${(user.message as { timestamp: number }).timestamp}:`,
      turn: `assistant:${(assistant.message as { timestamp: number }).timestamp}`,
      reminder,
      placement: "control",
    });
    const entries = chain([user, assistant, placement]);

    const events = history(entries);

    expect(events).toHaveLength(3);
    expect(events[2].read()).toBe(reminder);
  });

  test("plan and vibe transient instructions do not consume numbers", () => {
    const user = userEntry("hello");
    const plan = hookEntry("plan-mode-context", "plan only");
    const vibe = hookEntry("vibe-mode-context", "vibe only");
    const visible = hookEntry("background-task", "background done");
    const events = history(chain([user, plan, vibe, visible]));

    expect(events).toHaveLength(2);
    expect(events[0].ids).toEqual([user.id]);
    expect(events[1].ids).toEqual([visible.id]);
  });

  test("a reset boundary restarts numbering and hides the old branch", () => {
    const oldUser = userEntry("old");
    const boundary = resetEntry();
    const newUser = userEntry("new");
    const newReply = assistantEntry([textBlock("new answer")]);
    const events = history(chain([oldUser, boundary, newUser, newReply]));

    expect(events).toHaveLength(2);
    expect(events[0].ids).toEqual([newUser.id]);
    expect(events[1].ids).toEqual([newReply.id]);
    expect(events.map((event) => event.read()).join("\n")).not.toContain("old");
  });

  test("retry recovery records leave the same event identities untouched", () => {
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
    expect(events[0].read()).toContain("native prior summary");
    expect(events.map((event) => event.read()).join("\n")).not.toContain("discarded before compaction");
  });
});
