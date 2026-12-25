import { describe, expect, test } from "bun:test";
import {
  compressBatch,
  decompress,
  groupEvents,
  renderSummary,
  restore,
  searchContext,
  status,
  type HistoryEvent,
  type Operation,
  type RecordInput,
  type State,
  type SummaryNode,
} from "../src/core.ts";
import { prompts } from "../src/prompts.ts";

type Call = { callId: string; source: unknown; summary: unknown };
type Result = Map<string, { node: SummaryNode } | { error: string }>;

const body = (i: number): string => `content ${String(i).padStart(3, "0")}`;
const rid = (i: number): string => `r${i}`;

function event(i: number, text = body(i), tokens?: number): HistoryEvent {
  return { ids: [rid(i)], ...(tokens === undefined ? {} : { tokens }), read: () => text };
}

function timeline(count: number, tokensAt?: (i: number) => number | undefined): HistoryEvent[] {
  return Array.from({ length: count }, (_, i) => event(i, body(i), tokensAt?.(i)));
}

function leafOp(id: string, start: number, end: number, summary: string, anchor: string): Operation {
  return { anchor, callId: `call-${id}-${anchor}`, node: { id, start, end, level: 1, summary } };
}

function mergeOp(
  id: string,
  left: string,
  right: string,
  start: number,
  end: number,
  level: number,
  summary: string,
  anchor: string,
): Operation {
  return { anchor, callId: `call-${id}-${anchor}`, node: { id, start, end, level, summary, children: [left, right] } };
}

function node(result: { node: SummaryNode } | { error: string } | undefined): SummaryNode {
  if (!result || "error" in result) throw new Error(result?.error ?? "missing result");
  return result.node;
}

function failure(result: { node: SummaryNode } | { error: string } | undefined): string {
  if (!result || !("error" in result)) throw new Error("expected an error result");
  return result.error;
}

function run(
  ops: Operation[],
  state: State,
  events: HistoryEvent[],
  anchor: string,
  calls: Call[],
): { results: Result; added: Operation[]; next: State } {
  const added: Operation[] = [];
  const results = compressBatch(state, events, anchor, calls, op => {
    added.push(op);
    ops.push(op);
  });
  return { results, added, next: restore(events, ops) };
}

const MERGE_THRESHOLD = 16;

type Outcome = { node: SummaryNode } | { error: string };

function seededLeaves(
  count: number,
  events: HistoryEvent[] = timeline(160),
): { events: HistoryEvent[]; ops: Operation[]; state: State } {
  const ops: Operation[] = [];
  for (let index = 0; index < count; index++) {
    const start = index * 5;
    ops.push(leafOp(`N${index}`, start, start + 4, `n${index}`, rid(start + 5)));
  }
  return { events, ops, state: restore(events, ops) };
}

function mergeRequest(
  ops: Operation[],
  events: HistoryEvent[],
  anchor: string,
  left: string,
  right: string,
): Outcome {
  const callId = `merge-${left}-${right}`;
  const { results } = run(ops, restore(events, ops), events, anchor, [
    { callId, source: [left, right], summary: `${left}+${right}` },
  ]);
  return results.get(callId)!;
}

function leafRequest(
  ops: Operation[],
  events: HistoryEvent[],
  anchor: string,
  start: number,
  end = start + 4,
): Outcome {
  const callId = `leaf-${start}`;
  const { results } = run(ops, restore(events, ops), events, anchor, [
    { callId, source: `E${start}-${end}`, summary: `leaf ${start}` },
  ]);
  return results.get(callId)!;
}

function eventIdsIn(text: string): number[] {
  return [...text.matchAll(/\bE(\d+)\b/g)].map(match => Number(match[1]));
}

function codePoints(text: string): number {
  return Array.from(text).length;
}

describe("groupEvents", () => {
  test("links an assistant response to all of its tool results even when interleaved", () => {
    const records: RecordInput[] = [
      { id: "a1", kind: "assistant", calls: ["t1", "t2"], tokens: 10, read: () => "assistant text" },
      { id: "t1", kind: "toolResult", callId: "t1", read: () => "first result" },
      { id: "other", kind: "other", read: () => "injected note" },
      { id: "t2", kind: "toolResult", callId: "t2", read: () => "second result" },
    ];
    const events = groupEvents(records);
    expect(events).toHaveLength(2);
    expect(events[0]!.ids[0]).toBe("a1");
    expect(events[0]!.ids).toContain("t1");
    expect(events[0]!.ids).toContain("t2");
    expect(events[0]!.tokens).toBe(10);
    const text = events[0]!.read();
    expect(text).toContain("assistant text");
    expect(text).toContain("first result");
    expect(text).toContain("second result");
    expect(events[1]!.ids).toEqual(["other"]);
    expect(events[1]!.read()).toContain("injected note");
  });

  test("keeps independent records in session order with their own numbers", () => {
    const records: RecordInput[] = [
      { id: "u1", kind: "other", read: () => "user" },
      { id: "d1", kind: "other", read: () => "developer" },
      { id: "c1", kind: "other", read: () => "custom" },
    ];
    const events = groupEvents(records);
    expect(events.map(item => item.ids)).toEqual([["u1"], ["d1"], ["c1"]]);
  });

  test("separates consecutive assistant responses", () => {
    const records: RecordInput[] = [
      { id: "a1", kind: "assistant", calls: ["x"], read: () => "one" },
      { id: "rx", kind: "toolResult", callId: "x", read: () => "result x" },
      { id: "a2", kind: "assistant", calls: ["y"], read: () => "two" },
      { id: "ry", kind: "toolResult", callId: "y", read: () => "result y" },
    ];
    const events = groupEvents(records);
    expect(events).toHaveLength(2);
    expect(events[0]!.ids[0]).toBe("a1");
    expect(events[1]!.ids[0]).toBe("a2");
    expect(events[0]!.read()).toContain("result x");
    expect(events[1]!.read()).toContain("result y");
  });

  test("gives a plain assistant message a single event", () => {
    const events = groupEvents([
      { id: "a", kind: "assistant", read: () => "plain reply" },
      { id: "u", kind: "other", read: () => "next user" },
    ]);
    expect(events.map(item => item.ids)).toEqual([["a"], ["u"]]);
  });
});

