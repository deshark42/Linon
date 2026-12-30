import { describe, expect, test } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
  compressBatch,
  decompress,
  eventCoverage,
  groupEvents,
  pendingMerges,
  protectedUsers,
  renderSummary,
  restore,
  searchContext,
  status,
  type Change,
  type CompressResult as Outcome,
  type HistoryEvent,
  type Operation,
  type RecordInput,
  type State,
  type SummaryNode,
} from "@linon/core";
import { defaultVisibleSummaries, planCover } from "@linon/core/plan";
import { prompts } from "@linon/core/prompts";

type Call = { callId: string; source: unknown; summary: unknown; revision?: true };
type Results = Map<string, Outcome>;

const body = (i: number): string => `content ${String(i).padStart(3, "0")}`;
const rid = (i: number): string => `a${i}`;
const tokenizer = new Tokenizer();

/**
 * A summary with exactly `tokens` o200k tokens. The pre-tokenizer splits each
 * " a" into its own word piece, so the repetition count is the token count.
 */
function summaryWithTokens(tokens: number): string {
  const text = " a".repeat(tokens);
  expect(tokenizer.checkTokenBudget(text, tokens)).toEqual({ fits: true, tokens, exact: true });
  return text;
}

function assistantRecord(
  id: string,
  text: string,
  options: { calls?: string[]; tokens?: number } = {},
): RecordInput {
  return {
    id,
    kind: "assistant",
    ...(options.calls === undefined ? {} : { calls: options.calls }),
    ...(options.tokens === undefined ? {} : { tokens: options.tokens }),
    read: () => text,
  };
}

function toolRecord(id: string, callId: string, text: string): RecordInput {
  return { id, kind: "toolResult", callId, read: () => text };
}

function userRecord(id: string, text: string, role?: string): RecordInput {
  return { id, kind: "user", ...(role === undefined ? {} : { role }), read: () => text };
}

function harnessRecord(id: string, text: string, role?: string): RecordInput {
  return { id, kind: "other", ...(role === undefined ? {} : { role }), read: () => text };
}

function stepRecords(
  index: number,
  options: { text?: string; tokens?: number; calls?: string[]; complete?: boolean } = {},
): RecordInput[] {
  const calls = options.calls ?? [];
  const records: RecordInput[] = [
    assistantRecord(rid(index), options.text ?? body(index), {
      calls,
      tokens: options.tokens,
    }),
  ];
  if (options.complete === false) return records;
  calls.forEach((callId, position) => {
    records.push(toolRecord(`result-${index}-${position}`, callId, `result ${callId}`));
  });
  return records;
}

function timeline(count: number, tokensAt?: (index: number) => number | undefined): HistoryEvent[] {
  const records: RecordInput[] = [];
  for (let index = 0; index < count; index += 1) {
    records.push(...stepRecords(index, { tokens: tokensAt?.(index) }));
  }
  return groupEvents(records);
}

function leafOp(id: string, start: number, end: number, summary: string, anchor: string): Operation {
  return { anchor, callId: `call-${id}-${anchor}`, node: { id, start, end, level: 1, summary } };
}

function parentOp(
  id: string,
  left: string,
  right: string,
  start: number,
  end: number,
  level: number,
  summary: string,
  anchor: string,
): Operation {
  return {
    anchor,
    callId: `call-${id}-${anchor}`,
    node: {
      id,
      start,
      end,
      level,
      summary,
      children: [left, right],
    },
  };
}

function leaf(
  ops: Operation[],
  cur: string,
  start: number,
  end: number,
  anchor: string,
  summary = cur,
): Operation {
  const op = leafOp(cur, start, end, summary, anchor);
  ops.push(op);
  return op;
}

function merge(
  ops: Operation[],
  cur: string,
  left: string,
  right: string,
  start: number,
  end: number,
  level: number,
  anchor: string,
  summary = cur,
): Operation {
  const op = parentOp(
    cur,
    left,
    right,
    start,
    end,
    level,
    summary,
    anchor,
  );
  ops.push(op);
  return op;
}

function nodeOf(result: Outcome | undefined): SummaryNode {
  if (result === undefined || "error" in result || !("node" in result)) {
    throw new Error(result !== undefined && "error" in result ? result.error : "missing node");
  }
  return result.node;
}

function errorOf(result: Outcome | undefined): string {
  if (result === undefined || !("error" in result)) throw new Error("expected an error result");
  return result.error;
}

function measuredOf(result: Outcome | undefined): { tokens: number; exact: boolean } {
  if (result === undefined || "error" in result || !("tokens" in result)) {
    throw new Error(result !== undefined && "error" in result ? result.error : "missing result");
  }
  return { tokens: result.tokens, exact: result.exact };
}

/** The saved formal node IDs in the order they were written. */
function createdIds(ops: readonly Change[]): string[] {
  return ops.flatMap(op => ("node" in op ? [op.node.id] : []));
}

/** The canonical step range of a pending success. */
function pendingOf(result: Outcome | undefined): string {
  if (result === undefined || !("pending" in result)) throw new Error("expected a pending result");
  return result.pending;
}

function run(
  ops: Operation[],
  events: HistoryEvent[],
  anchor: string,
  calls: Call[],
  save?: (op: Change) => void,
  prepare?: (state: State) => void,
): { results: Results; added: Change[]; next: State } {
  const added: Change[] = [];
  const persist =
    save ??
    ((op: Change): void => {
      added.push(op);
    });
  const state = restore(events, ops);
  prepare?.(state);
  const results = compressBatch(state, events, anchor, calls, persist, tokenizer);
  return { results, added, next: restore(events, [...ops, ...added]) };
}

function seededLeaves(
  count: number,
  size = 5,
  events: HistoryEvent[] = timeline(200),
): { events: HistoryEvent[]; ops: Operation[]; state: State } {
  const ops: Operation[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = index * size;
    leaf(ops, `n${index}`, start, start + size - 1, rid(start + size), `leaf ${index}`);
  }
  return { events, ops, state: restore(events, ops) };
}

function labelsIn(text: string): string[] {
  return [...text.matchAll(/^(s\d+|g\d+|n[\d-]+)(?= \[)/gm)].map(match => match[1]!);
}

/** The part of a rendered hit after `id [source]: `. */
function excerptIn(line: string): string {
  const match = /^[^ ]+ \[[^\]]*\]: (.*)$/.exec(line);
  if (match === null) throw new Error(`missing hit prefix in ${line}`);
  return match[1]!;
}

/** The frozen summaries a checkpoint would display for these node ids. */
function viewOf(state: State, ...ids: string[]): SummaryNode[] {
  return ids.map((id) => {
    const node = state.nodes.get(id);
    if (node === undefined) throw new Error(`missing node ${id}`);
    const copy: SummaryNode = {
      id: node.id,
      start: node.start,
      end: node.end,
      level: node.level,
      summary: node.summary,
    };
    if (node.children !== undefined) copy.children = [node.children[0], node.children[1]];
    return copy;
  });
}

describe("groupEvents", () => {
  test("groups a response with its parallel tool results into one complete step", () => {
    const records: RecordInput[] = [
      assistantRecord(rid(0), "inspect both files", { calls: ["t0", "t1"], tokens: 42 }),
      toolRecord("t0-result", "t0", "first result"),
      toolRecord("t1-result", "t1", "second result"),
    ];
    const events = groupEvents(records);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event!.kind).toBe("step");
    expect(event!.step).toBe(0);
    expect(event!.complete).toBeUndefined();
    expect(event!.ids).toEqual([rid(0), "t0-result", "t1-result"]);
    expect(event!.tokens).toBe(42);
    const text = event!.read();
    expect(text.indexOf("inspect both files")).toBeLessThan(text.indexOf("first result"));
    expect(text.indexOf("first result")).toBeLessThan(text.indexOf("second result"));
  });

  test("marks a step incomplete until every parallel tool result arrives", () => {
    const pending = groupEvents([
      assistantRecord(rid(0), "start", { calls: ["t0", "t1"] }),
      toolRecord("t0-result", "t0", "first result"),
    ]);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.kind).toBe("step");
    expect(pending[0]!.complete).toBe(false);
    expect(pending[0]!.ids).toEqual([rid(0), "t0-result"]);

    const complete = groupEvents([
      assistantRecord(rid(0), "start", { calls: ["t0", "t1"] }),
      toolRecord("t1-result", "t1", "second result"),
      toolRecord("t0-result", "t0", "first result"),
    ]);
    expect(complete).toHaveLength(1);
    expect(complete[0]!.complete).toBeUndefined();
  });

  test("numbers steps continuously while user and harness messages take gap positions", () => {
    const records: RecordInput[] = [
      ...stepRecords(0),
      ...stepRecords(1),
      userRecord("u0", "please keep the migration reversible"),
      ...stepRecords(2),
      harnessRecord("h0", "note from the harness"),
      ...stepRecords(3),
    ];
    const events = groupEvents(records);
    expect(events.map(event => [event.kind, event.step, event.complete])).toEqual([
      ["step", 0, undefined],
      ["step", 1, undefined],
      ["user", 2, undefined],
      ["step", 2, undefined],
      ["other", 3, undefined],
      ["step", 3, undefined],
    ]);
    expect(events[2]!.ids).toEqual(["u0"]);
    expect(events[2]!.read()).toContain("reversible");
    expect(events[4]!.ids).toEqual(["h0"]);
  });

  test("keeps a dangling tool result in a gap instead of giving it a step", () => {
    const events = groupEvents([
      ...stepRecords(0),
      toolRecord("stray", "unknown-call", "orphan result"),
      ...stepRecords(1),
    ]);
    expect(events).toHaveLength(3);
    expect(events[1]!.kind).toBe("other");
    expect(events[1]!.step).toBe(1);
    expect(events[1]!.complete).toBeUndefined();
    expect(events[1]!.read()).toContain("orphan result");
    expect(events[2]!.kind).toBe("step");
    expect(events[2]!.step).toBe(1);
  });

  test("gives a final text-only reply its own step and no tokens marker", () => {
    const events = groupEvents([
      ...stepRecords(0),
      assistantRecord(rid(1), "all done"),
    ]);
    expect(events).toHaveLength(2);
    expect(events[1]!.kind).toBe("step");
    expect(events[1]!.step).toBe(1);
    expect(events[1]!.complete).toBeUndefined();
    expect(events[1]!.tokens).toBeUndefined();
    expect(events[1]!.ids).toEqual([rid(1)]);
  });
});

describe("restore", () => {
  test("rebuilds the tree and latest usage without choosing a display", () => {
    const events = timeline(20, index => (index === 17 ? 900 : index === 19 ? 1234 : undefined));
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    leaf(ops, "n1", 5, 9, rid(10));
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11));
    const state = restore(events, ops);
    expect([...state.nodes.keys()].sort()).toEqual(["n0", "n0-1", "n1"]);
    expect(state.nodes.get("n0-1")?.children).toEqual(["n0", "n1"]);
    expect(state.visible).toHaveLength(0);
    expect(state.reminders).toHaveLength(0);
    expect(state.tokens).toBe(1234);
    expect(state.nextStep).toBe(10);
    expect(state.nextLeaf).toBe(2);
  });

  test("ignores operations whose anchor is not on this branch", () => {
    const events = timeline(20);
    const ops: Operation[] = [
      leafOp("n0", 0, 4, "present", rid(5)),
      leafOp("n9", 5, 9, "elsewhere", "missing-anchor"),
      parentOp("n8-9", "n8", "n9", 5, 9, 2, "elsewhere", "also-missing"),
    ];
    const state = restore(events, ops);
    expect([...state.nodes.keys()]).toEqual(["n0"]);
    expect(state.nextStep).toBe(5);
    expect(state.nextLeaf).toBe(1);
    state.visible = viewOf(state, "n0");
    expect(() => decompress(state, events, "n9")).toThrow();
    expect(searchContext(state, events, "elsewhere")).toBe(prompts.noResults);
  });

  test("keeps persisted merges that a fresh request would no longer create", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n3", 15, 19, rid(20));
    leaf(ops, "n0", 0, 4, rid(5));
    leaf(ops, "n1", 5, 9, rid(10));
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11));
    leaf(ops, "n2", 10, 14, rid(15));
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(21));
    merge(ops, "n0-3", "n0-1", "n2-3", 0, 19, 3, rid(22));
    const state = restore(events, ops);
    expect([...state.nodes.keys()].sort()).toEqual(["n0", "n0-1", "n0-3", "n1", "n2", "n2-3", "n3"]);
    expect(state.nodes.get("n0-3")?.summary).toBe("n0-3");
    expect(state.nextStep).toBe(20);
    expect(state.nextLeaf).toBe(4);
  });

  test("applies the latest revision text without creating another node", () => {
    const events = timeline(20);
    const ops: Operation[] = [];
    const original = leaf(ops, "n0", 0, 4, rid(5), "first draft");
    ops.push({ ...original, callId: "fix", revision: true, node: { ...original.node, summary: "corrected" } });
    leaf(ops, "n1", 5, 9, rid(10));
    const state = restore(events, ops);
    expect(state.nodes.size).toBe(2);
    expect(state.nodes.get("n0")?.summary).toBe("corrected");
    expect(state.nodes.get("n0")?.start).toBe(0);
    expect(state.nodes.get("n0")?.end).toBe(4);
    expect(decompress(state, events, "n0")).toContain(body(0));
  });

  test("ignores duplicate ids and revisions of unknown nodes", () => {
    const events = timeline(20);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "kept");
    ops.push(leafOp("n0", 0, 4, "duplicate", rid(6)));
    ops.push({
      anchor: rid(10),
      callId: "ghost",
      revision: true,
      node: { id: "n7", start: 0, end: 4, level: 1, summary: "ghost" },
    });
    const state = restore(events, ops);
    expect(state.nodes.size).toBe(1);
    expect(state.nodes.get("n0")?.summary).toBe("kept");
  });
});

