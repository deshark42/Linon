import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  restore,
  type Change,
  type HistoryEvent,
  type Operation,
  type PendingOperation,
  type State,
} from "@linon/core";
import { Store } from "../packages/omp/src/store.ts";
import type { ViewCheckpoint } from "@linon/core/view";

const scratch = join(homedir(), "tmp", "memory", "pending-store-tests");
let root = "";

beforeEach(() => {
  mkdirSync(scratch, { recursive: true });
  root = mkdtempSync(join(scratch, "case-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const body = (i: number): string => `raw message ${String(i).padStart(3, "0")}`;
const rid = (i: number): string => `r${i}`;
const LATER = rid(35);

function stepEvent(i: number, text = body(i), tokens?: number): HistoryEvent {
  return {
    ids: [rid(i)],
    kind: "step",
    step: i,
    complete: true,
    ...(tokens === undefined ? {} : { tokens }),
    read: () => text,
  };
}

function timeline(count: number): HistoryEvent[] {
  return Array.from({ length: count }, (_, i) => stepEvent(i));
}

function leaf(id: string, start: number, end: number, summary: string, anchor: string): Operation {
  return { anchor, callId: `call-${id}`, node: { id, start, end, level: 1, summary } };
}

function pending(
  start: number,
  end: number,
  summary: string | null,
  anchor: string,
  callId = `note-${start}-${end}`,
): PendingOperation {
  return { anchor, callId, pending: { start, end, summary } };
}

function edit(
  target: PendingOperation,
  summary: string | null,
  callId: string,
  anchor = LATER,
): PendingOperation {
  return {
    anchor,
    callId,
    revision: true,
    pending: { ...target.pending, summary },
  };
}

type PendingRange = [number, number, string];

function pendingRanges(state: State): PendingRange[] {
  return [...(state.pending?.values() ?? [])]
    .map((entry): PendingRange => [entry.start, entry.end, entry.summary])
    .sort((left, right) => left[0] - right[0]);
}

function sessionFile(name: string): string {
  const file = join(root, `${name}.jsonl`);
  writeFileSync(file, "");
  return file;
}

describe("Store pending summaries", () => {
  test("persists pending creations, replacements and deletions across reloads", () => {
    const events = timeline(40);
    const create = pending(13, 20, "first draft", rid(25), "note-13");
    const replace = edit(create, "revised draft", "revise-13");
    const remove = edit(create, null, "delete-13");
    const changes = [create, replace, remove];

    const memory = new Store(undefined);
    memory.load(events);
    for (const change of changes) memory.commit(change);
    expect(memory.load(events)).toEqual(changes);
    memory.close();

    const file = sessionFile("pending-roundtrip");
    const store = new Store(file);
    store.load(events);
    for (const change of changes) store.commit(change);
    store.close();

    const reopened = new Store(file);
    expect(reopened.load(events)).toEqual(changes);
    reopened.close();

    expect(pendingRanges(restore(events, changes))).toEqual([]);
    expect(pendingRanges(restore(events, [create, replace]))).toEqual([
      [13, 20, "revised draft"],
    ]);
  });

  test("keeps repeated pending writes idempotent after reopen", () => {
    const events = timeline(40);
    const create = pending(5, 9, "draft", rid(10), "note-5");
    const replace = edit(create, "revised", "edit-5");
    const removed = edit(create, null, "delete-5");
    const file = sessionFile("pending-idempotent");
    const store = new Store(file);
    store.load(events);
    store.commit(create);
    store.commit(create);
    store.commit(replace);
    store.commit(replace);
    store.commit(removed);
    store.commit(removed);
    expect(store.load(events)).toEqual([create, replace, removed]);
    store.close();

    const reopened = new Store(file);
    reopened.load(events);
    reopened.commit(create);
    reopened.commit(replace);
    reopened.commit(removed);
    reopened.close();

    const reloaded = new Store(file);
    const changes = reloaded.load(events);
    expect(changes).toEqual([create, replace, removed]);
    expect(pendingRanges(restore(events, changes))).toEqual([]);
    reloaded.close();
  });

  test("keeps a deleted pending summary deleted when its creation is retried", () => {
    const file = sessionFile("pending-stale-retry");
    const events = timeline(40);
    const create = pending(5, 9, "old", rid(10), "note-old");
    const deleted = edit(create, null, "delete-old", rid(15));
    const fresh = pending(5, 9, "fresh", rid(20), "note-fresh");
    const store = new Store(file);
    store.load(events);
    store.commit(create);
    store.commit(deleted);
    store.commit(create);
    store.commit(fresh);
    expect(pendingRanges(restore(events, store.load(events)))).toEqual([[5, 9, "fresh"]]);
    store.close();

    const reopened = new Store(file);
    expect(pendingRanges(restore(events, reopened.load(events)))).toEqual([[5, 9, "fresh"]]);
    reopened.close();

    const memory = new Store(undefined);
    memory.load(events);
    memory.commit(create);
    memory.commit(deleted);
    memory.commit(create);
    memory.commit(fresh);
    expect(pendingRanges(restore(events, memory.load(events)))).toEqual([[5, 9, "fresh"]]);
    memory.close();
  });

  test("rejects conflicting pending payloads for the same call or range", () => {
    const events = timeline(40);
    const create = pending(5, 9, "draft", rid(10), "call-a");
    const store = new Store(undefined);
    store.load(events);
    store.commit(create);

    expect(() => store.commit(pending(5, 9, "draft", rid(10), "call-b"))).toThrow(
      /operation r10\/s5-9 already exists with different data/,
    );
    expect(() => store.commit(edit(create, "revised", "call-a", rid(10)))).toThrow(
      /already exists with different data/,
    );
    expect(store.load(events)).toEqual([create]);

    const replace = edit(create, "revised", "edit-a");
    store.commit(replace);
    expect(() => store.commit(edit(create, null, "edit-a"))).toThrow(
      /already exists with different data/,
    );
    expect(store.load(events)).toEqual([create, replace]);
    expect(pendingRanges(restore(events, store.load(events)))).toEqual([[5, 9, "revised"]]);

    const second = pending(13, 20, "second", rid(25), "call-c");
    store.commit(second);
    const deleted = edit(second, null, "delete-c");
    store.commit(deleted);
    expect(() => store.commit(edit(second, "again", "delete-c"))).toThrow(
      /already exists with different data/,
    );
    expect(store.load(events)).toEqual([create, replace, second, deleted]);
    expect(pendingRanges(restore(events, store.load(events)))).toEqual([[5, 9, "revised"]]);
    store.close();
  });

  test("rejects pending ranges against committed and pending coverage", () => {
    const store = new Store(undefined);
    const events = timeline(40);
    store.load(events);
    store.commit(leaf("n0", 0, 9, "zero", rid(10)));
    expect(() => store.commit(pending(5, 9, "draft", rid(15), "note-covered"))).toThrow(
      /overlaps committed summaries through s9/,
    );

    const first = pending(20, 24, "first", rid(25), "note-first");
    store.commit(first);
    expect(() => store.commit(pending(22, 26, "second", rid(30), "note-second"))).toThrow(
      /overlaps pending summary s20-24/,
    );
    expect(() =>
      store.commit(
        edit(pending(13, 20, "ghost", rid(25), "note-ghost"), null, "delete-ghost", rid(38)),
      ),
    ).toThrow(/no pending summary for s13-20 on the current branch/);

    expect(pendingRanges(restore(events, store.load(events)))).toEqual([[20, 24, "first"]]);
    store.close();
  });

  test("rejects pending writes with invalid ranges, anchors or members", () => {
    const store = new Store(undefined);
    expect(() => store.commit(pending(5, 9, "draft", rid(10)))).toThrow(/requires load/);

    const events = timeline(20);
    store.load(events);
    expect(() => store.commit(pending(5, 9, "draft", "missing"))).toThrow(
      /not on the current branch/,
    );
    expect(() => store.commit(pending(5, 9, "draft", rid(9)))).toThrow();
    expect(() => store.commit(pending(5, 9, "draft", rid(10), ""))).toThrow();
    expect(() => store.commit(pending(5, 30, "draft", rid(10)))).toThrow();
    expect(() => store.commit(pending(5, 9, null, rid(10)))).toThrow();
    expect(store.load(events)).toEqual([]);

    const incomplete = timeline(20);
    incomplete[7] = { ...incomplete[7]!, complete: false };
    store.load(incomplete);
    expect(() => store.commit(pending(5, 9, "draft", rid(10)))).toThrow();

    const unstable = timeline(20);
    unstable[7] = { ...unstable[7]!, ids: [] };
    store.load(unstable);
    expect(() => store.commit(pending(5, 9, "draft", rid(10)))).toThrow();
    expect(store.load(incomplete)).toEqual([]);
    store.close();
  });

  test("filters pending changes and edits on branch anchor and member changes", () => {
    const file = sessionFile("pending-branch");
    const events = timeline(40);
    const create = pending(5, 9, "draft", rid(10), "note-5");
    const replace = edit(create, "revised", "edit-5");
    const removed = edit(create, null, "delete-5");
    const late = pending(13, 20, "late", rid(25), "note-late");
    const store = new Store(file);
    store.load(events);
    for (const change of [create, replace, removed, late]) store.commit(change);
    store.close();

    const reopened = new Store(file);
    expect(reopened.load(events)).toEqual([create, replace, removed, late]);

    const rewritten = timeline(40);
    rewritten[7] = { ...rewritten[7]!, ids: [rid(7), "result-7"] };
    const moved = timeline(40);
    moved[10] = { ...moved[10]!, ids: ["moved-10", rid(10)] };
    const missing = timeline(40);
    missing[10] = { ...missing[10]!, ids: ["other-10"] };
    const appended = timeline(40);
    appended[10] = { ...appended[10]!, ids: [rid(10), "tool-10"] };

    const cases: [HistoryEvent[], Change[]][] = [
      [rewritten, [late]],
      [moved, [late]],
      [missing, [late]],
      [appended, [create, replace, removed, late]],
      [events.slice(0, 12), [create]],
      [events.slice(0, 10), []],
    ];
    for (const [branch, expected] of cases) expect(reopened.load(branch)).toEqual(expected);
    expect(pendingRanges(restore(events.slice(0, 12), reopened.load(events.slice(0, 12))))).toEqual(
      [[5, 9, "draft"]],
    );
    expect(pendingRanges(restore(appended, reopened.load(appended)))).toEqual([
      [13, 20, "late"],
    ]);
    reopened.close();

    const memory = new Store(undefined);
    memory.load(events);
    for (const change of [create, replace, removed, late]) memory.commit(change);
    expect(memory.load(moved)).toEqual([late]);
    memory.close();
  });

  test("isolates pending across forks and cleared step numbers", () => {
    const sourceFile = sessionFile("pending-source");
    const full = timeline(40);
    const shared = pending(5, 9, "shared", rid(10), "note-shared");
    const source = new Store(sourceFile);
    source.load(full);
    source.commit(shared);
    source.close();

    const forkFile = join(root, "pending-fork.jsonl");
    cpSync(sourceFile.slice(0, -".jsonl".length), forkFile.slice(0, -".jsonl".length), {
      recursive: true,
    });
    const fork = new Store(forkFile);
    expect(fork.load(full)).toEqual([shared]);
    const own = pending(13, 20, "own", rid(25), "note-own");
    fork.commit(own);
    fork.close();

    const forkAgain = new Store(forkFile);
    expect(forkAgain.load(full)).toEqual([shared, own]);
    expect(forkAgain.load(full.slice(0, 11))).toEqual([shared]);
    expect(forkAgain.load(full.slice(0, 10))).toEqual([]);
    expect(pendingRanges(restore(full.slice(0, 11), forkAgain.load(full.slice(0, 11))))).toEqual([
      [5, 9, "shared"],
    ]);
    forkAgain.close();

    const sourceAgain = new Store(sourceFile);
    expect(sourceAgain.load(full)).toEqual([shared]);
    sourceAgain.close();

    const cleared: HistoryEvent[] = Array.from({ length: 30 }, (_, i) => ({
      ...stepEvent(i),
      ids: [`c${i}`],
    }));
    const clearedStore = new Store(sourceFile);
    expect(clearedStore.load(cleared)).toEqual([]);
    const fresh = pending(13, 20, "fresh", "c25", "note-fresh");
    clearedStore.commit(fresh);
    expect(clearedStore.load(cleared)).toEqual([fresh]);
    expect(clearedStore.load(full)).toEqual([shared]);
    clearedStore.close();

    const reopened = new Store(sourceFile);
    expect(reopened.load(cleared)).toEqual([fresh]);
    reopened.close();
  });

  test("replays pending before the formal leaf that consumes them", () => {
    const file = sessionFile("pending-promotion");
    const events = timeline(40);
    const create = pending(5, 9, "draft", rid(10), "note-5");
    const later = pending(13, 20, "later", rid(25), "note-13");
    const firstLeaf = leaf("n0", 0, 9, "zero", rid(10));
    const store = new Store(file);
    store.load(events);
    store.commit(create);
    store.commit(later);
    store.commit(firstLeaf);
    store.close();

    const reopened = new Store(file);
    const loaded = reopened.load(events);
    expect(loaded).toHaveLength(3);
    expect(loaded.filter(change => change.anchor === rid(10))).toEqual([create, firstLeaf]);
    const promoted = restore(events, loaded);
    expect(pendingRanges(promoted)).toEqual([[13, 20, "later"]]);
    expect(promoted.nextStep).toBe(10);
    expect(promoted.nodes.get("n0")?.summary).toBe("zero");
    expect(reopened.load(events.slice(0, 11))).toEqual([create, firstLeaf]);
    expect(
      pendingRanges(restore(events.slice(0, 11), reopened.load(events.slice(0, 11)))),
    ).toEqual([]);
    expect(reopened.load(events.slice(0, 10))).toEqual([]);
    reopened.close();

    const secondLeaf = leaf("n1", 10, 20, "one", rid(25));
    const next = new Store(file);
    next.load(events);
    next.commit(secondLeaf);
    next.close();

    const reloaded = new Store(file);
    const changes = reloaded.load(events);
    expect(changes.filter(change => change.anchor === rid(25)).map(change => change.callId)).toEqual([
      "note-13",
      "call-n1",
    ]);
    const consumed = restore(events, changes);
    expect(pendingRanges(consumed)).toEqual([]);
    expect(consumed.nextStep).toBe(21);
    reloaded.close();

    const reviveFile = sessionFile("pending-revive");
    const held = pending(13, 20, "held", rid(25), "note-held");
    const covering = leaf("n0", 0, 20, "covering", rid(30));
    const revive = new Store(reviveFile);
    revive.load(events);
    revive.commit(held);
    revive.commit(covering);
    revive.close();

    const reviveLoaded = new Store(reviveFile);
    expect(pendingRanges(restore(events, reviveLoaded.load(events)))).toEqual([]);
    expect(
      pendingRanges(restore(events.slice(0, 26), reviveLoaded.load(events.slice(0, 26)))),
    ).toEqual([[13, 20, "held"]]);
    expect(
      pendingRanges(restore(events.slice(0, 31), reviveLoaded.load(events.slice(0, 31)))),
    ).toEqual([]);
    reviveLoaded.close();
  });

  test("consumes every pending entry a formal leaf overlaps and keeps disjoint ranges", () => {
    const events = timeline(40);
    const file = sessionFile("pending-overlaps");
    const first = pending(5, 9, "first", rid(15), "note-first");
    const second = pending(10, 12, "second", rid(15), "note-second");
    const third = pending(13, 20, "third", rid(25), "note-third");
    const wide = leaf("n0", 0, 12, "wide", rid(15));
    const store = new Store(file);
    store.load(events);
    for (const change of [first, second, third, wide]) store.commit(change);
    store.close();

    const reopened = new Store(file);
    expect(pendingRanges(restore(events, reopened.load(events)))).toEqual([[13, 20, "third"]]);
    reopened.close();

    const rest = leaf("n1", 13, 20, "rest", rid(25));
    const next = new Store(file);
    next.load(events);
    next.commit(rest);
    next.close();

    const reloaded = new Store(file);
    const consumed = restore(events, reloaded.load(events));
    expect(pendingRanges(consumed)).toEqual([]);
    expect(consumed.nextStep).toBe(21);
    reloaded.close();

    const partialFile = sessionFile("pending-partial");
    const partial = pending(5, 9, "partial", rid(10), "note-partial");
    const head = leaf("n0", 0, 7, "head", rid(10));
    const partialStore = new Store(partialFile);
    partialStore.load(events);
    partialStore.commit(partial);
    partialStore.commit(head);
    expect(pendingRanges(restore(events, partialStore.load(events)))).toEqual([]);
    partialStore.close();
  });

  test("keeps earlier work when a formal promotion write fails and retries once", () => {
    const file = sessionFile("pending-failed-promotion");
    const events = timeline(40);
    const first = pending(13, 20, "first", rid(25), "note-first");
    const second = pending(21, 25, "second", rid(30), "note-second");
    const zero = leaf("n0", 0, 9, "zero", rid(10));
    const store = new Store(file);
    store.load(events);
    store.commit(first);
    store.commit(second);
    store.commit(zero);
    store.close();

    const databasePath = join(file.slice(0, -".jsonl".length), "context.sqlite");
    const trigger = new Database(databasePath);
    trigger.run(
      "CREATE TRIGGER fail_n1 BEFORE INSERT ON step_operations WHEN NEW.node_id = 'n1' " +
        "BEGIN SELECT RAISE(ABORT, 'injected write failure'); END",
    );
    trigger.close();

    const failing = new Store(file);
    failing.load(events);
    expect(() => failing.commit(leaf("n1", 10, 20, "one", rid(35)))).toThrow(
      /injected write failure/,
    );
    failing.close();

    const afterFailure = new Store(file);
    const kept = afterFailure.load(events);
    expect(
      kept.filter((change): change is Operation => "node" in change).map(change => change.node.id),
    ).toEqual(["n0"]);
    expect(pendingRanges(restore(events, kept))).toEqual([
      [13, 20, "first"],
      [21, 25, "second"],
    ]);
    afterFailure.close();

    const drop = new Database(databasePath);
    drop.run("DROP TRIGGER fail_n1");
    drop.close();

    const retry = new Store(file);
    retry.load(events);
    retry.commit(leaf("n1", 10, 20, "one", rid(35)));
    const retried = retry.load(events);
    expect(
      retried
        .filter((change): change is Operation => "node" in change)
        .map(change => change.node.id),
    ).toEqual(["n0", "n1"]);
    const afterRetry = restore(events, retried);
    expect(pendingRanges(afterRetry)).toEqual([[21, 25, "second"]]);
    expect(afterRetry.nextStep).toBe(21);

    retry.commit(leaf("n2", 21, 25, "two", rid(38)));
    const finished = restore(events, retry.load(events));
    expect(pendingRanges(finished)).toEqual([]);
    expect(finished.nextStep).toBe(26);
    retry.close();
  });

  test("keeps pending summaries out of the view source digest", () => {
    const file = sessionFile("pending-view");
    const events = timeline(40);
    const view: ViewCheckpoint = {
      version: 2,
      model: "provider/model",
      timestamp: 1_700_000_000_000,
      consumedSteps: 5,
      threshold: 128_000,
      stage: 0,
      forceThreshold: 192_000,
      visible: [],
      reminders: [],
      displayed: [],
      protectedUsers: [],
      awaitingUsage: false,
      usageFloor: 0,
      reminderAnchor: 0,
      operations: 1,
      rebuiltBy: "initial",
    };
    const store = new Store(file);
    store.load(events);
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    store.saveView(view);
    store.commit(pending(13, 20, "draft", rid(25), "note-13"));
    expect(store.loadView()).toEqual(view);
    store.close();

    const reopened = new Store(file);
    reopened.load(events);
    expect(reopened.loadView()).toEqual(view);
    reopened.commit(edit(pending(13, 20, "draft", rid(25), "note-13"), "revised", "revise-13"));
    expect(reopened.loadView()).toEqual(view);
    reopened.close();
  });
});