describe("restore", () => {
  test("starts from an empty tree and the most recent usage", () => {
    const events = timeline(4, i => (i === 2 ? 500 : i === 3 ? 900 : undefined));
    const state = restore(events, []);
    expect(state.nodes.size).toBe(0);
    expect(state.visible).toHaveLength(0);
    expect(state.tokens).toBe(900);
    expect(state.nextEvent).toBe(0);
    expect(state.reminders).toHaveLength(0);
  });

  test("replays leaves in creation order", () => {
    const events = timeline(12);
    const ops = [leafOp("N0", 0, 4, "zero", rid(5)), leafOp("N1", 5, 9, "one", rid(10))];
    const state = restore(events, ops);
    expect(state.visible.map(item => item.id)).toEqual(["N0", "N1"]);
    expect(state.nodes.get("N0")?.summary).toBe("zero");
    expect(state.nextEvent).toBe(10);
  });

  test("ignores operations whose anchors are not on the supplied branch", () => {
    const events = timeline(12);
    const valid = leafOp("N0", 0, 4, "zero", rid(5));
    const absentLeaf = leafOp("N9", 5, 9, "ghost leaf", "absent-anchor");
    const absentMerge = mergeOp("N7-8", "N7", "N8", 5, 9, 2, "ghost merge", "also-absent");
    const state = restore(events, [absentLeaf, valid, absentMerge]);
    expect(state.visible.map(item => item.id)).toEqual(["N0"]);
    expect([...state.nodes.keys()]).toEqual(["N0"]);
    expect(state.nextEvent).toBe(5);
    expect(state.tokens).toBe(0);
    expect(state.reminders).toHaveLength(0);
    const found = searchContext(state, events, "ghost");
    expect(found).not.toContain("ghost");
    expect(found).not.toContain("N9");
    expect(() => decompress(state, events, "N9")).toThrow();
  });

  test("drops absent-anchor operations without consuming reminders or pending flags", () => {
    const events = timeline(12, i => (i === 11 ? 96_000 : undefined));
    const absentLeaf = leafOp("N9", 5, 9, "ghost leaf", "absent-anchor");
    const absentMerge = mergeOp("N7-8", "N7", "N8", 5, 9, 2, "ghost merge", "also-absent");
    const state = restore(events, [absentLeaf, absentMerge]);
    expect(state.visible).toHaveLength(0);
    expect(state.nodes.size).toBe(0);
    expect(state.nextEvent).toBe(0);
    expect(state.nextLeaf).toBe(0);
    expect(state.reminders).toHaveLength(1);
    expect(state.tokens).toBe(96_000);
    expect(state.compressionPending).toBe(false);
    expect(state.pendingAfter).toBe(0);
    expect(searchContext(state, events, "ghost")).not.toContain("ghost");
    expect(() => decompress(state, events, "N9")).toThrow();
  });

  test("replays early and arbitrary persisted merges that new requests reject", () => {
    const events = timeline(40);
    const ops = [
      leafOp("N0", 0, 4, "zero", rid(5)),
      leafOp("N1", 5, 9, "one", rid(10)),
      leafOp("N2", 10, 14, "two", rid(15)),
      leafOp("N3", 15, 19, "three", rid(20)),
      mergeOp("N2-3", "N2", "N3", 10, 19, 2, "right", rid(21)),
      mergeOp("N0-1", "N0", "N1", 0, 9, 2, "left", rid(22)),
      mergeOp("N0-3", "N0-1", "N2-3", 0, 19, 3, "all", rid(23)),
    ];
    const state = restore(events, ops);
    expect(state.visible.map(item => item.id)).toEqual(["N0-3"]);
    expect(state.nodes.size).toBe(7);
    expect(state.nodes.get("N2-3")?.summary).toBe("right");
    expect(state.nodes.get("N0-1")?.summary).toBe("left");
    expect(state.nodes.get("N0")?.summary).toBe("zero");
    expect(state.nextEvent).toBe(20);
    const output = status(state);
    expect(output).toContain(prompts.hint);
    expect(output).not.toContain(prompts.mergeHint);
    expect(output).not.toMatch(/\bN\d/);
  });

  test("uses the last completed request usage", () => {
    const events = timeline(5, i => (i === 1 ? 100 : i === 4 ? 250 : undefined));
    const state = restore(events, []);
    expect(state.tokens).toBe(250);
  });
});

describe("compressBatch leaves", () => {
  test("creates a leaf node from a completed range", () => {
    const events = timeline(120);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results, added, next } = run(ops, state, events, rid(100), [
      { callId: "c0", source: "E0-5", summary: "first six" },
    ]);
    const created = node(results.get("c0"));
    expect(created).toEqual({ id: "N0", start: 0, end: 5, level: 1, summary: "first six" });
    expect(added).toHaveLength(1);
    expect(added[0]!.anchor).toBe(rid(100));
    expect(added[0]!.callId).toBe("c0");
    expect(next.visible.map(item => item.id)).toEqual(["N0"]);
    expect(next.nextEvent).toBe(6);
  });

  test("rejects a range that includes the invoking event", () => {
    const events = timeline(120);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results, added, next } = run(ops, state, events, rid(100), [
      { callId: "c0", source: "E0-100", summary: "too much" },
    ]);
    expect(failure(results.get("c0")).length).toBeGreaterThan(0);
    expect(added).toHaveLength(0);
    expect(next.visible).toHaveLength(0);
    expect(next.nextEvent).toBe(0);
  });

  test("rejects a first segment that skips E0", () => {
    const events = timeline(30);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results, added } = run(ops, state, events, rid(20), [
      { callId: "c0", source: "E1-5", summary: "late start" },
    ]);
    expect(failure(results.get("c0")).length).toBeGreaterThan(0);
    expect(added).toHaveLength(0);
  });

  test("rejects a gap that no later call fills", () => {
    const events = timeline(40);
    const ops: Operation[] = [leafOp("N0", 0, 5, "zero", rid(6))];
    const state = restore(events, ops);
    const { results, added, next } = run(ops, state, events, rid(20), [
      { callId: "c0", source: "E10-15", summary: "gap" },
    ]);
    expect(failure(results.get("c0")).length).toBeGreaterThan(0);
    expect(added).toHaveLength(0);
    expect(next.nextEvent).toBe(6);
    expect(next.visible.map(item => item.id)).toEqual(["N0"]);
  });

  test("fills gaps from later calls in the same response, keeping call order results", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results, added, next } = run(ops, state, events, rid(20), [
      { callId: "c0", source: "E0-5", summary: "zero" },
      { callId: "c1", source: "E8-12", summary: "two" },
      { callId: "c2", source: "E6-7", summary: "one" },
    ]);
    expect(node(results.get("c0")).id).toBe("N0");
    expect(node(results.get("c1")).id).toBe("N2");
    expect(node(results.get("c2")).id).toBe("N1");
    expect(added.map(op => op.node.id)).toEqual(["N0", "N1", "N2"]);
    expect(next.visible.map(item => item.id)).toEqual(["N0", "N1", "N2"]);
    expect(next.nextEvent).toBe(13);
  });

  test("keeps a gap failure when no later call closes it", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results, added, next } = run(ops, state, events, rid(20), [
      { callId: "c0", source: "E0-5", summary: "zero" },
      { callId: "c1", source: "E8-12", summary: "gap" },
    ]);
    expect(node(results.get("c0")).id).toBe("N0");
    expect(failure(results.get("c1")).length).toBeGreaterThan(0);
    expect(added.map(op => op.node.id)).toEqual(["N0"]);
    expect(next.nextEvent).toBe(6);
  });

  test("creates successive leaves for one response", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results, next } = run(ops, state, events, rid(20), [
      { callId: "c0", source: "E0-5", summary: "zero" },
      { callId: "c1", source: "E6-9", summary: "one" },
    ]);
    expect(node(results.get("c0")).id).toBe("N0");
    expect(node(results.get("c1")).id).toBe("N1");
    expect(next.nextEvent).toBe(10);
  });

  test("does not roll back earlier successes and skips only the overlapping call", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results, added, next } = run(ops, state, events, rid(20), [
      { callId: "c0", source: "E0-5", summary: "zero" },
      { callId: "c1", source: "E4-7", summary: "overlap" },
      { callId: "c2", source: "E6-9", summary: "one" },
    ]);
    expect(node(results.get("c0")).id).toBe("N0");
    expect(failure(results.get("c1")).length).toBeGreaterThan(0);
    expect(node(results.get("c2")).id).toBe("N1");
    expect(added.map(op => op.node.id)).toEqual(["N0", "N1"]);
    expect(next.nextEvent).toBe(10);
  });

  test("keeps a sibling success when an independent save fails, then retries in the same response", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const added: Operation[] = [];
    let failOnce = true;
    const save = (op: Operation): void => {
      if (failOnce && op.node.id === "N1") {
        failOnce = false;
        throw new Error("disk full");
      }
      added.push(op);
    };
    const first = compressBatch(
      state,
      events,
      rid(20),
      [
        { callId: "late", source: "E5-9", summary: "one" },
        { callId: "early", source: "E0-4", summary: "zero" },
        { callId: "retry", source: "E5-9", summary: "one" },
      ],
      save,
    );
    expect(node(first.get("early")).id).toBe("N0");
    expect(failure(first.get("late"))).toContain("disk full");
    expect(node(first.get("retry")).id).toBe("N1");
    expect(added.map(op => op.node.id)).toEqual(["N0", "N1"]);
    const next = restore(events, added);
    expect(next.visible.map(item => item.id)).toEqual(["N0", "N1"]);
    expect(next.nextEvent).toBe(10);
  });

  test("rejects malformed sources without consuming a leaf number", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results, next } = run(ops, state, events, rid(20), [
      { callId: "bad", source: "E5-3", summary: "reverse" },
      { callId: "good", source: "E0-5", summary: "zero" },
    ]);
    expect(failure(results.get("bad")).length).toBeGreaterThan(0);
    expect(node(results.get("good")).id).toBe("N0");
    expect(next.visible.map(item => item.id)).toEqual(["N0"]);
  });

  test("rejects an unknown anchor", () => {
    const events = timeline(10);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results, added } = run(ops, state, events, "missing", [
      { callId: "c0", source: "E0-5", summary: "zero" },
    ]);
    expect(failure(results.get("c0")).length).toBeGreaterThan(0);
    expect(added).toHaveLength(0);
  });

  test("does not mutate the state snapshot passed to it", () => {
    const events = timeline(120);
    const ops: Operation[] = [];
    const snapshot = restore(events, ops);
    expect(snapshot.visible).toHaveLength(0);
    expect(() => decompress(snapshot, events, "N0")).toThrow();
    const { results } = run(ops, snapshot, events, rid(100), [
      { callId: "c0", source: "E0-5", summary: "zero" },
    ]);
    expect(node(results.get("c0")).id).toBe("N0");
    expect(snapshot.visible).toHaveLength(0);
    expect(snapshot.nodes.size).toBe(0);
    expect(() => decompress(snapshot, events, "N0")).toThrow();
  });
});