describe("compressBatch leaves", () => {
  test("creates a leaf from completed steps before the anchor", () => {
    const events = timeline(120);
    const ops: Operation[] = [];
    const { results, added, next } = run(ops, events, rid(100), [
      { callId: "c0", source: "s0-5", summary: "first six steps" },
    ]);
    expect(nodeOf(results.get("c0"))).toEqual({
      id: "n0",
      start: 0,
      end: 5,
      level: 1,
      summary: "first six steps",
    });
    expect(added).toHaveLength(1);
    expect(added[0]!.anchor).toBe(rid(100));
    expect(added[0]!.callId).toBe("c0");
    expect(added[0]!.revision).toBeUndefined();
    expect(next.nodes.get("n0")?.summary).toBe("first six steps");
    expect(next.nextStep).toBe(6);
    expect(next.nextLeaf).toBe(1);
  });

  test("rejects a range that includes the invoking response", () => {
    const events = timeline(120);
    const ops: Operation[] = [];
    const { results, added, next } = run(ops, events, rid(100), [
      { callId: "too-far", source: "s0-100", summary: "too much" },
      { callId: "also-far", source: "s99-100", summary: "self" },
    ]);
    expect(errorOf(results.get("too-far"))).toContain("s99");
    expect(errorOf(results.get("also-far"))).toContain("s99");
    expect(errorOf(results.get("too-far"))).not.toContain("Context error:");
    expect(added).toHaveLength(0);
    expect(next.nodes.size).toBe(0);
    expect(next.nextStep).toBe(0);
  });

  test("stores a first leaf that skips the next unsummarized step as pending", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    const { results, added, next } = run(ops, events, rid(30), [
      { callId: "late", source: "s10-14", summary: "late" },
    ]);
    expect(pendingOf(results.get("late"))).toBe("s10-14");
    expect(measuredOf(results.get("late"))).toEqual({
      tokens: tokenizer.countTokens("late", "strict"),
      exact: true,
    });
    expect(added).toHaveLength(1);
    expect(next.nextStep).toBe(5);
    expect(next.pending?.get(10)?.summary).toBe("late");
    expect([...next.nodes.keys()]).toEqual(["n0"]);
  });

  test("keeps a skipped range pending when no later call closes the gap", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const { results, added, next } = run(ops, events, rid(30), [
      { callId: "ok", source: "s0-4", summary: "zero" },
      { callId: "gap", source: "s10-14", summary: "gap" },
    ]);
    expect(nodeOf(results.get("ok")).id).toBe("n0");
    expect(pendingOf(results.get("gap"))).toBe("s10-14");
    expect(createdIds(added)).toEqual(["n0"]);
    expect(added).toHaveLength(2);
    expect(next.nextStep).toBe(5);
    expect(next.pending?.get(10)?.summary).toBe("gap");
  });

  test("accepts a gapped leaf once a later call closes the hole", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const { results, added, next } = run(ops, events, rid(30), [
      { callId: "late", source: "s10-14", summary: "late" },
      { callId: "first", source: "s0-4", summary: "zero" },
      { callId: "middle", source: "s5-9", summary: "one" },
    ]);
    expect(nodeOf(results.get("first")).id).toBe("n0");
    expect(nodeOf(results.get("middle")).id).toBe("n1");
    expect(nodeOf(results.get("late")).id).toBe("n2");
    expect(createdIds(added)).toEqual(["n0", "n1", "n2"]);
    expect(next.nextStep).toBe(15);
    expect(next.nodes.get("n2")).toMatchObject({ start: 10, end: 14, summary: "late" });
    expect(next.pending?.size ?? 0).toBe(0);
    const report = results.get("middle")!.report ?? "";
    expect(report).not.toContain(prompts.automaticLabel);
    expect(report).not.toContain(prompts.automatic("n2", "s10-14"));
  });

  test("rejects a leaf that crosses a real user message", () => {
    const records: RecordInput[] = [
      ...stepRecords(0),
      ...stepRecords(1),
      userRecord("u0", "change of plan"),
      ...stepRecords(2),
      ...stepRecords(3),
    ];
    const events = groupEvents(records);
    const ops: Operation[] = [];
    const { results, added, next } = run(ops, events, rid(3), [
      { callId: "cross", source: "s0-2", summary: "ignores the user" },
      { callId: "left", source: "s0-1", summary: "before the change" },
      { callId: "right", source: "s2-2", summary: "after the change" },
    ]);
    const boundary = errorOf(results.get("cross"));
    expect(boundary).toContain("User message before s2");
    expect(boundary).toContain("s0-1");
    expect(boundary).toContain("and s2.");
    expect(boundary).not.toContain("s2-2");
    expect(boundary).not.toContain("Context error:");
    expect(nodeOf(results.get("left")).id).toBe("n0");
    expect(nodeOf(results.get("right")).id).toBe("n1");
    expect(createdIds(added)).toEqual(["n0", "n1"]);
    expect(next.nextStep).toBe(3);
  });

  test("lists every user boundary and a valid split when a range spans several gaps", () => {
    const records: RecordInput[] = [
      ...stepRecords(0),
      ...stepRecords(1),
      userRecord("u0", "first change"),
      userRecord("u2", "another change before the same step"),
      ...stepRecords(2),
      ...stepRecords(3),
      userRecord("u1", "second change"),
      ...stepRecords(4),
      ...stepRecords(5),
      ...stepRecords(6),
    ];
    const events = groupEvents(records);
    const { results } = run([], events, rid(6), [
      { callId: "cross", source: "s0-5", summary: "spans gaps" },
      { callId: "left", source: "s0-1", summary: "left" },
      { callId: "middle", source: "s2-3", summary: "middle" },
      { callId: "right", source: "s4-5", summary: "right" },
    ]);
    const boundary = errorOf(results.get("cross"));
    expect(boundary).toContain("User messages before s2, s4");
    expect(boundary.split("before s2, s4")).toHaveLength(2);
    expect(boundary).not.toContain("s2, s2");
    expect(boundary).toContain("s0-1");
    expect(boundary).toContain("s2-3");
    expect(boundary).toContain("s4-5");
    expect(nodeOf(results.get("left")).id).toBe("n0");
    expect(nodeOf(results.get("middle")).id).toBe("n1");
    expect(nodeOf(results.get("right")).id).toBe("n2");
  });

  test("describes singleton splits at adjacent user boundaries", () => {
    const records: RecordInput[] = [
      ...stepRecords(0),
      ...stepRecords(1),
      userRecord("u0", "first change"),
      ...stepRecords(2),
      userRecord("u1", "second change"),
      ...stepRecords(3),
      ...stepRecords(4),
    ];
    const events = groupEvents(records);
    const { results } = run([], events, rid(4), [
      { callId: "cross", source: "s0-3", summary: "spans gaps" },
    ]);
    const boundary = errorOf(results.get("cross"));
    expect(boundary).toContain("User messages before s2, s3");
    expect(boundary).toContain("s0-1, s2, s3");
    expect(boundary).not.toContain("s2-2");
    expect(boundary).not.toContain("s3-3");
  });

  test("reports one boundary when two user messages share a gap", () => {
    const records: RecordInput[] = [
      ...stepRecords(0),
      userRecord("u0", "first change"),
      userRecord("u1", "second change"),
      ...stepRecords(1),
      ...stepRecords(2),
      ...stepRecords(3),
    ];
    const events = groupEvents(records);
    const { results } = run([], events, rid(3), [
      { callId: "cross", source: "s0-2", summary: "spans gap" },
    ]);
    const boundary = errorOf(results.get("cross"));
    expect(boundary).toContain("User message before s1.");
    expect(boundary.split("before s1")).toHaveLength(2);
    expect(boundary).toContain("s0 and s1-2");
  });

  test("summarizes across a harness message and keeps it for retrieval", () => {
    const records: RecordInput[] = [
      ...stepRecords(0),
      harnessRecord("h0", "reminder from the harness"),
      ...stepRecords(1),
      ...stepRecords(2),
    ];
    const events = groupEvents(records);
    const ops: Operation[] = [];
    const { results, next } = run(ops, events, rid(2), [
      { callId: "c0", source: "s0-1", summary: "both steps" },
    ]);
    expect(nodeOf(results.get("c0")).end).toBe(1);
    const text = decompress(next, events, "n0");
    expect(text.indexOf(body(0))).toBeLessThan(text.indexOf("reminder from the harness"));
    expect(text.indexOf("reminder from the harness")).toBeLessThan(text.indexOf(body(1)));
  });

  test("refuses an incomplete step and accepts it once every tool result arrives", () => {
    const pending = groupEvents([
      ...stepRecords(0, { calls: ["t0", "t1"], complete: false }),
      ...stepRecords(1),
    ]);
    const ops: Operation[] = [];
    const blocked = run(ops, pending, rid(1), [
      { callId: "early", source: "s0-0", summary: "not finished" },
    ]);
    expect(errorOf(blocked.results.get("early"))).toContain("s0 is not complete");
    expect(blocked.added).toHaveLength(0);

    const complete = groupEvents([
      ...stepRecords(0, { calls: ["t0", "t1"] }),
      ...stepRecords(1),
    ]);
    const accepted = run(ops, complete, rid(1), [
      { callId: "later", source: "s0-0", summary: "finished" },
    ]);
    expect(nodeOf(accepted.results.get("later")).id).toBe("n0");
    expect(accepted.next.nextStep).toBe(1);
  });

  test("rejects malformed sources without consuming a leaf number", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const { results, added, next } = run(ops, events, rid(30), [
      { callId: "reverse", source: "s5-3", summary: "reverse" },
      { callId: "out-of-branch", source: "s0-999", summary: "outside" },
      { callId: "bad-summary", source: "s0-4", summary: 7 },
      { callId: "good", source: "s0-4", summary: "zero" },
    ]);
    expect(errorOf(results.get("reverse")).length).toBeGreaterThan(0);
    expect(errorOf(results.get("out-of-branch")).length).toBeGreaterThan(0);
    expect(errorOf(results.get("bad-summary")).length).toBeGreaterThan(0);
    expect(nodeOf(results.get("good")).id).toBe("n0");
    expect(createdIds(added)).toEqual(["n0"]);
    expect(next.nextLeaf).toBe(1);
  });

  test("rejects an unknown anchor for every call in the response", () => {
    const events = timeline(20);
    const ops: Operation[] = [];
    const { results, added } = run(ops, events, "missing-anchor", [
      { callId: "a", source: "s0-4", summary: "zero" },
      { callId: "b", source: "s5-9", summary: "one" },
    ]);
    expect(errorOf(results.get("a"))).toBe(errorOf(results.get("b")));
    expect(added).toHaveLength(0);
  });

  test("rejects a range that overlaps an existing leaf", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    const { results, added } = run(ops, events, rid(30), [
      { callId: "overlap", source: "s3-7", summary: "overlap" },
    ]);
    const overlap = errorOf(results.get("overlap"));
    expect(overlap).toContain("through s4");
    expect(overlap).toContain("Start at s5");
    expect(added).toHaveLength(0);
  });
});

