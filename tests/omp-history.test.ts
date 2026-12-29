import { describe, expect, test } from "bun:test";
import {
  decompress,
  protectedUsers,
  restore,
  searchContext,
  type HistoryEvent,
  type Operation,
  type State,
} from "@linon/core";
import { history } from "../packages/omp/src/history.ts";
import { prompts } from "@linon/core/prompts";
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

function labelsIn(text: string): string[] {
  return [...text.matchAll(/^(s\d+|g\d+|n[\d-]+) \[/gm)].map((match) => match[1]!);
}

/** A displayed leaf summary covering every step in `events`. */
function leafState(events: readonly HistoryEvent[], summary = "leaf summary"): State {
  const end = Math.max(0, ...events.map((event) => event.step));
  const state = restore(events, [
    {
      anchor: events[0]!.ids[0]!,
      callId: "call-leaf",
      node: { id: "n0", start: 0, end, level: 1, summary },
    },
  ]);
  state.visible = [state.nodes.get("n0")!];
  return state;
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

describe("filtered history search", () => {
  test("mixed steps keep prose and ordinary tools but hide the six context tools", () => {
    const user = userEntry("go");
    const assistant = assistantEntry([
      textBlock("mixed prose PROSE_MARK about ctx_rebuild success and failure"),
      toolCall("call_note", "ctx_note", { start: "s0", summary: "NOTE_ARG_MARK" }),
      toolCall("call_zoom", "ctx_zoom", { target: "ZOOM_ARG_MARK" }),
      toolCall("call_search", "ctx_search", { keyword: "SEARCH_ARG_MARK" }),
      toolCall("call_revise", "ctx_revise", { target: "n0", summary: "REVISE_ARG_MARK" }),
      toolCall("call_status", "ctx_status", {}),
      toolCall("call_rebuild", "ctx_rebuild", {}),
      toolCall("call_rebuild_fail", "ctx_rebuild", { reason: "REBUILD_ARG_MARK" }),
      toolCall("call_read", "read", { path: "ORDINARY_ARG_MARK.txt" }),
    ]);
    const results = [
      toolEntry("call_read", "read", "ORDINARY_RESULT_MARK"),
      toolEntry("call_status", "ctx_status", "STATUS_RESULT_MARK"),
      toolEntry("call_zoom", "ctx_zoom", "ZOOM_ERROR_MARK", {
        isError: true,
        content: [
          textBlock("ZOOM_ERROR_MARK"),
          { type: "image", mimeType: "image/png", data: "abc" },
        ],
      }),
      toolEntry("call_revise", "ctx_revise", "REVISE_ERROR_MARK", { isError: true }),
      toolEntry("call_search", "ctx_search", "SEARCH_RESULT_MARK"),
      toolEntry("call_note", "ctx_note", "NOTE_RESULT_MARK", {
        details: { pending: "PENDING_DETAIL_MARK" },
      }),
      toolEntry("call_rebuild", "ctx_rebuild", "REBUILD_RESULT_MARK", {
        details: { rebuild: "queued" },
      }),
      toolEntry("call_rebuild_fail", "ctx_rebuild", "REBUILD_FAIL_MARK", { isError: true }),
    ];
    const events = history(chain([user, assistant, ...results]));
    const state = leafState(events);

    expect(events.map((event) => [event.kind, event.step])).toEqual([
      ["user", 0],
      ["step", 0],
    ]);
    expect(events[1]!.ids).toEqual([assistant.id, ...results.map((entry) => entry.id)]);
    expect(complete(events[1]!)).toBe(true);

    expect(labelsIn(searchContext(state, events, "PROSE_MARK"))).toEqual(["s0"]);
    expect(labelsIn(searchContext(state, events, "ORDINARY_ARG_MARK"))).toEqual(["s0"]);
    expect(labelsIn(searchContext(state, events, "ORDINARY_RESULT_MARK"))).toEqual(["s0"]);

    const hidden = [
      "ctx_note",
      "call_note",
      "NOTE_ARG_MARK",
      "NOTE_RESULT_MARK",
      "PENDING_DETAIL_MARK",
      "ctx_zoom",
      "call_zoom",
      "ZOOM_ARG_MARK",
      "ZOOM_ERROR_MARK",
      "ctx_search",
      "call_search",
      "SEARCH_ARG_MARK",
      "SEARCH_RESULT_MARK",
      "ctx_revise",
      "call_revise",
      "REVISE_ARG_MARK",
      "REVISE_ERROR_MARK",
      "ctx_status",
      "call_status",
      "STATUS_RESULT_MARK",
      "call_rebuild",
      "REBUILD_RESULT_MARK",
      "call_rebuild_fail",
      "REBUILD_ARG_MARK",
      "REBUILD_FAIL_MARK",
      "queued",
      "image/png",
    ];
    for (const keyword of hidden) {
      const found = searchContext(state, events, keyword);
      expect(labelsIn(found)).toEqual([]);
      expect(found).not.toContain(keyword);
    }

    const prose = searchContext(state, events, "ctx_rebuild");
    expect(labelsIn(prose)).toEqual(["s0"]);
    expect(prose).toContain("about ctx_rebuild success and failure");
    expect(prose).not.toContain("[toolCall ctx_rebuild");
    expect(prose).not.toContain('"rebuild":"queued"');
    expect(prose).not.toContain("REBUILD_RESULT_MARK");
    expect(prose).not.toContain("REBUILD_FAIL_MARK");
  });

  test("a pure context-tool step contributes nothing", () => {
    const assistant = assistantEntry([
      toolCall("call_pure", "ctx_status", { note: "PURE_ARG_MARK" }),
    ]);
    const result = toolEntry("call_pure", "ctx_status", "PURE_RESULT_MARK", { isError: true });
    const events = history(chain([userEntry("go"), assistant, result]));
    const state = leafState(events);

    expect(events[1]!.ids).toEqual([assistant.id, result.id]);
    expect(complete(events[1]!)).toBe(true);

    const none = searchContext(state, events, "never-present");
    for (const keyword of ["PURE_ARG_MARK", "PURE_RESULT_MARK", "ctx_status", "call_pure"]) {
      expect(searchContext(state, events, keyword)).toBe(none);
    }
  });

  test("a pure rebuild step hides successful and failed calls", () => {
    const assistant = assistantEntry([
      toolCall("call_rebuild", "ctx_rebuild", {}),
      toolCall("call_rebuild_fail", "ctx_rebuild", { reason: "FAIL_ARG_MARK" }),
    ]);
    const results = [
      toolEntry("call_rebuild", "ctx_rebuild", "REBUILD_OK_MARK", {
        details: { rebuild: "queued" },
      }),
      toolEntry("call_rebuild_fail", "ctx_rebuild", "REBUILD_FAIL_MARK", { isError: true }),
    ];
    const events = history(chain([userEntry("go"), assistant, ...results]));
    const state = leafState(events);

    expect(events.map((event) => [event.kind, event.step])).toEqual([
      ["user", 0],
      ["step", 0],
    ]);
    expect(complete(events[1]!)).toBe(true);

    const none = searchContext(state, events, "never-present");
    for (const keyword of [
      "REBUILD_OK_MARK",
      "REBUILD_FAIL_MARK",
      "FAIL_ARG_MARK",
      "ctx_rebuild",
      "call_rebuild",
      "call_rebuild_fail",
    ]) {
      expect(searchContext(state, events, keyword)).toBe(none);
    }
  });

  test("late and parallel context results keep their step identity but stay hidden", () => {
    const assistant = assistantEntry([
      toolCall("call_a", "ctx_note", { summary: "LATE_ARG_MARK" }),
      toolCall("call_b", "ctx_zoom", { target: "PARALLEL_ARG_MARK" }),
    ]);
    const next = assistantEntry([textBlock("NEXT_MARK")]);
    const late = toolEntry("call_a", "ctx_note", "LATE_RESULT_MARK");
    const parallel = toolEntry("call_b", "ctx_zoom", "PARALLEL_RESULT_MARK", { isError: true });
    const events = history(chain([userEntry("go"), assistant, next, late, parallel]));
    const state = leafState(events);

    expect(steps(events).map((event) => event.step)).toEqual([0, 1]);
    expect(events[1]!.ids).toEqual([assistant.id, late.id, parallel.id]);
    expect(events[2]!.ids).toEqual([next.id]);
    expect(complete(events[1]!)).toBe(true);

    expect(labelsIn(searchContext(state, events, "NEXT_MARK"))).toEqual(["s1"]);
    for (const keyword of [
      "LATE_ARG_MARK",
      "LATE_RESULT_MARK",
      "PARALLEL_ARG_MARK",
      "PARALLEL_RESULT_MARK",
      "ctx_note",
      "ctx_zoom",
    ]) {
      expect(labelsIn(searchContext(state, events, keyword))).toEqual([]);
    }
  });

  test("prose, thinking and ordinary payloads naming context tools stay searchable", () => {
    const assistant = assistantEntry([
      { type: "thinking", thinking: "THINK_MARK mentions ctx_note and ctx_rebuild" },
      textBlock("TEXT_MARK mentions ctx_search"),
      toolCall("call_plain", "read", {
        path: "docs/ctx_revise.md",
        note: "ARG_MARK literal [toolCall ctx_note call_hidden] header",
      }),
      toolCall("call_near", "ctx_search_helper", { keyword: "NEAR_MARK" }),
    ]);
    const results = [
      toolEntry(
        "call_plain",
        "read",
        "RESULT_MARK [toolResult ctx_zoom call_fake error] mentions ctx_status and ctx_rebuild",
      ),
      toolEntry("call_near", "ctx_search_helper", "NEAR_RESULT_MARK"),
    ];
    const events = history(chain([userEntry("go"), assistant, ...results]));
    const state = leafState(events);

    for (const keyword of [
      "THINK_MARK",
      "TEXT_MARK",
      "ctx_note",
      "ctx_search",
      "ctx_revise",
      "ctx_rebuild",
      "ARG_MARK",
      "call_hidden",
      "NEAR_MARK",
      "ctx_search_helper",
      "RESULT_MARK",
      "ctx_zoom",
      "call_fake",
      "ctx_status",
      "NEAR_RESULT_MARK",
    ]) {
      expect(labelsIn(searchContext(state, events, keyword))).toEqual(["s0"]);
    }
  });

  test("an excerpt for a neighboring hit never reveals filtered content", () => {
    const assistant = assistantEntry([
      textBlock("NEIGHBOR_HIT"),
      toolCall("call_hidden", "ctx_note", { summary: "REMOVED_NEIGHBOR" }),
      toolCall("call_plain", "read", { path: "plain.txt" }),
    ]);
    const results = [
      toolEntry("call_plain", "read", `${"z".repeat(400)} TAIL_MARK`),
      toolEntry("call_hidden", "ctx_note", "REMOVED_RESULT"),
    ];
    const events = history(chain([userEntry("go"), assistant, ...results]));
    const state = leafState(events);

    const found = searchContext(state, events, "NEIGHBOR_HIT");
    expect(labelsIn(found)).toEqual(["s0"]);
    expect(found).toContain("NEIGHBOR_HIT");
    expect(found).not.toContain("REMOVED_NEIGHBOR");
    expect(found).not.toContain("REMOVED_RESULT");
    expect(found).not.toContain("ctx_note");
    expect(found).not.toContain("call_hidden");

    expect(labelsIn(searchContext(state, events, "REMOVED_NEIGHBOR"))).toEqual([]);
    expect(labelsIn(searchContext(state, events, "REMOVED_RESULT"))).toEqual([]);

    const tail = searchContext(state, events, "TAIL_MARK");
    expect(labelsIn(tail)).toEqual(["s0"]);
    expect(tail).not.toContain("ctx_note");
  });

  test("paging counts only retained matches", () => {
    const entries = [userEntry("go")];
    for (let index = 0; index < 12; index += 1) {
      entries.push(assistantEntry([textBlock(`PAGE_MARK ordinary ${index}`)]));
      entries.push(
        assistantEntry([
          toolCall(`call_page_${index}`, "ctx_note", { summary: "PAGE_MARK hidden" }),
        ]),
      );
      entries.push(toolEntry(`call_page_${index}`, "ctx_note", "PAGE_MARK hidden result"));
    }
    const events = history(chain(entries));
    const state = leafState(events);

    expect(labelsIn(searchContext(state, events, "PAGE_MARK", 1))).toEqual([
      "s22",
      "s20",
      "s18",
      "s16",
      "s14",
      "s12",
      "s10",
      "s8",
      "s6",
      "s4",
    ]);
    expect(labelsIn(searchContext(state, events, "PAGE_MARK", 2))).toEqual(["s2", "s0"]);
    expect(labelsIn(searchContext(state, events, "PAGE_MARK", 3))).toEqual([]);
  });

  test("decompression keeps the original context-tool calls and results", () => {
    const assistant = assistantEntry([
      toolCall("call_note", "ctx_note", { summary: "NOTE_ARG_MARK" }),
      toolCall("call_zoom", "ctx_zoom", { target: "s0" }),
      toolCall("call_rebuild", "ctx_rebuild", {}),
    ]);
    const results = [
      toolEntry("call_zoom", "ctx_zoom", "ZOOM_ERROR_MARK", {
        isError: true,
        content: [
          textBlock("ZOOM_ERROR_MARK"),
          { type: "image", mimeType: "image/png", data: "abc" },
        ],
      }),
      toolEntry("call_note", "ctx_note", "NOTE_RESULT_MARK"),
      toolEntry("call_rebuild", "ctx_rebuild", "REBUILD_RESULT_MARK", {
        details: { rebuild: "queued" },
      }),
    ];
    const events = history(chain([userEntry("go"), assistant, ...results]));
    const state = leafState(events);

    for (const target of ["s0", "n0"]) {
      const original = decompress(state, events, target);
      expect(original).toContain("[toolCall ctx_note call_note]");
      expect(original).toContain("NOTE_ARG_MARK");
      expect(original).toContain("[toolResult ctx_note call_note]");
      expect(original).toContain("NOTE_RESULT_MARK");
      expect(original).toContain("[toolCall ctx_zoom call_zoom]");
      expect(original).toContain("ZOOM_ERROR_MARK");
      expect(original).toContain("[toolResult ctx_zoom call_zoom error]");
      expect(original).toContain("[image image/png]");
      expect(original).toContain("[toolCall ctx_rebuild call_rebuild]");
      expect(original).toContain("[toolResult ctx_rebuild call_rebuild]");
      expect(original).toContain("REBUILD_RESULT_MARK");
    }
    expect(labelsIn(searchContext(state, events, "NOTE_ARG_MARK"))).toEqual([]);
  });

  test("ordinary messages mentioning context tools stay searchable", () => {
    const intro = userEntry("FIRST_USER_MARK go");
    const reply = assistantEntry([textBlock("done")]);
    const hook = hookEntry("background-task", "HOOK_MARK says ctx_note finished");
    const reminder = userEntry("TARGET_USER_MARK also mentions ctx_search");
    const later = assistantEntry([textBlock("later")]);
    const tail = Array.from({ length: 10 }, (_, index) => [
      userEntry(`LATER_USER_MARK ${index}`),
      assistantEntry([textBlock(`later reply ${index}`)]),
    ]).flat();
    const events = history(chain([intro, reply, hook, reminder, later, ...tail]));
    const state = leafState(events);

    expect(labelsIn(searchContext(state, events, "HOOK_MARK"))).toEqual(["g1"]);
    expect(searchContext(state, events, "HOOK_MARK")).toContain("HOOK_MARK");
    expect(labelsIn(searchContext(state, events, "ctx_note"))).toEqual(["g1"]);
    expect(labelsIn(searchContext(state, events, "TARGET_USER_MARK"))).toEqual(["g1"]);
    expect(labelsIn(searchContext(state, events, "FIRST_USER_MARK"))).toEqual([]);
    expect(searchContext(state, events, "LATER_USER_MARK")).not.toContain("LATER_USER_MARK");
  });

  test("an orphan context result is hidden from search but stays in its gap", () => {
    const intro = userEntry("FIRST_ORPHAN_MARK go");
    const literal = "USER_CTX_SEARCH_MARK mentions ctx_search";
    const payload = userMessage(literal);
    const reminder = "Today: 2026-12-27; cwd: /tmp/work";
    const placement = customEntry("date-cwd-reminder", {
      conversation: `user:${payload.timestamp}:`,
      turn: `user:${payload.timestamp}:`,
      reminder,
      placement: "prefix",
    });
    const first = assistantEntry([textBlock("FIRST_MARK")]);
    const orphan = toolEntry("call_missing", "ctx_note", "ORPHAN_MARK");
    const user = messageEntry(payload);
    const last = assistantEntry([textBlock("LAST_MARK")]);
    const tail = Array.from({ length: 10 }, (_, index) => [
      userEntry(`LATER_ORPHAN_MARK ${index}`),
      assistantEntry([textBlock(`orphan tail ${index}`)]),
    ]).flat();
    const events = history(chain([intro, placement, first, orphan, user, last, ...tail]));
    const state = leafState(events);

    for (const keyword of ["ORPHAN_MARK", "ctx_note", "call_missing"]) {
      const found = searchContext(state, events, keyword);
      expect(labelsIn(found)).toEqual([]);
      expect(found).not.toContain(keyword);
    }

    expect(labelsIn(searchContext(state, events, "USER_CTX_SEARCH_MARK"))).toEqual(["g1"]);
    expect(labelsIn(searchContext(state, events, "ctx_search"))).toEqual(["g1"]);
    expect(labelsIn(searchContext(state, events, reminder))).toEqual(["g1"]);

    const gap = decompress(state, events, "g1");
    expect(gap).toContain("ORPHAN_MARK");
    expect(gap).toContain("ctx_note");
    expect(gap).toContain("USER_CTX_SEARCH_MARK");
    expect(gap).toContain("ctx_search");
    expect(gap).toContain(reminder);
    expect(labelsIn(searchContext(state, events, "FIRST_ORPHAN_MARK"))).toEqual([]);
    expect(searchContext(state, events, "LATER_ORPHAN_MARK")).not.toContain(
      "LATER_ORPHAN_MARK",
    );
  });

  test("displayed ancestors still search descendant summaries and raw steps", () => {
    const entries = [userEntry("go")];
    for (let step = 0; step < 4; step += 1) {
      entries.push(assistantEntry([textBlock(`BOTH_MARK step ${step}`)]));
    }
    const events = history(chain(entries));
    const stepEvent = (step: number): HistoryEvent =>
      events.find((event) => event.kind === "step" && event.step === step)!;
    const operations: Operation[] = [
      {
        anchor: stepEvent(0).ids[0]!,
        callId: "call-n0",
        node: {
          id: "n0",
          start: 0,
          end: 1,
          level: 1,
          summary: "BOTH_MARK left mentions ctx_note",
        },
      },
      {
        anchor: stepEvent(2).ids[0]!,
        callId: "call-n1",
        node: { id: "n1", start: 2, end: 3, level: 1, summary: "BOTH_MARK right" },
      },
      {
        anchor: stepEvent(3).ids[0]!,
        callId: "call-root",
        node: {
          id: "n0-1",
          start: 0,
          end: 3,
          level: 2,
          summary: "BOTH_MARK root",
          children: ["n0", "n1"],
        },
      },
    ];
    const state = restore(events, operations);
    state.visible = [state.nodes.get("n0-1")!];

    expect(labelsIn(searchContext(state, events, "BOTH_MARK"))).toEqual([
      "s3",
      "n1",
      "s2",
      "s1",
      "n0",
      "s0",
    ]);
    expect(labelsIn(searchContext(state, events, "ctx_note"))).toEqual(["n0"]);
    expect(searchContext(state, events, "BOTH_MARK")).toContain("n0 [summary]:");
  });
});

describe("search sources", () => {
  test("labels parallel reads in a long step by their own source, including read ranges", () => {
    const entries: Parameters<typeof chain>[0] = [userEntry("go")];
    for (let index = 0; index < 42; index += 1) {
      entries.push(assistantEntry([textBlock(`reply ${index}`)]));
    }
    entries.push(
      assistantEntry([
        textBlock("parallel read"),
        toolCall("call_package", "read", { path: "package.json" }),
        toolCall("call_session", "read", {
          path: "src/session.ts",
          offset: 120,
          limit: 231,
        }),
      ]),
    );
    entries.push(toolEntry("call_package", "read", "INTEGRATION_MARK inside scripts"));
    entries.push(toolEntry("call_session", "read", "SESSION_MARK inside revision"));
    const events = history(chain(entries));
    const state = leafState(events);

    expect(steps(events).at(-1)?.step).toBe(42);

    const integration = searchContext(state, events, "INTEGRATION_MARK");
    expect(integration).toContain("s42 [read package.json]:");
    expect(integration).toContain("INTEGRATION_MARK");

    const session = searchContext(state, events, "SESSION_MARK");
    expect(session).toContain("s42 [read src/session.ts:120-350]:");
    expect(session).toContain("SESSION_MARK");
  });

  test("labels read ranges and non-read tool actions by their declared source", () => {
    const assistant = assistantEntry([
      textBlock("CALL_MARK"),
      toolCall("call_read", "read", { path: "src/session.ts", offset: 5, limit: 10 }),
      toolCall("call_grep", "grep", { pattern: "needle", path: "src" }),
      toolCall("call_bash", "bash", { command: "true" }),
      toolCall("call_edit", "edit", { path: "src/session.ts" }),
      toolCall("call_write", "write", { path: "src/other.ts" }),
    ]);
    const results = [
      toolEntry("call_read", "read", "READ_MARK body"),
      toolEntry("call_grep", "grep", "GREP_MARK match"),
      toolEntry("call_bash", "bash", "BASH_MARK output"),
      toolEntry("call_edit", "edit", "EDIT_MARK done"),
      toolEntry("call_write", "write", "WRITE_MARK done"),
    ];
    const events = history(chain([userEntry("go"), assistant, ...results]));
    const state = leafState(events);

    expect(searchContext(state, events, "CALL_MARK")).toContain("s0 [assistant]:");
    expect(searchContext(state, events, "READ_MARK")).toContain(
      "s0 [read src/session.ts:5-14]:",
    );
    expect(searchContext(state, events, "GREP_MARK")).toContain("s0 [grep]:");
    expect(searchContext(state, events, "BASH_MARK")).toContain("s0 [bash]:");
    expect(searchContext(state, events, "EDIT_MARK")).toContain("s0 [edit]:");
    expect(searchContext(state, events, "WRITE_MARK")).toContain("s0 [write]:");
  });

  test("labels a grouped read by every declared target when only one link resolves", () => {
    const assistant = assistantEntry([
      textBlock("GROUP_CALL_MARK"),
      toolCall("call_group", "read", { path: "src/a.ts" }),
    ]);
    const result = toolEntry(
      "call_group",
      "read",
      "src/a.ts\nSUCCESS_BODY\n\nsrc/missing.ts\nError: ENOENT: no such file",
      {
        isError: true,
        details: {
          displayReadTargets: ["src/a.ts", "src/missing.ts"],
          displayReadTargetLinks: ["/repo/src/a.ts"],
        },
      },
    );
    const events = history(chain([userEntry("go"), assistant, result]));
    const state = leafState(events);
    const found = searchContext(state, events, "ENOENT");

    expect(found).toContain("s0 [read src/a.ts, src/missing.ts]:");
    expect(found).toContain("Error: ENOENT");
    expect(found).not.toContain("s0 [read src/a.ts]:");
    expect(found).not.toContain("s0 [read src/missing.ts]:");
  });

  test("labels user, developer and harness roles without rewriting their provenance", () => {
    const intro = userEntry("FIRST_SRC_MARK go");
    const first = assistantEntry([textBlock("ASSISTANT_SRC_MARK")]);
    const user = userEntry("USER_SRC_MARK");
    const developer = messageEntry({ role: "developer", content: "DEVELOPER_SRC_MARK", timestamp: 1 });
    const harness = hookEntry("background-task", "HARNESS_SRC_MARK");
    const tail = Array.from({ length: 10 }, (_, index) => [
      userEntry(`LATER_SRC_MARK ${index}`),
      assistantEntry([textBlock(`src tail ${index}`)]),
    ]).flat();
    const entries = chain([intro, first, user, developer, harness, ...tail]);
    const events = history(entries);
    const state = restore(events, [
      {
        anchor: first.id,
        callId: "call-n0",
        node: { id: "n0", start: 0, end: 1, level: 1, summary: "covered" },
      },
    ]);
    state.visible = [state.nodes.get("n0")!];

    expect(searchContext(state, events, "ASSISTANT_SRC_MARK")).toContain(
      "s0 [assistant]:",
    );
    expect(searchContext(state, events, "USER_SRC_MARK")).toContain("g1 [user]:");
    expect(searchContext(state, events, "DEVELOPER_SRC_MARK")).toContain(
      "g1 [developer]:",
    );
    expect(searchContext(state, events, "HARNESS_SRC_MARK")).toContain("g1 [custom]:");
    expect(labelsIn(searchContext(state, events, "FIRST_SRC_MARK"))).toEqual([]);
    expect(searchContext(state, events, "LATER_SRC_MARK")).not.toContain("LATER_SRC_MARK");
    expect(developer.message).toMatchObject({ role: "developer", content: "DEVELOPER_SRC_MARK" });
    expect(harness.message).toMatchObject({ role: "custom", content: "HARNESS_SRC_MARK" });
  });

  test("limits the excerpt to 200 Unicode code points independently of the label", () => {
    const assistant = assistantEntry([
      textBlock(`${"😀".repeat(160)} NEEDLE_MARK ${"😀".repeat(160)}`),
    ]);
    const events = history(chain([userEntry("go"), assistant]));
    const state = leafState(events);

    const found = searchContext(state, events, "NEEDLE_MARK");
    const line = found.split("\n").find((entry) => entry.startsWith("s0 [assistant]:"));
    expect(line).toBeDefined();
    const excerpt = line!.slice(line!.indexOf("]: ") + 3);

    expect([...excerpt]).toHaveLength(200);
    expect(excerpt).toContain("NEEDLE_MARK");
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  test("retains the first and latest users outside search while hidden users stay searchable", () => {
    const users: ReturnType<typeof userEntry>[] = [];
    const entries: Parameters<typeof chain>[0] = [];
    for (let index = 0; index < 12; index += 1) {
      const user = userEntry(`USER_${index}_MARK`);
      users.push(user);
      entries.push(user, assistantEntry([textBlock(`ANSWER_${index}_MARK`)]));
    }
    const events = history(chain(entries));
    const state = restore(events, [
      {
        anchor: users[0]!.id,
        callId: "call-root",
        node: {
          id: "n0-11",
          start: 0,
          end: 11,
          level: 2,
          summary: "covered every turn",
        },
      },
    ]);
    state.visible = [state.nodes.get("n0-11")!];

    expect(protectedUsers(events)).toEqual(
      users.filter((_, index) => index !== 1).map((user) => user.id),
    );
    expect(searchContext(state, events, "USER_0_MARK")).toBe(prompts.noResults);
    expect(searchContext(state, events, "USER_2_MARK")).toBe(prompts.noResults);
    expect(searchContext(state, events, "ANSWER_1_MARK")).toContain("s1 [assistant]:");
    expect(searchContext(state, events, "USER_1_MARK")).toContain("g1 [user]:");
    expect(decompress(state, events, "g1")).toContain("USER_1_MARK");

    state.protectedUsers = [];
    expect(searchContext(state, events, "USER_2_MARK")).toContain("g2 [user]:");
  });
});