describe("compressBatch merges", () => {
  test("merges the earliest same-level pair once sixteen summaries are visible", () => {
    const { events, ops, state } = seededLeaves(MERGE_THRESHOLD);
    const { results, added, next } = run(ops, state, events, rid(100), [
      { callId: "m", source: ["N0", "N1"], summary: "both" },
    ]);
    const parent = node(results.get("m"));
    expect(parent).toEqual({
      id: "N0-1",
      start: 0,
      end: 9,
      level: 2,
      summary: "both",
      children: ["N0", "N1"],
    });
    expect(added).toHaveLength(1);
    expect(next.visible).toHaveLength(15);
    expect(next.visible.slice(0, 3).map(item => item.id)).toEqual(["N0-1", "N2", "N3"]);
    expect(next.nodes.get("N0")?.summary).toBe("n0");
    expect(next.nodes.get("N1")?.summary).toBe("n1");
    expect(next.nextEvent).toBe(80);
    expect(status(next)).toContain(prompts.hint);
    expect(status(next)).not.toContain(prompts.mergeHint);
  });

  test("rejects a merge below sixteen summaries and accepts it at sixteen", () => {
    const { events, ops, state } = seededLeaves(MERGE_THRESHOLD - 1);
    const early = run(ops, state, events, rid(100), [
      { callId: "early", source: ["N0", "N1"], summary: "too early" },
    ]);
    expect(failure(early.results.get("early"))).toContain("16");
    expect(early.added).toHaveLength(0);
    expect(state.visible).toHaveLength(15);
    expect(status(state)).toContain(prompts.hint);
    expect(status(state)).not.toContain(prompts.mergeHint);

    expect(node(leafRequest(ops, events, rid(100), 75, 79)).id).toBe("N15");
    const atThreshold = restore(events, ops);
    expect(atThreshold.visible).toHaveLength(MERGE_THRESHOLD);
    expect(atThreshold.visible).toHaveLength(16);
    expect(status(atThreshold)).toContain(prompts.mergeHint);
    expect(status(atThreshold)).not.toContain(prompts.hint);

    expect(node(mergeRequest(ops, events, rid(100), "N0", "N1")).id).toBe("N0-1");
    const after = restore(events, ops);
    expect(after.visible).toHaveLength(15);
    expect(after.visible[0]!.id).toBe("N0-1");
    expect(status(after)).toContain(prompts.hint);
    expect(status(after)).not.toContain(prompts.mergeHint);
  });

  test("rejects a later pair even alongside the eligible pair in one batch", () => {
    const { events, ops, state } = seededLeaves(MERGE_THRESHOLD);
    const batch = run(ops, state, events, rid(100), [
      { callId: "later", source: ["N2", "N3"], summary: "later" },
      { callId: "earliest", source: ["N0", "N1"], summary: "earliest" },
    ]);
    const skipped = failure(batch.results.get("later"));
    expect(skipped).toContain("N0");
    expect(skipped).toContain("N1");
    expect(node(batch.results.get("earliest")).id).toBe("N0-1");
    expect(batch.added.map(op => op.node.id)).toEqual(["N0-1"]);

    const tooSoon = run(ops, restore(events, ops), events, rid(100), [
      { callId: "again", source: ["N2", "N3"], summary: "too soon" },
    ]);
    expect(failure(tooSoon.results.get("again"))).toContain("16");
    expect(tooSoon.added).toHaveLength(0);
    expect(restore(events, ops).visible).toHaveLength(15);

    const fresh = seededLeaves(MERGE_THRESHOLD);
    const ordered = run(fresh.ops, fresh.state, fresh.events, rid(100), [
      { callId: "first", source: ["N0", "N1"], summary: "first" },
      { callId: "second", source: ["N2", "N3"], summary: "second" },
    ]);
    expect(node(ordered.results.get("first")).id).toBe("N0-1");
    expect(failure(ordered.results.get("second"))).toContain("16");
    expect(ordered.added.map(op => op.node.id)).toEqual(["N0-1"]);
  });

  test("merges N0-1, then N2-3, then N0-3 as new leaves restore the threshold", () => {
    const { events, ops } = seededLeaves(MERGE_THRESHOLD);
    const anchor = rid(150);
    expect(node(mergeRequest(ops, events, anchor, "N0", "N1")).id).toBe("N0-1");
    expect(failure(mergeRequest(ops, events, anchor, "N2", "N3"))).toContain("16");
    expect(node(leafRequest(ops, events, anchor, 80)).id).toBe("N16");
    expect(node(mergeRequest(ops, events, anchor, "N2", "N3")).id).toBe("N2-3");
    expect(node(leafRequest(ops, events, anchor, 85)).id).toBe("N17");
    expect(node(mergeRequest(ops, events, anchor, "N0-1", "N2-3")).id).toBe("N0-3");
    const state = restore(events, ops);
    expect(state.visible).toHaveLength(15);
    expect(state.visible.slice(0, 2).map(item => item.id)).toEqual(["N0-3", "N4"]);
    expect(state.nodes.get("N0-3")?.children).toEqual(["N0-1", "N2-3"]);
    expect(state.reminders).toHaveLength(0);
  });

  test("a failed earliest merge does not let a newer pair bypass it", () => {
    const { events, ops, state } = seededLeaves(MERGE_THRESHOLD);
    const added: Operation[] = [];
    let failOnce = true;
    const save = (op: Operation): void => {
      if (failOnce && op.node.id === "N0-1") {
        failOnce = false;
        throw new Error("database locked");
      }
      added.push(op);
    };
    const first = compressBatch(
      state,
      events,
      rid(150),
      [
        { callId: "left", source: ["N0", "N1"], summary: "n01" },
        { callId: "newer", source: ["N2", "N3"], summary: "n23" },
        { callId: "leaf", source: "E80-84", summary: "more" },
      ],
      save,
    );
    expect(failure(first.get("left"))).toContain("database locked");
    expect(failure(first.get("newer"))).toContain("N0");
    expect(failure(first.get("newer"))).toContain("N1");
    expect(node(first.get("leaf")).id).toBe("N16");
    expect(added.map(op => op.node.id)).toEqual(["N16"]);

    const afterFailure = restore(events, [...ops, ...added]);
    expect(afterFailure.visible).toHaveLength(17);
    expect(afterFailure.visible[0]!.id).toBe("N0");
    expect(afterFailure.reminders).toHaveLength(1);
    expect(afterFailure.reminders[0]!.text).toContain(prompts.mergeHint);

    const retry = compressBatch(
      afterFailure,
      events,
      rid(150),
      [{ callId: "left-retry", source: ["N0", "N1"], summary: "n01-retry" }],
      save,
    );
    expect(node(retry.get("left-retry")).id).toBe("N0-1");
    expect(added.map(op => op.node.id)).toEqual(["N16", "N0-1"]);
    const next = restore(events, [...ops, ...added]);
    expect(next.visible).toHaveLength(16);
    expect(next.visible[0]!.id).toBe("N0-1");
    expect(next.reminders).toHaveLength(0);
  });

  test("parent ids do not consume the next leaf number", () => {
    const { events, ops, state } = seededLeaves(MERGE_THRESHOLD);
    const merged = run(ops, state, events, rid(100), [
      { callId: "m", source: ["N0", "N1"], summary: "both" },
    ]);
    expect(node(merged.results.get("m")).id).toBe("N0-1");
    const { results } = run(ops, merged.next, events, rid(110), [
      { callId: "l", source: "E80-84", summary: "two" },
    ]);
    expect(node(results.get("l")).id).toBe("N16");
  });

  test("supports recursive merges without a depth limit", () => {
    const { events, ops } = seededLeaves(MERGE_THRESHOLD);
    const anchor = rid(150);
    expect(node(mergeRequest(ops, events, anchor, "N0", "N1")).id).toBe("N0-1");
    expect(node(leafRequest(ops, events, anchor, 80)).id).toBe("N16");
    expect(node(mergeRequest(ops, events, anchor, "N2", "N3")).id).toBe("N2-3");
    expect(node(leafRequest(ops, events, anchor, 85)).id).toBe("N17");
    expect(node(mergeRequest(ops, events, anchor, "N0-1", "N2-3")).id).toBe("N0-3");
    expect(node(leafRequest(ops, events, anchor, 90)).id).toBe("N18");
    expect(node(mergeRequest(ops, events, anchor, "N4", "N5")).id).toBe("N4-5");
    expect(node(leafRequest(ops, events, anchor, 95)).id).toBe("N19");
    expect(node(mergeRequest(ops, events, anchor, "N6", "N7")).id).toBe("N6-7");
    expect(node(leafRequest(ops, events, anchor, 100)).id).toBe("N20");
    expect(node(mergeRequest(ops, events, anchor, "N4-5", "N6-7")).id).toBe("N4-7");
    expect(node(leafRequest(ops, events, anchor, 105)).id).toBe("N21");
    const root = node(mergeRequest(ops, events, anchor, "N0-3", "N4-7"));
    expect(root.id).toBe("N0-7");
    expect(root.level).toBe(4);
    expect(root.children).toEqual(["N0-3", "N4-7"]);
    const next = restore(events, ops);
    expect(next.visible).toHaveLength(15);
    expect(next.visible[0]!.id).toBe("N0-7");
    expect(next.visible[1]!.id).toBe("N8");
    expect(renderSummary(root).startsWith("[N0-7 | E0-39]")).toBe(true);
    const children = decompress(next, events, "N0-7");
    expect(children).toContain("[N0-3 | E0-19]");
    expect(children).toContain("[N4-7 | E20-39]");
  });

  test("keeps a summary longer than both children without truncation", () => {
    const { events, ops, state } = seededLeaves(MERGE_THRESHOLD);
    const longParent = "p".repeat(1200);
    const { results, next } = run(ops, state, events, rid(150), [
      { callId: "m", source: ["N0", "N1"], summary: longParent },
    ]);
    expect(node(results.get("m")).summary).toHaveLength(1200);
    expect(next.visible).toHaveLength(15);
    expect(next.visible[0]!.summary).toHaveLength(1200);
  });

  test("keeps a leaf summary longer than its source", () => {
    const events = timeline(10);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results } = run(ops, state, events, rid(5), [
      { callId: "c", source: "E0-1", summary: "s".repeat(900) },
    ]);
    expect(node(results.get("c")).summary).toHaveLength(900);
  });

  test("rejects every non-mergeable source shape", () => {
    const { events, ops, state } = seededLeaves(MERGE_THRESHOLD);
    const sources: unknown[] = [
      "N0-1",
      ["N0"],
      ["N0", "N1", "N2"],
      ["N0", 1],
      ["N0", "N99"],
      ["N1", "N0"],
      ["N2", "N3"],
    ];
    const calls: Call[] = sources.map((source, index) => ({ callId: `c${index}`, source, summary: "x" }));
    const { results, added, next } = run(ops, state, events, rid(150), calls);
    for (const call of calls) expect(failure(results.get(call.callId)).length).toBeGreaterThan(0);
    expect(failure(results.get("c6"))).toContain("N0");
    expect(failure(results.get("c6"))).toContain("N1");
    expect(added).toHaveLength(0);
    expect(next.visible).toHaveLength(MERGE_THRESHOLD);
    expect(next.visible[0]!.id).toBe("N0");
  });

  test("requires both children to share a level", () => {
    const { events, ops } = seededLeaves(MERGE_THRESHOLD);
    const anchor = rid(150);
    expect(node(mergeRequest(ops, events, anchor, "N0", "N1")).id).toBe("N0-1");
    expect(node(leafRequest(ops, events, anchor, 80)).id).toBe("N16");
    const state = restore(events, ops);
    expect(state.visible).toHaveLength(MERGE_THRESHOLD);
    const { results, added } = run(ops, state, events, anchor, [
      { callId: "m", source: ["N0-1", "N2"], summary: "mixed" },
    ]);
    expect(failure(results.get("m")).length).toBeGreaterThan(0);
    expect(added).toHaveLength(0);
  });

  test("does not merge nodes that are no longer visible", () => {
    const { events, ops } = seededLeaves(MERGE_THRESHOLD);
    const anchor = rid(150);
    expect(node(mergeRequest(ops, events, anchor, "N0", "N1")).id).toBe("N0-1");
    expect(node(leafRequest(ops, events, anchor, 80)).id).toBe("N16");
    const state = restore(events, ops);
    expect(state.visible).toHaveLength(MERGE_THRESHOLD);
    const { results, added } = run(ops, state, events, anchor, [
      { callId: "m", source: ["N0", "N2"], summary: "hidden child" },
    ]);
    expect(failure(results.get("m")).length).toBeGreaterThan(0);
    expect(added).toHaveLength(0);
  });
});

