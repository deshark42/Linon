import { describe, expect, test } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
  compressBatch,
  decompress,
  groupEvents,
  restore,
  searchContext,
  status,
  type Change,
  type CompressResult as Outcome,
  type HistoryEvent,
  type Operation,
  type PendingOperation,
  type RecordInput,
  type State,
} from "@linon/core";
import { prompts, summaryTokenLimit } from "@linon/core/prompts";

type Call = { callId: string; source: unknown; summary: unknown; revision?: true };
type Results = Map<string, Outcome>;
type Session = { events: HistoryEvent[]; ops: Change[]; state: State };

const tokenizer = new Tokenizer();
const body = (i: number): string => `content ${String(i).padStart(3, "0")}`;
const rid = (i: number): string => `a${i}`;

/** Exactly the shared limit; each " a" counts as one token. */
const limitSummary = " a".repeat(summaryTokenLimit);

/** One token past the shared limit; each " a" counts as one token. */
const overLimitSummary = " a".repeat(summaryTokenLimit + 1);
const range = (start: number, end: number): string => start === end
  ? `s${start}`
  : `s${start}-${end}`;

function stepRecords(
  index: number,
  options: { text?: string; complete?: boolean } = {},
): RecordInput[] {
  const records: RecordInput[] = [
    {
      id: rid(index),
      kind: "assistant",
      calls: [`call-${index}`],
      read: () => options.text ?? body(index),
    },
  ];
  if (options.complete === false) return records;
  records.push({ id: `result-${index}`, kind: "toolResult", callId: `call-${index}`, read: () => "ok" });
  return records;
}

function timeline(count: number): HistoryEvent[] {
  return groupEvents(Array.from({ length: count }, (_, index) => stepRecords(index)).flat());
}

function userRecord(id: string, text: string): RecordInput {
  return { id, kind: "user", read: () => text };
}

function formal(id: string, start: number, end: number, summary: string, anchor: string): Operation {
  return { anchor, callId: `call-${id}-${anchor}`, node: { id, start, end, level: 1, summary } };
}

function pendingOp(
  start: number,
  end: number,
  summary: string | null,
  anchor: string,
): PendingOperation {
  return {
    anchor,
    callId: `call-s${start}-${anchor}`,
    pending: { start, end, summary },
  };
}

function start(ops: Change[] = [], events: HistoryEvent[] = timeline(100)): Session {
  return { events, ops, state: restore(events, ops) };
}

function run(
  session: Session,
  anchor: string,
  calls: Call[],
  save?: (op: Change) => void,
): { results: Results; added: Change[]; next: State; session: Session } {
  const added: Change[] = [];
  const persist = (op: Change): void => {
    save?.(op);
    added.push(op);
  };
  const results = compressBatch(session.state, session.events, anchor, calls, persist, tokenizer);
  const ops = [...session.ops, ...added];
  const next = restore(session.events, ops);
  return { results, added, next, session: { events: session.events, ops, state: next } };
}

function note(callId: string, start: number, end: number, summary = `summary ${start}`): Call {
  return { callId, source: range(start, end), summary };
}

function revise(callId: string, target: string, summary: unknown): Call {
  return { callId, source: target, summary, revision: true };
}

function nodeOf(result: Outcome | undefined) {
  if (result === undefined || !("node" in result)) throw new Error("expected a node result");
  return result.node;
}

function pendingOf(result: Outcome | undefined): string {
  if (result === undefined || !("pending" in result)) throw new Error("expected a pending result");
  return result.pending;
}

function discardedOf(result: Outcome | undefined): string {
  if (result === undefined || !("discarded" in result)) {
    throw new Error("expected a discarded result");
  }
  return result.discarded;
}

function errorOf(result: Outcome | undefined): string {
  if (result === undefined || !("error" in result)) throw new Error("expected an error result");
  return result.error;
}

function tokensOf(result: Outcome | undefined): number {
  if (result === undefined || !("tokens" in result)) throw new Error("expected measured tokens");
  return result.tokens;
}

function formalIds(ops: readonly Change[]): string[] {
  return ops.flatMap(op => ("node" in op && op.revision !== true ? [op.node.id] : []));
}

function pendingRanges(state: State): string[] {
  return [...(state.pending?.values() ?? [])]
    .sort((left, right) => left.start - right.start)
    .map(entry => range(entry.start, entry.end));
}

/** n0 covers s0-5; pending s13-20 and s21-25 sit behind the gap. */
function seeded(): Session {
  const events = timeline(100);
  return start([
    formal("n0", 0, 5, "leaf zero", rid(6)),
    pendingOp(13, 20, "pending a", rid(21)),
    pendingOp(21, 25, "pending b", rid(26)),
  ], events);
}

