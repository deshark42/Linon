import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { restore, type HistoryEvent, type Operation, type SummaryNode } from "../src/core.ts";
import type { RetentionMeter } from "../src/retention.ts";
import { cleanupSessions, Store } from "../src/store.ts";
import { prompts } from "../src/prompts.ts";
import { defaultConfig, prepareView, type ViewCheckpoint } from "../src/view.ts";

const scratch = join(homedir(), "tmp", "memory", "behavior-tests");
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

function userEvent(id: string, steps: number, text = id): HistoryEvent {
  return { ids: [id], kind: "user", step: steps, read: () => text };
}

function leaf(id: string, start: number, end: number, summary: string, anchor: string): Operation {
  return { anchor, callId: `call-${id}`, node: { id, start, end, level: 1, summary } };
}

function merge(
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
    callId: `call-${id}`,
    node: { id, start, end, level, summary, children: [left, right] },
  };
}

function revise(operation: Operation, summary: string, callId = `rev-${operation.node.id}`): Operation {
  return {
    anchor: operation.anchor,
    callId,
    revision: true,
    node: { ...operation.node, summary },
  };
}

function dbPath(sessionFile: string): string {
  return join(sessionFile.slice(0, -".jsonl".length), "context.sqlite");
}

function realSession(name: string): string {
  const sessionFile = join(root, `${name}.jsonl`);
  writeFileSync(sessionFile, "");
  const store = new Store(sessionFile);
  store.load(timeline(10));
  store.commit(leaf("n0", 0, 4, `${name} summary`, rid(5)));
  store.close();
  return sessionFile;
}

const LEGACY_APPLICATION_ID = 1_329_812_562;

function legacySession(name: string, rows = true): string {
  const sessionFile = join(root, `${name}.jsonl`);
  writeFileSync(sessionFile, "");
  const directory = sessionFile.slice(0, -".jsonl".length);
  mkdirSync(directory, { recursive: true });
  const raw = new Database(dbPath(sessionFile), { create: true, readwrite: true });
  raw.exec("PRAGMA journal_mode = DELETE");
  raw.exec(`PRAGMA application_id = ${LEGACY_APPLICATION_ID}`);
  raw.exec("PRAGMA user_version = 2");
  raw.exec(`
    CREATE TABLE event_ids (
      event_id TEXT NOT NULL,
      record_id TEXT NOT NULL,
      PRIMARY KEY (event_id, record_id)
    );
    CREATE TABLE operations (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      anchor TEXT NOT NULL,
      call_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      level INTEGER NOT NULL,
      start_index INTEGER NOT NULL,
      end_index INTEGER NOT NULL,
      summary TEXT NOT NULL,
      left_id TEXT,
      right_id TEXT,
      UNIQUE(anchor, node_id)
    );
    CREATE TABLE operation_events (
      operation_seq INTEGER NOT NULL,
      position INTEGER NOT NULL,
      event_primary TEXT NOT NULL,
      PRIMARY KEY (operation_seq, position),
      FOREIGN KEY (operation_seq) REFERENCES operations(seq) ON DELETE CASCADE
    );
  `);
  if (rows) {
    raw.exec(`
      INSERT INTO event_ids (event_id, record_id) VALUES ('e0', 'r0'), ('e1', 'r1'), ('e2', 'r2'), ('e3', 'r3'), ('e4', 'r4'), ('e5', 'r5');
      INSERT INTO operations (anchor, call_id, node_id, level, start_index, end_index, summary, left_id, right_id)
        VALUES ('r5', 'legacy-call', 'N0', 1, 0, 4, 'legacy summary', NULL, NULL);
      INSERT INTO operation_events (operation_seq, position, event_primary)
        VALUES (1, 0, 'e0'), (1, 1, 'e1'), (1, 2, 'e2'), (1, 3, 'e3'), (1, 4, 'e4');
    `);
  }
  raw.close();
  return sessionFile;
}

function legacyRows(sessionFile: string): unknown[] {
  const raw = new Database(dbPath(sessionFile), { readonly: true });
  try {
    return [
      raw.query("SELECT seq, anchor, call_id, node_id, level, start_index, end_index, summary, left_id, right_id FROM operations ORDER BY seq").all(),
      raw.query("SELECT operation_seq, position, event_primary FROM operation_events ORDER BY operation_seq, position").all(),
      raw.query("SELECT event_id, record_id FROM event_ids ORDER BY event_id, record_id").all(),
    ];
  } finally {
    raw.close();
  }
}