describe("decompress", () => {
  test("returns every original event of a leaf in order", () => {
    const events = timeline(10);
    const ops = [leafOp("N0", 0, 2, "summary only", rid(5))];
    const state = restore(events, ops);
    const text = decompress(state, events, "N0");
    expect(text).toContain(body(0));
    expect(text).toContain(body(1));
    expect(text).toContain(body(2));
    expect(text.indexOf(body(0))).toBeLessThan(text.indexOf(body(1)));
    expect(text.indexOf(body(1))).toBeLessThan(text.indexOf(body(2)));
    expect(text).not.toContain("summary only");
  });

  test("returns the two child summaries of a parent", () => {
    const events = timeline(40);
    const ops = [
      leafOp("N0", 0, 4, "zero summary", rid(5)),
      leafOp("N1", 5, 9, "one summary", rid(10)),
      mergeOp("N0-1", "N0", "N1", 0, 9, 2, "parent summary", rid(20)),
    ];
    const state = restore(events, ops);
    const text = decompress(state, events, "N0-1");
    expect(text).toContain("[N0 | E0-4]");
    expect(text).toContain("[N1 | E5-9]");
    expect(text).toContain("zero summary");
    expect(text).toContain("one summary");
    expect(text.indexOf("[N0 | E0-4]")).toBeLessThan(text.indexOf("[N1 | E5-9]"));
    expect(text).not.toContain(body(0));
    expect(state.visible.map(item => item.id)).toEqual(["N0-1"]);
  });

  test("returns child summaries of a grandparent and of a hidden parent", () => {
    const events = timeline(60);
    const ops: Operation[] = [];
    const anchors = [6, 10, 16, 20];
    for (let index = 0; index < 4; index++) {
      ops.push(leafOp(`N${index}`, index * 5, index * 5 + 4, `n${index}`, rid(anchors[index]!)));
    }
    ops.push(mergeOp("N0-1", "N0", "N1", 0, 9, 2, "left parent", rid(25)));
    ops.push(mergeOp("N2-3", "N2", "N3", 10, 19, 2, "right parent", rid(30)));
    ops.push(mergeOp("N0-3", "N0-1", "N2-3", 0, 19, 3, "root", rid(35)));
    const state = restore(events, ops);
    const text = decompress(state, events, "N0-3");
    expect(text).toContain("[N0-1 | E0-9]");
    expect(text).toContain("[N2-3 | E10-19]");
    expect(text.indexOf("[N0-1 | E0-9]")).toBeLessThan(text.indexOf("[N2-3 | E10-19]"));
    expect(text).toContain("left parent");
    expect(text).toContain("right parent");
    expect(text).not.toContain(body(0));
    const hidden = decompress(state, events, "N0-1");
    expect(hidden).toContain("[N0 | E0-4]");
    expect(hidden).toContain("[N1 | E5-9]");
    expect(hidden).toContain("n0");
    expect(hidden).toContain("n1");
    expect(hidden).not.toContain("left parent");
    expect(searchContext(state, events, "left parent")).toContain("N0-1");
    expect(state.visible.map(item => item.id)).toEqual(["N0-3"]);
  });

  test("returns original events for an event number or a range across leaves", () => {
    const events = timeline(20);
    const ops = [leafOp("N0", 0, 4, "n0", rid(5)), leafOp("N1", 5, 9, "n1", rid(10))];
    const state = restore(events, ops);
    const single = decompress(state, events, "E5");
    expect(single).toContain(body(5));
    expect(single).not.toContain(body(6));
    expect(single).not.toContain("n0");
    const range = decompress(state, events, "E3-7");
    for (const index of [3, 4, 5, 6, 7]) expect(range).toContain(body(index));
    expect(range).not.toContain(body(2));
    expect(range).not.toContain(body(8));
    expect(range.indexOf(body(3))).toBeLessThan(range.indexOf(body(4)));
    expect(range.indexOf(body(6))).toBeLessThan(range.indexOf(body(7)));
    expect(range).not.toContain("n0");
    expect(range).not.toContain("n1");
  });

  test("still returns a child after it was merged away", () => {
    const events = timeline(20);
    const ops = [
      leafOp("N0", 0, 4, "zero", rid(5)),
      leafOp("N1", 5, 9, "one", rid(10)),
      mergeOp("N0-1", "N0", "N1", 0, 9, 2, "both", rid(15)),
    ];
    const state = restore(events, ops);
    expect(decompress(state, events, "N0")).toContain(body(0));
    expect(decompress(state, events, "N0-1")).toContain("zero");
    expect(state.visible).toHaveLength(1);
  });

  test("throws on invalid targets without mutating the state", () => {
    const events = timeline(10);
    const ops = [leafOp("N0", 0, 2, "zero", rid(5))];
    const state = restore(events, ops);
    const before = state.visible.map(item => item.id);
    for (const target of ["N9", "E99", "E5-3", "garbage", "N0-1"]) {
      expect(() => decompress(state, events, target)).toThrow();
    }
    expect(state.visible.map(item => item.id)).toEqual(before);
    expect(state.nodes.size).toBe(1);
  });
});