/** n0 s0-5 and n1 s6-12 are formal; pending s13-20 and s21-25 start at nextStep 13. */
function filled(): Session {
  const events = timeline(100);
  return start([
    formal("n0", 0, 5, "leaf zero", rid(6)),
    formal("n1", 6, 12, "fill body", rid(13)),
    pendingOp(13, 20, "pending a", rid(21)),
    pendingOp(21, 25, "pending b", rid(26)),
  ], events);
}

/** A committed first leaf with no pending summaries yet. */
function covered(): Session {
  const events = timeline(100);
  return start([formal("n0", 0, 5, "leaf zero", rid(6))], events);
}

function fresh(): Session {
  return start([], timeline(100));
}

describe("proactive pending summaries", () => {
  test("stores a skipped completed range without advancing coverage", () => {
    const session = fresh();
    const { results, added, next } = run(session, rid(30), [
      note("late", 13, 20, "deferred body"),
    ]);
    expect(pendingOf(results.get("late"))).toBe("s13-20");
    expect(tokensOf(results.get("late"))).toBe(
      tokenizer.countTokens("deferred body", "strict"),
    );
    expect(added).toHaveLength(1);
    const stored = added[0]!;
    if (!("pending" in stored)) throw new Error("expected a stored pending operation");
    expect(stored.anchor).toBe(rid(30));
    expect(stored.callId).toBe("late");
    expect(stored.revision).toBeUndefined();
    expect(stored.pending).toEqual({ start: 13, end: 20, summary: "deferred body" });
    expect(next.nextStep).toBe(0);
    expect(next.nextLeaf).toBe(0);
    expect(next.nodes.size).toBe(0);
    expect(pendingRanges(next)).toEqual(["s13-20"]);
    expect(next.pending?.get(13)?.summary).toBe("deferred body");

    const restored = restore(session.events, [...session.ops, ...added]);
    expect(restored.nextStep).toBe(0);
    expect(restored.pending).toEqual(next.pending);
  });

  test("restores a pending summary and promotes it after a later fill", () => {
    const first = fresh();
    const staged = run(first, rid(30), [note("late", 8, 12, "late body")]);
    expect(pendingOf(staged.results.get("late"))).toBe("s8-12");
    expect(staged.session.ops.filter(op => "pending" in op)).toHaveLength(1);

    const resumed = {
      events: staged.session.events,
      ops: staged.session.ops,
      state: restore(staged.session.events, staged.session.ops),
    };
    expect(pendingRanges(resumed.state)).toEqual(["s8-12"]);
    const filled = run(resumed, rid(40), [note("zero", 0, 7, "zero body")]);
    expect(nodeOf(filled.results.get("zero")).id).toBe("n0");
    expect(formalIds(filled.added)).toEqual(["n0", "n1"]);
    expect(filled.next.nodes.get("n1")).toMatchObject({ start: 8, end: 12, summary: "late body" });
    expect(filled.next.nextStep).toBe(13);
    expect(pendingRanges(filled.next)).toEqual([]);
  });

  test("fills only a prefix and waits at the remaining gap", () => {
    const session = seeded();
    const { results, next } = run(session, rid(40), [note("prefix", 6, 8, "prefix body")]);
    expect(nodeOf(results.get("prefix")).id).toBe("n1");
    expect(next.nextStep).toBe(9);
    expect(next.nodes.get("n1")).toMatchObject({ start: 6, end: 8 });
    expect(pendingRanges(next)).toEqual(["s13-20", "s21-25"]);
  });

  test("promotes contiguous pending summaries after a split fill", () => {
    const first = seeded();
    const split = run(first, rid(40), [note("prefix", 6, 8, "prefix body")]);
    const second = run(split.session, rid(50), [note("rest", 9, 12, "rest body")]);
    expect(nodeOf(second.results.get("rest")).id).toBe("n2");
    expect(formalIds(second.added)).toEqual(["n2", "n3", "n4"]);
    expect(second.next.nodes.get("n3")).toMatchObject({ start: 13, end: 20, summary: "pending a" });
    expect(second.next.nodes.get("n4")).toMatchObject({ start: 21, end: 25, summary: "pending b" });
    expect(second.next.nextStep).toBe(26);
    expect(pendingRanges(second.next)).toEqual([]);
    expect(second.results.get("rest")!.report).toContain(prompts.automaticLabel);
    expect(second.results.get("rest")!.report).toContain(prompts.automatic("n3", "s13-20"));
    expect(second.results.get("rest")!.report).toContain(prompts.automatic("n4", "s21-25"));
  });
});