function userVersion(sessionFile: string): number {
  const raw = new Database(dbPath(sessionFile), { readonly: true });
  try {
    return (raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    raw.close();
  }
}

function tableNames(sessionFile: string): string[] {
  const raw = new Database(dbPath(sessionFile), { readonly: true });
  try {
    return (raw.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
      .map(table => table.name)
      .filter(name => !name.startsWith("sqlite_"))
      .sort();
  } finally {
    raw.close();
  }
}

describe("Store", () => {
  test("keeps an in-memory store working without files", () => {
    const store = new Store(undefined);
    const events = timeline(12);
    expect(store.load(events)).toEqual([]);
    const operation = leaf("n0", 0, 4, "zero", rid(5));
    store.commit(operation);
    expect(store.load(events)).toEqual([operation]);
    store.close();
    expect(existsSync(join(root, "context.sqlite"))).toBe(false);
  });

  test("creates the per-session SQLite file beside the session file", () => {
    const sessionFile = join(root, "abc.jsonl");
    const events = timeline(12);
    const store = new Store(sessionFile);
    expect(store.load(events)).toEqual([]);
    expect(existsSync(dbPath(sessionFile))).toBe(false);
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    store.close();
    expect(existsSync(join(root, "abc", "context.sqlite"))).toBe(true);
    expect(existsSync(sessionFile)).toBe(false);
  });

  test("round-trips anchors, call ids, nodes and children across restarts", () => {
    const sessionFile = join(root, "abc.jsonl");
    const events = timeline(40);
    const first = leaf("n0", 0, 4, "zero", rid(5));
    const second = leaf("n1", 5, 9, "one", rid(10));
    const parent = merge("n0-1", "n0", "n1", 0, 9, 2, "both", rid(11));
    const store = new Store(sessionFile);
    store.load(events);
    for (const operation of [first, second, parent]) store.commit(operation);
    store.close();

    const reopened = new Store(sessionFile);
    expect(reopened.load(events)).toEqual([first, second, parent]);
    reopened.close();
  });

  test("persists revisions after their creation in commit order", () => {
    const sessionFile = join(root, "revisions.jsonl");
    const events = timeline(40);
    const first = leaf("n0", 0, 4, "zero", rid(5));
    const second = leaf("n1", 5, 9, "one", rid(10));
    const parent = merge("n0-1", "n0", "n1", 0, 9, 2, "both", rid(11));
    const revisedLeaf = revise(first, "zero revised");
    const revisedParent = revise(parent, "both revised");
    const store = new Store(sessionFile);
    store.load(events);
    for (const operation of [first, second, parent, revisedLeaf, revisedParent]) store.commit(operation);
    store.close();

    const reopened = new Store(sessionFile);
    expect(reopened.load(events)).toEqual([first, second, parent, revisedLeaf, revisedParent]);
    reopened.close();
  });

  test("lets later revisions win while keeping earlier revisions idempotent", () => {
    const sessionFile = join(root, "revision-order.jsonl");
    const events = timeline(20);
    const first = leaf("n0", 0, 4, "zero", rid(5));
    const second = revise(first, "second pass", "rev-a");
    const third = revise(first, "third pass", "rev-b");
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(first);
    store.commit(second);
    store.commit(second);
    store.commit(third);
    expect(store.load(events)).toEqual([first, second, third]);
    store.close();

    const reopened = new Store(sessionFile);
    expect(reopened.load(events)).toEqual([first, second, third]);
    reopened.close();
  });

  test("keys revision replay on the call id so repeated text wins by call order", () => {
    const sessionFile = join(root, "revision-replay.jsonl");
    const events = timeline(20);
    const first = leaf("n0", 0, 4, "zero", rid(5));
    const passA = revise(first, "pass A", "rev-a");
    const passB = revise(first, "pass B", "rev-b");
    const passAAgain = revise(first, "pass A", "rev-c");
    const store = new Store(sessionFile);
    store.load(events);
    for (const operation of [first, passA, passB, passAAgain]) store.commit(operation);
    store.commit(passAAgain);
    expect(store.load(events)).toEqual([first, passA, passB, passAAgain]);
    store.close();

    const reopened = new Store(sessionFile);
    const loaded = reopened.load(events);
    expect(loaded).toEqual([first, passA, passB, passAAgain]);
    expect(loaded[loaded.length - 1]?.node.summary).toBe("pass A");
    reopened.close();

    const memory = new Store(undefined);
    memory.load(events);
    for (const operation of [first, passA, passB, passAAgain]) memory.commit(operation);
    memory.commit(passAAgain);
    expect(memory.load(events)).toEqual([first, passA, passB, passAAgain]);
    memory.close();
  });

  test("rejects revisions of unknown or mismatched nodes", () => {
    const store = new Store(undefined);
    const events = timeline(20);
    store.load(events);
    const first = leaf("n0", 0, 4, "zero", rid(5));
    store.commit(first);

    expect(() => store.commit(revise(leaf("n9", 0, 4, "ghost", rid(5)), "revised"))).toThrow();
    expect(() => store.commit({
      anchor: rid(5),
      callId: "rev-span",
      revision: true,
      node: { id: "n0", start: 1, end: 4, level: 1, summary: "changed span" },
    })).toThrow();
    expect(() => store.commit({
      anchor: rid(5),
      callId: "rev-level",
      revision: true,
      node: { id: "n0", start: 0, end: 4, level: 2, summary: "changed level" },
    })).toThrow();
    expect(() => store.commit({
      anchor: rid(5),
      callId: "rev-children",
      revision: true,
      node: { id: "n0", start: 0, end: 4, level: 1, summary: "changed shape", children: ["n0", "n1"] },
    })).toThrow();
    expect(store.load(events)).toEqual([first]);
    store.close();
  });

  test("drops revisions whose anchor is off the current branch", () => {
    const sessionFile = join(root, "revision-branch.jsonl");
    const events = timeline(40);
    const first = leaf("n0", 0, 4, "zero", rid(5));
    const revision: Operation = {
      anchor: rid(25),
      callId: "rev-late",
      revision: true,
      node: { ...first.node, summary: "zero revised" },
    };
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(first);
    store.commit(revision);
    store.close();

    const reopened = new Store(sessionFile);
    expect(reopened.load(events.slice(0, 20))).toEqual([first]);
    expect(reopened.load(events)).toEqual([first, revision]);
    reopened.close();
  });

  test("drops both a creation and its revision when the target node does not restore", () => {
    const sessionFile = join(root, "revision-creation.jsonl");
    const events = timeline(40);
    const first = leaf("n0", 0, 4, "zero", rid(25));
    const revision = revise(first, "zero revised");
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(first);
    store.commit(revision);
    store.close();

    const reopened = new Store(sessionFile);
    expect(reopened.load(events.slice(0, 20))).toEqual([]);
    expect(reopened.load(events)).toEqual([first, revision]);
    reopened.close();
  });

  test("does not persist raw message text", () => {
    const sessionFile = join(root, "secret.jsonl");
    const marker = "TOP-SECRET-RAW-TEXT";
    const events = [stepEvent(0, marker), stepEvent(1, "ordinary")];
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(leaf("n0", 0, 0, "summary only", rid(1)));
    store.close();
    const directory = join(root, "secret");
    const bytes = readdirSync(directory)
      .map(name => readFileSync(join(directory, name)))
      .reduce((all, current) => Buffer.concat([all, current]), Buffer.alloc(0));
    expect(bytes.includes(Buffer.from(marker))).toBe(false);
  });

  test("returns only operations whose anchors exist on the active path", () => {
    const sessionFile = join(root, "branch.jsonl");
    const events = timeline(40);
    const early = leaf("n0", 0, 4, "zero", rid(5));
    const late = leaf("n1", 5, 9, "one", rid(25));
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(early);
    store.commit(late);
    store.close();

    const reopened = new Store(sessionFile);
    const earlyBranch = Array.from({ length: 10 }, (_, i) => stepEvent(i));
    expect(reopened.load(earlyBranch)).toEqual([early]);
    const full = reopened.load(events);
    expect(full).toEqual([early, late]);
    reopened.close();
  });

  test("drops operations whose covered step identities changed", () => {
    const sessionFile = join(root, "cut.jsonl");
    const events = timeline(20);
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    store.close();

    const rewritten = timeline(20);
    rewritten[0] = { ...rewritten[0]!, ids: ["other-0"] };
    const reopened = new Store(sessionFile);
    expect(reopened.load(rewritten)).toEqual([]);
    reopened.close();
  });

  test("keeps the restored leaf chain contiguous when a covered tool result id was replaced", () => {
    const sessionFile = join(root, "contiguous-results.jsonl");
    const events = timeline(20);
    events[2] = { ...events[2]!, ids: [rid(2), "call-2", "result-2"] };
    const first = leaf("n0", 0, 4, "zero", rid(5));
    const second = leaf("n1", 5, 9, "one", rid(10));
    const parent = merge("n0-1", "n0", "n1", 0, 9, 2, "both", rid(11));
    const store = new Store(sessionFile);
    store.load(events);
    for (const operation of [first, second, parent]) store.commit(operation);
    expect(store.load(events)).toEqual([first, second, parent]);
    store.close();

    const replaced = timeline(20);
    replaced[2] = { ...replaced[2]!, ids: [rid(2), "call-2", "result-2-other"] };
    const reopened = new Store(sessionFile);
    expect(reopened.load(replaced)).toEqual([]);
    expect(reopened.load(events)).toEqual([first, second, parent]);
    reopened.close();

    const memory = new Store(undefined);
    memory.load(events);
    for (const operation of [first, second, parent]) memory.commit(operation);
    expect(memory.load(replaced)).toEqual([]);
    memory.close();
  });

  test("keeps a compression when the anchor event gains its own tool result", () => {
    const sessionFile = join(root, "anchor-append.jsonl");
    const events = timeline(20);
    const operation = leaf("n0", 0, 4, "zero", rid(5));
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(operation);
    store.close();

    const appended = timeline(20);
    appended[5] = { ...appended[5]!, ids: [rid(5), "tool-result-5"] };
    const reopened = new Store(sessionFile);
    expect(reopened.load(appended)).toEqual([operation]);
    expect(reopened.load(events)).toEqual([operation]);
    reopened.close();

    const memory = new Store(undefined);
    memory.load(events);
    memory.commit(operation);
    expect(memory.load(appended)).toEqual([operation]);
    memory.close();
  });

  test("drops a compression when the anchor event's assistant id changed", () => {
    const sessionFile = join(root, "anchor-cut.jsonl");
    const events = timeline(20);
    const operation = leaf("n0", 0, 4, "zero", rid(5));
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(operation);
    store.close();

    const rewritten = timeline(20);
    rewritten[5] = { ...rewritten[5]!, ids: ["moved-5", rid(5)] };
    const reopened = new Store(sessionFile);
    expect(reopened.load(rewritten)).toEqual([]);
    expect(reopened.load(events)).toEqual([operation]);
    reopened.close();
  });

  test("restores an earlier valid compression shadowed by a rewound recompression", () => {
    const sessionFile = join(root, "shadowed.jsonl");
    const events = timeline(20);
    const first = leaf("n0", 0, 4, "branch a", rid(5));
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(first);
    store.close();

    const branch = timeline(20);
    branch[2] = { ...branch[2]!, ids: [rid(2), "result-2"] };
    branch[5] = userEvent("rewind-5", 5);
    const rewind = new Store(sessionFile);
    rewind.load(branch);
    const shadow = leaf("n0", 0, 4, "branch b", "rewind-5");
    rewind.commit(shadow);
    rewind.close();

    const reopened = new Store(sessionFile);
    expect(reopened.load(branch)).toEqual([shadow]);
    expect(reopened.load(events)).toEqual([first]);
    reopened.close();

    const memory = new Store(undefined);
    memory.load(events);
    memory.commit(first);
    memory.load(branch);
    memory.commit(shadow);
    expect(memory.load(events)).toEqual([first]);
    memory.close();
  });

  test("filters a branch that starts before a persisted anchor", () => {
    const sessionFile = join(root, "forkpoint.jsonl");
    const full = timeline(40);
    const store = new Store(sessionFile);
    store.load(full);
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    store.commit(leaf("n1", 5, 9, "one", rid(30)));
    store.close();
    const branch = full.slice(0, 20);
    const reopened = new Store(sessionFile);
    expect(reopened.load(branch)).toEqual([leaf("n0", 0, 4, "zero", rid(5))]);
    expect(reopened.load(full)).toEqual([
      leaf("n0", 0, 4, "zero", rid(5)),
      leaf("n1", 5, 9, "one", rid(30)),
    ]);
    reopened.close();
  });

  test("shares copied fork artifacts while new branches stay separate", () => {
    const source = join(root, "abc.jsonl");
    const destination = join(root, "def.jsonl");
    const full = timeline(40);
    const shared = leaf("n0", 0, 4, "zero", rid(5));
    const storeSource = new Store(source);
    storeSource.load(full);
    storeSource.commit(shared);
    storeSource.close();

    const destinationArtifacts = destination.slice(0, -".jsonl".length);
    cpSync(source.slice(0, -".jsonl".length), destinationArtifacts, { recursive: true });

    const fork = new Store(destination);
    expect(fork.load(full)).toEqual([shared]);
    const own = leaf("n1", 5, 9, "one", rid(10));
    fork.commit(own);
    fork.close();

    const forkReopened = new Store(destination);
    expect(forkReopened.load(full)).toEqual([shared, own]);
    forkReopened.close();

    const sourceReopened = new Store(source);
    expect(sourceReopened.load(full)).toEqual([shared]);
    sourceReopened.close();
  });

  test("keeps same-numbered branches from leaking into each other", () => {
    const leftFile = join(root, "left.jsonl");
    const rightFile = join(root, "right.jsonl");
    const events = timeline(20);
    const leftStore = new Store(leftFile);
    leftStore.load(events);
    leftStore.commit(leaf("n0", 0, 4, "left summary", rid(5)));
    leftStore.close();

    const rightStore = new Store(rightFile);
    rightStore.load(events);
    rightStore.commit(leaf("n0", 0, 4, "right summary", rid(5)));
    rightStore.close();

    const left = new Store(leftFile);
    expect(left.load(events)).toEqual([leaf("n0", 0, 4, "left summary", rid(5))]);
    left.close();
    const right = new Store(rightFile);
    expect(right.load(events)).toEqual([leaf("n0", 0, 4, "right summary", rid(5))]);
    right.close();
  });

  test("restarts numbering after a clear boundary", () => {
    const sessionFile = join(root, "cleared.jsonl");
    const before = timeline(20);
    const store = new Store(sessionFile);
    store.load(before);
    store.commit(leaf("n0", 0, 4, "old summary", rid(5)));
    store.close();

    const after = Array.from({ length: 10 }, (_, i) => {
      const item = stepEvent(i);
      item.ids = [`s${i}`];
      return item;
    });
    const reopened = new Store(sessionFile);
    expect(reopened.load(after)).toEqual([]);
    const fresh = leaf("n0", 0, 4, "new summary", "s5");
    reopened.commit(fresh);
    reopened.close();

    const restarted = new Store(sessionFile);
    expect(restarted.load(after)).toEqual([fresh]);
    restarted.close();
  });

  test("survives repeated close calls", () => {
    const sessionFile = join(root, "closed.jsonl");
    const store = new Store(sessionFile);
    store.load(timeline(4));
    store.commit(leaf("n0", 0, 1, "zero", rid(2)));
    store.close();
    expect(() => store.close()).not.toThrow();
  });

  test("treats an identical commit as idempotent and rejects changed data", () => {
    const sessionFile = join(root, "commit.jsonl");
    const events = timeline(20);
    const operation = leaf("n0", 0, 4, "zero", rid(5));
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(operation);
    expect(() => store.commit(operation)).not.toThrow();

    const variants: Operation[] = [
      { ...operation, callId: "other-call" },
      { ...operation, node: { ...operation.node, summary: "changed" } },
      { ...operation, node: { ...operation.node, end: 3 } },
      { ...operation, node: { ...operation.node, level: 2 } },
    ];
    for (const variant of variants) {
      expect(() => store.commit(variant)).toThrow(/already exists with different data/);
    }
    expect(() =>
      store.commit({ ...operation, node: { ...operation.node, level: 2, children: ["n0", "n1"] } }),
    ).toThrow(/requires both children to exist/);

    const shifted = timeline(20);
    shifted[3] = { ...shifted[3]!, ids: [rid(3), "extra"] };
    store.load(shifted);
    expect(() => store.commit(operation)).toThrow(/already exists with different data/);
    expect(store.load(events)).toEqual([operation]);
    store.close();

    const reopened = new Store(sessionFile);
    expect(reopened.load(events)).toEqual([operation]);
    reopened.commit(operation);
    expect(reopened.load(events)).toEqual([operation]);
    reopened.close();
  });

  test("requires load before commit", () => {
    const store = new Store(undefined);
    expect(() => store.commit(leaf("n0", 0, 4, "zero", rid(5)))).toThrow(/requires load/);
    store.close();
  });

  test("rejects anchors that are absent or not after the covered steps", () => {
    const store = new Store(undefined);
    const events = timeline(20);
    store.load(events);
    expect(() => store.commit(leaf("n0", 0, 4, "zero", "missing"))).toThrow(/not on the current branch/);
    expect(() => store.commit(leaf("n0", 0, 4, "zero", rid(4)))).toThrow();
    expect(() => store.commit(leaf("n0", 0, 9, "zero", rid(5)))).toThrow();
    expect(store.load(events)).toEqual([]);
    store.close();
  });

  test("rejects covered steps that are incomplete or outside the branch", () => {
    const store = new Store(undefined);
    const events = timeline(20);
    events[3] = { ...events[3]!, complete: false };
    store.load(events);
    expect(() => store.commit(leaf("n0", 0, 4, "zero", rid(5)))).toThrow();
    expect(() => store.commit(leaf("n0", 10, 14, "zero", rid(5)))).toThrow();
    expect(store.load(events)).toEqual([]);
    store.close();
  });

  test("rejects operations without stable ids or with invalid nodes", () => {
    const store = new Store(undefined);
    const events = timeline(20);
    events[2] = { ...events[2]!, ids: [] };
    store.load(events);
    expect(() => store.commit(leaf("n0", 0, 4, "zero", rid(5)))).toThrow();
    expect(() => store.commit({
      anchor: rid(5),
      callId: "",
      node: { id: "n1", start: 0, end: 0, level: 1, summary: "zero" },
    })).toThrow();
    expect(() => store.commit({
      anchor: rid(5),
      callId: "call",
      node: { id: "", start: 0, end: 0, level: 1, summary: "zero" },
    })).toThrow();
    expect(() => store.commit({
      anchor: rid(5),
      callId: "call",
      node: { id: "n1", start: 2, end: 1, level: 1, summary: "zero" },
    })).toThrow();
    store.close();
  });

  test("refuses unowned databases without modifying them", () => {
    const sessionFile = join(root, "unowned.jsonl");
    writeFileSync(sessionFile, "");
    const database = dbPath(sessionFile);
    mkdirSync(join(root, "unowned"), { recursive: true });
    const raw = new Database(database);
    raw.exec("CREATE TABLE unowned (value TEXT)");
    raw.close();
    const before = readFileSync(database);

    const store = new Store(sessionFile);
    expect(() => store.load(timeline(10))).toThrow(/refusing unowned database/);
    store.close();
    expect(readFileSync(database).equals(before)).toBe(true);

    const plainFile = join(root, "plain-foreign.jsonl");
    writeFileSync(plainFile, "");
    const plainDatabase = dbPath(plainFile);
    mkdirSync(join(root, "plain-foreign"), { recursive: true });
    writeFileSync(plainDatabase, "not a database");
    const plainBefore = readFileSync(plainDatabase);
    const plainStore = new Store(plainFile);
    expect(() => plainStore.load(timeline(10))).toThrow(/refusing unowned database/);
    plainStore.close();
    expect(readFileSync(plainDatabase).equals(plainBefore)).toBe(true);
  });

  test("refuses corrupt owned databases with missing step tables without rebuilding them", () => {
    const sessionFile = realSession("corrupt");
    const database = dbPath(sessionFile);
    const raw = new Database(database);
    raw.exec("DROP TABLE step_operations");
    raw.exec("DROP TABLE step_views");
    raw.exec("DROP TABLE step_view_blobs");
    raw.close();
    const before = readFileSync(database);

    const store = new Store(sessionFile);
    expect(() => store.load(timeline(10))).toThrow(/corrupt/);
    store.close();
    expect(existsSync(database)).toBe(true);
    expect(readFileSync(database).equals(before)).toBe(true);

    const retry = new Store(sessionFile);
    expect(() => retry.load(timeline(10))).toThrow(/corrupt/);
    retry.close();
  });

  test("refuses a newer schema without modifying the database", () => {
    const sessionFile = realSession("newer");
    const database = dbPath(sessionFile);
    const raw = new Database(database);
    raw.exec("PRAGMA user_version = 4");
    raw.close();
    const before = readFileSync(database);

    const store = new Store(sessionFile);
    expect(() => store.load(timeline(10))).toThrow(/newer than supported/);
    store.close();
    expect(readFileSync(database).equals(before)).toBe(true);

    const retry = new Store(sessionFile);
    expect(() => retry.load(timeline(10))).toThrow(/newer than supported/);
    retry.close();
  });

  test("throws when an open database disappears", () => {
    const sessionFile = join(root, "vanished.jsonl");
    const events = timeline(10);
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    rmSync(dbPath(sessionFile));

    expect(() => store.load(events)).toThrow(/context database is missing/);
    expect(() => store.commit(leaf("n1", 5, 9, "one", rid(10)))).toThrow(/context database is missing/);
    store.close();
  });

  test("copies an owned previous database only when the destination is absent", () => {
    const previous = realSession("previous");
    const destination = join(root, "forked.jsonl");
    const fork = new Store(destination, { previousSessionFile: previous });
    expect(fork.load(timeline(10))).toEqual([leaf("n0", 0, 4, "previous summary", rid(5))]);
    expect(existsSync(dbPath(destination))).toBe(true);
    fork.close();

    const reopened = new Store(destination);
    expect(reopened.load(timeline(10))).toEqual([leaf("n0", 0, 4, "previous summary", rid(5))]);
    reopened.close();
    expect(existsSync(dbPath(previous))).toBe(true);
  });

  test("prefers a destination database over the previous session", () => {
    const previous = realSession("previous");
    const destination = realSession("destination");
    const fork = new Store(destination, { previousSessionFile: previous });
    expect(fork.load(timeline(10))).toEqual([leaf("n0", 0, 4, "destination summary", rid(5))]);
    fork.close();
  });

  test("skips an unowned previous database when forking", () => {
    const previous = join(root, "unowned-previous.jsonl");
    const previousDatabase = dbPath(previous);
    mkdirSync(join(root, "unowned-previous"), { recursive: true });
    const raw = new Database(previousDatabase);
    raw.exec("CREATE TABLE unowned (value TEXT)");
    raw.close();
    const before = readFileSync(previousDatabase);

    const destination = join(root, "fresh.jsonl");
    const fork = new Store(destination, { previousSessionFile: previous });
    expect(fork.load(timeline(10))).toEqual([]);
    expect(existsSync(dbPath(destination))).toBe(false);
    fork.commit(leaf("n0", 0, 4, "fresh", rid(5)));
    expect(fork.load(timeline(10))).toEqual([leaf("n0", 0, 4, "fresh", rid(5))]);
    fork.close();
    expect(readFileSync(previousDatabase).equals(before)).toBe(true);
  });

  test("upgrades a legacy v2 database without reapplying legacy E nodes", () => {
    const sessionFile = legacySession("legacy");
    const before = legacyRows(sessionFile);
    const events = timeline(20);
    const store = new Store(sessionFile);
    expect(store.load(events)).toEqual([]);
    expect(userVersion(sessionFile)).toBe(3);

    const fresh = leaf("n0", 0, 4, "step summary", rid(5));
    store.commit(fresh);
    expect(store.load(events)).toEqual([fresh]);
    store.close();

    expect(legacyRows(sessionFile)).toEqual(before);
    const reopened = new Store(sessionFile);
    expect(reopened.load(events)).toEqual([fresh]);
    reopened.close();
    expect(legacyRows(sessionFile)).toEqual(before);
  });

  test("keeps the legacy E summaries out of the Step state after upgrade", () => {
    const sessionFile = legacySession("legacy-isolated");
    const events = timeline(20);
    const store = new Store(sessionFile);
    store.load(events);
    const fresh = leaf("n0", 0, 4, "step summary", rid(5));
    store.commit(fresh);
    store.commit(revise(fresh, "step summary revised"));
    store.close();

    const reopened = new Store(sessionFile);
    const operations = reopened.load(events);
    expect(operations).toEqual([fresh, revise(fresh, "step summary revised")]);
    expect(operations.some(operation => operation.node.id === "N0")).toBe(false);
    reopened.close();
  });

  test("creates only step tables in a fresh database", () => {
    const sessionFile = join(root, "fresh-tables.jsonl");
    const store = new Store(sessionFile);
    store.load(timeline(10));
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    store.close();
    expect(tableNames(sessionFile)).toEqual(["step_operations", "step_view_blobs", "step_views"]);
  });

  test("refuses a legacy v2 database with a missing table before upgrading it", () => {
    const sessionFile = legacySession("legacy-corrupt");
    const database = dbPath(sessionFile);
    const raw = new Database(database);
    raw.exec("DROP TABLE operation_events");
    raw.close();
    const before = readFileSync(database);

    const store = new Store(sessionFile);
    expect(() => store.load(timeline(10))).toThrow(/corrupt/);
    store.close();
    expect(readFileSync(database).equals(before)).toBe(true);
    expect(userVersion(sessionFile)).toBe(2);
    expect(tableNames(sessionFile)).not.toContain("step_operations");
  });
});

function checkpoint(
  model: string,
  timestamp: number,
  overrides: Partial<ViewCheckpoint> = {},
): ViewCheckpoint {
  return {
    version: 1,
    model,
    timestamp,
    consumedSteps: 0,
    threshold: 128_000,
    visible: [],
    reminders: [],
    pressure: false,
    waiting: false,
    awaitingUsage: false,
    usageFloor: 0,
    reminderAnchor: 0,
    operations: 0,
    rebuiltBy: "initial",
    ...overrides,
  };
}

function viewRowCounts(sessionFile: string): { views: number; blobs: number } {
  const raw = new Database(dbPath(sessionFile), { readonly: true });
  try {
    return {
      views: (raw.query("SELECT COUNT(*) AS count FROM step_views").get() as { count: number }).count,
      blobs: (raw.query("SELECT COUNT(*) AS count FROM step_view_blobs").get() as { count: number }).count,
    };
  } finally {
    raw.close();
  }
}

describe("checkpoints", () => {
  test("round-trips a checkpoint through SQLite without losing visible state", () => {
    const sessionFile = join(root, "views.jsonl");
    const events = timeline(20);
    const visible: SummaryNode[] = [
      { id: "n0", start: 0, end: 4, level: 1, summary: "zero" },
      { id: "n0-1", start: 0, end: 9, level: 2, summary: "both", children: ["n0", "n1"] },
    ];
    const view = checkpoint("provider/model-a", 1_700_000_000_000, {
      consumedSteps: 10,
      visible,
      reminders: [{ after: 10, text: "compress earlier steps" }],
      pressure: true,
      waiting: true,
      awaitingUsage: true,
      usageFloor: 120_000,
      reminderAnchor: 7,
      operations: 3,
      rebuiltBy: "threshold",
    });
    const store = new Store(sessionFile);
    store.load(events);
    store.saveView(view);
    expect(store.loadView()).toEqual(view);
    store.close();

    const reopened = new Store(sessionFile);
    reopened.load(events);
    const loaded = reopened.loadView();
    expect(loaded).toEqual(view);
    expect(JSON.parse(JSON.stringify(loaded))).toEqual(view);
    reopened.close();
  });

  test("returns one canonical frozen instance for repeated reads", () => {
    const sessionFile = join(root, "frozen.jsonl");
    const events = timeline(20);
    const store = new Store(sessionFile);
    store.load(events);
    store.saveView(checkpoint("model", 1, {
      visible: [{ id: "n0", start: 0, end: 4, level: 1, summary: "zero" }],
      reminders: [{ after: 5, text: "reminder" }],
    }));
    const first = store.loadView();
    const second = store.loadView();
    expect(first).toBe(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first?.visible)).toBe(true);
    expect(Object.isFrozen(first?.visible[0])).toBe(true);
    expect(Object.isFrozen(first?.reminders)).toBe(true);
    expect(Object.isFrozen(first?.reminders[0])).toBe(true);
    store.close();
  });

  test("keeps repeated saves idempotent and overwrites the view for the same prefix", () => {
    const sessionFile = join(root, "view-idempotence.jsonl");
    const events = timeline(20);
    const store = new Store(sessionFile);
    store.load(events);
    const first = checkpoint("model", 1);
    store.saveView(first);
    store.saveView(first);
    expect(viewRowCounts(sessionFile)).toEqual({ views: 1, blobs: 1 });

    const second = checkpoint("model", 2, { consumedSteps: 4 });
    store.saveView(second);
    expect(store.loadView()).toEqual(second);
    expect(viewRowCounts(sessionFile)).toEqual({ views: 1, blobs: 2 });
    store.close();
  });

  test("restores the deepest checkpoint whose prefix is still on the path", () => {
    const sessionFile = join(root, "view-depth.jsonl");
    const events = timeline(20);
    const early = checkpoint("model", 1, { consumedSteps: 3 });
    const later = checkpoint("model", 2, { consumedSteps: 8 });
    const store = new Store(sessionFile);
    store.load(events.slice(0, 5));
    store.saveView(early);
    store.load(events.slice(0, 10));
    store.saveView(later);

    expect(store.loadView()).toEqual(later);
    store.load(events.slice(0, 7));
    expect(store.loadView()).toEqual(early);
    store.load(events.slice(0, 4));
    expect(store.loadView()).toBeUndefined();
    store.close();
  });

  test("ignores checkpoints from other branches and after a reset", () => {
    const sessionFile = join(root, "view-branches.jsonl");
    const events = timeline(20);
    const view = checkpoint("model", 1);
    const store = new Store(sessionFile);
    store.load(events.slice(0, 10));
    store.saveView(view);

    const diverged = timeline(20);
    diverged[3] = { ...diverged[3]!, ids: ["other-3"] };
    store.load(diverged.slice(0, 10));
    expect(store.loadView()).toBeUndefined();

    const reset = Array.from({ length: 20 }, (_, i) => {
      const item = stepEvent(i);
      item.ids = [`s${i}`];
      return item;
    });
    store.load(reset);
    expect(store.loadView()).toBeUndefined();
    store.close();

    const reopened = new Store(sessionFile);
    reopened.load(events.slice(0, 10));
    expect(reopened.loadView()).toEqual(view);
    reopened.close();
  });

  test("keeps checkpoints while the path is extended and forks after the prefix", () => {
    const sessionFile = join(root, "view-append.jsonl");
    const events = timeline(20);
    const view = checkpoint("model", 1, { consumedSteps: 4 });
    const store = new Store(sessionFile);
    store.load(events.slice(0, 5));
    store.saveView(view);

    store.load(events.slice(0, 12));
    expect(store.loadView()).toEqual(view);

    const forked = [...events.slice(0, 5), ...timeline(20).slice(5).map((item, index) => ({
      ...item,
      ids: [`f${index + 5}`],
    }))];
    store.load(forked);
    expect(store.loadView()).toEqual(view);
    store.close();
  });

  test("isolates checkpoints between session databases", () => {
    const leftFile = join(root, "left-view.jsonl");
    const rightFile = join(root, "right-view.jsonl");
    const events = timeline(20);
    const view = checkpoint("model", 1);
    const left = new Store(leftFile);
    left.load(events);
    left.saveView(view);
    left.close();

    const right = new Store(rightFile);
    right.load(events);
    expect(right.loadView()).toBeUndefined();
    right.close();

    const reopened = new Store(leftFile);
    reopened.load(events);
    expect(reopened.loadView()).toEqual(view);
    reopened.close();
  });

  test("supports checkpoints in memory with the same prefix rules", () => {
    const store = new Store(undefined);
    const events = timeline(20);
    const early = checkpoint("model", 1, { consumedSteps: 2 });
    const later = checkpoint("model", 2, { consumedSteps: 6 });
    store.load(events.slice(0, 5));
    store.saveView(early);
    store.load(events.slice(0, 10));
    store.saveView(later);
    expect(store.loadView()).toEqual(later);
    store.load(events.slice(0, 6));
    expect(store.loadView()).toEqual(early);
    store.load(events.slice(0, 1));
    expect(store.loadView()).toBeUndefined();
    store.close();
    expect(existsSync(join(root, "context.sqlite"))).toBe(false);
  });

  test("requires an explicit loaded branch with a stable boundary before saving", () => {
    const store = new Store(undefined);
    expect(() => store.loadView()).toThrow(/requires load/);
    expect(() => store.saveView(checkpoint("model", 1))).toThrow(/requires load/);

    store.load([]);
    expect(store.loadView()).toBeUndefined();
    expect(() => store.saveView(checkpoint("model", 1))).toThrow();
    store.load([{ ...stepEvent(0), ids: [] }]);
    expect(() => store.saveView(checkpoint("model", 1))).toThrow();
    store.close();
  });

  test("keeps a frozen checkpoint when a revision replays but not when the structure changes", () => {
    const sessionFile = join(root, "view-revisions.jsonl");
    const events = timeline(20);
    const operation = leaf("n0", 0, 4, "zero", rid(5));
    const empty = checkpoint("model-a", 0);
    const store = new Store(sessionFile);
    store.load(events);
    store.saveView(empty);
    expect(store.loadView()).toEqual(empty);

    store.commit(operation);
    expect(store.loadView()).toBeUndefined();

    const view = checkpoint("model-a", 1, { visible: [operation.node] });
    store.saveView(view);
    expect(store.loadView()).toEqual(view);

    store.commit(revise(operation, "zero revised"));
    expect(store.loadView()).toEqual(view);
    store.close();

    const reopened = new Store(sessionFile);
    reopened.load(events);
    expect(reopened.loadView()).toEqual(view);

    const revisedView = checkpoint("model-a", 2, {
      visible: [{ ...operation.node, summary: "zero revised" }],
    });
    reopened.saveView(revisedView);
    expect(reopened.loadView()).toEqual(revisedView);

    const otherModel = checkpoint("model-b", 3, { visible: revisedView.visible });
    reopened.saveView(otherModel);
    expect(reopened.loadView()).toEqual(otherModel);
    expect(viewRowCounts(sessionFile)).toEqual({ views: 1, blobs: 4 });
    reopened.close();
  });

  test("drops a checkpoint when the stored boundary event identity changed", () => {
    const sessionFile = join(root, "view-boundary.jsonl");
    const events = timeline(20);
    const store = new Store(sessionFile);
    store.load(events.slice(0, 5));
    store.saveView(checkpoint("model", 1));

    const boundaryChanged = timeline(20);
    boundaryChanged[4] = { ...boundaryChanged[4]!, ids: [rid(4), "extra"] };
    store.load(boundaryChanged.slice(0, 5));
    expect(store.loadView()).toBeUndefined();
    store.close();
  });

  test("rejects a checkpoint table loss as corruption instead of rebuilding it", () => {
    const sessionFile = join(root, "view-corrupt.jsonl");
    const store = new Store(sessionFile);
    store.load(timeline(10));
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    store.saveView(checkpoint("model", 1));
    store.close();

    const database = dbPath(sessionFile);
    const raw = new Database(database);
    raw.exec("DROP TABLE step_views");
    raw.close();
    const before = readFileSync(database);

    const reopened = new Store(sessionFile);
    expect(() => reopened.load(timeline(10))).toThrow(/corrupt/);
    reopened.close();
    expect(readFileSync(database).equals(before)).toBe(true);
  });
});

describe("selected view checkpoints", () => {
  const HOUR = 3_600_000;
  const meter: RetentionMeter = {
    step(_step, _includeGap) {
      return { tokens: 200, marker: 10, gap: 0 };
    },
    summary(_node) {
      return 50;
    },
  };
  const tight = { ...defaultConfig, extraOriginalTokens: 0, retentionHorizon: 1_000 };
  const wide = { ...defaultConfig, extraOriginalTokens: 1_000_000, retentionHorizon: 1_000 };
  const request = (model: string, now: number) => ({
    model,
    now,
    inputBudget: 200_000,
    estimatedTokens: 1_000,
  });
  const covered = (view: ViewCheckpoint): number[] => {
    const steps = new Set<number>();
    for (const node of view.visible) {
      for (let step = node.start; step <= node.end; step += 1) steps.add(step);
    }
    return [...steps].sort((left, right) => left - right);
  };
  const range = (start: number, end: number): number[] =>
    Array.from({ length: end - start + 1 }, (_, index) => start + index);

  function branchPrefix(): { events: HistoryEvent[]; operations: Operation[]; view: ViewCheckpoint; store: Store } {
    const events = [
      ...timeline(10),
      userEvent("u9", 9),
      stepEvent(10),
      stepEvent(11),
      stepEvent(12),
      stepEvent(13),
    ];
    const store = new Store(join(root, "view-branch-prefix.jsonl"));
    store.load(events);
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    store.commit(leaf("n1", 5, 9, "one", "u9"));
    const operations = store.load(events);
    const view = prepareView(
      restore(events, operations),
      events,
      operations,
      undefined,
      request("provider/model", 1_000),
      tight,
      meter,
    );
    expect(covered(view)).toEqual(range(0, 9));
    store.saveView(view);
    return { events, operations, view, store };
  }

  test("keeps a displayed parent covered after a resume widens the cover and budget", () => {
    const sessionFile = join(root, "view-parent-resume.jsonl");
    const events = [...timeline(20), userEvent("u19", 19)];
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    store.commit(leaf("n1", 5, 9, "one", rid(10)));
    store.commit(leaf("n2", 10, 14, "two", rid(15)));
    store.commit(leaf("n3", 15, 19, "three", "u19"));
    store.commit(merge("n0-1", "n0", "n1", 0, 9, 2, "zero one", "u19"));
    store.commit(merge("n2-3", "n2", "n3", 10, 19, 2, "two three", "u19"));
    store.commit(merge("n0-3", "n0-1", "n2-3", 0, 19, 3, "all four", "u19"));
    const operations = store.load(events);
    const initial = prepareView(
      restore(events, operations),
      events,
      operations,
      undefined,
      request("provider/model", 1_000),
      { ...tight, visibleSummaries: 1 },
      meter,
    );
    expect(initial.rebuiltBy).toBe("initial");
    expect(initial.visible).toHaveLength(1);
    expect(initial.visible[0]).toMatchObject({ start: 0, end: 19 });
    expect(covered(initial)).toEqual(range(0, 19));
    store.saveView(initial);
    store.close();

    const reopened = new Store(sessionFile);
    const resumedOperations = reopened.load(events);
    const loaded = reopened.loadView();
    expect(loaded).toEqual(initial);
    const resumed = prepareView(
      restore(events, resumedOperations),
      events,
      resumedOperations,
      loaded,
      request("provider/model", 1_000 + 73 * HOUR),
      wide,
      meter,
    );
    expect(resumed.rebuiltBy).toBe("resume");
    expect(covered(resumed)).toEqual(range(0, 19));
    reopened.saveView(resumed);
    expect(reopened.loadView()).toEqual(resumed);
    reopened.close();
  });

  test("keeps a mixed parent and leaf covered when new leaves arrive after a resume", () => {
    const sessionFile = join(root, "view-mixed-resume.jsonl");
    const prefix = [...timeline(25), userEvent("u24", 24)];
    const store = new Store(sessionFile);
    store.load(prefix);
    for (let index = 0; index < 5; index += 1) {
      store.commit(leaf(`n${index}`, index * 5, index * 5 + 4, `leaf ${index}`, index === 4 ? "u24" : rid(index * 5 + 5)));
    }
    store.commit(merge("n0-1", "n0", "n1", 0, 9, 2, "zero one", "u24"));
    store.commit(merge("n2-3", "n2", "n3", 10, 19, 2, "two three", "u24"));
    store.commit(merge("n0-3", "n0-1", "n2-3", 0, 19, 3, "all four", "u24"));
    const prefixOperations = store.load(prefix);
    const initial = prepareView(
      restore(prefix, prefixOperations),
      prefix,
      prefixOperations,
      undefined,
      request("provider/model", 1_000),
      { ...tight, visibleSummaries: 2 },
      meter,
    );
    expect(initial.rebuiltBy).toBe("initial");
    expect(initial.visible).toHaveLength(2);
    expect(initial.visible[0]).toMatchObject({ start: 0, end: 19 });
    expect(initial.visible[1]).toMatchObject({ start: 20, end: 24 });
    expect(covered(initial)).toEqual(range(0, 24));
    store.saveView(initial);
    store.close();

    const events = [...prefix, ...timeline(40).slice(25), userEvent("u39", 39)];
    const reopened = new Store(sessionFile);
    reopened.load(events);
    for (let index = 5; index < 8; index += 1) {
      reopened.commit(leaf(`n${index}`, index * 5, index * 5 + 4, `leaf ${index}`, index === 7 ? "u39" : rid(index * 5 + 5)));
    }
    const operations = reopened.load(events);
    const loaded = reopened.loadView();
    expect(loaded).toEqual(initial);
    const resumed = prepareView(
      restore(events, operations),
      events,
      operations,
      loaded,
      request("provider/model", 1_000 + 73 * HOUR),
      wide,
      meter,
    );
    expect(resumed.rebuiltBy).toBe("resume");
    expect(covered(resumed)).toEqual(range(0, 24));
    reopened.saveView(resumed);
    expect(reopened.loadView()).toEqual(resumed);
    reopened.close();
  });

  test("loads a display on a branch that forked after the displayed prefix", () => {
    const { events, operations, view, store } = branchPrefix();
    const forked = [...events, ...Array.from({ length: 6 }, (_, index) => ({ ...stepEvent(14 + index), ids: [`b${14 + index}`] }))];
    store.load(forked);
    expect(store.loadView()).toEqual(view);
    store.commit(leaf("n2", 10, 14, "forked branch", "b15"));
    const forkedOperations = store.load(forked);
    const resumed = prepareView(
      restore(forked, forkedOperations),
      forked,
      forkedOperations,
      view,
      request("provider/model", 1_000 + 73 * HOUR),
      wide,
      meter,
    );
    expect(resumed.rebuiltBy).toBe("resume");
    expect(covered(resumed)).toEqual(range(0, 9));
    expect(resumed.visible.every((node) => node.end <= 9)).toBe(true);
    store.saveView(resumed);
    expect(store.loadView()).toEqual(resumed);
    store.close();
  });

  test("keeps a working-set notice across reopen and fork without leaking later operations", () => {
    const sessionFile = join(root, "view-working-set.jsonl");
    const events = [...timeline(10), userEvent("u9", 9)];
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    store.commit(leaf("n1", 5, 9, "one", "u9"));
    const operations = store.load(events);
    const initial = prepareView(
      restore(events, operations),
      events,
      operations,
      undefined,
      request("provider/model", 1_000),
      tight,
      meter,
    );
    expect(initial.rebuiltBy).toBe("initial");
    expect(initial.reminders).toEqual([]);
    store.saveView(initial);

    const working = [
      prompts.fileOperation(9, "edit", "restore earlier", ["src/session.ts"]),
      prompts.fileOperation(8, "read", "", ["tests/session.test.ts:1-4"]),
    ].join("\n\n");
    const manual = prepareView(
      restore(events, operations),
      events,
      operations,
      initial,
      { ...request("provider/model", 2_000), manual: true, fileOperations: () => working },
      tight,
      meter,
    );
    expect(manual.rebuiltBy).toBe("manual");
    expect(manual.reminders.map((reminder) => reminder.text)).toEqual([
      prompts.rebuildNotice(working),
    ]);
    store.saveView(manual);
    store.close();

    const extended = [
      ...events,
      ...Array.from({ length: 5 }, (_, index) => ({
        ...stepEvent(10 + index),
        ids: [`late${10 + index}`],
      })),
      userEvent("u14", 14),
    ];
    const reopened = new Store(sessionFile);
    reopened.load(extended);
    expect(reopened.loadView()).toEqual(manual);
    reopened.commit(leaf("n2", 10, 14, "later branch work", "u14"));
    expect(reopened.load(extended)).toHaveLength(3);
    expect(reopened.loadView()).toEqual(manual);
    expect(reopened.loadView()!.reminders[0]!.text).not.toContain("later");

    const forked = [
      ...events,
      ...Array.from({ length: 5 }, (_, index) => ({
        ...stepEvent(10 + index),
        ids: [`fork${10 + index}`],
      })),
      userEvent("f14", 14),
    ];
    reopened.load(forked);
    expect(reopened.loadView()).toEqual(manual);
    expect(reopened.load(forked)).toHaveLength(2);
    reopened.close();

    const diverged = [
      ...events.slice(0, 3),
      { ...events[3]!, ids: ["changed"] },
      ...events.slice(4),
    ];
    const fresh = new Store(sessionFile);
    fresh.load(diverged);
    expect(fresh.loadView()).toBeUndefined();
    const divergedOperations = fresh.load(diverged);
    let calls = 0;
    const rebuilt = prepareView(
      restore(diverged, divergedOperations),
      diverged,
      divergedOperations,
      undefined,
      {
        ...request("provider/model", 3_000),
        fileOperations: () => {
          calls += 1;
          return working;
        },
      },
      tight,
      meter,
    );
    expect(rebuilt.rebuiltBy).toBe("initial");
    expect(rebuilt.reminders).toEqual([]);
    expect(calls).toBe(0);
    fresh.saveView(rebuilt);
    expect(fresh.loadView()!.reminders).toEqual([]);
    fresh.close();
  });

  test("ignores a display on a branch that diverged before its boundary", () => {
    const { events, operations, view, store } = branchPrefix();
    const diverged = [
      ...events.slice(0, 11),
      ...Array.from({ length: 10 }, (_, index) => ({ ...stepEvent(10 + index), ids: [`c${10 + index}`] })),
    ];
    store.load(diverged);
    expect(store.loadView()).toBeUndefined();
    store.commit(leaf("n2", 10, 14, "diverged branch", "c15"));
    const divergedOperations = store.load(diverged);
    const fresh = prepareView(
      restore(diverged, divergedOperations),
      diverged,
      divergedOperations,
      undefined,
      request("provider/model", 2_000),
      tight,
      meter,
    );
    expect(fresh.rebuiltBy).toBe("initial");
    expect(covered(fresh)).toEqual(range(0, 14));
    store.saveView(fresh);

    store.load(events);
    expect(store.loadView()).toEqual(view);
    expect(operations.length).toBe(2);
    store.close();
  });

  test("keeps a rewound display separate from the longer path's checkpoint", () => {
    const sessionFile = join(root, "view-rewind.jsonl");
    const events = [
      ...timeline(10),
      userEvent("u9", 9),
      stepEvent(10),
      stepEvent(11),
      stepEvent(12),
      stepEvent(13),
    ];
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    store.commit(leaf("n1", 5, 9, "one", "u9"));
    const operations = store.load(events);
    const view = prepareView(
      restore(events, operations),
      events,
      operations,
      undefined,
      request("provider/model", 1_000),
      tight,
      meter,
    );
    expect(covered(view)).toEqual(range(0, 9));
    store.saveView(view);

    const short = events.slice(0, 8);
    store.load(short);
    expect(store.loadView()).toBeUndefined();
    const shortOperations = store.load(short);
    const rewound = prepareView(
      restore(short, shortOperations),
      short,
      shortOperations,
      undefined,
      request("provider/model", 2_000),
      tight,
      meter,
    );
    expect(rewound.rebuiltBy).toBe("initial");
    expect(covered(rewound)).toEqual(range(0, 4));
    store.saveView(rewound);

    store.load(events);
    expect(store.loadView()).toEqual(view);
    const changed = [...short, ...Array.from({ length: 6 }, (_, index) => ({ ...stepEvent(8 + index), ids: [`x${8 + index}`] }))];
    store.load(changed);
    expect(store.loadView()).toEqual(rewound);
    store.close();
  });

  test("rebuilds after a reset without reusing the pre-reset display", () => {
    const sessionFile = join(root, "view-reset.jsonl");
    const events = timeline(10);
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(leaf("n0", 0, 4, "zero", rid(5)));
    const operations = store.load(events);
    const before = prepareView(
      restore(events, operations),
      events,
      operations,
      undefined,
      request("provider/model", 1_000),
      tight,
      meter,
    );
    expect(covered(before)).toEqual(range(0, 4));
    store.saveView(before);

    const reset = Array.from({ length: 6 }, (_, index) => ({ ...stepEvent(index), ids: [`reset${index}`] }));
    store.load(reset);
    expect(store.loadView()).toBeUndefined();
    const resetView = prepareView(
      restore(reset, []),
      reset,
      [],
      undefined,
      request("provider/model", 2_000),
      tight,
      meter,
    );
    expect(resetView.rebuiltBy).toBe("initial");
    expect(resetView.visible).toEqual([]);
    expect(covered(resetView)).toEqual([]);
    store.saveView(resetView);
    expect(store.loadView()).toEqual(resetView);

    store.load(events);
    expect(store.loadView()).toEqual(before);
    store.close();
  });
});

describe("cleanupSessions", () => {
  function makeSession(name: string, withCompression = true): string {
    const sessionFile = join(root, `${name}.jsonl`);
    writeFileSync(sessionFile, "");
    if (withCompression) {
      const store = new Store(sessionFile);
      store.load(timeline(10));
      store.commit(leaf("n0", 0, 4, `${name} summary`, rid(5)));
      store.close();
    }
    return sessionFile;
  }

  test("removes databases only for sessions that are gone", () => {
    const kept = makeSession("kept");
    const removed = makeSession("removed");
    const archived = makeSession("archived");
    writeFileSync(`${archived}.gz`, "");
    rmSync(archived, { force: true });
    rmSync(removed, { force: true });
    mkdirSync(join(root, "removed"), { recursive: true });
    writeFileSync(join(root, "removed", "notes.txt"), "keep me");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      writeFileSync(join(root, "removed", `context.sqlite${suffix}`), "sidecar");
    }

    cleanupSessions(root);

    expect(existsSync(dbPath(kept))).toBe(true);
    expect(existsSync(join(root, "removed", "context.sqlite"))).toBe(false);
    expect(existsSync(join(root, "removed", "context.sqlite-wal"))).toBe(false);
    expect(existsSync(join(root, "removed", "context.sqlite-shm"))).toBe(false);
    expect(existsSync(join(root, "removed", "context.sqlite-journal"))).toBe(false);
    expect(readFileSync(join(root, "removed", "notes.txt"), "utf8")).toBe("keep me");
    expect(existsSync(dbPath(archived))).toBe(true);
  });

  test("removes a real orphan database while preserving unrelated files", () => {
    const sessionFile = makeSession("orphan");
    rmSync(sessionFile, { force: true });
    const directory = join(root, "orphan");
    writeFileSync(join(directory, "context.sqlite-wal"), "");
    writeFileSync(join(directory, "context.sqlite-shm"), "");
    writeFileSync(join(directory, "notes.txt"), "keep me");
    writeFileSync(join(directory, "empty.txt"), "");
    cleanupSessions(root);
    expect(existsSync(dbPath(sessionFile))).toBe(false);
    expect(existsSync(join(directory, "context.sqlite-wal"))).toBe(false);
    expect(existsSync(join(directory, "context.sqlite-shm"))).toBe(false);
    expect(readFileSync(join(directory, "notes.txt"), "utf8")).toBe("keep me");
    expect(readFileSync(join(directory, "empty.txt"), "utf8")).toBe("");
  });

  test("never touches unowned empty files that share the database name", () => {
    const directory = join(root, "foreign");
    mkdirSync(directory, { recursive: true });
    for (const name of ["context.sqlite", "context.sqlite-wal", "context.sqlite-shm", "context.sqlite-journal"]) {
      writeFileSync(join(directory, name), "");
    }
    writeFileSync(join(directory, "other.txt"), "");
    cleanupSessions(root);
    for (const name of ["context.sqlite", "context.sqlite-wal", "context.sqlite-shm", "context.sqlite-journal", "other.txt"]) {
      expect(existsSync(join(directory, name))).toBe(true);
    }
  });

  test("treats empty live and archived transcripts as present", () => {
    const live = makeSession("empty-live");
    const archived = makeSession("empty-archive");
    writeFileSync(`${archived}.gz`, "");
    rmSync(archived, { force: true });
    cleanupSessions(root);
    expect(existsSync(dbPath(live))).toBe(true);
    expect(existsSync(dbPath(archived))).toBe(true);
  });

  test("leaves session databases with live session files untouched", () => {
    const sessionFile = makeSession("alive");
    const database = dbPath(sessionFile);
    const before = readFileSync(database);
    writeFileSync(join(root, "alive", "context.sqlite-wal"), "");
    writeFileSync(join(root, "alive", "empty.txt"), "");
    cleanupSessions(root);
    expect(existsSync(database)).toBe(true);
    expect(readFileSync(database).equals(before)).toBe(true);
    expect(existsSync(join(root, "alive", "context.sqlite-wal"))).toBe(true);
    expect(readFileSync(join(root, "alive", "empty.txt"), "utf8")).toBe("");
  });

  test("ignores directories that carry no compression database", () => {
    const sessionFile = makeSession("plain", false);
    mkdirSync(join(root, "plain"), { recursive: true });
    writeFileSync(join(root, "plain", "notes.txt"), "other tool");
    cleanupSessions(root);
    expect(existsSync(join(root, "plain", "notes.txt"))).toBe(true);
    expect(existsSync(sessionFile)).toBe(true);
  });

  test("tolerates a missing session directory", () => {
    expect(() => cleanupSessions(join(root, "does-not-exist"))).not.toThrow();
  });

  test("only inspects immediate artifact directories", () => {
    const parent = realSession("parent");
    const nestedDirectory = join(root, "parent", "nested");
    mkdirSync(nestedDirectory, { recursive: true });
    const nestedSession = join(nestedDirectory, "child.jsonl");
    writeFileSync(nestedSession, "");
    const nestedStore = new Store(nestedSession);
    nestedStore.load(timeline(10));
    nestedStore.commit(leaf("n0", 0, 4, "child", rid(5)));
    nestedStore.close();
    const nestedDatabase = dbPath(nestedSession);

    rmSync(parent, { force: true });
    cleanupSessions(root);

    expect(existsSync(dbPath(parent))).toBe(false);
    expect(existsSync(nestedDatabase)).toBe(true);
    expect(existsSync(nestedSession)).toBe(true);
  });
});