describe("searchContext", () => {
  test("returns raw event hits from newest to oldest", () => {
    const events = [
      event(0, "alpha"),
      event(1, "beta"),
      event(2, "alpha"),
      event(3, "gamma"),
      event(4, "alpha"),
    ];
    const state = restore(events, []);
    expect(eventIdsIn(searchContext(state, events, "alpha"))).toEqual([4, 2, 0]);
  });

  test("searches summaries and raw events, including hidden child summaries", () => {
    const events = [
      event(0, "released on friday"),
      event(1, "nothing here"),
      event(2, "hidden detail phrase"),
      event(3, "other"),
      event(4, "more"),
      event(5, "暂停上线"),
    ];
    const ops = [
      leafOp("N0", 0, 1, "release freeze", rid(2)),
      leafOp("N1", 2, 3, "hidden detail phrase", rid(4)),
      leafOp("N2", 4, 4, "four", rid(5)),
      mergeOp("N0-1", "N0", "N1", 0, 3, 2, "merged without the phrase", rid(6)),
    ];
    const state = restore(events, ops);
    const hidden = searchContext(state, events, "hidden detail");
    expect(hidden).toContain("N1");
    const freeze = searchContext(state, events, "release freeze");
    expect(freeze).toContain("N0");
    const original = searchContext(state, events, "暂停上线");
    expect(original).toContain("E5");
  });

  test("pages 23 hits in tens without duplicates or omissions", () => {
    const events = Array.from({ length: 23 }, (_, index) => event(index, `hit number ${index}`));
    const state = restore(events, []);
    const first = eventIdsIn(searchContext(state, events, "hit"));
    const second = eventIdsIn(searchContext(state, events, "hit", 2));
    const third = eventIdsIn(searchContext(state, events, "hit", 3));
    expect(first).toEqual([22, 21, 20, 19, 18, 17, 16, 15, 14, 13]);
    expect(second).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(third).toEqual([2, 1, 0]);
    const all = [...first, ...second, ...third];
    expect(new Set(all).size).toBe(23);
  });

  test("centers an excerpt on a hit near the end and caps it at 200 characters", () => {
    const prefix = "BEGIN".concat("x".repeat(400));
    const events = timeline(6);
    events[5] = event(5, `${prefix}暂停上线`);
    const state = restore(events, []);
    const output = searchContext(state, events, "暂停上线");
    const line = output.split("\n").find(item => item.includes("暂停上线"));
    expect(line).toBeDefined();
    expect(codePoints(line!)).toBeLessThanOrEqual(200);
    expect(line).toContain("E5");
    expect(line).toContain("…");
    expect(line).not.toContain("BEGIN");
  });

  test("centers an astral keyword with ellipses on both sides without splitting characters", () => {
    const keyword = "𠮷暂停上线𠀀";
    const text = `${"𠮷".repeat(200)}${keyword}${"𠀀".repeat(200)}`;
    const events = timeline(3);
    events[2] = event(2, text);
    const state = restore(events, []);
    const output = searchContext(state, events, keyword);
    const line = output.split("\n").find(item => item.includes(keyword));
    expect(line).toBeDefined();
    expect(codePoints(line!)).toBeLessThanOrEqual(200);
    expect(line).toContain("E2");
    expect(line!.startsWith("E2: …")).toBe(true);
    expect(line!.endsWith("…")).toBe(true);
    expect([...line!].filter(char => char === "…")).toHaveLength(2);
    expect(line).not.toContain("\uFFFD");
    for (const char of [...line!]) {
      const code = char.codePointAt(0)!;
      expect(code >= 0xd800 && code <= 0xdfff).toBe(false);
    }
  });

  test("matches keywords literally rather than as a pattern", () => {
    const events = [event(0, "a.b marker"), event(1, "axb marker")];
    const state = restore(events, []);
    expect(eventIdsIn(searchContext(state, events, "."))).toEqual([0]);
  });

  test("rejects invalid keywords and pages without mutating the state", () => {
    const events = [event(0, "alpha")];
    const state = restore(events, []);
    expect(() => searchContext(state, events, "")).toThrow();
    expect(() => searchContext(state, events, "alpha", 0)).toThrow();
    expect(() => searchContext(state, events, "alpha", -2)).toThrow();
    expect(state.visible).toHaveLength(0);
  });
});