describe("compressBatch merges", () => {
  test("merges a sibling pair as soon as both leaf summaries exist", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    leaf(ops, "n1", 5, 9, rid(10));
    leaf(ops, "n2", 10, 14, rid(15));
    const { results, added, next } = run(ops, events, rid(30), [
      { callId: "pair", source: ["n0", "n1"], summary: "zero and one" },
    ]);
    expect(nodeOf(results.get("pair"))).toEqual({
      id: "n0-1",
      start: 0,
      end: 9,
      level: 2,
      summary: "zero and one",
      children: ["n0", "n1"],
    });
    expect(added).toHaveLength(1);
    expect(next.nodes.get("n0")?.summary).toBe("n0");
    expect(next.nodes.get("n1")?.summary).toBe("n1");
    expect(next.nextLeaf).toBe(3);
    expect(next.nextStep).toBe(15);
    expect(next.nodes.size).toBe(4);
  });

  test("does not require the earliest pair of the level", () => {
    const { events, ops } = seededLeaves(8);
    const { results, added } = run(ops, events, rid(45), [
      { callId: "right", source: ["n6", "n7"], summary: "six and seven" },
    ]);
    expect(nodeOf(results.get("right")).id).toBe("n6-7");
    expect(createdIds(added)).toEqual(["n6-7"]);
  });

  test("rejects a pair that is not aligned in chronological order", () => {
    const { events, ops } = seededLeaves(4);
    const calls: Call[] = [
      { callId: "offset", source: ["n1", "n2"], summary: "wrong pair" },
      { callId: "reversed", source: ["n1", "n0"], summary: "wrong order" },
      { callId: "shape", source: ["n0"], summary: "one child" },
      { callId: "string", source: "n0-1", summary: "not a pair" },
    ];
    const { results, added } = run(ops, events, rid(25), calls);
    for (const call of calls) expect(errorOf(results.get(call.callId)).length).toBeGreaterThan(0);
    expect(errorOf(results.get("offset"))).toContain("Cannot merge n1 and n2");
    expect(added).toHaveLength(0);
    expect(restore(events, ops).nodes.size).toBe(4);
  });

  test("names every missing child of an unready merge", () => {
    const { events, ops } = seededLeaves(2);
    const { results, added } = run(ops, events, rid(15), [
      { callId: "ghosts", source: ["n8", "n9"], summary: "ghost" },
    ]);
    expect(errorOf(results.get("ghosts"))).toContain("Summaries n8, n9 do not exist");
    expect(errorOf(results.get("ghosts"))).not.toContain("Context error:");
    expect(added).toHaveLength(0);
  });

  test("creates eager L2 parents but rejects an unrequested grandparent", () => {
    const { events, ops } = seededLeaves(4);
    const calls: Call[] = [
      { callId: "a", source: ["n0", "n1"], summary: "zero-one" },
      { callId: "b", source: ["n2", "n3"], summary: "two-three" },
      { callId: "root", source: ["n0-1", "n2-3"], summary: "everything" },
    ];
    const { results, added, next } = run(ops, events, rid(25), calls);
    expect(nodeOf(results.get("a")).id).toBe("n0-1");
    expect(nodeOf(results.get("b")).id).toBe("n2-3");
    expect(errorOf(results.get("root"))).toContain(prompts.errors.notNeeded);
    expect(createdIds(added)).toEqual(["n0-1", "n2-3"]);
    expect(next.nodes.size).toBe(6);
    expect(pendingMerges(next)).toEqual([]);
  });

  test("creates an L2 listed before the leaves it needs in the same response", () => {
    const events = timeline(40);
    const calls: Call[] = [
      { callId: "pair", source: ["n0", "n1"], summary: "zero-one" },
      { callId: "right", source: "s5-9", summary: "one" },
      { callId: "left", source: "s0-4", summary: "zero" },
    ];
    const { results, added } = run([], events, rid(15), calls);
    expect(nodeOf(results.get("left")).id).toBe("n0");
    expect(nodeOf(results.get("right")).id).toBe("n1");
    expect(nodeOf(results.get("pair")).id).toBe("n0-1");
    expect(createdIds(added)).toEqual(["n0", "n1", "n0-1"]);
  });

  test("reports an unsatisfied dependency without losing its sibling success", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    leaf(ops, "n1", 5, 9, rid(10));
    leaf(ops, "n2", 10, 14, rid(15));
    const { results, added } = run(ops, events, rid(30), [
      { callId: "too-high", source: ["n0-1", "n2-3"], summary: "unready" },
      { callId: "pair", source: ["n0", "n1"], summary: "ready" },
    ]);
    expect(errorOf(results.get("too-high")).length).toBeGreaterThan(0);
    expect(nodeOf(results.get("pair")).id).toBe("n0-1");
    expect(createdIds(added)).toEqual(["n0-1"]);
  });

  test("creates an L3 only once both L2 children are displayed", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "zero");
    leaf(ops, "n1", 5, 9, rid(10), "one");
    leaf(ops, "n2", 10, 14, rid(15), "two");
    leaf(ops, "n3", 15, 19, rid(20), "three");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11), "zero-one");
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(21), "two-three");
    const calls: Call[] = [{ callId: "root", source: ["n0-1", "n2-3"], summary: "all" }];

    const hidden = run(ops, events, rid(25), calls, undefined, state => {
      state.visible = viewOf(state, "n0", "n1", "n2", "n3");
      state.visibleBudget = 1;
    });
    expect(errorOf(hidden.results.get("root"))).toContain(prompts.errors.notNeeded);
    expect(hidden.added).toHaveLength(0);

    const shown = run(ops, events, rid(25), calls, undefined, state => {
      state.visible = viewOf(state, "n0-1", "n2-3");
      state.visibleBudget = 1;
    });
    expect(nodeOf(shown.results.get("root"))).toEqual({
      id: "n0-3",
      start: 0,
      end: 19,
      level: 3,
      summary: "all",
      children: ["n0-1", "n2-3"],
    });
    expect(createdIds(shown.added)).toEqual(["n0-3"]);
  });

  test("rejects creating a summary that already exists", () => {
    const { events, ops } = seededLeaves(4);
    const calls: Call[] = [
      { callId: "first", source: ["n0", "n1"], summary: "first" },
      { callId: "again", source: ["n0", "n1"], summary: "again" },
    ];
    const { results, added } = run(ops, events, rid(25), calls);
    expect(nodeOf(results.get("first")).id).toBe("n0-1");
    expect(errorOf(results.get("again"))).toContain("n0-1 already exists");
    expect(errorOf(results.get("again"))).toContain("ctx_revise");
    expect(added).toHaveLength(1);
  });

  test("derives a parent id from leaf coverage when children cover different step counts", () => {
    const events = timeline(60);
    const ops: Operation[] = [];
    leaf(ops, "n6", 0, 9, rid(10), "ten steps");
    leaf(ops, "n7", 10, 24, rid(25), "fifteen steps");
    const { results, added, next } = run(ops, events, rid(30), [
      { callId: "pair", source: ["n6", "n7"], summary: "both" },
    ]);
    expect(nodeOf(results.get("pair"))).toEqual({
      id: "n6-7",
      start: 0,
      end: 24,
      level: 2,
      summary: "both",
      children: ["n6", "n7"],
    });
    expect(next.nextLeaf).toBe(8);
  });

  test("lets an earlier leaf call make a higher merge necessary in the same batch", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    leaf(ops, "n1", 5, 9, rid(10));
    leaf(ops, "n2", 10, 14, rid(15));
    leaf(ops, "n3", 15, 19, rid(20));
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(10));
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(20));
    const prepare = (state: State): void => {
      state.visible = viewOf(state, "n0-1", "n2-3");
      state.visibleBudget = 2;
    };
    const alone = run(
      ops,
      events,
      rid(30),
      [{ callId: "root", source: ["n0-1", "n2-3"], summary: "all" }],
      undefined,
      prepare,
    );
    expect(errorOf(alone.results.get("root"))).toContain(prompts.errors.notNeeded);

    const { results, added } = run(
      ops,
      events,
      rid(30),
      [
        { callId: "leaf", source: "s20-24", summary: "four" },
        { callId: "root", source: ["n0-1", "n2-3"], summary: "all" },
      ],
      undefined,
      prepare,
    );
    expect(nodeOf(results.get("leaf")).id).toBe("n4");
    expect(nodeOf(results.get("root")).id).toBe("n0-3");
    expect(createdIds(added)).toEqual(["n4", "n0-3"]);
  });

});

describe("pendingMerges", () => {
  test("lists only the aligned L2 pairs that are missing", () => {
    const { state } = seededLeaves(4);
    expect(pendingMerges(state)).toEqual([
      ["n0", "n1", "n0-1"],
      ["n2", "n3", "n2-3"],
    ]);
  });

  test("includes future L2 parents but no L3 before its children are displayed", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    leaf(ops, "n1", 5, 9, rid(10));
    leaf(ops, "n2", 10, 14, rid(15));
    leaf(ops, "n3", 15, 19, rid(20));
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11));
    const state = restore(events, ops);
    expect(pendingMerges(state)).toEqual([["n2", "n3", "n2-3"]]);

    state.visibleBudget = 1;
    expect(pendingMerges(state)).toEqual([["n2", "n3", "n2-3"]]);

    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(21));
    const both = restore(events, ops);
    both.visibleBudget = 1;
    both.visible = viewOf(both, "n0-1", "n2-3");
    expect(pendingMerges(both)).toEqual([
      ["n0-1", "n2-3", "n0-3"],
    ]);
  });

  test("returns nothing once the tree is complete and stops at an unpaired leaf", () => {
    const complete: Operation[] = [];
    const events = timeline(30);
    leaf(complete, "n0", 0, 4, rid(5));
    leaf(complete, "n1", 5, 9, rid(10));
    leaf(complete, "n2", 10, 14, rid(15));
    leaf(complete, "n3", 15, 19, rid(20));
    merge(complete, "n0-1", "n0", "n1", 0, 9, 2, rid(16));
    merge(complete, "n2-3", "n2", "n3", 10, 19, 2, rid(21));
    merge(complete, "n0-3", "n0-1", "n2-3", 0, 19, 3, rid(22));
    expect(pendingMerges(restore(events, complete))).toEqual([]);

    const unpaired: Operation[] = [];
    leaf(unpaired, "n0", 0, 4, rid(5));
    leaf(unpaired, "n1", 5, 9, rid(10));
    leaf(unpaired, "n2", 10, 14, rid(15));
    leaf(unpaired, "n3", 15, 19, rid(20));
    leaf(unpaired, "n4", 20, 24, rid(25));
    const pending = pendingMerges(restore(timeline(30), unpaired));
    expect(pending).toEqual([
      ["n0", "n1", "n0-1"],
      ["n2", "n3", "n2-3"],
    ]);
  });
});

describe("planCover", () => {
  function fourLeavesWithParents(): { events: HistoryEvent[]; state: State } {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 1, rid(2));
    leaf(ops, "n1", 2, 3, rid(4));
    leaf(ops, "n2", 4, 5, rid(6));
    leaf(ops, "n3", 6, 7, rid(8));
    merge(ops, "n0-1", "n0", "n1", 0, 3, 2, rid(4));
    merge(ops, "n2-3", "n2", "n3", 4, 7, 2, rid(8));
    return { events, state: restore(events, ops) };
  }

  test("keeps written L2 summaries out until both L1 children displayed", () => {
    const { state } = fourLeavesWithParents();
    state.visible = viewOf(state, "n0-1", "n2-3");
    state.displayed = new Set();
    state.visibleBudget = 1;
    const plan = planCover(state, 1);
    expect(plan.visible.map(node => node.id)).toEqual(["n0", "n1", "n2", "n3"]);
    expect(plan.pending).toEqual([]);
  });

  test("uses L2 summaries once their L1 children are displayed, but waits for L3", () => {
    const { state } = fourLeavesWithParents();
    state.visible = viewOf(state, "n0", "n1", "n2", "n3");
    state.visibleBudget = 1;
    const plan = planCover(state, 1);
    expect(plan.visible.map(node => node.id)).toEqual(["n0-1", "n2-3"]);
    expect(plan.pending).toEqual([]);
  });

  test("offers L3 only after both L2 summaries are displayed", () => {
    const { state } = fourLeavesWithParents();
    state.visible = viewOf(state, "n0-1", "n2-3");
    state.visibleBudget = 1;
    expect(planCover(state, 1).pending).toEqual([
      ["n0-1", "n2-3", "n0-3"],
    ]);

    state.displayed = new Set(["n0-1", "n2-3"]);
    expect(planCover(state, 1).pending).toEqual([
      ["n0-1", "n2-3", "n0-3"],
    ]);
  });

  test("defaults displayed to the current visible ids", () => {
    const { state } = fourLeavesWithParents();
    state.visible = viewOf(state, "n0-1", "n2-3");
    state.visibleBudget = 1;
    expect(state.displayed).toBeUndefined();
    expect(planCover(state, 1).visible.map(node => node.id)).toEqual(["n0-1", "n2-3"]);
  });

  test("leaves room for new leaves and reports the missing L2 pairs", () => {
    const events = timeline(200);
    const ops: Operation[] = [];
    for (let index = 0; index < 12; index += 1) leaf(ops, `n${index}`, index, index, rid(index + 1));
    for (let start = 0; start < 8; start += 2) {
      merge(ops, `n${start}-${start + 1}`, `n${start}`, `n${start + 1}`, start, start + 1, 2, rid(start + 2));
    }
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7");
    const plan = planCover(state, 8);
    expect(plan.visible.map(node => node.id)).toEqual([
      "n0-1", "n2-3", "n4-5", "n6-7", "n8", "n9", "n10", "n11",
    ]);
    expect(plan.pending).toEqual([
      ["n8", "n9", "n8-9"],
      ["n10", "n11", "n10-11"],
    ]);
  });

  test("temporarily exceeds the soft budget for 96 displayed leaves plus one", () => {
    const events = timeline(200);
    const ops: Operation[] = [];
    for (let index = 0; index < 145; index += 1) leaf(ops, `n${index}`, index, index, rid(index + 1));
    for (let start = 0; start < 96; start += 2) {
      merge(ops, `n${start}-${start + 1}`, `n${start}`, `n${start + 1}`, start, start + 1, 2, rid(start + 2));
    }
    const state = restore(events, ops);
    state.visible = viewOf(state, ...Array.from({ length: 96 }, (_, index) => `n${index}`));
    const plan = planCover(state, defaultVisibleSummaries);
    expect(plan.visible).toHaveLength(97);
    expect(plan.visible.slice(0, 48).map(node => node.id)).toEqual(
      Array.from({ length: 48 }, (_, index) => `n${index * 2}-${index * 2 + 1}`),
    );
    expect(plan.visible.slice(48).map(node => node.id)).toEqual(
      Array.from({ length: 49 }, (_, index) => `n${96 + index}`),
    );
    expect(plan.pending).toHaveLength(24);
    expect(plan.pending[0]).toEqual(["n96", "n97", "n96-97"]);
    expect(plan.pending.at(-1)).toEqual(["n142", "n143", "n142-143"]);
  });
});

