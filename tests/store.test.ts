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
import type { HistoryEvent, Operation } from "../src/core.ts";
import { cleanupSessions, Store } from "../src/store.ts";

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

function event(i: number, text = body(i)): HistoryEvent {
  return { ids: [rid(i)], read: () => text };
}

function timeline(count: number): HistoryEvent[] {
  return Array.from({ length: count }, (_, i) => event(i));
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

function dbPath(sessionFile: string): string {
  return join(sessionFile.slice(0, -".jsonl".length), "context.sqlite");
}

function realSession(name: string): string {
  const sessionFile = join(root, `${name}.jsonl`);
  writeFileSync(sessionFile, "");
  const store = new Store(sessionFile);
  store.load(timeline(10));
  store.commit(leaf("N0", 0, 4, `${name} summary`, rid(5)));
  store.close();
  return sessionFile;
}

describe("Store", () => {
  test("keeps an in-memory store working without files", () => {
    const store = new Store(undefined);
    const events = timeline(12);
    expect(store.load(events)).toEqual([]);
    const operation = leaf("N0", 0, 4, "zero", rid(5));
    store.commit(operation);
    expect(store.load(events)).toEqual([operation]);
    store.close();
    expect(existsSync(join(root, "context.sqlite"))).toBe(false);
  });

  test("creates the per-session SQLite file beside the session file", () => {
    const sessionFile = join(root, "abc.jsonl");
    const events = timeline(12);
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(leaf("N0", 0, 4, "zero", rid(5)));
    store.close();
    expect(existsSync(join(root, "abc", "context.sqlite"))).toBe(true);
    expect(existsSync(sessionFile)).toBe(false);
  });

  test("round-trips anchors, call ids, nodes and children across restarts", () => {
    const sessionFile = join(root, "abc.jsonl");
    const events = timeline(40);
    const first = leaf("N0", 0, 4, "zero", rid(5));
    const second = leaf("N1", 5, 9, "one", rid(10));
    const parent = merge("N0-1", "N0", "N1", 0, 9, 2, "both", rid(11));
    const store = new Store(sessionFile);
    store.load(events);
    for (const operation of [first, second, parent]) store.commit(operation);
    store.close();

    const reopened = new Store(sessionFile);
    expect(reopened.load(events)).toEqual([first, second, parent]);
    reopened.close();
  });

  test("does not persist raw message text", () => {
    const sessionFile = join(root, "secret.jsonl");
    const marker = "TOP-SECRET-RAW-TEXT";
    const events = [event(0, marker), event(1, "ordinary")];
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(leaf("N0", 0, 0, "summary only", rid(1)));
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
    const early = leaf("N0", 0, 4, "zero", rid(5));
    const late = leaf("N1", 20, 24, "one", rid(25));
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(early);
    store.commit(late);
    store.close();

    const reopened = new Store(sessionFile);
    const earlyBranch = Array.from({ length: 10 }, (_, i) => event(i));
    expect(reopened.load(earlyBranch)).toEqual([early]);
    const full = reopened.load(events);
    expect(full).toEqual([early, late]);
    reopened.close();
  });

  test("drops operations whose covered ids are not on the current path", () => {
    const sessionFile = join(root, "cut.jsonl");
    const events = timeline(20);
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(leaf("N0", 0, 4, "zero", rid(5)));
    store.close();

    const rewritten = Array.from({ length: 6 }, (_, i) => event(i));
    rewritten[0] = event(0);
    rewritten[0]!.ids = ["other-0"];
    const reopened = new Store(sessionFile);
    const operations = reopened.load(rewritten);
    expect(operations).toEqual([]);
    reopened.close();
  });

  test("filters a branch that starts before a persisted anchor", () => {
    const sessionFile = join(root, "forkpoint.jsonl");
    const full = timeline(40);
    const store = new Store(sessionFile);
    store.load(full);
    store.commit(leaf("N0", 0, 4, "zero", rid(5)));
    store.commit(leaf("N1", 10, 14, "one", rid(30)));
    store.close();
    const branch = full.slice(0, 20);
    const reopened = new Store(sessionFile);
    expect(reopened.load(branch)).toEqual([leaf("N0", 0, 4, "zero", rid(5))]);
    reopened.close();
  });

  test("shares copied fork artifacts while new branches stay separate", () => {
    const source = join(root, "abc.jsonl");
    const destination = join(root, "def.jsonl");
    const full = timeline(40);
    const shared = leaf("N0", 0, 4, "zero", rid(5));
    const storeSource = new Store(source);
    storeSource.load(full);
    storeSource.commit(shared);
    storeSource.close();

    const destinationArtifacts = destination.slice(0, -".jsonl".length);
    cpSync(source.slice(0, -".jsonl".length), destinationArtifacts, { recursive: true });

    const fork = new Store(destination);
    expect(fork.load(full)).toEqual([shared]);
    const own = leaf("N1", 5, 9, "one", rid(10));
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
    leftStore.commit(leaf("N0", 0, 4, "left summary", rid(5)));
    leftStore.close();

    const rightStore = new Store(rightFile);
    rightStore.load(events);
    rightStore.commit(leaf("N0", 0, 4, "right summary", rid(5)));
    rightStore.close();

    const left = new Store(leftFile);
    expect(left.load(events)).toEqual([leaf("N0", 0, 4, "left summary", rid(5))]);
    left.close();
    const right = new Store(rightFile);
    expect(right.load(events)).toEqual([leaf("N0", 0, 4, "right summary", rid(5))]);
    right.close();
  });

  test("restarts numbering after a clear boundary", () => {
    const sessionFile = join(root, "cleared.jsonl");
    const before = timeline(20);
    const store = new Store(sessionFile);
    store.load(before);
    store.commit(leaf("N0", 0, 4, "old summary", rid(5)));
    store.close();

    const after = Array.from({ length: 10 }, (_, i) => {
      const item = event(i);
      item.ids = [`s${i}`];
      return item;
    });
    const reopened = new Store(sessionFile);
    expect(reopened.load(after)).toEqual([]);
    const fresh = leaf("N0", 0, 4, "new summary", "s5");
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
    store.commit(leaf("N0", 0, 1, "zero", rid(2)));
    store.close();
    expect(() => store.close()).not.toThrow();
  });

  test("treats an identical commit as idempotent and rejects changed data", () => {
    const sessionFile = join(root, "commit.jsonl");
    const events = timeline(20);
    const operation = leaf("N0", 0, 4, "zero", rid(5));
    const store = new Store(sessionFile);
    store.load(events);
    store.commit(operation);
    expect(() => store.commit(operation)).not.toThrow();

    const variants: Operation[] = [
      { ...operation, callId: "other-call" },
      { ...operation, node: { ...operation.node, summary: "changed" } },
      { ...operation, node: { ...operation.node, end: 5 } },
      { ...operation, node: { ...operation.node, level: 2 } },
      { ...operation, node: { ...operation.node, level: 2, children: ["N0", "N1"] } },
    ];
    for (const variant of variants) {
      expect(() => store.commit(variant)).toThrow(/already exists with different data/);
    }

    const shifted = timeline(20);
    shifted[3] = { ids: [rid(3), "extra"], read: () => body(3) };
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

  test("refuses corrupt owned databases with a missing schema without rebuilding them", () => {
    const sessionFile = realSession("corrupt");
    const database = dbPath(sessionFile);
    const raw = new Database(database);
    raw.exec("PRAGMA application_id = 1329812562");
    raw.exec("DROP TABLE operation_events");
    raw.exec("DROP TABLE operations");
    raw.exec("DROP TABLE event_ids");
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
    raw.exec("PRAGMA user_version = 3");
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
    store.commit(leaf("N0", 0, 4, "zero", rid(5)));
    rmSync(dbPath(sessionFile));

    expect(() => store.load(events)).toThrow(/context database is missing/);
    expect(() => store.commit(leaf("N1", 5, 9, "one", rid(10)))).toThrow(/context database is missing/);
    store.close();
  });

  test("copies an owned previous database only when the destination is absent", () => {
    const previous = realSession("previous");
    const destination = join(root, "forked.jsonl");
    const fork = new Store(destination, { previousSessionFile: previous });
    expect(fork.load(timeline(10))).toEqual([leaf("N0", 0, 4, "previous summary", rid(5))]);
    expect(existsSync(dbPath(destination))).toBe(true);
    fork.close();

    const reopened = new Store(destination);
    expect(reopened.load(timeline(10))).toEqual([leaf("N0", 0, 4, "previous summary", rid(5))]);
    reopened.close();
    expect(existsSync(dbPath(previous))).toBe(true);
  });

  test("prefers a destination database over the previous session", () => {
    const previous = realSession("previous");
    const destination = realSession("destination");
    const fork = new Store(destination, { previousSessionFile: previous });
    expect(fork.load(timeline(10))).toEqual([leaf("N0", 0, 4, "destination summary", rid(5))]);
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
    fork.commit(leaf("N0", 0, 4, "fresh", rid(5)));
    expect(fork.load(timeline(10))).toEqual([leaf("N0", 0, 4, "fresh", rid(5))]);
    fork.close();
    expect(readFileSync(previousDatabase).equals(before)).toBe(true);
  });
});

describe("cleanupSessions", () => {
  function makeSession(name: string, withCompression = true): string {
    const sessionFile = join(root, `${name}.jsonl`);
    writeFileSync(sessionFile, "");
    if (withCompression) {
      const store = new Store(sessionFile);
      store.load(timeline(10));
      store.commit(leaf("N0", 0, 4, `${name} summary`, rid(5)));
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
    nestedStore.commit(leaf("N0", 0, 4, "child", rid(5)));
    nestedStore.close();
    const nestedDatabase = dbPath(nestedSession);

    rmSync(parent, { force: true });
    cleanupSessions(root);

    expect(existsSync(dbPath(parent))).toBe(false);
    expect(existsSync(nestedDatabase)).toBe(true);
    expect(existsSync(nestedSession)).toBe(true);
  });
});