describe("renderSummary and status", () => {
  test("renders node headers with ranges", () => {
    const leaf: SummaryNode = { id: "N0", start: 0, end: 5, level: 1, summary: "leaf body" };
    const parent: SummaryNode = {
      id: "N0-1",
      start: 0,
      end: 9,
      level: 2,
      summary: "parent body",
      children: ["N0", "N1"],
    };
    expect(renderSummary(leaf).startsWith("[N0 | E0-5]")).toBe(true);
    expect(renderSummary(leaf)).toContain("leaf body");
    expect(renderSummary(parent).startsWith("[N0-1 | E0-9]")).toBe(true);
    expect(renderSummary(parent)).toContain("parent body");
  });

  test("reports usage, visible count and the next event without node ids", () => {
    const events = timeline(20, i => (i === 19 ? 142356 : undefined));
    const ops = [
      leafOp("N0", 0, 4, "zero", rid(5)),
      leafOp("N1", 5, 9, "one", rid(10)),
      mergeOp("N0-1", "N0", "N1", 0, 9, 2, "both", rid(15)),
    ];
    const state = restore(events, ops);
    const output = status(state);
    expect(output.replace(/[,\s]/g, "")).toContain("142356");
    expect(output).toContain("E10");
    expect(output).toContain(prompts.contextLabel);
    expect(output).toContain(prompts.tokenUnit);
    expect(output).toContain(prompts.visibleSummariesLabel);
    expect(output).toContain(prompts.nextEventLabel);
    expect(output).toContain(prompts.hint);
    expect(output).not.toContain(prompts.mergeHint);
    expect(output).not.toContain("N0");
    expect(output).not.toContain("N1");
    expect(state.visible).toHaveLength(1);
  });

  test("suggests summarizing only when ineligible and merging only when eligible", () => {
    const fifteen = seededLeaves(MERGE_THRESHOLD - 1);
    const low = status(fifteen.state);
    expect(fifteen.state.visible).toHaveLength(15);
    expect(low).toContain(prompts.hint);
    expect(low).not.toContain(prompts.mergeHint);
    expect(low).not.toMatch(/\bN\d/);

    const { events, ops } = seededLeaves(MERGE_THRESHOLD);
    const ready = status(restore(events, ops));
    expect(ready).toContain(prompts.mergeHint);
    expect(ready).not.toContain(prompts.hint);
    expect(ready).not.toMatch(/\bN\d/);

    expect(node(mergeRequest(ops, events, rid(150), "N0", "N1")).id).toBe("N0-1");
    const back = status(restore(events, ops));
    expect(back).toContain(prompts.hint);
    expect(back).not.toContain(prompts.mergeHint);
    expect(back).not.toMatch(/\bN\d/);
  });

  test("starts at E0 with no compressed events", () => {
    const state = restore(timeline(3), []);
    expect(status(state)).toContain("E0");
  });
});