describe("same-response reports", () => {
  test("puts one compact report on the last result and leaves earlier results bare", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    for (let index = 0; index < 6; index += 1) {
      leaf(ops, `n${index}`, index * 5, index * 5 + 4, rid(index * 5 + 5));
    }
    const calls: Call[] = [
      { callId: "pair", source: ["n0", "n1"], summary: "ready" },
      { callId: "broken", source: ["n2", "n9"], summary: "broken" },
      { callId: "leaf", source: "s30-34", summary: "six" },
      { callId: "range", source: "s9-3", summary: "bad range" },
    ];
    const { results, next } = run(ops, events, rid(39), calls);
    expect(results.size).toBe(calls.length);
    for (const call of calls) expect(results.has(call.callId)).toBe(true);
    expect(results.get("pair")!.report).toBeUndefined();
    expect(results.get("leaf")!.report).toBeUndefined();
    expect(errorOf(results.get("broken"))).toBe(prompts.errors.missingChildren(["n9"]));
    expect(errorOf(results.get("broken"))).not.toContain("Context error:");
    expect(errorOf(results.get("broken"))).not.toBe(errorOf(results.get("range")));
    expect(errorOf(results.get("range"))).toContain("s9-3");
    expect(nodeOf(results.get("leaf")).id).toBe("n6");

    const last = results.get("range")!;
    const report = last.report!;
    const pairs = pendingMerges(next);
    expect(pairs).toEqual([
      ["n2", "n3", "n2-3"],
      ["n4", "n5", "n4-5"],
    ]);
    expect(report).toBe(
      [prompts.pendingLabel, ...pairs.map(([left, right]) => prompts.merge(left, right))].join("\n"),
    );
    expect(report).not.toContain("n0-1");
    expect(report).not.toContain("n2-3");
    expect(report).not.toContain("n4-5");
    expect(report).not.toContain("pair");
    expect(report).not.toContain("broken");
    expect(report).not.toContain("range");
    expect(report).not.toContain("ctx_note");
    expect(report).not.toContain("→");
  });

  test("keeps the pairs the next rebuild can still use after a failure", () => {
    const { events, ops } = seededLeaves(8);
    const { results, next } = run(ops, events, rid(45), [
      { callId: "left", source: ["n0", "n1"], summary: "n01" },
      { callId: "right-head", source: ["n4", "n5"], summary: "n45" },
      { callId: "right-tail", source: ["n6", "n7"], summary: "n67" },
      { callId: "reversed", source: ["n6-7", "n4-5"], summary: "reversed" },
    ]);
    const last = results.get("reversed")!;
    expect(errorOf(last)).toContain("n6-7");
    expect(errorOf(last)).toContain("n4-5");
    const report = last.report!;
    expect(report).toBe(
      [prompts.pendingLabel, ...pendingMerges(next).map(([left, right]) => prompts.merge(left, right))].join("\n"),
    );
    expect(report).not.toContain("n0-7");
    expect(report).not.toContain("n4-7");
    expect(report).not.toContain("→");
  });

  test("keeps remaining merges when the last call fails", () => {
    const events = timeline(30);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    leaf(ops, "n1", 5, 9, rid(10));
    leaf(ops, "n2", 10, 14, rid(15));
    leaf(ops, "n3", 15, 19, rid(20));
    const { results, next } = run(ops, events, rid(25), [
      { callId: "pair", source: ["n0", "n1"], summary: "merged" },
      { callId: "missing", source: ["n2", "n9"], summary: "missing right" },
    ]);
    expect(nodeOf(results.get("pair")).id).toBe("n0-1");
    const last = results.get("missing")!;
    expect(errorOf(last)).toBe(prompts.errors.missingChildren(["n9"]));
    expect(last.report).toBe(`${prompts.pendingLabel}\n${prompts.merge("n2", "n3")}`);
    expect(pendingMerges(next)).toEqual([["n2", "n3", "n2-3"]]);
  });

  test("omits the report when no merge and no ancestor remains", () => {
    const { events, ops } = seededLeaves(2);
    const { results } = run(ops, events, rid(15), [
      { callId: "pair", source: ["n0", "n1"], summary: "merged" },
    ]);
    expect(nodeOf(results.get("pair")).id).toBe("n0-1");
    expect(results.get("pair")!.report).toBeUndefined();
  });

  test("lists multiple outstanding leaf pairs in order", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    for (let index = 0; index < 6; index += 1) {
      leaf(ops, `n${index}`, index * 5, index * 5 + 4, rid(index * 5 + 5));
    }
    const { results, next } = run(ops, events, rid(35), [
      { callId: "pair", source: ["n0", "n1"], summary: "merged" },
    ]);
    const report = results.get("pair")!.report!;
    const first = prompts.merge("n2", "n3");
    const second = prompts.merge("n4", "n5");
    expect(pendingMerges(next).map(([left, right]) => [left, right])).toEqual([
      ["n2", "n3"],
      ["n4", "n5"],
    ]);
    expect(report).toBe(`${prompts.pendingLabel}\n${first}\n${second}`);
    expect(report.split(first)).toHaveLength(2);
    expect(report.split(second)).toHaveLength(2);
    expect(report).not.toContain("n0-1");
  });

  test("lists the higher merge after a leaf merge leaves that pair outstanding", () => {
    const events = timeline(200);
    const ops: Operation[] = [];
    for (let index = 0; index < 8; index += 1) {
      leaf(ops, `n${index}`, index * 5, index * 5 + 4, rid(index * 5 + 5));
    }
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(10));
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(20));
    merge(ops, "n4-5", "n4", "n5", 20, 29, 2, rid(30));
    const { results } = run(
      ops,
      events,
      rid(40),
      [{ callId: "pair", source: ["n6", "n7"], summary: "merged" }],
      undefined,
      state => {
        state.visible = viewOf(state, "n0-1", "n2-3", "n4-5", "n6", "n7");
        state.visibleBudget = 2;
      },
    );
    const report = results.get("pair")!.report!;
    const higher = prompts.merge("n0-1", "n2-3");
    expect(report).toBe(`${prompts.pendingLabel}\n${higher}`);
    expect(report.split(higher)).toHaveLength(2);
    expect(report).not.toContain("n6, n7");
    expect(report).not.toContain("n0-3");
  });

  test("keeps each deferred leaf success measured from its own summary", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const { results, next } = run(ops, events, rid(30), [
      { callId: "late", source: "s10-14", summary: summaryWithTokens(7) },
      { callId: "first", source: "s0-4", summary: summaryWithTokens(3) },
      { callId: "middle", source: "s5-9", summary: summaryWithTokens(5) },
    ]);
    expect(nodeOf(results.get("first")).id).toBe("n0");
    expect(nodeOf(results.get("middle")).id).toBe("n1");
    expect(nodeOf(results.get("late")).id).toBe("n2");
    expect(next.nodes.get("n2")?.start).toBe(10);
    expect(measuredOf(results.get("late"))).toEqual({ tokens: 7, exact: true });
    expect(measuredOf(results.get("first"))).toEqual({ tokens: 3, exact: true });
    expect(measuredOf(results.get("middle"))).toEqual({ tokens: 5, exact: true });
    expect(results.get("late")!.report).toBeUndefined();
    expect(results.get("first")!.report).toBeUndefined();
    const report = results.get("middle")!.report ?? "";
    expect(report).not.toContain(prompts.automaticLabel);
    expect(report).toContain(prompts.pendingLabel);
    for (const [left, right] of pendingMerges(next)) {
      expect(report).toContain(prompts.merge(left, right));
    }
  });
});

describe("revision", () => {
  function tree(): { events: HistoryEvent[]; ops: Operation[]; state: State } {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "zero draft");
    leaf(ops, "n1", 5, 9, rid(10), "one draft");
    leaf(ops, "n2", 10, 14, rid(15), "two draft");
    leaf(ops, "n3", 15, 19, rid(20), "three draft");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11), "left draft");
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(21), "right draft");
    merge(ops, "n0-3", "n0-1", "n2-3", 0, 19, 3, rid(22), "root draft");
    return { events, ops, state: restore(events, ops) };
  }

  test("replaces a leaf summary in place and reports its ancestors", () => {
    const { events, ops, state } = tree();
    const view = viewOf(state, "n0-3");
    state.visible = view;
    const before = state.nodes.size;
    const { results, added, next } = run(ops, events, rid(25), [
      { callId: "fix", source: "n0", summary: "zero corrected", revision: true },
    ]);
    next.visible = view;
    const result = results.get("fix")!;
    expect(nodeOf(result).id).toBe("n0");
    expect(nodeOf(result).summary).toBe("zero corrected");
    expect(next.nodes.size).toBe(before);
    expect(next.nodes.get("n0")?.summary).toBe("zero corrected");
    expect(next.nodes.get("n0")?.start).toBe(0);
    expect(next.nodes.get("n0")?.end).toBe(4);
    expect(added).toHaveLength(1);
    expect(added[0]!.revision).toBe(true);
    expect(result.report).toBe(
      [
        prompts.ancestorsLabel,
        prompts.ancestor("n0-1", "left draft"),
        prompts.ancestor("n0-3", "root draft"),
      ].join("\n"),
    );
    expect(result.report).not.toContain(prompts.pendingLabel);
    expect(decompress(next, events, "n0-1")).toContain("zero corrected");
    expect(labelsIn(searchContext(next, events, "zero corrected"))).toEqual(["n0"]);
    expect(searchContext(next, events, "zero draft")).toBe(prompts.noResults);
  });

  test("revises a parent without touching its children", () => {
    const { events, ops } = tree();
    const { results, next } = run(ops, events, rid(25), [
      { callId: "fix", source: "n0-1", summary: "left corrected", revision: true },
    ]);
    const revised = nodeOf(results.get("fix"));
    expect(revised.children).toEqual(["n0", "n1"]);
    expect(next.nodes.get("n0-1")?.summary).toBe("left corrected");
    expect(next.nodes.get("n0")?.summary).toBe("zero draft");
    expect(next.nodes.get("n1")?.summary).toBe("one draft");
    expect(decompress(next, events, "n0-3")).toContain("left corrected");
    expect(decompress(next, events, "n0-3")).not.toContain("left draft");
  });

  test("never creates a node or changes coverage when the node is unknown", () => {
    const { events, ops, state } = tree();
    const before = state.nodes.size;
    const { results, added } = run(ops, events, rid(25), [
      { callId: "fix", source: "n9", summary: "ghost", revision: true },
    ]);
    expect(errorOf(results.get("fix"))).toContain("n9");
    expect(errorOf(results.get("fix"))).not.toContain("Context error:");
    expect(added).toHaveLength(0);
    expect(state.nodes.size).toBe(before);
  });

  test("rejects a revision that targets a step range", () => {
    const { events, ops } = tree();
    const { results, added } = run(ops, events, rid(25), [
      { callId: "fix", source: "s0-4", summary: "range", revision: true },
    ]);
    expect(errorOf(results.get("fix")).length).toBeGreaterThan(0);
    expect(added).toHaveLength(0);
  });

  test("leaves a previously built display snapshot untouched", () => {
    const { events, ops, state } = tree();
    const displayed = state.nodes.get("n0")!;
    state.visible = [displayed, state.nodes.get("n1")!];
    const snapshot = decompress(state, events, "n0-1");
    const { next } = run(ops, events, rid(25), [
      { callId: "fix", source: "n0", summary: "late correction", revision: true },
    ]);
    expect(state.nodes.get("n0")?.summary).toBe("zero draft");
    expect(displayed.summary).toBe("zero draft");
    expect(state.visible.map(node => node.summary)).toEqual(["zero draft", "one draft"]);
    expect(snapshot).toContain("zero draft");
    expect(decompress(state, events, "n0-1")).toContain("zero draft");
    expect(decompress(state, events, "n0-1")).not.toContain("late correction");
    expect(decompress(next, events, "n0-1")).toContain("late correction");
  });
});