describe("pending conflicts", () => {
  test("refuses an exact duplicate and points to ctx_revise", () => {
    const session = seeded();
    const { results, added, next } = run(session, rid(40), [
      note("duplicate", 13, 20, "another body"),
    ]);
    expect(errorOf(results.get("duplicate"))).toBe(
      prompts.errors.pendingDuplicate("s13-20"),
    );
    expect(added).toHaveLength(0);
    expect(pendingRanges(next)).toEqual(["s13-20", "s21-25"]);
    expect(next.pending?.get(13)?.summary).toBe("pending a");
  });

  test("refuses every partial overlap and leaves the originals intact", () => {
    const ranges: Array<[number, number]> = [[15, 18], [10, 15], [18, 23]];
    for (const [start, end] of ranges) {
      const session = seeded();
      const { results, added, next } = run(session, rid(40), [
        note("overlap", start, end, "intruder"),
      ]);
      const expectedConflicts = start === 18 ? ["s13-20", "s21-25"] : ["s13-20"];
      expect(errorOf(results.get("overlap"))).toBe(
        prompts.errors.pendingOverlap(range(start, end), expectedConflicts),
      );
      expect(added).toHaveLength(0);
      expect(pendingRanges(next)).toEqual(["s13-20", "s21-25"]);
      expect(next.pending?.get(13)?.summary).toBe("pending a");
      expect(next.pending?.get(21)?.summary).toBe("pending b");
    }
  });

  test("accepts disjoint pending ranges alongside the stored ones", () => {
    const session = seeded();
    const { results, next } = run(session, rid(40), [
      note("left", 8, 12, "left body"),
      note("right", 26, 30, "right body"),
    ]);
    expect(pendingOf(results.get("left"))).toBe("s8-12");
    expect(pendingOf(results.get("right"))).toBe("s26-30");
    expect(pendingRanges(next)).toEqual(["s8-12", "s13-20", "s21-25", "s26-30"]);
    expect(next.pending?.get(13)?.summary).toBe("pending a");
    expect(next.nextStep).toBe(6);
  });

  test("lets a connectable formal range displace the pending summaries it overlaps", () => {
    const session = seeded();
    const { results, added, next } = run(session, rid(40), [
      note("formal", 6, 15, "formal body"),
    ]);
    expect(nodeOf(results.get("formal")).id).toBe("n1");
    expect(formalIds(added)).toEqual(["n1"]);
    expect(next.nextStep).toBe(16);
    expect(pendingRanges(next)).toEqual(["s21-25"]);
    expect(next.pending?.get(21)?.summary).toBe("pending b");
    expect(next.nodes.get("n1")).toMatchObject({ start: 6, end: 15, summary: "formal body" });
    expect(results.get("formal")!.report).toContain(prompts.displaced("s13-20"));
  });

  test("promotes the next pending range when the formal write reaches it", () => {
    const session = seeded();
    const { results, next } = run(session, rid(40), [
      note("formal", 6, 20, "formal body"),
    ]);
    expect(nodeOf(results.get("formal")).id).toBe("n1");
    expect(next.nextStep).toBe(26);
    expect(pendingRanges(next)).toEqual([]);
    expect(next.nodes.get("n2")).toMatchObject({ start: 21, end: 25, summary: "pending b" });
    expect(results.get("formal")!.report).toContain(prompts.automatic("n2", "s21-25"));
  });

  test("does not let a stored pending summary preempt a connectable explicit request", () => {
    const orders = [
      [note("fill", 6, 12, "fill body"), note("formal", 13, 20, "explicit body")],
      [note("formal", 13, 20, "explicit body"), note("fill", 6, 12, "fill body")],
    ];
    for (const calls of orders) {
      const { results, next } = run(seeded(), rid(40), calls);
      expect(nodeOf(results.get("fill")).id).toBe("n1");
      expect(nodeOf(results.get("formal")).id).toBe("n2");
      expect(next.nodes.get("n2")).toMatchObject({
        start: 13,
        end: 20,
        summary: "explicit body",
      });
      expect(next.nextStep).toBe(26);
      expect(pendingRanges(next)).toEqual([]);
      expect(next.nodes.get("n3")).toMatchObject({
        start: 21,
        end: 25,
        summary: "pending b",
      });
      const last = calls.at(-1)!.callId;
      expect(results.get(last)!.report).toContain(prompts.displaced("s13-20"));
      expect(results.get(last)!.report).toContain(prompts.automatic("n3", "s21-25"));
    }
  });

  test("does not discard pending summaries when the formal write fails", () => {
    const session = seeded();
    const { results, added, next } = run(
      session,
      rid(40),
      [note("formal", 6, 15, "formal body")],
      (op) => {
        if ("node" in op && op.node.id === "n1") throw new Error("read-only database");
      },
    );
    expect(errorOf(results.get("formal"))).toContain("read-only database");
    expect(added).toHaveLength(0);
    expect(next.nextStep).toBe(6);
    expect(pendingRanges(next)).toEqual(["s13-20", "s21-25"]);
    expect(next.pending?.get(13)?.summary).toBe("pending a");
    expect(next.pending?.get(21)?.summary).toBe("pending b");
  });

  test("refuses every order of three contenders that share a boundary", () => {
    const calls = [
      note("left", 13, 20, "left body"),
      note("middle", 20, 25, "middle body"),
      note("right", 26, 30, "right body"),
    ];
    const orders = [
      [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
    ];
    for (const order of orders) {
      const { results, next } = run(covered(), rid(40), order.map(index => calls[index]!));
      expect(pendingOf(results.get("right"))).toBe("s26-30");
      expect(errorOf(results.get("left"))).toBe(
        prompts.errors.pendingOverlap("s13-20", ["s20-25"]),
      );
      expect(errorOf(results.get("middle"))).toBe(
        prompts.errors.pendingOverlap("s20-25", ["s13-20"]),
      );
      expect(pendingRanges(next)).toEqual(["s26-30"]);
      expect(next.nextStep).toBe(6);
    }
  });

  test("refuses mixed new overlaps even when one also conflicts with stored pending", () => {
    const events = timeline(100);
    const base = start([
      formal("n0", 0, 5, "leaf zero", rid(6)),
      pendingOp(13, 20, "pending a", rid(21)),
    ], events);
    for (const order of [["a", "b"], ["b", "a"]]) {
      const calls = [
        note("a", 12, 22, "a body"),
        note("b", 21, 25, "b body"),
      ];
      const ordered = order.map(id => calls.find(call => call.callId === id)!);
      const { results, next } = run(base, rid(40), ordered);
      expect(errorOf(results.get("a"))).toContain("s12-22");
      expect(errorOf(results.get("b"))).toBe(
        prompts.errors.pendingOverlap("s21-25", ["s12-22"]),
      );
      expect(pendingRanges(next)).toEqual(["s13-20"]);
      expect(next.pending?.get(13)?.summary).toBe("pending a");
    }
  });

  test("refuses chain overlaps as a group without hurting a disjoint range", () => {
    const calls = [
      note("left", 13, 20, "left body"),
      note("middle", 21, 25, "middle body"),
      note("right", 25, 30, "right body"),
    ];
    for (const order of [[0, 1, 2], [2, 1, 0]]) {
      const { results, next } = run(covered(), rid(40), order.map(index => calls[index]!));
      expect(pendingOf(results.get("left"))).toBe("s13-20");
      expect(errorOf(results.get("middle"))).toBe(
        prompts.errors.pendingOverlap("s21-25", ["s25-30"]),
      );
      expect(errorOf(results.get("right"))).toBe(
        prompts.errors.pendingOverlap("s25-30", ["s21-25"]),
      );
      expect(pendingRanges(next)).toEqual(["s13-20"]);
    }
  });

  test("validates pending candidates against user boundaries and incomplete steps", () => {
    const records: RecordInput[] = [
      ...stepRecords(0),
      ...stepRecords(1),
      userRecord("u0", "change of plan"),
      ...stepRecords(2),
      ...stepRecords(3),
      ...stepRecords(4),
    ];
    const events = groupEvents(records);
    const crossing = run(start([], events), rid(4), [note("cross", 1, 3, "crossing")]);
    expect(errorOf(crossing.results.get("cross"))).toBe(
      prompts.errors.userBoundary([2], "s1-3", ["s1", "s2-3"]),
    );
    expect(pendingRanges(crossing.next)).toEqual([]);

    const incompleteRecords: RecordInput[] = [
      ...stepRecords(0),
      ...stepRecords(1),
      ...stepRecords(2, { complete: false }),
      ...stepRecords(3),
      ...stepRecords(4),
    ];
    const incompleteEvents = groupEvents(incompleteRecords);
    const incomplete = run(start([], incompleteEvents), rid(4), [
      note("incomplete", 2, 3, "too early"),
    ]);
    expect(errorOf(incomplete.results.get("incomplete"))).toBe(
      prompts.errors.incomplete(2),
    );
    expect(pendingRanges(incomplete.next)).toEqual([]);
  });
});

describe("pending revisions and deletions", () => {
  test("replaces a pending body in place and uses it on promotion", () => {
    const session = seeded();
    const revised = run(session, rid(40), [revise("fix", "s13-20", "revised pending body")]);
    expect(pendingOf(revised.results.get("fix"))).toBe("s13-20");
    expect(tokensOf(revised.results.get("fix"))).toBe(
      tokenizer.countTokens("revised pending body", "strict"),
    );
    expect(revised.next.pending?.get(13)?.summary).toBe("revised pending body");
    const stored = revised.added[0]!;
    if (!("pending" in stored)) throw new Error("expected a revision operation");
    expect(stored.revision).toBe(true);
    expect(stored.pending).toEqual({ start: 13, end: 20, summary: "revised pending body" });
    expect(restore(session.events, revised.session.ops).pending?.get(13)?.summary).toBe(
      "revised pending body",
    );

    const filled = run(revised.session, rid(50), [note("fill", 6, 12, "fill body")]);
    expect(filled.next.nextStep).toBe(26);
    expect(filled.next.nodes.get("n2")).toMatchObject({
      start: 13,
      end: 20,
      summary: "revised pending body",
    });
    expect(filled.next.nodes.get("n3")).toMatchObject({ start: 21, end: 25, summary: "pending b" });
  });

  test("discards a pending summary with a null revision", () => {
    const session = seeded();
    const removed = run(session, rid(40), [revise("drop", "s21-25", null)]);
    expect(discardedOf(removed.results.get("drop"))).toBe("s21-25");
    expect(removed.next.pending?.has(21)).toBe(false);
    expect(removed.next.pending?.get(13)?.summary).toBe("pending a");
    const stored = removed.added[0]!;
    if (!("pending" in stored)) throw new Error("expected a revision operation");
    expect(stored.revision).toBe(true);
    expect(stored.pending.summary).toBeNull();

    const filled = run(removed.session, rid(50), [note("fill", 6, 12, "fill body")]);
    expect(filled.next.nextStep).toBe(21);
    expect(filled.next.nodes.get("n2")).toMatchObject({ start: 13, end: 20 });
    expect(filled.next.nodes.has("n3")).toBe(false);
    expect(pendingRanges(filled.next)).toEqual([]);
  });

  test("refuses a null revision on a formal summary", () => {
    const session = seeded();
    const { results, next } = run(session, rid(40), [revise("drop", "n0", null)]);
    expect(errorOf(results.get("drop"))).toBe(prompts.errors.formalDelete("n0"));
    expect(next.nodes.get("n0")?.summary).toBe("leaf zero");
  });

  test("refuses missing, mistargeted and malformed revisions", () => {
    const session = seeded();
    const { results } = run(session, rid(40), [
      revise("wrong-range", "s13-19", "body"),
      revise("missing", "s26-30", "body"),
      revise("unknown-node", "n9", "body"),
      revise("garbage", "x", "body"),
    ]);
    expect(errorOf(results.get("wrong-range"))).toBe(prompts.errors.pendingMissing("s13-19"));
    expect(errorOf(results.get("missing"))).toBe(prompts.errors.pendingMissing("s26-30"));
    expect(errorOf(results.get("unknown-node"))).toContain("n9");
    expect(errorOf(results.get("garbage"))).toContain(prompts.errors.invalidTarget);
  });

  test("refuses every duplicate edit permutation", () => {
    const pairs: Call[][] = [
      [revise("one", "s13-20", "one body"), revise("two", "s13-20", "two body")],
      [revise("one", "s13-20", "one body"), revise("two", "s13-20", null)],
      [revise("one", "s13-20", null), revise("two", "s13-20", "two body")],
      [revise("one", "s13-20", null), revise("two", "s13-20", null)],
    ];
    for (const calls of pairs) {
      const session = seeded();
      const { results, added, next } = run(session, rid(40), calls);
      for (const call of calls) {
        expect(errorOf(results.get(call.callId))).toBe(
          prompts.errors.pendingConflict("s13-20"),
        );
      }
      expect(added).toHaveLength(0);
      expect(next.pending?.get(13)?.summary).toBe("pending a");
      expect(next.pending?.get(21)?.summary).toBe("pending b");
    }
  });

  test("does not let an over-limit duplicate edit release the other edit", () => {
    const edits: Call[][] = [
      [revise("bad", "s13-20", overLimitSummary), revise("good", "s13-20", "valid body")],
      [revise("good", "s13-20", "valid body"), revise("bad", "s13-20", overLimitSummary)],
      [revise("bad", "s13-20", overLimitSummary), revise("drop", "s13-20", null)],
    ];
    for (const calls of edits) {
      const session = seeded();
      const { results, added, next } = run(session, rid(40), calls);
      for (const call of calls) {
        expect(errorOf(results.get(call.callId))).toBe(
          prompts.errors.pendingConflict("s13-20"),
        );
      }
      expect(added).toHaveLength(0);
      expect(next.pending?.get(13)?.summary).toBe("pending a");
      expect(next.pending?.get(21)?.summary).toBe("pending b");
    }
  });

  test("keeps unrelated successes while refusing duplicate edits", () => {
    const session = seeded();
    const { results, next } = run(session, rid(40), [
      revise("one", "s13-20", "one body"),
      revise("two", "s13-20", null),
      note("unrelated", 26, 30, "unrelated body"),
    ]);
    expect(errorOf(results.get("one"))).toBe(prompts.errors.pendingConflict("s13-20"));
    expect(errorOf(results.get("two"))).toBe(prompts.errors.pendingConflict("s13-20"));
    expect(pendingOf(results.get("unrelated"))).toBe("s26-30");
    expect(next.pending?.get(13)?.summary).toBe("pending a");
    expect(next.pending?.get(26)?.summary).toBe("unrelated body");
  });

  test("applies a same-batch pending deletion before a filling write in either order", () => {
    for (const calls of [
      [note("fill", 6, 12, "fill body"), revise("drop", "s13-20", null)],
      [revise("drop", "s13-20", null), note("fill", 6, 12, "fill body")],
    ]) {
      const session = seeded();
      const { results, next } = run(session, rid(40), calls);
      expect(nodeOf(results.get("fill")).id).toBe("n1");
      expect(discardedOf(results.get("drop"))).toBe("s13-20");
      expect(next.nextStep).toBe(13);
      expect(next.nodes.has("n2")).toBe(false);
      expect(pendingRanges(next)).toEqual(["s21-25"]);
    }
  });

  test("applies a same-batch pending revision before a filling write", () => {
    const session = seeded();
    const { results, next } = run(session, rid(40), [
      note("fill", 6, 12, "fill body"),
      revise("fix", "s13-20", "revised body"),
    ]);
    expect(nodeOf(results.get("fill")).id).toBe("n1");
    expect(pendingOf(results.get("fix"))).toBe("s13-20");
    expect(next.nextStep).toBe(26);
    expect(next.nodes.get("n2")).toMatchObject({ start: 13, end: 20, summary: "revised body" });
    expect(next.nodes.get("n3")).toMatchObject({ start: 21, end: 25, summary: "pending b" });
    expect(pendingRanges(next)).toEqual([]);

    const accepted = run(seeded(), rid(40), [
      note("fill", 6, 12, "fill body"),
      revise("fix", "s13-20", limitSummary),
    ]);
    expect(pendingOf(accepted.results.get("fix"))).toBe("s13-20");
    expect(tokensOf(accepted.results.get("fix"))).toBe(summaryTokenLimit);
    expect(accepted.next.nodes.get("n2")).toMatchObject({
      start: 13,
      end: 20,
      summary: limitSummary,
    });
    expect(pendingRanges(accepted.next)).toEqual([]);
  });

  test("rejects an over-limit pending revision without changing the body", () => {
    const session = seeded();
    const { results, next } = run(session, rid(40), [
      revise("fix", "s13-20", overLimitSummary),
    ]);
    expect(errorOf(results.get("fix"))).toContain("513/512 tokens");
    expect(next.pending?.get(13)?.summary).toBe("pending a");
  });
});

describe("pending persistence and interruption", () => {
  test("reports a failed pending write without storing the body", () => {
    const session = covered();
    const { results, added, next } = run(
      session,
      rid(40),
      [note("late", 13, 20, "late body")],
      (op) => {
        if ("pending" in op) throw new Error("offline");
      },
    );
    expect(errorOf(results.get("late"))).toBe(
      prompts.errors.pendingPersist("s13-20", "offline"),
    );
    expect(added).toHaveLength(0);
    expect(pendingRanges(next)).toEqual([]);
  });

  test("keeps a pending summary when promotion fails and retries on a later write", () => {
    const failed = run(
      seeded(),
      rid(40),
      [note("fill", 6, 12, "fill body")],
      (op) => {
        if ("node" in op && op.node.id === "n2") throw new Error("disk full");
      },
    );
    expect(nodeOf(failed.results.get("fill")).id).toBe("n1");
    expect(failed.next.nextStep).toBe(13);
    expect(pendingRanges(failed.next)).toEqual(["s13-20", "s21-25"]);
    expect(failed.results.get("fill")!.report).toContain(
      prompts.autoFailed("s13-20", "disk full"),
    );

    const retried = run(failed.session, rid(60), [
      revise("fix", "n0", "leaf zero corrected"),
    ]);
    expect(nodeOf(retried.results.get("fix")).id).toBe("n0");
    expect(retried.next.nextStep).toBe(26);
    expect(pendingRanges(retried.next)).toEqual([]);
    expect(retried.next.nodes.get("n2")).toMatchObject({ start: 13, end: 20, summary: "pending a" });
    expect(retried.next.nodes.get("n3")).toMatchObject({ start: 21, end: 25, summary: "pending b" });
    expect(retried.results.get("fix")!.report).toContain(prompts.automatic("n2", "s13-20"));
    expect(retried.results.get("fix")!.report).toContain(prompts.automatic("n3", "s21-25"));
  });

  test("saves a later pending range before promoting earlier ones", () => {
    const { results, added, next } = run(filled(), rid(31), [
      note("later", 26, 30, "later body"),
    ]);
    expect(pendingOf(results.get("later"))).toBe("s26-30");
    expect(added[0]).toMatchObject({
      pending: { start: 26, end: 30, summary: "later body" },
    });
    expect(formalIds(added)).toEqual(["n2", "n3", "n4"]);
    expect(next.nextStep).toBe(31);
    expect(pendingRanges(next)).toEqual([]);
    expect(next.nodes.get("n2")).toMatchObject({ start: 13, end: 20, summary: "pending a" });
    expect(next.nodes.get("n3")).toMatchObject({ start: 21, end: 25, summary: "pending b" });
    expect(next.nodes.get("n4")).toMatchObject({
      start: 26,
      end: 30,
      summary: "later body",
    });
    expect(results.get("later")!.report).toContain(prompts.automatic("n2", "s13-20"));
    expect(results.get("later")!.report).toContain(prompts.automatic("n3", "s21-25"));
    expect(results.get("later")!.report).toContain(prompts.automatic("n4", "s26-30"));
    expect(results.get("later")!.report).not.toContain(prompts.displaced("s26-30"));
  });

  test("keeps a later pending summary when its promotion fails", () => {
    const { results, added, next } = run(
      filled(),
      rid(31),
      [note("later", 26, 30, "later body")],
      (op) => {
        if ("node" in op && op.node.id === "n4") throw new Error("n4 failed");
      },
    );
    expect(pendingOf(results.get("later"))).toBe("s26-30");
    expect(results.get("later")!.report).toContain(
      prompts.autoFailed("s26-30", "n4 failed"),
    );
    expect(results.get("later")!.report).toContain(prompts.automatic("n2", "s13-20"));
    expect(results.get("later")!.report).toContain(prompts.automatic("n3", "s21-25"));
    expect(formalIds(added)).toEqual(["n2", "n3"]);
    expect(next.nextStep).toBe(26);
    expect(pendingRanges(next)).toEqual(["s26-30"]);
    expect(next.pending?.get(26)?.summary).toBe("later body");
  });

  test("does not save rejected pending requests when promotions advance the step", () => {
    const { results, added, next } = run(filled(), rid(50), [
      note("first", 26, 30, "first body"),
      note("second", 30, 35, "second body"),
      note("third", 40, 45, "third body"),
    ]);
    expect(errorOf(results.get("first"))).toBe(
      prompts.errors.pendingOverlap("s26-30", ["s30-35"]),
    );
    expect(errorOf(results.get("second"))).toBe(
      prompts.errors.pendingOverlap("s30-35", ["s26-30"]),
    );
    expect(pendingOf(results.get("third"))).toBe("s40-45");
    expect(formalIds(added)).toEqual(["n2", "n3"]);
    expect(added.some(op => "node" in op && op.node.start === 26)).toBe(false);
    expect(next.nextStep).toBe(26);
    expect(pendingRanges(next)).toEqual(["s40-45"]);
    expect(next.pending?.get(40)?.summary).toBe("third body");
    expect(results.get("third")!.report).toContain(prompts.automatic("n2", "s13-20"));
    expect(results.get("third")!.report).toContain(prompts.automatic("n3", "s21-25"));
  });

  test("does not promote over a failed explicit write in the same batch", () => {
    const orders = [
      [note("fill", 6, 12, "fill body"), note("taken", 13, 15, "taken body")],
      [note("taken", 13, 15, "taken body"), note("fill", 6, 12, "fill body")],
    ];
    for (const calls of orders) {
      let attempts = 0;
      const { results, added, next } = run(seeded(), rid(40), calls, (op) => {
        if ("node" in op && op.node.id === "n2") {
          attempts += 1;
          throw new Error("write failed");
        }
      });
      expect(nodeOf(results.get("fill")).id).toBe("n1");
      expect(errorOf(results.get("taken"))).toContain("write failed");
      expect(attempts).toBe(1);
      expect(formalIds(added)).toEqual(["n1"]);
      expect(next.nodes.has("n2")).toBe(false);
      expect(next.nextStep).toBe(13);
      expect(pendingRanges(next)).toEqual(["s13-20", "s21-25"]);
      expect(next.pending?.get(13)?.summary).toBe("pending a");
      expect(next.pending?.get(21)?.summary).toBe("pending b");
    }
  });

  test("does not auto-submit pending summaries on a batch with no successful write", () => {
    const events = timeline(100);
    const ops: Change[] = [
      formal("n0", 0, 5, "leaf zero", rid(6)),
      pendingOp(13, 20, "pending a", rid(30)),
      pendingOp(21, 25, "pending b", rid(31)),
      formal("n1", 6, 12, "fill body", rid(40)),
    ];
    const session: Session = { events, ops, state: restore(events, ops) };
    const { results, added, next } = run(session, rid(50), [
      revise("too-long", "n0", overLimitSummary),
    ]);
    expect(errorOf(results.get("too-long"))).toContain("513/512 tokens");
    expect(added).toHaveLength(0);
    expect(next.nextStep).toBe(13);
    expect(pendingRanges(next)).toEqual(["s13-20", "s21-25"]);
  });

  test("replays an interrupted promotion exactly once", () => {
    const events = timeline(100);
    const n0 = formal("n0", 0, 5, "leaf zero", rid(6));
    const a = pendingOp(13, 20, "pending a", rid(30));
    const b = pendingOp(21, 25, "pending b", rid(31));
    const n1 = formal("n1", 6, 12, "fill body", rid(40));
    const n2 = { ...formal("n2", 13, 20, "pending a", rid(40)), callId: n1.callId };

    const beforePromotion = restore(events, [n0, a, b, n1]);
    expect(beforePromotion.nextStep).toBe(13);
    expect(pendingRanges(beforePromotion)).toEqual(["s13-20", "s21-25"]);
    expect(beforePromotion.nodes.has("n2")).toBe(false);

    const afterPromotion = restore(events, [n0, a, b, n1, n2]);
    expect(afterPromotion.nextStep).toBe(21);
    expect(pendingRanges(afterPromotion)).toEqual(["s21-25"]);
    expect(afterPromotion.nodes.get("n2")).toMatchObject({
      start: 13,
      end: 20,
      summary: "pending a",
    });
    expect(restore(events, [n0, a, b, n1, n2])).toEqual(afterPromotion);

    const rewound = restore(events, [n0, a, b]);
    expect(rewound.nextStep).toBe(6);
    expect(pendingRanges(rewound)).toEqual(["s13-20", "s21-25"]);
  });
});

describe("pending visibility", () => {
  test("lists pending ranges after the next leaf without advancing coverage", () => {
    const session = fresh();
    const staged = run(session, rid(30), [
      note("a", 13, 20, "secret pending body"),
      note("b", 21, 25, "other secret body"),
    ]);
    expect(status(staged.next)).toBe([
      `${prompts.contextLabel} 0 ${prompts.tokenUnit}`,
      `${prompts.visibleSummariesLabel} 0`,
      `${prompts.nextStepLabel} s0`,
      `${prompts.nextLeafLabel} n0`,
      "",
      prompts.pendingSummariesLabel,
      "s13-20",
      "s21-25",
    ].join("\n"));
    expect(status(staged.next)).not.toContain("secret pending body");
  });

  test("keeps the pending block above the merge lists", () => {
    const events = timeline(100);
    const state = restore(events, [
      formal("n0", 0, 4, "zero", rid(5)),
      formal("n1", 5, 9, "one", rid(10)),
      pendingOp(13, 20, "pending a", rid(21)),
      pendingOp(21, 25, "pending b", rid(26)),
    ]);
    const output = status(state);
    expect(output).toContain(`${prompts.nextLeafLabel} n2`);
    expect(output).toContain(`${prompts.pendingSummariesLabel}\ns13-20\ns21-25`);
    expect(output.indexOf(prompts.pendingSummariesLabel)).toBeLessThan(
      output.indexOf(prompts.pendingLabel),
    );
    expect(output).toContain(prompts.merge("n0", "n1"));
  });

  test("keeps pending bodies out of search and decompression", () => {
    const session = fresh();
    const staged = run(session, rid(30), [
      note("secret", 13, 20, "SECRET PENDING BODY"),
    ]);
    const state = staged.next;
    expect(status(state)).not.toContain("SECRET PENDING BODY");
    expect(searchContext(state, staged.session.events, "SECRET")).toBe(prompts.noResults);
    const raw = decompress(state, staged.session.events, "s13-20");
    expect(raw).toContain(body(13));
    expect(raw).toContain(body(20));
    expect(raw).not.toContain("SECRET PENDING BODY");
  });
});