describe("reminders", () => {
  test("emits length reminders at 96000, 112000 and 128000", () => {
    const tokens = new Map<number, number>([
      [10, 95999],
      [11, 96000],
      [12, 100000],
      [13, 112000],
      [14, 120000],
      [15, 128000],
    ]);
    const events = timeline(16, i => tokens.get(i));
    const state = restore(events, []);
    expect(state.reminders).toHaveLength(3);
    expect(state.visible).toHaveLength(0);
    expect(state.nodes.size).toBe(0);
    const before = restore(timeline(11, i => tokens.get(i)), []);
    expect(before.reminders).toHaveLength(0);
  });

  test("renders a length reminder with the same format as status", () => {
    const events = timeline(12, i => (i === 11 ? 96000 : undefined));
    const state = restore(events, []);
    expect(state.reminders).toHaveLength(1);
    expect(state.reminders[0]!.text).toBe(status(state));
  });

  test("chooses the next threshold strictly above the first post-compression usage", () => {
    const cases = [
      { usage: 48000, next: 96000 },
      { usage: 95000, next: 96000 },
      { usage: 100000, next: 112000 },
      { usage: 115000, next: 128000 },
      { usage: 130000, next: 144000 },
    ];
    for (const { usage, next } of cases) {
      const tokens = new Map<number, number>([
        [100, 128000],
        [101, usage],
        [102, next - 1],
        [103, next],
      ]);
      const events = timeline(104, i => tokens.get(i));
      const ops = [leafOp("N0", 0, 99, "compressed", rid(100))];
      const below = restore(events.slice(0, 103), ops);
      expect(below.reminders).toHaveLength(0);
      const crossed = restore(events, ops);
      expect(crossed.reminders).toHaveLength(1);
    }
  });

  test("does not send two reminders when the length and count thresholds coincide", () => {
    const tokens = new Map<number, number>([
      [80, 90000],
      [100, 96000],
    ]);
    const events = timeline(120, i => tokens.get(i));
    const ops: Operation[] = [];
    for (let index = 0; index < 15; index++) {
      ops.push(leafOp(`N${index}`, index * 5, index * 5 + 4, `n${index}`, rid(5 + index * 5)));
    }
    const withFifteen = restore(events, ops);
    expect(withFifteen.visible).toHaveLength(15);
    expect(withFifteen.reminders).toHaveLength(1);
    expect(withFifteen.reminders[0]!.text).toBe(status(withFifteen));
    expect(withFifteen.reminders[0]!.text).toContain(prompts.hint);
    expect(withFifteen.reminders[0]!.text).not.toContain(prompts.mergeHint);
    ops.push(leafOp("N15", 75, 79, "n15", rid(100)));
    const withSixteen = restore(events, ops);
    expect(withSixteen.visible).toHaveLength(16);
    expect(withSixteen.reminders).toHaveLength(1);
    expect(withSixteen.reminders[0]!.text).toBe(status(withSixteen));
    expect(withSixteen.reminders[0]!.text).toContain(prompts.mergeHint);
    expect(withSixteen.reminders[0]!.text).not.toContain(prompts.hint);
    expect(withSixteen.reminders[0]!.text).not.toMatch(/\bN\d/);
  });

  test("re-arms the length threshold after a merge clears a count reminder", () => {
    const tokens = new Map<number, number>([
      [100, 100_000],
      [112, 112_000],
    ]);
    const events = timeline(120, i => tokens.get(i));
    const ops: Operation[] = [];
    for (let index = 0; index < 16; index++) {
      ops.push(leafOp(`N${index}`, index * 5, index * 5 + 4, `n${index}`, rid(5 + index * 5)));
    }
    const compressed = restore(events.slice(0, 86), ops);
    expect(compressed.reminders).toHaveLength(1);
    ops.push(mergeOp("N0-1", "N0", "N1", 0, 9, 2, "n01", rid(85)));
    expect(restore(events.slice(0, 86), ops).reminders).toHaveLength(0);
    const below = restore(events.slice(0, 112), ops);
    expect(below.tokens).toBe(100_000);
    expect(below.reminders).toHaveLength(0);
    const crossed = restore(events, ops);
    expect(crossed.tokens).toBe(112_000);
    expect(crossed.reminders).toHaveLength(1);
    expect(crossed.reminders[0]!.text).toBe(status(crossed));
  });

  test("clears reminders on every successful merge and only rechecks count on a new leaf", () => {
    const events = timeline(120);
    const ops: Operation[] = [];
    for (let index = 0; index < 16; index++) {
      ops.push(leafOp(`N${index}`, index * 5, index * 5 + 4, `n${index}`, rid(5 + index * 5)));
    }
    const sixteen = restore(events, ops);
    expect(sixteen.reminders).toHaveLength(1);
    expect(sixteen.reminders[0]!.text).toBe(status(sixteen));
    ops.push(mergeOp("N0-1", "N0", "N1", 0, 9, 2, "n01", rid(85)));
    expect(restore(events, ops).reminders).toHaveLength(0);
    ops.push(leafOp("N16", 80, 84, "n16", rid(90)));
    expect(restore(events, ops).reminders).toHaveLength(1);
    ops.push(mergeOp("N2-3", "N2", "N3", 10, 19, 2, "n23", rid(95)));
    expect(restore(events, ops).reminders).toHaveLength(0);
    ops.push(leafOp("N17", 85, 89, "n17", rid(100)));
    expect(restore(events, ops).reminders).toHaveLength(1);
    ops.push(mergeOp("N0-3", "N0-1", "N2-3", 0, 19, 3, "n03", rid(105)));
    const merged = restore(events, ops);
    expect(merged.reminders).toHaveLength(0);
    expect(merged.visible.map(item => item.id)).toEqual(
      ["N0-3", "N4", "N5", "N6", "N7", "N8", "N9", "N10", "N11", "N12", "N13", "N14", "N15", "N16", "N17"],
    );
  });

  test("allows exceeding the visible count when no adjacent same-level pair exists", () => {
    const events = timeline(60);
    const ops: Operation[] = [];
    let cursor = 0;
    let leafNumber = 0;
    let mergeNumber = 0;
    const nextLeaf = () => {
      const id = `N${leafNumber++}`;
      const start = cursor;
      cursor += 2;
      return { id, start, end: cursor - 1 };
    };
    const first = nextLeaf();
    ops.push(leafOp(first.id, first.start, first.end, first.id, rid(48)));
    for (let group = 0; group < 8; group++) {
      const a = nextLeaf();
      const b = nextLeaf();
      ops.push(leafOp(a.id, a.start, a.end, a.id, rid(48)));
      ops.push(leafOp(b.id, b.start, b.end, b.id, rid(48)));
      const id = `${a.id}-${b.id.slice(1)}`;
      ops.push(mergeOp(id, a.id, b.id, a.start, b.end, 2, id, rid(48)));
      mergeNumber++;
      if (group < 7) {
        const single = nextLeaf();
        ops.push(leafOp(single.id, single.start, single.end, single.id, rid(48)));
      }
    }
    expect(mergeNumber).toBe(8);
    const base = restore(events, ops);
    expect(base.visible).toHaveLength(16);
    expect(base.reminders).toHaveLength(0);
    expect(status(base)).toContain(prompts.hint);
    expect(status(base)).not.toContain(prompts.mergeHint);
    expect(status(base)).not.toMatch(/\bN\d/);
    let state = base;
    const addLeaf = (start: number, anchor: string) => {
      const { results } = run(ops, state, events, anchor, [
        { callId: `leaf-${start}`, source: `E${start}-${start + 1}`, summary: `leaf ${start}` },
      ]);
      expect(node(results.get(`leaf-${start}`)).start).toBe(start);
      state = restore(events, ops);
    };
    addLeaf(48, rid(50));
    expect(state.visible).toHaveLength(17);
    expect(state.reminders).toHaveLength(0);
    addLeaf(50, rid(52));
    expect(state.visible).toHaveLength(18);
    expect(state.reminders).toHaveLength(1);
    expect(state.reminders[0]!.text).toContain(prompts.mergeHint);
    expect(state.reminders[0]!.text).not.toContain(prompts.hint);
    expect(state.reminders[0]!.text).not.toMatch(/\bN\d/);
    const beforeMerge = state.visible.map(item => item.id);
    const mergeResult = run(ops, state, events, rid(54), [
      { callId: "new-merge", source: [beforeMerge[16]!, beforeMerge[17]!], summary: "new merged" },
    ]);
    expect(node(mergeResult.results.get("new-merge")).level).toBe(2);
    state = restore(events, ops);
    expect(state.visible).toHaveLength(17);
    expect(state.reminders).toHaveLength(0);
    addLeaf(52, rid(56));
    expect(state.reminders).toHaveLength(1);
    expect(state.reminders[0]!.text).toContain(prompts.mergeHint);
    expect(state.reminders[0]!.text).not.toMatch(/\bN\d/);
  });

  test("does not re-prompt right after a merge even above the threshold", () => {
    const { events, ops } = seededLeaves(20);
    const atTwenty = restore(events, ops);
    expect(atTwenty.visible).toHaveLength(20);
    expect(atTwenty.reminders).toHaveLength(1);
    expect(atTwenty.reminders[0]!.text).toContain(prompts.mergeHint);
    expect(atTwenty.reminders[0]!.text).not.toMatch(/\bN\d/);
    expect(node(mergeRequest(ops, events, rid(140), "N0", "N1")).id).toBe("N0-1");
    const afterMerge = restore(events, ops);
    expect(afterMerge.visible).toHaveLength(19);
    expect(afterMerge.reminders).toHaveLength(0);
    expect(status(afterMerge)).toContain(prompts.mergeHint);
    expect(node(leafRequest(ops, events, rid(150), 100)).id).toBe("N20");
    const afterLeaf = restore(events, ops);
    expect(afterLeaf.visible).toHaveLength(20);
    expect(afterLeaf.reminders).toHaveLength(1);
    expect(afterLeaf.reminders[0]!.text).toContain(prompts.mergeHint);
    expect(afterLeaf.reminders[0]!.text).not.toMatch(/\bN\d/);
  });

  test("keeps reminders after a failed merge and clears only persisted successes", () => {
    const events = timeline(160, i =>
      i === 85 ? 90000 : i === 100 ? 96000 : i === 101 ? 112000 : undefined,
    );
    const { ops, state } = seededLeaves(MERGE_THRESHOLD, events);
    expect(state.visible).toHaveLength(16);
    expect(state.reminders).toHaveLength(3);
    expect(state.reminders[0]!.text).toContain(prompts.mergeHint);
    expect(state.reminders[2]!.text).toContain(prompts.mergeHint);
    expect(state.reminders[2]!.text).not.toMatch(/\bN\d/);
    const { results, added } = run(ops, state, events, rid(110), [
      { callId: "bad", source: ["N0", "N9"], summary: "bad merge" },
    ]);
    expect(failure(results.get("bad")).length).toBeGreaterThan(0);
    expect(added).toHaveLength(0);
    expect(state.reminders).toHaveLength(3);
    const afterFailure = restore(events, ops);
    expect(afterFailure.reminders).toHaveLength(3);
    expect(node(mergeRequest(ops, events, rid(110), "N0", "N1")).id).toBe("N0-1");
    const afterSuccess = restore(events, ops);
    expect(afterSuccess.visible).toHaveLength(15);
    expect(afterSuccess.reminders).toHaveLength(0);
  });
});