describe("eventCoverage and leading gaps", () => {
  function twelveUsers(): { events: HistoryEvent[]; ops: Operation[] } {
    const records: RecordInput[] = [
      harnessRecord("h0", "session preamble", "developer"),
      userRecord("u0", "user message 0", "user"),
      ...stepRecords(0),
      userRecord("u1", "user message 1", "user"),
      ...stepRecords(1),
      userRecord("u2", "user message 2", "user"),
      ...stepRecords(2),
      userRecord("u3", "user message 3", "user"),
      ...stepRecords(3),
    ];
    for (let index = 4; index < 12; index += 1) {
      records.push(userRecord(`u${index}`, `user message ${index}`, "user"));
      records.push(...stepRecords(index));
    }
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 0, rid(1), "zero summary");
    leaf(ops, "n1", 1, 1, rid(2), "one summary");
    leaf(ops, "n2", 2, 2, rid(3), "two summary");
    leaf(ops, "n3", 3, 3, rid(4), "three summary");
    merge(ops, "n0-1", "n0", "n1", 0, 1, 2, rid(2), "left pair");
    merge(ops, "n2-3", "n2", "n3", 2, 3, 2, rid(4), "right pair");
    return { events, ops };
  }

  test("protects the first and latest ten user messages", () => {
    const records: RecordInput[] = [];
    for (let index = 0; index < 12; index += 1) {
      records.push(userRecord(`u${index}`, `message ${index}`, "user"));
      records.push(...stepRecords(index));
    }
    const events = groupEvents(records);
    expect(protectedUsers(events)).toEqual([
      "u0", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10", "u11",
    ]);
    expect(protectedUsers(timeline(4))).toEqual([]);

    const eight: RecordInput[] = [];
    for (let index = 0; index < 8; index += 1) {
      eight.push(userRecord(`u${index}`, `message ${index}`, "user"));
      eight.push(...stepRecords(index));
    }
    expect(protectedUsers(groupEvents(eight))).toEqual([
      "u0", "u1", "u2", "u3", "u4", "u5", "u6", "u7",
    ]);
  });

  test("hides an L2 leading gap except for protected users", () => {
    const { events, ops } = twelveUsers();
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1", "n2-3");
    const coverage = eventCoverage(events, state);
    const indexOf = (id: string): number => events.findIndex(event => event.ids[0] === id);

    expect(coverage[indexOf("h0")]?.id).toBe("n0-1");
    expect(coverage[indexOf("u0")]).toBeUndefined();
    expect(coverage[indexOf("u1")]?.id).toBe("n0-1");
    expect(coverage[indexOf("u2")]).toBeUndefined();
    expect(coverage[indexOf("u3")]).toBeUndefined();
    expect(coverage[indexOf(rid(2))]?.id).toBe("n2-3");
    expect(coverage[indexOf("u4")]).toBeUndefined();
    for (const id of protectedUsers(events)) {
      expect(coverage[indexOf(id)]).toBeUndefined();
    }

    expect(labelsIn(searchContext(state, events, "session preamble"))).toEqual(["g0"]);
    expect(labelsIn(searchContext(state, events, "user message 1"))).toEqual(["g1"]);
    for (const hidden of ["user message 0", "user message 2", "user message 3", "user message 4"]) {
      expect(searchContext(state, events, hidden)).toBe(prompts.noResults);
    }
    expect(labelsIn(searchContext(state, events, body(2)))).toEqual(["s2"]);
  });

  test("leaves an L1 leading gap in the raw history", () => {
    const records: RecordInput[] = [
      harnessRecord("h0", "leading note", "developer"),
      userRecord("u0", "first request", "user"),
      ...stepRecords(0),
      ...stepRecords(1),
      ...stepRecords(2),
    ];
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 1, rid(2), "leaf summary");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0");
    const coverage = eventCoverage(events, state);
    const note = events.findIndex(event => event.ids[0] === "h0");
    const user = events.findIndex(event => event.ids[0] === "u0");
    expect(coverage[note]).toBeUndefined();
    expect(coverage[user]).toBeUndefined();
    expect(searchContext(state, events, "leading note")).toBe(prompts.noResults);
    expect(decompress(state, events, "n0")).not.toContain("leading note");
    expect(decompress(state, events, "g0")).toContain("leading note");
  });

  test("always keeps the first genuine user visible", () => {
    const records: RecordInput[] = [
      userRecord("u0", "first request", "user"),
      ...stepRecords(0),
      ...stepRecords(1),
      ...stepRecords(2),
      ...stepRecords(3),
      ...stepRecords(4),
    ];
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 1, rid(2), "zero summary");
    leaf(ops, "n1", 2, 3, rid(4), "one summary");
    merge(ops, "n0-1", "n0", "n1", 0, 3, 2, rid(4), "pair summary");
    const state = restore(events, ops);
    state.protectedUsers = [];
    state.visible = viewOf(state, "n0-1");
    const user = events.findIndex(event => event.ids[0] === "u0");
    expect(eventCoverage(events, state)[user]).toBeUndefined();
    expect(searchContext(state, events, "first request")).toBe(prompts.noResults);
    expect(decompress(state, events, "n0-1")).not.toContain("first request");
    expect(decompress(state, events, "g0")).toContain("first request");
  });

  test("handles a g7 user once across s0-3 and s4-6", () => {
    const records: RecordInput[] = [];
    for (let index = 0; index < 12; index += 1) {
      if (index === 7) records.push(userRecord("u0", "one request", "user"));
      records.push(...stepRecords(index));
    }
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 3, rid(4), "zero three");
    leaf(ops, "n1", 4, 6, rid(7), "four six");
    leaf(ops, "n2", 7, 8, rid(9), "seven eight");
    leaf(ops, "n3", 9, 10, rid(11), "nine ten");
    merge(ops, "n0-1", "n0", "n1", 0, 6, 2, rid(7), "left pair");
    merge(ops, "n2-3", "n2", "n3", 7, 10, 2, rid(11), "right pair");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1", "n2-3");
    const userIndex = events.findIndex(event => event.ids[0] === "u0");
    expect(events[userIndex]!.step).toBe(7);
    expect(eventCoverage(events, state)[userIndex]).toBeUndefined();
    expect(searchContext(state, events, "one request")).toBe(prompts.noResults);
    expect(decompress(state, events, "n2-3")).not.toContain("one request");
    expect(decompress(state, events, "g7")).toContain("one request");
  });

  test("restores an L2 leading gap but excludes the first user message", () => {
    const { events, ops } = twelveUsers();
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1", "n2-3");
    const left = decompress(state, events, "n0-1");
    expect(left).toContain("[developer]\nsession preamble");
    expect(left).not.toContain("user message 0");
    expect(left).toContain("user message 1");
    expect(left.indexOf("session preamble")).toBeLessThan(left.indexOf("zero summary"));
    expect(left.indexOf("zero summary")).toBeLessThan(left.indexOf("user message 1"));
    expect(left.indexOf("user message 1")).toBeLessThan(left.indexOf("one summary"));

    const right = decompress(state, events, "n2-3");
    expect(right.indexOf("user message 2")).toBeLessThan(right.indexOf("two summary"));
    expect(right.indexOf("two summary")).toBeLessThan(right.indexOf("user message 3"));
    expect(right.indexOf("user message 3")).toBeLessThan(right.indexOf("three summary"));

    expect(decompress(state, events, "g0")).toContain("user message 0");
    expect(decompress(state, events, "g1")).toContain("user message 1");
  });

  test("keeps the first true user out of a later L2 leading gap", () => {
    const records: RecordInput[] = [];
    for (let index = 0; index < 8; index += 1) {
      if (index === 4) records.push(userRecord("u0", "first request", "user"));
      records.push(...stepRecords(index));
    }
    records.push(...stepRecords(8));
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 1, rid(2), "zero summary");
    leaf(ops, "n1", 2, 3, rid(4), "one summary");
    leaf(ops, "n2", 4, 5, rid(6), "two summary");
    leaf(ops, "n3", 6, 7, rid(8), "three summary");
    merge(ops, "n0-1", "n0", "n1", 0, 3, 2, rid(4), "left pair");
    merge(ops, "n2-3", "n2", "n3", 4, 7, 2, rid(8), "right pair");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1", "n2-3");
    const userIndex = events.findIndex(event => event.ids[0] === "u0");
    expect(eventCoverage(events, state)[userIndex]).toBeUndefined();
    expect(decompress(state, events, "n2-3")).not.toContain("first request");
    expect(decompress(state, events, "g4")).toContain("first request");
  });

  test("keeps the first true user out of an L2 right boundary", () => {
    const records: RecordInput[] = [];
    for (let index = 0; index < 4; index += 1) {
      if (index === 2) records.push(userRecord("u0", "first request", "user"));
      records.push(...stepRecords(index));
    }
    records.push(...stepRecords(4));
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 1, rid(2), "zero summary");
    leaf(ops, "n1", 2, 3, rid(4), "one summary");
    merge(ops, "n0-1", "n0", "n1", 0, 3, 2, rid(4), "parent summary");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1");
    const text = decompress(state, events, "n0-1");
    expect(text).not.toContain("first request");
    expect(text).toContain("zero summary");
    expect(text).toContain("one summary");
    expect(decompress(state, events, "g2")).toContain("first request");
  });

  test("lets a new higher parent restore only its two direct child summaries", () => {
    const records: RecordInput[] = [
      harnessRecord("h0", "session preamble", "developer"),
      userRecord("u0", "first request", "user"),
      ...stepRecords(0),
      ...stepRecords(1),
      ...stepRecords(2),
      ...stepRecords(3),
      userRecord("u4", "later request", "user"),
      ...stepRecords(4),
      ...stepRecords(5),
      ...stepRecords(6),
      ...stepRecords(7),
      ...stepRecords(8),
    ];
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 1, rid(2), "zero summary");
    leaf(ops, "n1", 2, 3, rid(4), "one summary");
    leaf(ops, "n2", 4, 5, rid(6), "two summary");
    leaf(ops, "n3", 6, 7, rid(8), "three summary");
    merge(ops, "n0-1", "n0", "n1", 0, 3, 2, rid(4), "left pair");
    merge(ops, "n2-3", "n2", "n3", 4, 7, 2, rid(8), "right pair");
    merge(ops, "n0-3", "n0-1", "n2-3", 0, 7, 3, rid(8), "higher");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-3");
    const text = decompress(state, events, "n0-3");
    expect(text).not.toContain("session preamble");
    expect(text).not.toContain("first request");
    expect(text).not.toContain("later request");
    expect(text).toContain("left pair");
    expect(text).toContain("right pair");
    expect(text.indexOf("left pair")).toBeLessThan(text.indexOf("right pair"));
  });
});

describe("decompress", () => {
  test("returns a leaf's original steps in order", () => {
    const events = timeline(20);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 2, rid(5), "summary only");
    const state = restore(events, ops);
    const text = decompress(state, events, "n0");
    expect(text).toContain(body(0));
    expect(text).toContain(body(1));
    expect(text).toContain(body(2));
    expect(text.indexOf(body(0))).toBeLessThan(text.indexOf(body(1)));
    expect(text.indexOf(body(1))).toBeLessThan(text.indexOf(body(2)));
    expect(text).not.toContain("summary only");
  });

  test("returns a parent's child summaries with the user message between them", () => {
    const records: RecordInput[] = [userRecord("ufirst", "original request", "user")];
    for (let index = 0; index < 4; index += 1) {
      records.push(...stepRecords(index));
      if (index === 1) records.push(userRecord("u0", "keep the old endpoint", "user"));
    }
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 1, rid(2), "zero summary");
    leaf(ops, "n1", 2, 3, rid(3), "one summary");
    merge(ops, "n0-1", "n0", "n1", 0, 3, 2, rid(3), "parent summary");
    const state = restore(events, ops);
    const text = decompress(state, events, "n0-1");
    expect(text).toContain("[n0 | s0-1]");
    expect(text).toContain("[n1 | s2-3]");
    expect(text).toContain("zero summary");
    expect(text).toContain("one summary");
    expect(text).toContain("[user]\nkeep the old endpoint");
    expect(text).not.toContain("original request");
    expect(text.indexOf("zero summary")).toBeLessThan(text.indexOf("keep the old endpoint"));
    expect(text.indexOf("keep the old endpoint")).toBeLessThan(text.indexOf("one summary"));
    expect(text).not.toContain(body(0));

    const seen: HistoryEvent[] = [];
    decompress(state, events, "n0-1", event => seen.push(event));
    expect(seen.map(event => event.ids[0])).toEqual(["u0"]);
    expect(seen[0]!.kind).toBe("user");
  });

  test("returns original steps across a user message for a step range", () => {
    const records: RecordInput[] = [
      ...stepRecords(0),
      ...stepRecords(1),
      userRecord("u0", "new requirement"),
      ...stepRecords(2),
      ...stepRecords(3),
    ];
    const events = groupEvents(records);
    const state = restore(events, []);
    const text = decompress(state, events, "s1-2");
    expect(text.indexOf(body(1))).toBeLessThan(text.indexOf("new requirement"));
    expect(text.indexOf("new requirement")).toBeLessThan(text.indexOf(body(2)));
    expect(text).not.toContain(body(0));
    expect(text).not.toContain(body(3));
  });

  test("returns a single step without its neighbouring gap messages", () => {
    const records: RecordInput[] = [];
    for (let index = 0; index < 3; index += 1) {
      if (index > 0) records.push(harnessRecord(`h${index}`, `note ${index}`));
      records.push(...stepRecords(index));
    }
    const events = groupEvents(records);
    const state = restore(events, []);
    const single = decompress(state, events, "s1");
    expect(single).toContain(body(1));
    expect(single).not.toContain("note 1");
    expect(single).not.toContain("note 2");
    expect(single).not.toContain(body(0));
    expect(single).not.toContain(body(2));
  });

  test("returns every message in a gap in order and nothing else", () => {
    const records: RecordInput[] = [
      ...stepRecords(0),
      ...stepRecords(1),
      ...stepRecords(2),
      ...stepRecords(3),
      ...stepRecords(4),
      ...stepRecords(5),
      harnessRecord("h0", "harness note"),
      userRecord("u0", "user message"),
      ...stepRecords(6),
    ];
    const events = groupEvents(records);
    const state = restore(events, []);
    const text = decompress(state, events, "g6");
    expect(text.startsWith("harness note")).toBe(true);
    expect(text).toContain("harness note");
    expect(text).toContain("user message");
    expect(text.indexOf("harness note")).toBeLessThan(text.indexOf("user message"));
    expect(text).not.toContain(body(5));
    expect(text).not.toContain(body(6));
  });

  test("labels gap messages by role without labeling steps or search hits", () => {
    const records: RecordInput[] = [
      ...stepRecords(0),
      ...stepRecords(1),
      ...stepRecords(2),
      ...stepRecords(3),
      ...stepRecords(4),
      ...stepRecords(5),
      userRecord("u0", "the rollout needs approval", "user"),
      harnessRecord("h0", "the rollout must stay reversible", "developer"),
      ...stepRecords(6),
    ];
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 6, rid(6), "gap coverage");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0");
    expect(decompress(state, events, "g6")).toBe(
      "[user]\nthe rollout needs approval\n\n[developer]\nthe rollout must stay reversible",
    );

    const span = decompress(state, events, "s5-6");
    expect(span.startsWith(body(5))).toBe(true);
    expect(span.indexOf(body(5))).toBeLessThan(span.indexOf("[user]"));
    expect(span.indexOf("[user]")).toBeLessThan(span.indexOf("[developer]"));
    expect(span.indexOf("[developer]")).toBeLessThan(span.indexOf(body(6)));

    const hit = searchContext(state, events, "rollout");
    expect(labelsIn(hit)).toEqual(["g6"]);
    expect(hit).toBe(prompts.searchHit("g6", "developer", "the rollout must stay reversible"));
    expect(hit).not.toContain("needs approval");
  });

  test("returns the initial gap before the first step", () => {
    const records: RecordInput[] = [
      harnessRecord("h0", "session instructions"),
      userRecord("u0", "first request"),
      ...stepRecords(0),
    ];
    const events = groupEvents(records);
    const state = restore(events, []);
    const text = decompress(state, events, "g0");
    expect(text).toContain("session instructions");
    expect(text).toContain("first request");
    expect(text).not.toContain(body(0));
  });

  test("reports an empty gap", () => {
    const events = timeline(10);
    const state = restore(events, []);
    expect(() => decompress(state, events, "g3")).toThrow(prompts.errors.emptyGap);
  });

  test("still returns a leaf after it was merged away", () => {
    const events = timeline(20);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "zero");
    leaf(ops, "n1", 5, 9, rid(10), "one");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(15), "both");
    const state = restore(events, ops);
    expect(decompress(state, events, "n0")).toContain(body(0));
    expect(decompress(state, events, "n0-1")).toContain("zero");
    expect(state.nodes.size).toBe(3);
  });

  test("throws for unknown nodes and invalid targets without mutating the state", () => {
    const events = timeline(10);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 2, rid(5), "zero");
    const state = restore(events, ops);
    const before = state.nodes.size;
    for (const target of ["n9", "s99", "s5-3", "garbage", "e3"]) {
      expect(() => decompress(state, events, target)).toThrow();
    }
    expect(state.nodes.size).toBe(before);
    expect(() => decompress(state, events, "")).toThrow(prompts.errors.emptyTarget);
  });
});

