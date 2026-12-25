import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { HistoryEvent, Operation, SummaryNode } from "./core.ts";

const DATABASE_NAME = "context.sqlite";
const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const APPLICATION_ID = 1_329_812_562;
const SCHEMA_VERSION = 2;
const SQLITE_MAGIC = "SQLite format 3\u0000";
const STAGING_RE = /^\.(.+)\.[0-9a-f]{16}\.tmp$/;

export type StoreOptions = {
  previousSessionFile?: string;
};

type StoredNode = {
  anchor: string;
  callId: string;
  node: SummaryNode;
  events: string[];
};

type OperationRow = {
  seq: number;
  anchor: string;
  call_id: string;
  node_id: string;
  level: number;
  start_index: number;
  end_index: number;
  summary: string;
  left_id: string | null;
  right_id: string | null;
};

type MemberRow = {
  operation_seq: number;
  event_primary: string;
};

type EventRow = {
  event_id: string;
  record_id: string;
};

function canonicalSessionFile(sessionFile: string): string {
  try {
    return realpathSync(sessionFile);
  } catch {
    try {
      return join(realpathSync(dirname(sessionFile)), basename(sessionFile));
    } catch {
      return sessionFile;
    }
  }
}

function artifactsDirectory(sessionFile: string | undefined): string | null {
  if (sessionFile === undefined || !sessionFile.endsWith(".jsonl")) return null;
  const resolved = canonicalSessionFile(sessionFile);
  if (!resolved.endsWith(".jsonl") || basename(resolved) === ".jsonl") return null;
  return resolved.slice(0, -".jsonl".length);
}

function databasePath(sessionFile: string | undefined): string | null {
  const directory = artifactsDirectory(sessionFile);
  return directory === null ? null : join(directory, DATABASE_NAME);
}

function readHeader(file: string): { size: number; sqlite: boolean; applicationId: number } | null {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return null;
    const descriptor = openSync(file, "r");
    try {
      const buffer = Buffer.alloc(100);
      const count = readSync(descriptor, buffer, 0, buffer.length, 0);
      return {
        size: stat.size,
        sqlite: count >= 100 && buffer.toString("latin1", 0, 16) === SQLITE_MAGIC,
        applicationId: count >= 72 ? buffer.readUInt32BE(68) : 0,
      };
    } finally {
      closeSync(descriptor);
    }
  } catch {
    return null;
  }
}

function isOwnedDatabase(file: string): boolean {
  const header = readHeader(file);
  return header !== null && header.sqlite && header.applicationId === APPLICATION_ID;
}

function removeSidecars(file: string): void {
  for (const suffix of SIDECAR_SUFFIXES) {
    try {
      unlinkSync(file + suffix);
    } catch {}
  }
}

function eventIdentity(ids: readonly string[]): string {
  const primary = ids[0];
  if (primary === undefined) return "";
  const digest = createHash("sha256").update(JSON.stringify(ids)).digest("hex").slice(0, 24);
  return `${primary}#${digest}`;
}