describe("same-response visibility", () => {
  test("queries see the snapshot from before the response", () => {
    const events = timeline(140);
    const withHit = [...events];
    withHit[5] = event(5, "数据库迁移记录");
    const snapshot = restore(withHit, []);
    const ops: Operation[] = [];
    const { results } = run(ops, snapshot, withHit, rid(100), [
      { callId: "compress", source: "E0-50", summary: "数据库迁移完成" },
    ]);
    expect(node(results.get("compress")).id).toBe("N0");
    expect(() => decompress(snapshot, withHit, "N0")).toThrow();
    const during = searchContext(snapshot, withHit, "数据库");
    expect(during).toContain("E5");
    expect(during).not.toContain("N0");
    const next = restore(withHit, ops);
    const after = searchContext(next, withHit, "数据库");
    expect(after).toContain("E5");
    expect(after).toContain("N0");
    expect(decompress(next, withHit, "N0")).toContain("数据库迁移记录");
    expect(status(snapshot)).not.toContain("N0");
  });

  test("raw events stay queryable while summaries wait for the next request", () => {
    const events = timeline(30);
    const snapshot = restore(events, []);
    const ops: Operation[] = [];
    run(ops, snapshot, events, rid(20), [{ callId: "c", source: "E0-9", summary: "summary hit" }]);
    expect(decompress(snapshot, events, "E0-9")).toContain(body(0));
    expect(searchContext(snapshot, events, "summary hit")).not.toContain("N0");
  });
});

describe("interruptions", () => {
  test("a persisted merge survives while other response work is missing", () => {
    const { events, ops } = seededLeaves(MERGE_THRESHOLD);
    const { results, added } = run(ops, restore(events, ops), events, rid(150), [
      { callId: "merge", source: ["N0", "N1"], summary: "merged" },
    ]);
    expect(node(results.get("merge")).id).toBe("N0-1");
    expect(added).toHaveLength(1);
    const recovered = restore(events, ops);
    expect(recovered.visible).toHaveLength(15);
    expect(recovered.visible[0]!.id).toBe("N0-1");
    expect(decompress(recovered, events, "N0")).toContain(body(0));
    expect(decompress(recovered, events, "N1")).toContain(body(5));
  });

  test("failed calls leave the next event and numbering untouched", () => {
    const events = timeline(120);
    const ops: Operation[] = [];
    const state = restore(events, ops);
    const { results, added } = run(ops, state, events, rid(100), [
      { callId: "fail", source: "E0-100", summary: "bad" },
      { callId: "ok", source: "E0-9", summary: "good" },
    ]);
    expect(failure(results.get("fail")).length).toBeGreaterThan(0);
    expect(node(results.get("ok")).id).toBe("N0");
    expect(added.map(op => op.node.id)).toEqual(["N0"]);
    const recovered = restore(events, ops);
    expect(recovered.nextEvent).toBe(10);
    expect(recovered.nodes.size).toBe(1);
  });
});