describe("searchContext", () => {
  test("labels hits with the source of each tool batch slice lazily", () => {
    const assistant = assistantRecord(rid(0), "assistant body", { calls: ["t0", "t1"] });
    assistant.search = () => [{ source: "assistant", text: "alpha slice" }];
    let toolSearches = 0;
    const first = toolRecord("t0-result", "t0", "first");
    first.search = () => {
      toolSearches += 1;
      return [{ source: "read a.txt:1-2", text: "beta slice" }];
    };
    const second = toolRecord("t1-result", "t1", "second");
    second.search = () => [{ source: "bash", text: "gamma slice" }];
    const events = groupEvents([assistant, first, second, ...stepRecords(1)]);
    expect(toolSearches).toBe(0);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 0, rid(1), "visible");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0");

    expect(searchContext(state, events, "alpha")).toBe(
      prompts.searchHit("s0", "assistant", "alpha slice"),
    );
    expect(searchContext(state, events, "beta")).toBe(
      prompts.searchHit("s0", "read a.txt:1-2", "beta slice"),
    );
    expect(searchContext(state, events, "gamma")).toBe(
      prompts.searchHit("s0", "bash", "gamma slice"),
    );
    expect(toolSearches).toBeGreaterThan(0);
  });

  test("uses the first matching slice per event and falls back to record roles", () => {
    const assistant = assistantRecord(rid(0), "assistant fallback", { calls: ["t0"] });
    assistant.search = () => [
      { source: "first slice", text: "duplicate marker first" },
      { source: "second slice", text: "duplicate marker second" },
    ];
    const tool = toolRecord("t0-result", "t0", "tool fallback");
    const records: RecordInput[] = [
      assistant,
      tool,
      userRecord("u0", "user fallback", "user"),
      harnessRecord("h0", "developer fallback", "developer"),
      harnessRecord("h1", "other fallback"),
      ...stepRecords(1, { text: "second step fallback" }),
      ...stepRecords(2, { text: "third step" }),
    ];
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 1, rid(2), "visible");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0");

    expect(searchContext(state, events, "duplicate marker second")).toBe(
      prompts.searchHit("s0", "second slice", "duplicate marker second"),
    );
    expect(searchContext(state, events, "duplicate marker")).toBe(
      prompts.searchHit("s0", "first slice", "duplicate marker first"),
    );
    expect(searchContext(state, events, "tool fallback")).toBe(
      prompts.searchHit("s0", "toolResult", "tool fallback"),
    );
    expect(searchContext(state, events, "user fallback")).toBe(prompts.noResults);
    expect(searchContext(state, events, "developer fallback")).toBe(
      prompts.searchHit("g1", "developer", "developer fallback"),
    );
    expect(searchContext(state, events, "other fallback")).toBe(
      prompts.searchHit("g1", "other", "other fallback"),
    );
    expect(searchContext(state, events, "second step fallback")).toBe(
      prompts.searchHit("s1", "assistant", "second step fallback"),
    );
  });

  test("keeps a 200-code-point excerpt independent of the source label", () => {
    const keyword = "needle";
    const text = `${"𠮷".repeat(300)}${keyword}${"𠀀".repeat(300)}`;
    const short = assistantRecord(rid(0), "first");
    short.search = () => [{ source: "read a", text }];
    const long = assistantRecord(rid(1), "second");
    long.search = () => [{ source: "read src/session.ts:120-350", text }];
    const events = groupEvents([short, long, ...stepRecords(2)]);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 1, rid(2), "visible");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0");

    const lines = searchContext(state, events, keyword).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]!.startsWith("s1 [read src/session.ts:120-350]: ")).toBe(true);
    expect(lines[1]!.startsWith("s0 [read a]: ")).toBe(true);
    const shortExcerpt = excerptIn(lines[1]!);
    const longExcerpt = excerptIn(lines[0]!);
    expect(shortExcerpt).toBe(longExcerpt);
    expect(Array.from(shortExcerpt)).toHaveLength(200);
    expect(shortExcerpt.startsWith("…")).toBe(true);
    expect(shortExcerpt.endsWith("…")).toBe(true);
    expect([...shortExcerpt].filter(char => char === "…")).toHaveLength(2);
  });

  test("returns covered step hits from newest to oldest with step labels", () => {
    const records: RecordInput[] = [];
    for (let index = 0; index < 5; index += 1) {
      records.push(...stepRecords(index, { text: index % 2 === 0 ? "alpha" : "beta" }));
    }
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(4), "visible leaf");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0");
    expect(labelsIn(searchContext(state, events, "alpha"))).toEqual(["s4", "s2", "s0"]);
    expect(searchContext(state, events, "Alpha")).toBe(prompts.noResults);
    expect(searchContext(state, events, "visible leaf")).toBe(prompts.noResults);
  });

  test("returns nothing when the displayed history is entirely raw", () => {
    let reads = 0;
    const records: RecordInput[] = [
      {
        id: rid(0),
        kind: "assistant",
        read: () => {
          reads += 1;
          return "raw first";
        },
      },
      userRecord("u0", "raw gap note"),
      {
        id: rid(1),
        kind: "assistant",
        read: () => {
          reads += 1;
          return "raw second";
        },
      },
    ];
    const events = groupEvents(records);
    const state = restore(events, []);
    for (const keyword of ["raw first", "raw gap note", "raw second"]) {
      expect(searchContext(state, events, keyword)).toBe(prompts.noResults);
    }
    expect(reads).toBe(0);
  });

  test("does not search summary nodes whose originals are still displayed raw", () => {
    const events = timeline(20);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "stored original phrase");
    leaf(ops, "n1", 5, 9, rid(10), "shown leaf phrase");
    leaf(ops, "n2", 10, 14, rid(15), "suffix summary phrase");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n1");
    expect(searchContext(state, events, "stored original phrase")).toBe(prompts.noResults);
    expect(searchContext(state, events, "suffix summary phrase")).toBe(prompts.noResults);
    expect(searchContext(state, events, body(2))).toBe(prompts.noResults);
    expect(searchContext(state, events, "shown leaf phrase")).toBe(prompts.noResults);
    expect(labelsIn(searchContext(state, events, body(7)))).toEqual(["s7"]);
    expect(searchContext(state, events, body(12))).toBe(prompts.noResults);
  });

  test("finds hidden descendants and covered originals under a displayed parent", () => {
    const events = timeline(30);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "leaf zero");
    leaf(ops, "n1", 5, 9, rid(10), "leaf one");
    leaf(ops, "n2", 10, 14, rid(15), "leaf two");
    leaf(ops, "n3", 15, 19, rid(20), "leaf three");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11), "left body");
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(21), "right body");
    merge(ops, "n0-3", "n0-1", "n2-3", 0, 19, 3, rid(22), "root body");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-3");
    expect(labelsIn(searchContext(state, events, "leaf zero"))).toEqual(["n0"]);
    expect(labelsIn(searchContext(state, events, "leaf two"))).toEqual(["n2"]);
    expect(labelsIn(searchContext(state, events, "left body"))).toEqual(["n0-1"]);
    expect(labelsIn(searchContext(state, events, "right body"))).toEqual(["n2-3"]);
    expect(searchContext(state, events, "root body")).toBe(prompts.noResults);
    for (const step of [2, 7, 12, 17]) {
      expect(labelsIn(searchContext(state, events, body(step)))).toEqual([`s${step}`]);
    }
    expect(searchContext(state, events, body(25))).toBe(prompts.noResults);
  });

  test("does not search ancestors above displayed summaries", () => {
    const events = timeline(30);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "leaf zero");
    leaf(ops, "n1", 5, 9, rid(10), "leaf one");
    leaf(ops, "n2", 10, 14, rid(15), "leaf two");
    leaf(ops, "n3", 15, 19, rid(20), "leaf three");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11), "left parent");
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(21), "right parent");
    merge(ops, "n0-3", "n0-1", "n2-3", 0, 19, 3, rid(22), "root body");
    const state = restore(events, ops);

    state.visible = viewOf(state, "n0-1", "n2-3");
    expect(labelsIn(searchContext(state, events, "leaf zero"))).toEqual(["n0"]);
    expect(labelsIn(searchContext(state, events, "leaf two"))).toEqual(["n2"]);
    expect(labelsIn(searchContext(state, events, "leaf three"))).toEqual(["n3"]);
    expect(searchContext(state, events, "left parent")).toBe(prompts.noResults);
    expect(searchContext(state, events, "root body")).toBe(prompts.noResults);
    for (const step of [2, 7, 12, 17]) {
      expect(labelsIn(searchContext(state, events, body(step)))).toEqual([`s${step}`]);
    }

    state.visible = viewOf(state, "n0-1", "n2");
    expect(labelsIn(searchContext(state, events, "leaf zero"))).toEqual(["n0"]);
    expect(searchContext(state, events, "leaf two")).toBe(prompts.noResults);
    expect(searchContext(state, events, "leaf three")).toBe(prompts.noResults);
    expect(searchContext(state, events, "right parent")).toBe(prompts.noResults);
    expect(searchContext(state, events, "root body")).toBe(prompts.noResults);
    for (const step of [15, 17, 19]) {
      expect(searchContext(state, events, body(step))).toBe(prompts.noResults);
    }
    expect(labelsIn(searchContext(state, events, body(12)))).toEqual(["s12"]);
  });

  test("finds hidden child summaries and the latest revision text", () => {
    const events = timeline(20);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "release freeze");
    leaf(ops, "n1", 5, 9, rid(10), "hidden detail phrase");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11), "merged without the phrase");
    const state = restore(events, ops);
    const view = viewOf(state, "n0-1");
    state.visible = view;
    expect(labelsIn(searchContext(state, events, "hidden detail"))).toEqual(["n1"]);
    expect(searchContext(state, events, "merged without")).toBe(prompts.noResults);
    expect(labelsIn(searchContext(state, events, "release freeze"))).toEqual(["n0"]);

    const { next } = run(ops, events, rid(15), [
      { callId: "fix", source: "n1", summary: "hidden detail phrase revised", revision: true },
    ]);
    next.visible = view;
    expect(labelsIn(searchContext(next, events, "detail phrase revised"))).toEqual(["n1"]);
  });

  test("excludes a revised displayed summary before and after a rebuild", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "zero draft");
    leaf(ops, "n1", 5, 9, rid(10), "one draft");
    leaf(ops, "n2", 10, 14, rid(15), "two draft");
    leaf(ops, "n3", 15, 19, rid(20), "three draft");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11), "left draft");
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(21), "right draft");
    merge(ops, "n0-3", "n0-1", "n2-3", 0, 19, 3, rid(22), "root body");
    const state = restore(events, ops);
    const view = viewOf(state, "n0-1");
    state.visible = view;
    const { next } = run(ops, events, rid(25), [
      { callId: "fix", source: "n0-1", summary: "left corrected", revision: true },
    ]);

    next.visible = view;
    expect(searchContext(next, events, "left corrected")).toBe(prompts.noResults);
    expect(searchContext(next, events, "left draft")).toBe(prompts.noResults);
    expect(decompress(next, events, "n0-3")).toContain("left corrected");
    expect(decompress(next, events, "n0-3")).not.toContain("left draft");
    expect(labelsIn(searchContext(next, events, body(2)))).toEqual(["s2"]);
    expect(labelsIn(searchContext(next, events, "zero draft"))).toEqual(["n0"]);
    expect(labelsIn(searchContext(next, events, "one draft"))).toEqual(["n1"]);

    next.visible = viewOf(next, "n0-1");
    expect(searchContext(next, events, "left corrected")).toBe(prompts.noResults);
    expect(searchContext(next, events, "left draft")).toBe(prompts.noResults);
    expect(decompress(next, events, "n0-3")).toContain("left corrected");
    expect(labelsIn(searchContext(next, events, "zero draft"))).toEqual(["n0"]);
    expect(labelsIn(searchContext(next, events, "one draft"))).toEqual(["n1"]);

    next.visible = viewOf(next, "n0-3");
    expect(labelsIn(searchContext(next, events, "left corrected"))).toEqual(["n0-1"]);
    expect(searchContext(next, events, "left draft")).toBe(prompts.noResults);
  });

  test("keeps gaps between adjacent displayed ranges visible", () => {
    const records: RecordInput[] = [];
    records.push(userRecord("u0", "boundary zero"));
    for (let index = 0; index <= 2; index += 1) records.push(...stepRecords(index));
    records.push(harnessRecord("h1", "inside three", "developer"));
    for (let index = 3; index <= 4; index += 1) records.push(...stepRecords(index));
    records.push(harnessRecord("h2", "boundary five", "developer"));
    for (let index = 5; index <= 7; index += 1) records.push(...stepRecords(index));
    records.push(harnessRecord("h0", "inside eight", "developer"));
    for (let index = 8; index <= 9; index += 1) records.push(...stepRecords(index));
    records.push(userRecord("u3", "boundary ten"));
    records.push(...stepRecords(10));
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "first leaf");
    leaf(ops, "n1", 5, 9, rid(10), "second leaf");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0", "n1");
    expect(labelsIn(searchContext(state, events, "inside three"))).toEqual(["g3"]);
    expect(labelsIn(searchContext(state, events, "inside eight"))).toEqual(["g8"]);
    for (const keyword of ["boundary zero", "boundary five", "boundary ten"]) {
      expect(searchContext(state, events, keyword)).toBe(prompts.noResults);
    }
  });

  test("returns each hidden source even when two summaries share the text", () => {
    const events = timeline(20);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "duplicate phrase");
    leaf(ops, "n1", 5, 9, rid(10), "duplicate phrase");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11), "parent text");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1");
    expect(labelsIn(searchContext(state, events, "duplicate phrase")).sort()).toEqual(["n0", "n1"]);
  });

  test("pages only hidden hits", () => {
    const records = Array.from({ length: 20 }, (_, index) =>
      stepRecords(index, { text: `hit number ${index}` }),
    ).flat();
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "hidden");
    leaf(ops, "n1", 5, 9, rid(10), "hidden");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11), "hidden");
    leaf(ops, "n2", 10, 11, rid(12), "hidden");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1", "n2");
    const labels = (page: number) => labelsIn(searchContext(state, events, "hit", page));
    expect(labels(1)).toEqual(["s11", "s10", "s9", "s8", "s7", "s6", "s5", "s4", "s3", "s2"]);
    expect(labels(2)).toEqual(["s1", "s0"]);
    expect(labels(3)).toEqual([]);
    expect(searchContext(state, events, "hit", 3)).toBe(prompts.noResults);
  });

  test("splits a step from same-end summaries across pages after filtering", () => {
    const records: RecordInput[] = Array.from({ length: 25 }, (_, index) =>
      stepRecords(index, { text: index >= 10 ? `split hit ${index}` : body(index) }),
    ).flat();
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 7, rid(8), "other zero");
    leaf(ops, "n1", 8, 10, rid(11), "split child");
    merge(ops, "n0-1", "n0", "n1", 0, 10, 2, rid(12), "split parent");
    leaf(ops, "n2", 11, 15, rid(16), "other middle");
    leaf(ops, "n3", 16, 19, rid(20), "other right");
    merge(ops, "n2-3", "n2", "n3", 11, 19, 2, rid(21), "other half");
    merge(ops, "n0-3", "n0-1", "n2-3", 0, 19, 3, rid(24), "split visible summary");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-3");
    const labels = (page: number) => labelsIn(searchContext(state, events, "split", page));
    expect(labels(1)).toEqual([
      "s19", "s18", "s17", "s16", "s15", "s14", "s13", "s12", "s11", "s10",
    ]);
    expect(labels(2)).toEqual(["n1", "n0-1"]);
    expect(searchContext(state, events, "split", 3)).toBe(prompts.noResults);
  });

  test("does not read originals still visible in the displayed history", () => {
    const records: RecordInput[] = Array.from({ length: 15 }, (_, index) => ({
      id: rid(index),
      kind: "assistant" as const,
      read: () => {
        if (index >= 10) throw new Error("visible original read");
        return body(index);
      },
    }));
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "hidden phrase");
    leaf(ops, "n1", 5, 9, rid(10), "other");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11), "parent summary");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1");
    expect(labelsIn(searchContext(state, events, "hidden phrase"))).toEqual(["n0"]);
  });

  test("matches literally, case-sensitively, and keeps astral characters intact", () => {
    const keyword = "𠮷暂停上线𠀀";
    const text = `${"𠮷".repeat(200)}${keyword}${"𠀀".repeat(200)}`;
    const records = [
      ...stepRecords(0, { text: "a.b marker" }),
      ...stepRecords(1, { text: "axb marker" }),
      ...stepRecords(2, { text }),
    ];
    const events = groupEvents(records);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 2, rid(2), "summary text");
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0");
    expect(labelsIn(searchContext(state, events, "."))).toEqual(["s0"]);
    expect(searchContext(state, events, "Marker")).toBe(prompts.noResults);

    const output = searchContext(state, events, keyword);
    const line = output.split("\n").find(item => item.includes(keyword))!;
    expect(line.startsWith("s2 [assistant]: …")).toBe(true);
    const excerpt = excerptIn(line);
    expect(Array.from(excerpt)).toHaveLength(200);
    expect(excerpt.endsWith("…")).toBe(true);
    expect([...excerpt].filter(char => char === "…")).toHaveLength(2);
    for (const char of [...excerpt]) {
      const code = char.codePointAt(0)!;
      expect(code >= 0xd800 && code <= 0xdfff).toBe(false);
    }
  });

  test("rejects invalid keywords and pages without mutating the state", () => {
    const events = timeline(3);
    const state = restore(events, []);
    expect(() => searchContext(state, events, "")).toThrow();
    expect(() => searchContext(state, events, "content", 0)).toThrow();
    expect(() => searchContext(state, events, "content", -2)).toThrow();
    expect(state.nodes.size).toBe(0);
  });
});