function pathExists(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

function sessionFilePresent(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

export function cleanupSessions(directory: string): void {
  let root: string;
  try {
    if (lstatSync(directory).isSymbolicLink()) return;
    root = realpathSync(directory);
    if (!statSync(root).isDirectory()) return;
  } catch {
    return;
  }

  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }

  const stagingBases = new Set<string>();
  for (const entry of entries) {
    const match = STAGING_RE.exec(entry.name);
    if (match !== null) stagingBases.add(match[1]);
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (STAGING_RE.test(entry.name)) continue;
    if (stagingBases.has(`${entry.name}.jsonl`) || stagingBases.has(entry.name)) continue;

    const database = join(root, entry.name, DATABASE_NAME);
    let info;
    try {
      info = lstatSync(database);
    } catch {
      continue;
    }
    if (!info.isFile() || !isOwnedDatabase(database)) continue;

    const transcript = join(root, `${entry.name}.jsonl`);
    if (sessionFilePresent(transcript) || sessionFilePresent(`${transcript}.gz`)) continue;

    try {
      unlinkSync(database);
    } catch {
      continue;
    }
    removeSidecars(database);
  }
}

export class Store {
  readonly #previousSessionFile: string | undefined;
  readonly #databasePath: string | null;
  #database: Database | null = null;
  #databaseIdentity: { dev: number; ino: number } | null = null;
  #events: readonly HistoryEvent[] = [];
  #identities: string[] = [];
  #eventIds = new Set<string>();
  #eventRecords = new Map<string, Set<string>>();
  #mappedEventCount = 0;
  #mappedIdentities: string[] = [];
  #memory: StoredNode[] = [];
  #loaded = false;
  #closed = false;
  #everOpened = false;
  #inheritAttempted = false;

  constructor(sessionFile: string | undefined, options: StoreOptions = {}) {
    this.#previousSessionFile = options.previousSessionFile;
    this.#databasePath = databasePath(sessionFile);
  }

  load(events: readonly HistoryEvent[]): Operation[] {
    this.#assertOpen();
    this.#events = events;
    this.#identities = events.map(event => eventIdentity(event.ids));
    this.#eventIds = new Set();
    for (const event of events) {
      for (const id of event.ids) this.#eventIds.add(id);
    }
    this.#loaded = false;

    if (this.#databasePath === null) {
      this.#eventRecords = this.#currentEventRecords();
      const operations = this.#restoreStored(this.#memory, this.#currentIdentities());
      this.#loaded = true;
      return operations;
    }

    this.#inheritPrevious();
    const database = this.#openExistingDatabase();
    if (database === null) {
      this.#loaded = true;
      return [];
    }

    const mappingStart = this.#mappingStart();
    this.#eventRecords = this.#readEventRecords(database);
    const operations = database
      .query("SELECT seq, anchor, call_id, node_id, level, start_index, end_index, summary, left_id, right_id FROM operations ORDER BY seq")
      .all() as OperationRow[];
    const members = database
      .query("SELECT operation_events.operation_seq, operation_events.event_primary FROM operation_events INNER JOIN operations ON operations.seq = operation_events.operation_seq WHERE operations.left_id IS NULL ORDER BY operation_events.operation_seq, operation_events.position")
      .all() as MemberRow[];
    this.#insertEventRecords(database, this.#collectCurrentEvents(mappingStart));
    this.#mappedEventCount = this.#identities.length;
    this.#mappedIdentities = this.#identities;
    const membership = new Map<number, string[]>();
    for (const member of members) {
      const list = membership.get(member.operation_seq);
      if (list === undefined) membership.set(member.operation_seq, [member.event_primary]);
      else list.push(member.event_primary);
    }

    const stored: StoredNode[] = [];
    for (const row of operations) {
      if (!this.#eventIds.has(row.anchor)) continue;
      const node = this.#nodeFromRow(row);
      if (node === null) continue;
      stored.push({
        anchor: row.anchor,
        callId: row.call_id,
        node,
        events: membership.get(row.seq) ?? [],
      });
    }
    const restored = this.#restoreStored(stored, this.#currentIdentities());
    this.#loaded = true;
    return restored;
  }

  commit(operation: Operation): void {
    this.#assertOpen();
    if (this.#database !== null) this.#assertDatabaseFile();
    if (!this.#loaded) throw new Error("Store.commit requires load() with the current branch events first");

    const anchor = operation.anchor;
    const callId = operation.callId;
    const node = operation.node;
    this.#validateNode(node);
    if (anchor.length === 0) throw new Error("operation anchor must not be empty");
    if (callId.length === 0) throw new Error("operation callId must not be empty");
    if (!this.#eventIds.has(anchor)) throw new Error(`anchor ${anchor} is not on the current branch`);

    const events: string[] = [];
    if (node.children === undefined) {
      for (let index = node.start; index <= node.end; index += 1) {
        if (this.#events[index] === undefined) throw new Error(`node ${node.id} covers E${index} outside the current branch`);
        const identity = this.#identities[index];
        if (identity === undefined || identity.length === 0) throw new Error(`E${index} has no stable id`);
        events.push(identity);
      }
    } else if (this.#events[node.start] === undefined || this.#events[node.end] === undefined) {
      throw new Error(`node ${node.id} covers E${node.start}-E${node.end} outside the current branch`);
    }

    if (this.#databasePath === null) {
      const duplicate = this.#memory.find(entry => entry.anchor === anchor && entry.node.id === node.id);
      if (duplicate !== undefined) {
        if (!this.#sameStoredNode(duplicate, callId, node, events)) throw this.#conflictError(anchor, node.id);
        return;
      }
      this.#memory.push({ anchor, callId, node: this.#copyNode(node), events });
      return;
    }

    const database = this.#openForWrite();
    this.#insertEventRecords(database, this.#collectCurrentEvents(this.#mappingStart()));
    this.#mappedEventCount = this.#identities.length;
    this.#mappedIdentities = this.#identities;

    const insertOperation = database.query(
      "INSERT INTO operations (anchor, call_id, node_id, level, start_index, end_index, summary, left_id, right_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(anchor, node_id) DO NOTHING",
    );
    const selectOperation = database.query(
      "SELECT seq, anchor, call_id, node_id, level, start_index, end_index, summary, left_id, right_id FROM operations WHERE anchor = ? AND node_id = ?",
    );
    const selectMembers = database.query(
      "SELECT event_primary FROM operation_events WHERE operation_seq = ? ORDER BY position",
    );
    const insertMember = database.query(
      "INSERT OR IGNORE INTO operation_events (operation_seq, position, event_primary) VALUES (?, ?, ?)",
    );

    const write = database.transaction(() => {
      const result = insertOperation.run(
        anchor,
        callId,
        node.id,
        node.level,
        node.start,
        node.end,
        node.summary,
        node.children?.[0] ?? null,
        node.children?.[1] ?? null,
      );
      if (result.changes === 0) {
        const existing = selectOperation.get(anchor, node.id) as OperationRow | null;
        if (existing === null) throw new Error(`operation ${anchor}/${node.id} could not be read back`);
        const storedMembers = node.children === undefined
          ? (selectMembers.all(existing.seq) as { event_primary: string }[])
          : [];
        const unchanged =
          existing.call_id === callId &&
          existing.level === node.level &&
          existing.start_index === node.start &&
          existing.end_index === node.end &&
          existing.summary === node.summary &&
          existing.left_id === (node.children?.[0] ?? null) &&
          existing.right_id === (node.children?.[1] ?? null) &&
          (node.children !== undefined ||
            (storedMembers.length === events.length &&
              storedMembers.every((member, position) => member.event_primary === events[position])));
        if (!unchanged) throw this.#conflictError(anchor, node.id);
        return;
      }
      if (node.children === undefined) {
        const seq = Number(result.lastInsertRowid);
        events.forEach((identity, position) => insertMember.run(seq, position, identity));
      }
    });
    write();

    this.#assertDatabaseFile();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const database = this.#database;
    this.#database = null;
    this.#databaseIdentity = null;
    if (database !== null) database.close();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Store is closed");
  }

  #validateNode(node: SummaryNode): void {
    if (node.id.length === 0) throw new Error("node id must not be empty");
    if (!Number.isInteger(node.level) || node.level < 1) throw new Error(`node ${node.id} has an invalid level`);
    if (!Number.isInteger(node.start) || !Number.isInteger(node.end) || node.start < 0 || node.end < node.start) {
      throw new Error(`node ${node.id} has an invalid event span`);
    }
    if (typeof node.summary !== "string") throw new Error(`node ${node.id} has no summary`);
    if (node.children !== undefined) {
      if (!Array.isArray(node.children) || node.children.length !== 2) {
        throw new Error(`node ${node.id} must have exactly two children`);
      }
      if (!node.children.every(child => typeof child === "string" && child.length > 0)) {
        throw new Error(`node ${node.id} has an invalid child id`);
      }
    }
  }

  #conflictError(anchor: string, nodeId: string): Error {
    return new Error(
      `operation ${anchor}/${nodeId} already exists with different data; summaries are immutable, use a new node id`,
    );
  }

  #sameStoredNode(entry: StoredNode, callId: string, node: SummaryNode, events: readonly string[]): boolean {
    return (
      entry.callId === callId &&
      entry.node.id === node.id &&
      entry.node.level === node.level &&
      entry.node.start === node.start &&
      entry.node.end === node.end &&
      entry.node.summary === node.summary &&
      entry.node.children?.[0] === node.children?.[0] &&
      entry.node.children?.[1] === node.children?.[1] &&
      entry.events.length === events.length &&
      entry.events.every((identity, position) => identity === events[position])
    );
  }

  #copyNode(node: SummaryNode): SummaryNode {
    return node.children === undefined
      ? {
          id: node.id,
          start: node.start,
          end: node.end,
          level: node.level,
          summary: node.summary,
        }
      : {
          id: node.id,
          start: node.start,
          end: node.end,
          level: node.level,
          summary: node.summary,
          children: [node.children[0], node.children[1]],
        };
  }

  #restoreStored(stored: readonly StoredNode[], identities: ReadonlyMap<string, number>): Operation[] {
    const operations: Operation[] = [];
    const nodes = new Map<string, SummaryNode>();
    for (const entry of stored) {
      if (!this.#eventIds.has(entry.anchor)) continue;
      const storedNode = entry.node;
      let node: SummaryNode | null;
      if (storedNode.children === undefined) {
        node = this.#memberNode(storedNode, entry.events, identities);
      } else {
        const left = nodes.get(storedNode.children[0]);
        const right = nodes.get(storedNode.children[1]);
        if (left === undefined || right === undefined || left.end + 1 !== right.start) continue;
        node = this.#copyNode(storedNode);
        node.start = left.start;
        node.end = right.end;
      }
      if (node === null) continue;
      nodes.set(node.id, node);
      operations.push({ anchor: entry.anchor, callId: entry.callId, node });
    }
    return operations;
  }

  #memberNode(
    node: SummaryNode,
    members: readonly string[],
    identities: ReadonlyMap<string, number>,
  ): SummaryNode | null {
    if (members.length === 0 || members.length !== node.end - node.start + 1) return null;
    let first = -1;
    let previous = -1;
    for (const eventId of members) {
      const records = this.#eventRecords.get(eventId);
      if (records === undefined) return null;
      for (const record of records) {
        if (!this.#eventIds.has(record)) return null;
      }
      const index = identities.get(eventId);
      if (index === undefined) return null;
      if (previous >= 0 && index !== previous + 1) return null;
      if (first < 0) first = index;
      previous = index;
    }
    if (first < 0) return null;
    const copied = this.#copyNode(node);
    copied.start = first;
    copied.end = previous;
    return copied;
  }

  #nodeFromRow(row: OperationRow): SummaryNode | null {
    if (
      typeof row.node_id !== "string" ||
      row.node_id.length === 0 ||
      typeof row.summary !== "string" ||
      !Number.isInteger(row.level) ||
      row.level < 1 ||
      !Number.isInteger(row.start_index) ||
      !Number.isInteger(row.end_index) ||
      row.start_index < 0 ||
      row.end_index < row.start_index
    ) {
      return null;
    }
    const node: SummaryNode = {
      id: row.node_id,
      start: row.start_index,
      end: row.end_index,
      level: row.level,
      summary: row.summary,
    };
    if ((row.left_id === null) !== (row.right_id === null)) return null;
    if (row.left_id !== null && row.right_id !== null) {
      if (row.left_id.length === 0 || row.right_id.length === 0) return null;
      node.children = [row.left_id, row.right_id];
    }
    return node;
  }

  #currentIdentities(): Map<string, number> {
    const identities = new Map<string, number>();
    this.#identities.forEach((identity, index) => {
      if (identity.length > 0 && !identities.has(identity)) identities.set(identity, index);
    });
    return identities;
  }

  #currentEventRecords(): Map<string, Set<string>> {
    const records = new Map<string, Set<string>>();
    this.#events.forEach((event, index) => {
      const eventId = this.#identities[index];
      if (eventId === undefined || eventId.length === 0) return;
      let ids = records.get(eventId);
      if (ids === undefined) {
        ids = new Set();
        records.set(eventId, ids);
      }
      for (const recordId of event.ids) ids.add(recordId);
    });
    return records;
  }

  #mappingStart(): number {
    if (this.#mappedEventCount === 0) return 0;
    if (this.#identities === this.#mappedIdentities) return this.#mappedEventCount;
    if (this.#mappedIdentities.length < this.#mappedEventCount) return 0;
    for (let index = 0; index < this.#mappedEventCount; index += 1) {
      if (this.#mappedIdentities[index] !== this.#identities[index]) return 0;
    }
    return this.#mappedEventCount;
  }

  #collectCurrentEvents(from: number): EventRow[] {
    const pending: EventRow[] = [];
    for (let index = from; index < this.#events.length; index += 1) {
      const event = this.#events[index];
      const eventId = this.#identities[index];
      if (event === undefined || eventId === undefined || eventId.length === 0) continue;
      const known = this.#eventRecords.get(eventId);
      for (const recordId of event.ids) {
        if (known?.has(recordId) === true) continue;
        pending.push({ event_id: eventId, record_id: recordId });
      }
    }
    return pending;
  }

  #readEventRecords(database: Database): Map<string, Set<string>> {
    const rows = database.query("SELECT event_id, record_id FROM event_ids").all() as EventRow[];
    const records = new Map<string, Set<string>>();
    for (const row of rows) {
      let ids = records.get(row.event_id);
      if (ids === undefined) {
        ids = new Set();
        records.set(row.event_id, ids);
      }
      ids.add(row.record_id);
    }
    return records;
  }

  #insertEventRecords(database: Database, pending: readonly EventRow[]): void {
    if (pending.length === 0) return;
    const insert = database.query("INSERT OR IGNORE INTO event_ids (event_id, record_id) VALUES (?, ?)");
    const write = database.transaction(() => {
      for (const row of pending) insert.run(row.event_id, row.record_id);
    });
    write();
    for (const row of pending) {
      let records = this.#eventRecords.get(row.event_id);
      if (records === undefined) {
        records = new Set();
        this.#eventRecords.set(row.event_id, records);
      }
      records.add(row.record_id);
    }
  }

  #openExistingDatabase(): Database | null {
    if (this.#database !== null) {
      this.#assertDatabaseFile();
      return this.#database;
    }
    if (this.#databasePath === null) return null;

    let info;
    try {
      info = lstatSync(this.#databasePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      if (this.#everOpened) throw new Error(`context database is missing: ${this.#databasePath}`);
      return null;
    }
    if (!info.isFile()) throw new Error(`refusing non-file database at ${this.#databasePath}`);
    if (!isOwnedDatabase(this.#databasePath)) {
      throw new Error(`refusing unowned database at ${this.#databasePath}`);
    }
    return this.#openDatabase();
  }

  #openForWrite(): Database {
    if (this.#databasePath === null) throw new Error("Store has no database path");
    if (this.#database !== null) {
      this.#assertDatabaseFile();
      return this.#database;
    }
    if (this.#everOpened && !existsSync(this.#databasePath)) {
      throw new Error(`context database is missing: ${this.#databasePath}`);
    }

    this.#inheritPrevious();
    return this.#openDatabase();
  }

  #openDatabase(): Database {
    if (this.#databasePath === null) throw new Error("Store has no database path");
    mkdirSync(dirname(this.#databasePath), { recursive: true });

    const existed = pathExists(this.#databasePath);
    if (existed) {
      const info = lstatSync(this.#databasePath);
      if (!info.isFile()) throw new Error(`refusing non-file database at ${this.#databasePath}`);
      if (!isOwnedDatabase(this.#databasePath)) {
        throw new Error(`refusing unowned database at ${this.#databasePath}`);
      }
    }

    const database = new Database(this.#databasePath, { create: true, readwrite: true });
    let identity: { dev: number; ino: number } | null = null;
    try {
      if (!existed) {
        database.exec("PRAGMA journal_mode = DELETE");
        database.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
      }
      const version = (database.query("PRAGMA user_version").get() as { user_version?: number } | null)?.user_version ?? 0;
      if (version > SCHEMA_VERSION) {
        throw new Error(`context database schema ${version} is newer than supported ${SCHEMA_VERSION}`);
      }
      if (existed) {
        const tables = database
          .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('event_ids', 'operations', 'operation_events')")
          .all() as { name: string }[];
        const present = new Set(tables.map(table => table.name));
        const missing = ["event_ids", "operations", "operation_events"].filter(table => !present.has(table));
        const columns: Record<string, string[]> = {
          event_ids: ["event_id", "record_id"],
          operations: [
            "seq",
            "anchor",
            "call_id",
            "node_id",
            "level",
            "start_index",
            "end_index",
            "summary",
            "left_id",
            "right_id",
          ],
          operation_events: ["operation_seq", "position", "event_primary"],
        };
        if (missing.length === 0) {
          for (const [table, required] of Object.entries(columns)) {
            const actual = new Set(
              (database.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name),
            );
            for (const column of required) {
              if (!actual.has(column)) missing.push(`${table}.${column}`);
            }
          }
        }
        if (missing.length > 0) {
          throw new Error(
            `context database is corrupt at ${this.#databasePath}: missing ${missing.join(", ")}; refusing to rebuild it`,
          );
        }
      }
      if (!existed) database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      else if (version < SCHEMA_VERSION) database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      database.exec(`
        CREATE TABLE IF NOT EXISTS event_ids (
          event_id TEXT NOT NULL,
          record_id TEXT NOT NULL,
          PRIMARY KEY (event_id, record_id)
        );
        CREATE TABLE IF NOT EXISTS operations (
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
        CREATE TABLE IF NOT EXISTS operation_events (
          operation_seq INTEGER NOT NULL,
          position INTEGER NOT NULL,
          event_primary TEXT NOT NULL,
          PRIMARY KEY (operation_seq, position),
          FOREIGN KEY (operation_seq) REFERENCES operations(seq) ON DELETE CASCADE
        );
      `);
      const info = statSync(this.#databasePath);
      identity = { dev: info.dev, ino: info.ino };
    } catch (error) {
      try {
        database.close();
      } catch {}
      throw error;
    }

    this.#database = database;
    this.#databaseIdentity = identity;
    this.#everOpened = true;
    return database;
  }

  #assertDatabaseFile(): void {
    const path = this.#databasePath;
    if (path === null || this.#database === null) return;
    let info;
    try {
      info = lstatSync(path);
    } catch {
      throw new Error(`context database is missing: ${path}`);
    }
    const identity = this.#databaseIdentity;
    if (!info.isFile() || identity === null || info.dev !== identity.dev || info.ino !== identity.ino) {
      throw new Error(`context database is missing or was replaced: ${path}`);
    }
  }

  #inheritPrevious(): void {
    if (this.#inheritAttempted) return;
    this.#inheritAttempted = true;
    if (this.#previousSessionFile === undefined || this.#databasePath === null) return;

    const previousPath = databasePath(this.#previousSessionFile);
    if (previousPath === null || previousPath === this.#databasePath) return;
    if (pathExists(this.#databasePath)) return;
    let previousInfo;
    try {
      previousInfo = lstatSync(previousPath);
    } catch {
      return;
    }
    if (!previousInfo.isFile()) return;
    if (!isOwnedDatabase(previousPath)) return;

    const directory = dirname(this.#databasePath);
    mkdirSync(directory, { recursive: true });
    const temporary = join(directory, `.${DATABASE_NAME}.${randomUUID()}.tmp`);
    try {
      copyFileSync(previousPath, temporary);
      try {
        linkSync(temporary, this.#databasePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {}
      throw error;
    }
    try {
      unlinkSync(temporary);
    } catch {}
  }
}