describe("renderSummary and status", () => {
  test("renders lowercase node headers with step ranges", () => {
    const leafNode: SummaryNode = { id: "n0", start: 0, end: 5, level: 1, summary: "leaf body" };
    const parentNode: SummaryNode = {
      id: "n0-1",
      start: 0,
      end: 9,
      level: 2,
      summary: "parent body",
      children: ["n0", "n1"],
    };
    expect(renderSummary(leafNode)).toBe("[n0 | s0-5]\n\nleaf body");
    expect(renderSummary(parentNode)).toBe("[n0-1 | s0-9]\n\nparent body");
  });

  test("reports usage, display budget and the next compression position", () => {
    const events = timeline(30, index => (index === 29 ? 142356 : undefined));
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    leaf(ops, "n1", 5, 9, rid(10));
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(11));
    leaf(ops, "n2", 10, 14, rid(15));
    const state = restore(events, ops);
    state.visible = [state.nodes.get("n0-1")!, state.nodes.get("n2")!];
    const output = status(state);
    expect(output).toBe([
      `${prompts.contextLabel} 142,356 ${prompts.tokenUnit}`,
      `${prompts.visibleSummariesLabel} 2`,
      `${prompts.nextStepLabel} s15`,
      `${prompts.nextLeafLabel} n3`,
      "",
      prompts.predictedLabel(3),
      prompts.merge("n2", "n3"),
    ].join("\n"));
    expect(output).not.toContain("<context-reminder>");
    expect(output).not.toContain(prompts.hint);
  });

  test("wraps periodic and staged reminders with their own hint", () => {
    const state = restore(timeline(5), []);
    state.tokens = 5;
    const plain = status(state);
    expect(plain).toBe([
      `${prompts.contextLabel} 5 ${prompts.tokenUnit}`,
      `${prompts.visibleSummariesLabel} 0`,
      `${prompts.nextStepLabel} s0`,
      `${prompts.nextLeafLabel} n0`,
    ].join("\n"));

    const periodic = status(state, "periodic");
    expect(periodic).toBe(
      `<context-reminder>\n${plain}\n\n${prompts.hint}\n</context-reminder>`,
    );

    const reminder = status(state, {
      stage: 2,
      forceThreshold: 192_000,
      estimatedTokens: 160_000,
    });
    expect(reminder).toBe(
      "<context-reminder>\n" +
        [
          `${prompts.contextLabel} 160,000 ${prompts.tokenUnit}`,
          `${prompts.visibleSummariesLabel} 0`,
          `${prompts.nextStepLabel} s0`,
          `${prompts.nextLeafLabel} n0`,
        ].join("\n") +
        `\n\n${prompts.rebuildHint(2, 192_000)}\n</context-reminder>`,
    );
    expect(reminder).not.toContain(prompts.hint);
    expect(reminder).not.toContain(prompts.rebuildHint(1, 192_000));
  });

  test("separates remaining merges from the next leaf's preview", () => {
    const events = timeline(30);
    const ops: Operation[] = [];
    for (let index = 0; index < 5; index += 1) {
      leaf(ops, `n${index}`, index * 5, index * 5 + 4, rid(index * 5 + 5));
    }
    const state = restore(events, ops);
    const output = status(state);
    const first = prompts.merge("n0", "n1");
    const second = prompts.merge("n2", "n3");
    const preview = prompts.merge("n4", "n5");
    expect(output).toBe([
      `${prompts.contextLabel} 0 ${prompts.tokenUnit}`,
      `${prompts.visibleSummariesLabel} 0`,
      `${prompts.nextStepLabel} s25`,
      `${prompts.nextLeafLabel} n5`,
      "",
      prompts.pendingLabel,
      first,
      second,
      "",
      prompts.predictedLabel(5),
      preview,
    ].join("\n"));
    expect(output.indexOf(first)).toBeLessThan(output.indexOf(second));
    expect(output.indexOf(prompts.predictedLabel(5))).toBeGreaterThan(
      output.lastIndexOf(second),
    );
    expect(output.split(first)).toHaveLength(2);
    expect(output.split(second)).toHaveLength(2);
    expect(output.split(preview)).toHaveLength(2);
    expect(output.split(prompts.pendingLabel)).toHaveLength(2);
    expect(output.split(prompts.predictedLabel(5))).toHaveLength(2);
    expect(output).not.toContain("n0-1");
    expect(output).not.toContain("n2-3");
    expect(output).not.toContain("n4-5");
    expect(output).not.toContain("ctx_note");
    expect(output).not.toContain("→");
  });

  test("shows a predicted leaf pair without a pending section", () => {
    const events = timeline(20);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    leaf(ops, "n1", 5, 9, rid(10));
    leaf(ops, "n2", 10, 14, rid(15));
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(10));
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1", "n2");
    const output = status(state);
    expect(output).not.toContain(prompts.pendingLabel);
    const preview = prompts.merge("n2", "n3");
    expect(output).toContain(`\n\n${prompts.predictedLabel(3)}\n${preview}`);
    expect(output.split(preview)).toHaveLength(2);
    expect(output).not.toContain("\n\n\n");
    expect(output).not.toContain("n2-3");

    const periodic = status(state, "periodic");
    expect(periodic).toContain(preview);
    expect(periodic).not.toContain(prompts.mergeHint);
  });

  test("reports a higher merge when the visible budget needs it and omits it from the preview", () => {
    const events = timeline(21);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5));
    leaf(ops, "n1", 5, 9, rid(10));
    leaf(ops, "n2", 10, 14, rid(15));
    leaf(ops, "n3", 15, 19, rid(20));
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(10));
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(20));
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1", "n2-3");
    state.visibleBudget = 1;
    const output = status(state);
    const higher = prompts.merge("n0-1", "n2-3");
    expect(output).toContain(`${prompts.pendingLabel}\n${higher}`);
    expect(output.split(higher)).toHaveLength(2);
    expect(output).not.toContain(prompts.predictedLabel(state.nextLeaf));
    expect(output).not.toContain("n0-3");

    state.visibleBudget = 2;
    const relaxed = status(state);
    expect(relaxed).not.toContain(prompts.pendingLabel);
    expect(relaxed.split(prompts.predictedLabel(state.nextLeaf))).toHaveLength(2);
    const preview = relaxed.slice(relaxed.indexOf(prompts.predictedLabel(state.nextLeaf)));
    expect(preview).toContain(higher);
    expect(preview.split(higher)).toHaveLength(2);
    expect(relaxed).not.toContain("n0-3");
  });

  test("lists pending leaf and higher merges in order", () => {
    const events = timeline(200);
    const ops: Operation[] = [];
    for (let index = 0; index < 8; index += 1) {
      leaf(ops, `n${index}`, index * 5, index * 5 + 4, rid(index * 5 + 5));
    }
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(10));
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(20));
    merge(ops, "n4-5", "n4", "n5", 20, 29, 2, rid(30));
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1", "n2-3", "n4-5", "n6", "n7");
    state.visibleBudget = 2;
    const output = status(state);
    expect(output).not.toContain(prompts.predictedLabel(state.nextLeaf));
    const leafMerge = prompts.merge("n6", "n7");
    const higher = prompts.merge("n0-1", "n2-3");
    expect(output).toContain(`${prompts.pendingLabel}\n${leafMerge}\n${higher}`);
    expect(output.indexOf(leafMerge)).toBeLessThan(output.indexOf(higher));
    expect(output.split(leafMerge)).toHaveLength(2);
    expect(output.split(higher)).toHaveLength(2);
    expect(output).not.toContain("n6-7");
    expect(output).not.toContain("n0-3");
    expect(output).not.toContain("ctx_note");
    expect(output).not.toContain("→");
  });

  test("omits merge instructions when no merge is pending or predicted", () => {
    const events = timeline(30);
    const ops: Operation[] = [];
    for (let index = 0; index < 4; index += 1) {
      leaf(ops, `n${index}`, index * 5, index * 5 + 4, rid(index * 5 + 5));
    }
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(10));
    merge(ops, "n2-3", "n2", "n3", 10, 19, 2, rid(20));
    const state = restore(events, ops);
    state.visible = viewOf(state, "n0-1", "n2-3");
    const output = status(state);
    expect(output).not.toContain(prompts.pendingLabel);
    expect(output).not.toContain(prompts.predictedLabel(state.nextLeaf));
    expect(output).not.toContain(prompts.merge("n0", "n1"));
    expect(output).not.toContain(prompts.merge("n2", "n3"));
    expect(output).not.toContain(prompts.merge("n0-1", "n2-3"));
    expect(output).not.toContain("ctx_note");
    expect(output).not.toContain("→");
  });

  test("keeps the staged rebuild reminder after merge instructions", () => {
    const events = timeline(30);
    const ops: Operation[] = [];
    for (let index = 0; index < 4; index += 1) {
      leaf(ops, `n${index}`, index * 5, index * 5 + 4, rid(index * 5 + 5));
    }
    const state = restore(events, ops);
    const output = status(state, {
      stage: 2,
      forceThreshold: 192_000,
      estimatedTokens: 160_000,
    });
    const first = prompts.merge("n0", "n1");
    const second = prompts.merge("n2", "n3");
    expect(output).toContain(`${prompts.pendingLabel}\n${first}\n${second}`);
    expect(output.split(first)).toHaveLength(2);
    expect(output.split(second)).toHaveLength(2);
    expect(output).toContain(prompts.rebuildHint(2, 192_000));
    expect(output.startsWith("<context-reminder>\n")).toBe(true);
    expect(output.endsWith(`\n\n${prompts.rebuildHint(2, 192_000)}\n</context-reminder>`)).toBe(
      true,
    );
  });
});

describe("independent failures and snapshots", () => {
  test("keeps a sibling merge when an independent save fails, then retries", () => {
    const { events, ops } = seededLeaves(4);
    const added: Change[] = [];
    let failOnce = true;
    const save = (op: Change): void => {
      if (failOnce && "node" in op && op.node.id === "n0-1") {
        failOnce = false;
        throw new Error("disk full");
      }
      added.push(op);
    };
    const results = compressBatch(
      restore(events, ops),
      events,
      rid(25),
      [
        { callId: "left", source: ["n0", "n1"], summary: "left" },
        { callId: "right", source: ["n2", "n3"], summary: "right" },
        { callId: "retry", source: ["n0", "n1"], summary: "left" },
      ],
      save,
      tokenizer,
    );
    expect(errorOf(results.get("left"))).toContain("disk full");
    expect(nodeOf(results.get("right")).id).toBe("n2-3");
    expect(nodeOf(results.get("retry")).id).toBe("n0-1");
    expect(createdIds(added)).toEqual(["n2-3", "n0-1"]);
    const next = restore(events, [...ops, ...added]);
    expect(next.nodes.get("n0-1")?.summary).toBe("left");
    next.visible = viewOf(next, "n0-1", "n2-3");
    next.visibleBudget = 1;
    expect(pendingMerges(next)).toEqual([["n0-1", "n2-3", "n0-3"]]);
  });

  test("does not roll back earlier successes for a later invalid call", () => {
    const events = timeline(40);
    const ops: Operation[] = [];
    const { results, added, next } = run(ops, events, rid(30), [
      { callId: "good", source: "s0-4", summary: "zero" },
      { callId: "broken", source: "s9-3", summary: "invalid" },
      { callId: "still-good", source: "s5-9", summary: "one" },
    ]);
    expect(nodeOf(results.get("good")).id).toBe("n0");
    expect(errorOf(results.get("broken")).length).toBeGreaterThan(0);
    expect(nodeOf(results.get("still-good")).id).toBe("n1");
    expect(createdIds(added)).toEqual(["n0", "n1"]);
    expect(next.nextStep).toBe(10);
  });

  test("does not mutate the caller's state snapshot or displayed nodes", () => {
    const events = timeline(30);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "zero");
    const snapshot = restore(events, ops);
    const displayed = snapshot.nodes.get("n0")!;
    snapshot.visible = [displayed];
    const before = decompress(snapshot, events, "n0");

    const added: Change[] = [];
    compressBatch(
      snapshot,
      events,
      rid(25),
      [
        { callId: "leaf", source: "s5-9", summary: "one" },
        { callId: "revise", source: "n0", summary: "corrected", revision: true },
      ],
      op => added.push(op),
      tokenizer,
    );
    expect(snapshot.nodes.size).toBe(1);
    expect(snapshot.nodes.get("n0")?.summary).toBe("zero");
    expect(snapshot.visible.map(node => node.id)).toEqual(["n0"]);
    expect(snapshot.nextLeaf).toBe(1);
    expect(displayed.summary).toBe("zero");
    expect(snapshot.nodes.get("n0")).toBe(displayed);
    expect(before).toContain(body(0));
    expect(before).not.toContain("corrected");
    expect(() => decompress(snapshot, events, "n1")).toThrow();
  });

  test("does not leave a stored operation behind when the save throws", () => {
    const events = timeline(20);
    const stored: Operation[] = [];
    const results = compressBatch(
      restore(events, stored),
      events,
      rid(15),
      [{ callId: "c0", source: "s0-4", summary: "zero" }],
      () => {
        throw new Error("read-only database");
      },
      tokenizer,
    );
    expect(errorOf(results.get("c0"))).toContain("read-only database");
    expect(stored).toHaveLength(0);
    expect(restore(events, stored).nodes.size).toBe(0);
  });
});

describe("compressBatch summary budget", () => {
  test("stores a summary at exactly the 512-token limit unchanged", () => {
    const events = timeline(10);
    const ops: Operation[] = [];
    const summary = summaryWithTokens(512);
    const { results, added, next } = run(ops, events, rid(5), [
      { callId: "exact", source: "s0-4", summary },
    ]);
    expect(nodeOf(results.get("exact")).summary).toBe(summary);
    expect(measuredOf(results.get("exact"))).toEqual({ tokens: 512, exact: true });
    expect(prompts.success("n0", 512, true)).toBe("Saved n0 (512/512 tokens).");
    expect(added).toHaveLength(1);
    expect(next.nodes.get("n0")?.summary).toBe(summary);
    expect(next.nextLeaf).toBe(1);
    expect(next.nextStep).toBe(5);
  });

  test("reports the true token count for a short summary instead of its byte length", () => {
    const events = timeline(10);
    const ops: Operation[] = [];
    const summary = "short";
    const expected = tokenizer.countTokens(summary, "strict");
    expect(expected).toBeLessThan(Buffer.byteLength(summary));
    const { results, next } = run(ops, events, rid(5), [
      { callId: "tiny", source: "s0-4", summary },
    ]);
    const measured = measuredOf(results.get("tiny"));
    expect(measured).toEqual({ tokens: expected, exact: true });
    expect(prompts.success("n0", measured.tokens, measured.exact)).toBe(
      `Saved n0 (${expected}/512 tokens).`,
    );
    expect(next.nodes.get("n0")?.summary).toBe(summary);
  });

  test("accepts a short non-ASCII summary at its true token count", () => {
    const events = timeline(10);
    const ops: Operation[] = [];
    const summary = "要約：日本語の内容";
    const expected = tokenizer.countTokens(summary, "strict");
    expect(expected).toBeLessThan(Buffer.byteLength(summary));
    const { results, next } = run(ops, events, rid(5), [
      { callId: "cjk", source: "s0-4", summary },
    ]);
    const measured = measuredOf(results.get("cjk"));
    expect(measured).toEqual({ tokens: expected, exact: true });
    expect(prompts.success("n0", measured.tokens, measured.exact)).toBe(
      `Saved n0 (${expected}/512 tokens).`,
    );
    expect(next.nodes.get("n0")?.summary).toBe(summary);
  });

  test("keeps the conservative bound when the tokenizer cannot count exactly", () => {
    const events = timeline(10);
    const added: Change[] = [];
    const checker = {
      checkTokenBudget: () => ({ fits: true, tokens: 200, exact: false }),
    };
    const results = compressBatch(
      restore(events, []),
      events,
      rid(5),
      [{ callId: "bound", source: "s0-4", summary: "draft" }],
      op => added.push(op),
      checker,
    );
    expect(measuredOf(results.get("bound"))).toEqual({ tokens: 200, exact: false });
    expect(prompts.success("n0", 200, false)).toBe("Saved n0 (≤200/512 tokens).");
    expect(added).toHaveLength(1);
  });

  test("rejects 513-token and far-over-limit summaries with their actual count and excess", () => {
    const events = timeline(10);
    const ops: Operation[] = [];
    const oneOver = summaryWithTokens(513);
    const farOver = summaryWithTokens(1000);
    const { results, added, next } = run(ops, events, rid(5), [
      { callId: "one-over", source: "s0-4", summary: oneOver },
      { callId: "far-over", source: "s0-4", summary: farOver },
    ]);
    expect(errorOf(results.get("one-over"))).toContain("513/512 tokens");
    expect(errorOf(results.get("far-over"))).toContain("1000/512 tokens");
    expect(errorOf(results.get("one-over"))).not.toContain("1 token over");
    expect(added).toHaveLength(0);
    expect(next.nextLeaf).toBe(0);
    expect(next.nextStep).toBe(0);
  });

  test("does not advance IDs or persist for a rejected summary and still runs valid calls", () => {
    const events = timeline(10);
    const ops: Operation[] = [];
    const summary = "要約：日本語の内容";
    const { results, added, next } = run(ops, events, rid(5), [
      { callId: "too-long", source: "s0-4", summary: summaryWithTokens(513) },
      { callId: "valid", source: "s0-4", summary },
    ]);
    expect(errorOf(results.get("too-long"))).toContain("513/512 tokens");
    expect(nodeOf(results.get("valid")).id).toBe("n0");
    expect(createdIds(added)).toEqual(["n0"]);
    expect(next.nodes.get("n0")?.summary).toBe(summary);
    expect(next.nextLeaf).toBe(1);
    expect(next.nextStep).toBe(5);
  });

  test("keeps a merge pending when its summary is too long and accepts a 512-token retry", () => {
    const { events, ops } = seededLeaves(2);
    const { results, added, next } = run(ops, events, rid(15), [
      { callId: "merge", source: ["n0", "n1"], summary: summaryWithTokens(513) },
    ]);
    expect(errorOf(results.get("merge"))).toContain("513/512 tokens");
    expect(added).toHaveLength(0);
    expect(next.nodes.size).toBe(2);
    expect(pendingMerges(next)).toEqual([["n0", "n1", "n0-1"]]);

    const exact = summaryWithTokens(512);
    const retried = run(ops, events, rid(15), [
      { callId: "retry", source: ["n0", "n1"], summary: exact },
    ]);
    expect(nodeOf(retried.results.get("retry")).id).toBe("n0-1");
    expect(nodeOf(retried.results.get("retry")).summary).toBe(exact);
    expect(measuredOf(retried.results.get("retry"))).toEqual({ tokens: 512, exact: true });
    expect(retried.next.nodes.get("n0-1")?.summary).toBe(exact);
    expect(pendingMerges(retried.next)).toEqual([]);
  });

  test("does not replace the previous text when a revision summary is too long and accepts a 512-token retry", () => {
    const events = timeline(20);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), "zero");
    const { results, added, next } = run(ops, events, rid(10), [
      { callId: "revise", source: "n0", summary: summaryWithTokens(513), revision: true },
    ]);
    expect(errorOf(results.get("revise"))).toContain("513/512 tokens");
    expect(added).toHaveLength(0);
    expect(next.nodes.get("n0")?.summary).toBe("zero");
    expect(next.nextLeaf).toBe(1);

    const exact = summaryWithTokens(512);
    const retried = run(ops, events, rid(15), [
      { callId: "retry", source: "n0", summary: exact, revision: true },
    ]);
    expect(nodeOf(retried.results.get("retry")).id).toBe("n0");
    expect(nodeOf(retried.results.get("retry")).summary).toBe(exact);
    expect(measuredOf(retried.results.get("retry"))).toEqual({ tokens: 512, exact: true });
    expect(retried.next.nodes.get("n0")?.summary).toBe(exact);
  });

  test("restores and reads historical summaries that exceed the limit", () => {
    const events = timeline(20);
    const oversized = summaryWithTokens(1000);
    const ops: Operation[] = [];
    leaf(ops, "n0", 0, 4, rid(5), oversized);
    leaf(ops, "n1", 5, 9, rid(10), "one");
    merge(ops, "n0-1", "n0", "n1", 0, 9, 2, rid(15), "root");
    const state = restore(events, ops);
    expect(state.nodes.get("n0")?.summary).toBe(oversized);
    expect(decompress(state, events, "n0-1")).toContain(oversized);
    const added: Change[] = [];
    const results = compressBatch(
      state,
      events,
      rid(15),
      [{ callId: "revise", source: "n1", summary: "updated", revision: true }],
      op => added.push(op),
      tokenizer,
    );
    expect(nodeOf(results.get("revise")).summary).toBe("updated");
    expect(createdIds(added)).toEqual(["n1"]);
  });

  test("reports a conservative upper bound when the tokenizer cannot count exactly", () => {
    const events = timeline(10);
    const added: Change[] = [];
    const checker = {
      checkTokenBudget: () => ({ fits: false, tokens: 999, exact: false }),
    };
    const results = compressBatch(
      restore(events, []),
      events,
      rid(5),
      [{ callId: "conservative", source: "s0-4", summary: "short" }],
      op => added.push(op),
      checker,
    );
    expect(errorOf(results.get("conservative"))).toContain("conservative upper bound");
    expect(errorOf(results.get("conservative"))).toContain("999/512 tokens");
    expect(errorOf(results.get("conservative"))).not.toContain("487 tokens over");
    expect(added).toHaveLength(0);
  });
});
