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
import type { Change, HistoryEvent, Operation, PendingOperation, SummaryNode } from "@linon/core";
import type { ViewCheckpoint } from "@linon/core/view";

const DATABASE_NAME = "context.sqlite";
const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const APPLICATION_ID = 1_329_812_562;
const SCHEMA_VERSION = 4;
const SQLITE_MAGIC = "SQLite format 3\u0000";
const STAGING_RE = /^\.(.+)\.[0-9a-f]{16}\.tmp$/;
const VIEW_DIGEST_SEED = "step-view-v1";
const PENDING_CREATE = 2;
const PENDING_REPLACE = 3;
const PENDING_DELETE = 4;

const STEP_TABLES = ["step_operations", "step_view_blobs", "step_views"] as const;

const STEP_COLUMNS: Record<string, readonly string[]> = {
  step_operations: [
    "seq",
    "revision",
    "anchor",
    "anchor_event",
    "call_id",
    "node_id",
    "level",
    "start_step",
    "end_step",
    "summary",
    "left_id",
    "right_id",
    "members",
  ],
  step_view_blobs: ["hash", "body"],
  step_views: ["prefix_digest", "event_count", "boundary_id", "blob_hash", "source_digest"],
};

const PENDING_INDEXES = `
  CREATE UNIQUE INDEX IF NOT EXISTS step_operations_pending_creates
    ON step_operations (anchor, node_id) WHERE revision = 2;
  CREATE UNIQUE INDEX IF NOT EXISTS step_operations_pending_calls
    ON step_operations (anchor, call_id) WHERE revision IN (2, 3, 4);
`;

const STEP_SCHEMA = `
  CREATE TABLE IF NOT EXISTS step_operations (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    revision INTEGER NOT NULL,
    anchor TEXT NOT NULL,
    anchor_event TEXT NOT NULL,
    call_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    level INTEGER NOT NULL,
    start_step INTEGER NOT NULL,
    end_step INTEGER NOT NULL,
    summary TEXT NOT NULL,
    left_id TEXT,
    right_id TEXT,
    members TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS step_operations_creates
    ON step_operations (anchor, node_id) WHERE revision = 0;
  CREATE UNIQUE INDEX IF NOT EXISTS step_operations_revisions
    ON step_operations (anchor, node_id, call_id) WHERE revision = 1;
  CREATE TABLE IF NOT EXISTS step_view_blobs (
    hash TEXT PRIMARY KEY,
    body TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS step_views (
    prefix_digest TEXT PRIMARY KEY,
    event_count INTEGER NOT NULL,
    boundary_id TEXT NOT NULL,
    blob_hash TEXT NOT NULL,
    source_digest TEXT NOT NULL
  );
`;

export type StoreOptions = {
  previousSessionFile?: string;
};

type StoredOperation = {
  seq: number;
  revision: boolean;
  anchor: string;
  anchorEvent: string;
  callId: string;
  node: SummaryNode;
  members: string[];
};

type StoredPending = {
  seq: number;
  code: typeof PENDING_CREATE | typeof PENDING_REPLACE | typeof PENDING_DELETE;
  anchor: string;
  anchorEvent: string;
  callId: string;
  range: string;
  start: number;
  end: number;
  summary: string;
  members: string[];
};

type PendingRecord = {
  start: number;
  end: number;
  summary: string;
  anchor: string;
  anchorEvent: string;
};

type StoredChange = StoredOperation | StoredPending;

function isStoredPending(entry: StoredChange): entry is StoredPending {
  return "code" in entry;
}

function stepRange(start: number, end: number): string {
  return start === end ? `s${start}` : `s${start}-${end}`;
}

function entryFor(
  change: PendingOperation,
  anchorEvent: string,
  range: string,
  summary: string | null,
  members: string[],
): StoredPending {
  const edit = change.revision === true;
  return {
    seq: 0,
    code: edit ? (summary === null ? PENDING_DELETE : PENDING_REPLACE) : PENDING_CREATE,
    anchor: change.anchor,
    anchorEvent,
    callId: change.callId,
    range,
    start: change.pending.start,
    end: change.pending.end,
    summary: summary ?? "",
    members,
  };
}

type OperationRow = {
  seq: number;
  revision: number;
  anchor: string;
  anchor_event: string;
  call_id: string;
  node_id: string;
  level: number;
  start_step: number;
  end_step: number;
  summary: string;
  left_id: string | null;
  right_id: string | null;
  members: string;
};

type ViewRow = {
  prefix_digest: string;
  event_count: number;
  boundary_id: string;
  blob_hash: string;
  source_digest: string;
};

type RestoredOperation = {
  seq: number;
  anchorIndex: number;
  operation: Operation;
};

type ViewSelection = Pick<ViewCheckpoint, "visible" | "reminders" | "displayed" | "protectedUsers">;
type ViewScalars = Omit<ViewCheckpoint, "visible" | "reminders" | "displayed" | "protectedUsers">;

const INLINE_VIEW_LIMIT = 2048;
const INTERN_LIMIT = 32;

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

function anchorIdentity(event: HistoryEvent, anchor: string): string {
  const position = event.ids.indexOf(anchor);
  return position < 0 ? "" : eventIdentity(event.ids.slice(0, position + 1));
}

function chainDigest(previous: string, identity: string): string {
  return createHash("sha256").update(previous).update("\u0000").update(JSON.stringify(identity)).digest("hex");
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

function copyNode(node: SummaryNode): SummaryNode {
  const copy: SummaryNode =
    node.children === undefined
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
          children: [node.children[0], node.children[1]] as [string, string],
        };
  return copy;
}

function sameNodeShape(left: SummaryNode, right: SummaryNode): boolean {
  return (
    left.id === right.id &&
    left.start === right.start &&
    left.end === right.end &&
    left.level === right.level &&
    left.children?.[0] === right.children?.[0] &&
    left.children?.[1] === right.children?.[1]
  );
}

function stringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function validViewScalars(value: Record<string, unknown>): boolean {
  return (
    value.version === 2 &&
    typeof value.model === "string" &&
    typeof value.timestamp === "number" &&
    Number.isFinite(value.timestamp) &&
    typeof value.consumedSteps === "number" &&
    Number.isSafeInteger(value.consumedSteps) &&
    typeof value.threshold === "number" &&
    Number.isFinite(value.threshold) &&
    typeof value.stage === "number" &&
    Number.isSafeInteger(value.stage) &&
    value.stage >= 0 &&
    value.stage <= 4 &&
    typeof value.forceThreshold === "number" &&
    Number.isFinite(value.forceThreshold) &&
    typeof value.awaitingUsage === "boolean" &&
    typeof value.usageFloor === "number" &&
    Number.isSafeInteger(value.usageFloor) &&
    typeof value.reminderAnchor === "number" &&
    Number.isSafeInteger(value.reminderAnchor) &&
    typeof value.operations === "number" &&
    Number.isSafeInteger(value.operations) &&
    (value.rebuiltBy === 'initial' ||
      value.rebuiltBy === 'manual' ||
      value.rebuiltBy === 'model' ||
      value.rebuiltBy === 'resume' ||
      value.rebuiltBy === 'agent' ||
      value.rebuiltBy === 'forced')
  );
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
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
  #chain: string[] = [];
  #steps = new Map<number, number>();
  #anchors = new Map<string, number>();
  #knownNodes = new Map<string, SummaryNode>();
  #memoryChanges: StoredChange[] = [];
  #memorySequence = 0;
  #pendingIndexes: Database | null = null;
  #pending = new Map<number, PendingRecord>();
  #memoryViews = new Map<string, ViewRow>();
  #memoryBlobs = new Map<string, string>();
  #internedViews = new Map<string, ViewCheckpoint>();
  #internedSelections = new Map<string, ViewSelection>();
  #restored: RestoredOperation[] = [];
  #sourceDigestCache = new Map<number, string>();
  #loaded = false;
  #closed = false;
  #everOpened = false;
  #inheritAttempted = false;

  constructor(sessionFile: string | undefined, options: StoreOptions = {}) {
    this.#previousSessionFile = options.previousSessionFile;
    this.#databasePath = databasePath(sessionFile);
  }

  load(events: readonly HistoryEvent[]): Change[] {
    this.#assertOpen();
    this.#events = events;
    this.#loaded = false;
    this.#indexEvents();

    if (this.#databasePath === null) {
      const changes = this.#restoreChanges(this.#memoryChanges);
      this.#loaded = true;
      return changes;
    }

    this.#inheritPrevious();
    const database = this.#openExistingDatabase();
    if (database === null) {
      this.#knownNodes = new Map();
      this.#restored = [];
      this.#pending = new Map();
      this.#loaded = true;
      return [];
    }

    const rows = database
      .query(
        "SELECT seq, revision, anchor, anchor_event, call_id, node_id, level, start_step, end_step, summary, left_id, right_id, members FROM step_operations ORDER BY seq",
      )
      .all() as OperationRow[];
    const stored: StoredChange[] = [];
    for (const row of rows) {
      const entry = this.#storedChange(row);
      if (entry !== null) stored.push(entry);
    }
    const changes = this.#restoreChanges(stored);
    this.#loaded = true;
    return changes;
  }

  commit(change: Change): void {
    this.#assertOpen();
    if (this.#database !== null) this.#assertDatabaseFile();
    if (!this.#loaded) throw new Error("Store.commit requires load() with the current branch events first");
    if ("pending" in change) {
      this.#commitPending(change);
      this.#assertDatabaseFile();
      return;
    }

    const operation = change;
    const anchor = operation.anchor;
    const callId = operation.callId;
    const node = operation.node;
    this.#validateNode(node);
    if (anchor.length === 0) throw new Error("operation anchor must not be empty");
    if (callId.length === 0) throw new Error("operation callId must not be empty");

    const { index: anchorIndex, identity: anchorEvent } = this.#branchAnchor(anchor);
    this.#assertAnchorAfter(anchor, anchorIndex, node.end, `node ${node.id}`);

    const seq = operation.revision === true
      ? this.#commitRevision(operation, anchorEvent)
      : this.#commitCreate(operation, anchorEvent);
    if (seq !== null) {
      this.#restored.push({
        seq,
        anchorIndex,
        operation: {
          anchor,
          callId,
          node: copyNode(node),
          ...(operation.revision === true ? { revision: true as const } : {}),
        },
      });
      this.#sourceDigestCache.clear();
    }
    if (operation.revision !== true && node.children === undefined) {
      this.#consumePending(node.start, node.end);
    }
    this.#assertDatabaseFile();
  }

  loadView(): ViewCheckpoint | undefined {
    this.#assertOpen();
    if (!this.#loaded) throw new Error("Store.loadView requires load() with the current branch events first");

    if (this.#databasePath === null) {
      for (const candidate of this.#matchingViews([...this.#memoryViews.values()])) {
        if (candidate.source_digest !== this.#sourceDigest(candidate.event_count)) continue;
        const cached = this.#internedViews.get(candidate.blob_hash);
        if (cached !== undefined) return cached;
        const body = this.#memoryBlobs.get(candidate.blob_hash);
        if (body === undefined) continue;
        const view = this.#decodeView(body, hash => this.#memoryBlobs.get(hash) ?? null);
        if (view === undefined) continue;
        this.#remember(this.#internedViews, candidate.blob_hash, view);
        return view;
      }
      return undefined;
    }

    const database = this.#openExistingDatabase();
    if (database === null) return undefined;
    const rows = database
      .query(
        "SELECT prefix_digest, event_count, boundary_id, blob_hash, source_digest FROM step_views WHERE event_count <= ?",
      )
      .all(this.#events.length) as ViewRow[];
    const readContent = (hash: string): string | null => {
      const row = database.query("SELECT body FROM step_view_blobs WHERE hash = ?").get(hash) as
        | { body: string }
        | null;
      return row === null ? null : row.body;
    };
    for (const candidate of this.#matchingViews(rows)) {
      if (candidate.source_digest !== this.#sourceDigest(candidate.event_count)) continue;
      const cached = this.#internedViews.get(candidate.blob_hash);
      if (cached !== undefined) return cached;
      const blob = database.query("SELECT body FROM step_view_blobs WHERE hash = ?").get(candidate.blob_hash) as
        | { body: string }
        | null;
      if (blob === null) continue;
      const view = this.#decodeView(blob.body, readContent);
      if (view === undefined) continue;
      this.#remember(this.#internedViews, candidate.blob_hash, view);
      return view;
    }
    return undefined;
  }

  saveView(view: ViewCheckpoint): void {
    this.#assertOpen();
    if (!this.#loaded) throw new Error("Store.saveView requires load() with the current branch events first");

    const count = this.#events.length;
    if (count === 0) throw new Error("Store.saveView requires load() with at least one event");
    const boundary = this.#identities[count - 1] ?? "";
    if (boundary.length === 0) {
      throw new Error("Store.saveView requires an identifiable event at the end of the loaded branch");
    }

    let encoded;
    try {
      encoded = this.#encodeView(view);
    } catch {
      throw new Error("view checkpoint is not serializable");
    }
    const hash = createHash("sha256").update(encoded.body).digest("hex");
    const digest = this.#chainAt(count);
    const row: ViewRow = {
      prefix_digest: digest,
      event_count: count,
      boundary_id: boundary,
      blob_hash: hash,
      source_digest: this.#sourceDigest(count),
    };

    if (this.#databasePath === null) {
      this.#memoryViews.set(digest, row);
      this.#memoryBlobs.set(hash, encoded.body);
      if (encoded.contentHash !== null && encoded.content !== null) {
        this.#memoryBlobs.set(encoded.contentHash, encoded.content);
      }
      return;
    }

    const database = this.#openForWrite();
    const insertBlob = database.query("INSERT OR IGNORE INTO step_view_blobs (hash, body) VALUES (?, ?)");
    const upsertView = database.query(`
      INSERT INTO step_views (prefix_digest, event_count, boundary_id, blob_hash, source_digest)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(prefix_digest) DO UPDATE SET
        event_count = excluded.event_count,
        boundary_id = excluded.boundary_id,
        blob_hash = excluded.blob_hash,
        source_digest = excluded.source_digest
      WHERE step_views.event_count IS NOT excluded.event_count
        OR step_views.boundary_id IS NOT excluded.boundary_id
        OR step_views.blob_hash IS NOT excluded.blob_hash
        OR step_views.source_digest IS NOT excluded.source_digest
    `);
    const write = database.transaction(() => {
      insertBlob.run(hash, encoded.body);
      if (encoded.contentHash !== null && encoded.content !== null) {
        insertBlob.run(encoded.contentHash, encoded.content);
      }
      upsertView.run(digest, count, boundary, hash, row.source_digest);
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

  #encodeView(view: ViewCheckpoint): { body: string; content: string | null; contentHash: string | null } {
    const content = JSON.stringify({
      visible: view.visible,
      reminders: view.reminders,
      displayed: view.displayed,
      protectedUsers: view.protectedUsers,
    });
    if (content.length <= INLINE_VIEW_LIMIT) {
      return { body: JSON.stringify(view), content: null, contentHash: null };
    }
    const contentHash = createHash("sha256").update(content).digest("hex");
    const scalars: ViewScalars = {
      version: view.version,
      model: view.model,
      timestamp: view.timestamp,
      consumedSteps: view.consumedSteps,
      threshold: view.threshold,
      stage: view.stage,
      forceThreshold: view.forceThreshold,
      awaitingUsage: view.awaitingUsage,
      usageFloor: view.usageFloor,
      reminderAnchor: view.reminderAnchor,
      operations: view.operations,
      rebuiltBy: view.rebuiltBy,
    };
    return {
      body: JSON.stringify({ envelope: 1, content: contentHash, scalars }),
      content,
      contentHash,
    };
  }

  #decodeView(body: string, readContent: (hash: string) => string | null): ViewCheckpoint | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return undefined;
    }
    if (parsed === null || typeof parsed !== "object") return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.envelope === undefined) {
      if (!validViewScalars(record)) return undefined;
      if (!Array.isArray(record.visible) || !Array.isArray(record.reminders)) return undefined;
      if (!stringArray(record.displayed) || !stringArray(record.protectedUsers)) return undefined;
      return deepFreeze(parsed as ViewCheckpoint);
    }
    if (record.envelope !== 1) return undefined;
    if (typeof record.content !== "string") return undefined;
    if (record.scalars === null || typeof record.scalars !== "object") return undefined;
    if (!validViewScalars(record.scalars as Record<string, unknown>)) return undefined;

    let selection = this.#internedSelections.get(record.content);
    if (selection === undefined) {
      const contentBody = readContent(record.content);
      if (contentBody === null) return undefined;
      let contentParsed: unknown;
      try {
        contentParsed = JSON.parse(contentBody);
      } catch {
        return undefined;
      }
      if (contentParsed === null || typeof contentParsed !== "object") return undefined;
      const contentRecord = contentParsed as {
        visible?: unknown;
        reminders?: unknown;
        displayed?: unknown;
        protectedUsers?: unknown;
      };
      if (!Array.isArray(contentRecord.visible) || !Array.isArray(contentRecord.reminders)) return undefined;
      if (!stringArray(contentRecord.displayed) || !stringArray(contentRecord.protectedUsers)) return undefined;
      selection = deepFreeze({
        visible: contentRecord.visible,
        reminders: contentRecord.reminders,
        displayed: contentRecord.displayed,
        protectedUsers: contentRecord.protectedUsers,
      }) as ViewSelection;
      this.#remember(this.#internedSelections, record.content, selection);
    }

    const scalars = record.scalars as ViewScalars;
    return deepFreeze({
      ...scalars,
      ...selection,
    }) as ViewCheckpoint;
  }

  #remember<T>(map: Map<string, T>, key: string, value: T): void {
    if (!map.has(key) && map.size >= INTERN_LIMIT) map.clear();
    map.set(key, value);
  }

  #indexEvents(): void {
    this.#identities = this.#events.map(event => eventIdentity(event.ids));
    this.#chain = [];
    this.#sourceDigestCache.clear();
    this.#steps = new Map();
    this.#anchors = new Map();
    this.#events.forEach((event, index) => {
      if (event.kind === "step" && !this.#steps.has(event.step)) this.#steps.set(event.step, index);
      for (const id of event.ids) {
        if (!this.#anchors.has(id)) this.#anchors.set(id, index);
      }
    });
  }

  #anchorIdentity(index: number, anchor: string): string {
    const event = this.#events[index];
    return event === undefined ? "" : anchorIdentity(event, anchor);
  }

  #validateNode(node: SummaryNode): void {
    if (node.id.length === 0) throw new Error("node id must not be empty");
    if (!Number.isInteger(node.level) || node.level < 1) throw new Error(`node ${node.id} has an invalid level`);
    if (!Number.isInteger(node.start) || !Number.isInteger(node.end) || node.start < 0 || node.end < node.start) {
      throw new Error(`node ${node.id} has an invalid step span`);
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
    return new Error(`operation ${anchor}/${nodeId} already exists with different data; use a new node id`);
  }

  #branchAnchor(anchor: string): { index: number; identity: string } {
    const index = this.#anchors.get(anchor);
    if (index === undefined) throw new Error(`anchor ${anchor} is not on the current branch`);
    const identity = this.#anchorIdentity(index, anchor);
    if (identity.length === 0) throw new Error(`anchor ${anchor} has no stable identity`);
    return { index, identity };
  }

  #assertAnchorAfter(anchor: string, anchorIndex: number, end: number, label: string): void {
    const endIndex = this.#steps.get(end);
    if (endIndex === undefined) throw new Error(`${label} covers step ${end} outside the current branch`);
    if (anchorIndex <= endIndex) throw new Error(`anchor ${anchor} must follow step ${end}`);
  }

  #rangeMembers(start: number, end: number, label: string): string[] {
    const startIndex = this.#steps.get(start);
    if (startIndex === undefined) throw new Error(`${label} covers step ${start} outside the current branch`);
    const endIndex = this.#steps.get(end);
    if (endIndex === undefined) throw new Error(`${label} covers step ${end} outside the current branch`);
    if (startIndex > endIndex) throw new Error(`${label} covers a gap in the current branch`);

    const members: string[] = [];
    let expected = start;
    for (let index = startIndex; index <= endIndex; index += 1) {
      const event = this.#events[index];
      const identity = this.#identities[index] ?? "";
      if (event === undefined) throw new Error(`${label} covers a gap in the current branch`);
      if (identity.length === 0) {
        throw new Error(`step range ${start}-${end} contains an event without a stable id`);
      }
      if (event.kind === "step") {
        if (event.step !== expected) throw new Error(`${label} covers a gap in the current branch`);
        if (event.complete === false) throw new Error(`${label} covers incomplete step ${event.step}`);
        expected += 1;
      }
      members.push(identity);
    }
    if (expected !== end + 1) throw new Error(`${label} covers a gap in the current branch`);
    return members;
  }

  #commitCreate(operation: Operation, anchorEvent: string): number | null {
    const node = operation.node;
    let members: string[] = [];
    if (node.children === undefined) {
      members = this.#rangeMembers(node.start, node.end, `node ${node.id}`);
    } else {
      const left = this.#knownNodes.get(node.children[0]);
      const right = this.#knownNodes.get(node.children[1]);
      if (left === undefined || right === undefined) {
        throw new Error(`node ${node.id} requires both children to exist on the current branch`);
      }
      if (left.end + 1 !== right.start) {
        throw new Error(`node ${node.id} requires contiguous child spans`);
      }
      if (node.start !== left.start || node.end !== right.end) {
        throw new Error(`node ${node.id} has an inconsistent step span`);
      }
    }

    const entry: StoredOperation = {
      seq: 0,
      revision: false,
      anchor: operation.anchor,
      anchorEvent,
      callId: operation.callId,
      node: copyNode(node),
      members,
    };

    if (this.#databasePath === null) {
      const duplicate = this.#memoryChanges.find(
        (stored): stored is StoredOperation =>
          !isStoredPending(stored) && !stored.revision && stored.anchor === entry.anchor && stored.node.id === node.id,
      );
      if (duplicate !== undefined) {
        if (!this.#sameCreate(duplicate, entry)) throw this.#conflictError(entry.anchor, node.id);
        this.#knownNodes.set(node.id, copyNode(node));
        return null;
      }
      this.#memorySequence += 1;
      this.#memoryChanges.push({ ...entry, seq: this.#memorySequence });
      this.#knownNodes.set(node.id, copyNode(node));
      return this.#memorySequence;
    }

    const database = this.#openForWrite();
    const insert = database.query(`
      INSERT OR IGNORE INTO step_operations
        (revision, anchor, anchor_event, call_id, node_id, level, start_step, end_step, summary, left_id, right_id, members)
      VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = insert.run(
      entry.anchor,
      entry.anchorEvent,
      entry.callId,
      node.id,
      node.level,
      node.start,
      node.end,
      node.summary,
      node.children?.[0] ?? null,
      node.children?.[1] ?? null,
      JSON.stringify(members),
    );
    if (result.changes === 0) {
      const row = database
        .query(
          "SELECT seq, revision, anchor, anchor_event, call_id, node_id, level, start_step, end_step, summary, left_id, right_id, members FROM step_operations WHERE revision = 0 AND anchor = ? AND node_id = ?",
        )
        .get(entry.anchor, node.id) as OperationRow | null;
      const existing = row === null ? null : this.#storedOperation(row);
      if (existing === null || !this.#sameCreate(existing, entry)) {
        throw this.#conflictError(entry.anchor, node.id);
      }
      this.#knownNodes.set(node.id, copyNode(node));
      return null;
    }
    this.#knownNodes.set(node.id, copyNode(node));
    return Number(result.lastInsertRowid);
  }

  #commitRevision(operation: Operation, anchorEvent: string): number | null {
    const node = operation.node;
    const target = this.#knownNodes.get(node.id);
    if (target === undefined) throw new Error(`node ${node.id} does not exist on the current branch`);
    if (!sameNodeShape(target, node)) {
      throw new Error(`revision of ${node.id} must preserve its step span, level and children`);
    }
    const revised = copyNode(target);
    revised.summary = node.summary;
    const entry: StoredOperation = {
      seq: 0,
      revision: true,
      anchor: operation.anchor,
      anchorEvent,
      callId: operation.callId,
      node: revised,
      members: [],
    };
    if (this.#databasePath === null) {
      const duplicate = this.#memoryChanges.find(
        (stored): stored is StoredOperation =>
          !isStoredPending(stored) &&
          stored.revision &&
          stored.anchor === entry.anchor &&
          stored.node.id === node.id &&
          stored.callId === entry.callId,
      );
      if (duplicate !== undefined) {
        if (duplicate.node.summary !== revised.summary) throw this.#conflictError(entry.anchor, node.id);
        this.#knownNodes.set(node.id, copyNode(revised));
        return null;
      }
      this.#memorySequence += 1;
      this.#memoryChanges.push({ ...entry, seq: this.#memorySequence });
      this.#knownNodes.set(node.id, copyNode(revised));
      return this.#memorySequence;
    }

    const database = this.#openForWrite();
    const insert = database.query(`
      INSERT OR IGNORE INTO step_operations
        (revision, anchor, anchor_event, call_id, node_id, level, start_step, end_step, summary, left_id, right_id, members)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]')
    `);
    const result = insert.run(
      entry.anchor,
      entry.anchorEvent,
      entry.callId,
      node.id,
      revised.level,
      revised.start,
      revised.end,
      revised.summary,
      revised.children?.[0] ?? null,
      revised.children?.[1] ?? null,
    );
    if (result.changes === 0) {
      const existing = database
        .query(
          "SELECT summary FROM step_operations WHERE revision = 1 AND anchor = ? AND node_id = ? AND call_id = ?",
        )
        .get(entry.anchor, node.id, entry.callId) as { summary: string } | null;
      if (existing === null || existing.summary !== revised.summary) throw this.#conflictError(entry.anchor, node.id);
      this.#knownNodes.set(node.id, copyNode(revised));
      return null;
    }
    this.#knownNodes.set(node.id, copyNode(revised));
    return Number(result.lastInsertRowid);
  }

  #commitPending(change: PendingOperation): void {
    const { start, end, summary } = change.pending;
    const range = stepRange(start, end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      throw new Error(`pending range ${range} is not a valid step range`);
    }
    if (change.anchor.length === 0) throw new Error("operation anchor must not be empty");
    if (change.callId.length === 0) throw new Error("operation callId must not be empty");
    if (summary !== null && typeof summary !== "string") {
      throw new Error(`pending summary ${range} must be text`);
    }
    const edit = change.revision === true;
    if (!edit && summary === null) throw new Error(`pending summary ${range} must be text`);

    const { index: anchorIndex, identity: anchorEvent } = this.#branchAnchor(change.anchor);
    this.#assertAnchorAfter(change.anchor, anchorIndex, end, `pending range ${range}`);
    const members = edit ? null : this.#rangeMembers(start, end, `pending range ${range}`);

    const existing = this.#pendingRows(change.anchor);
    const sameCall = existing.find(row => row.callId === change.callId);
    if (sameCall !== undefined) {
      const identical =
        sameCall.anchorEvent === anchorEvent &&
        sameCall.start === start &&
        sameCall.end === end &&
        (edit
          ? (summary === null
              ? sameCall.code === PENDING_DELETE
              : sameCall.code === PENDING_REPLACE && sameCall.summary === summary)
          : sameCall.code === PENDING_CREATE &&
            sameCall.summary === summary &&
            sameCall.members.length === members!.length &&
            sameCall.members.every((value, position) => value === members![position]));
      if (!identical) throw this.#pendingConflict(change.anchor, range);
      return;
    }

    let target: PendingRecord | undefined;
    if (edit) {
      target = this.#pending.get(start);
      if (target === undefined || target.end !== end) {
        throw new Error(`no pending summary for ${range} on the current branch`);
      }
    } else {
      const covered = this.#coveredEnd();
      if (start <= covered) {
        throw new Error(`pending range ${range} overlaps committed summaries through s${covered}`);
      }
      for (const record of this.#pending.values()) {
        if (record.start <= end && start <= record.end) {
          if (record.start === start && record.end === end) {
            throw this.#pendingConflict(change.anchor, range);
          }
          throw new Error(`pending range ${range} overlaps pending summary ${stepRange(record.start, record.end)}`);
        }
      }
    }

    const entry = entryFor(change, anchorEvent, range, summary, edit ? [target!.anchor, target!.anchorEvent] : members!);
    if (!this.#appendPending(entry)) {
      const duplicate = this.#pendingRows(entry.anchor).find(row => row.callId === entry.callId);
      if (duplicate === undefined || !this.#samePending(duplicate, entry)) {
        throw this.#pendingConflict(change.anchor, range);
      }
    }
    this.#rememberPending(entry);
  }

  #appendPending(entry: StoredPending): boolean {
    if (this.#databasePath === null) {
      this.#memorySequence += 1;
      this.#memoryChanges.push({ ...entry, seq: this.#memorySequence });
      return true;
    }
    const database = this.#openForWrite();
    if (this.#pendingIndexes !== database) {
      database.exec(PENDING_INDEXES);
      this.#pendingIndexes = database;
    }
    const result = database
      .query(
        `INSERT OR IGNORE INTO step_operations
          (revision, anchor, anchor_event, call_id, node_id, level, start_step, end_step, summary, left_id, right_id, members)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, NULL, ?)`,
      )
      .run(
        entry.code,
        entry.anchor,
        entry.anchorEvent,
        entry.callId,
        entry.range,
        entry.start,
        entry.end,
        entry.summary,
        JSON.stringify(entry.members),
      );
    return result.changes !== 0;
  }

  #samePending(left: StoredPending, right: StoredPending): boolean {
    return (
      left.code === right.code &&
      left.anchor === right.anchor &&
      left.anchorEvent === right.anchorEvent &&
      left.callId === right.callId &&
      left.start === right.start &&
      left.end === right.end &&
      left.summary === right.summary &&
      left.members.length === right.members.length &&
      left.members.every((value, position) => value === right.members[position])
    );
  }

  #pendingRows(anchor: string): StoredPending[] {
    if (this.#databasePath === null) {
      const rows: StoredPending[] = [];
      for (const entry of this.#memoryChanges) {
        if (isStoredPending(entry) && entry.anchor === anchor) rows.push(entry);
      }
      return rows;
    }
    const database = this.#openForWrite();
    const rows = database
      .query(
        `SELECT seq, revision, anchor, anchor_event, call_id, node_id, level, start_step, end_step, summary, left_id, right_id, members
        FROM step_operations WHERE revision IN (${PENDING_CREATE}, ${PENDING_REPLACE}, ${PENDING_DELETE}) AND anchor = ? ORDER BY seq`,
      )
      .all(anchor) as OperationRow[];
    const stored: StoredPending[] = [];
    for (const row of rows) {
      const entry = this.#storedPending(row);
      if (entry !== null) stored.push(entry);
    }
    return stored;
  }

  #rememberPending(entry: StoredPending): void {
    if (entry.code === PENDING_CREATE) {
      this.#pending.set(entry.start, {
        start: entry.start,
        end: entry.end,
        summary: entry.summary,
        anchor: entry.anchor,
        anchorEvent: entry.anchorEvent,
      });
      return;
    }
    const target = this.#pending.get(entry.start);
    if (target === undefined) return;
    if (entry.code === PENDING_REPLACE) {
      target.summary = entry.summary;
      return;
    }
    this.#pending.delete(entry.start);
  }

  #consumePending(start: number, end: number): void {
    for (const [key, record] of this.#pending) {
      if (record.start <= end && start <= record.end) this.#pending.delete(key);
    }
  }

  #coveredEnd(): number {
    let covered = -1;
    for (const node of this.#knownNodes.values()) {
      if (node.children === undefined && node.end > covered) covered = node.end;
    }
    return covered;
  }

  #pendingConflict(anchor: string, range: string): Error {
    return new Error(`operation ${anchor}/${range} already exists with different data`);
  }

  #sameCreate(stored: StoredOperation, entry: StoredOperation): boolean {
    return (
      !stored.revision &&
      stored.anchor === entry.anchor &&
      stored.anchorEvent === entry.anchorEvent &&
      stored.callId === entry.callId &&
      stored.node.id === entry.node.id &&
      stored.node.level === entry.node.level &&
      stored.node.start === entry.node.start &&
      stored.node.end === entry.node.end &&
      stored.node.summary === entry.node.summary &&
      stored.node.children?.[0] === entry.node.children?.[0] &&
      stored.node.children?.[1] === entry.node.children?.[1] &&
      stored.members.length === entry.members.length &&
      stored.members.every((identity, position) => identity === entry.members[position])
    );
  }

  #storedOperation(row: OperationRow): StoredOperation | null {
    if (row.revision !== 0 && row.revision !== 1) return null;
    if (typeof row.anchor !== "string" || row.anchor.length === 0) return null;
    if (typeof row.anchor_event !== "string" || row.anchor_event.length === 0) return null;
    if (typeof row.call_id !== "string" || row.call_id.length === 0) return null;
    if (typeof row.node_id !== "string" || row.node_id.length === 0) return null;
    if (typeof row.summary !== "string") return null;
    if (!Number.isInteger(row.level) || row.level < 1) return null;
    if (
      !Number.isInteger(row.start_step) ||
      !Number.isInteger(row.end_step) ||
      row.start_step < 0 ||
      row.end_step < row.start_step
    ) {
      return null;
    }
    const node: SummaryNode = {
      id: row.node_id,
      start: row.start_step,
      end: row.end_step,
      level: row.level,
      summary: row.summary,
    };
    if ((row.left_id === null) !== (row.right_id === null)) return null;
    if (row.left_id !== null && row.right_id !== null) {
      if (row.left_id.length === 0 || row.right_id.length === 0) return null;
      node.children = [row.left_id, row.right_id];
    }
    let members: unknown;
    try {
      members = JSON.parse(row.members);
    } catch {
      return null;
    }
    if (!Array.isArray(members) || !members.every(member => typeof member === "string" && member.length > 0)) {
      return null;
    }
    return {
      seq: row.seq,
      revision: row.revision === 1,
      anchor: row.anchor,
      anchorEvent: row.anchor_event,
      callId: row.call_id,
      node,
      members,
    };
  }

  #storedChange(row: OperationRow): StoredChange | null {
    if (row.revision === PENDING_CREATE || row.revision === PENDING_REPLACE || row.revision === PENDING_DELETE) {
      return this.#storedPending(row);
    }
    return this.#storedOperation(row);
  }

  #storedPending(row: OperationRow): StoredPending | null {
    const code = row.revision;
    if (code !== PENDING_CREATE && code !== PENDING_REPLACE && code !== PENDING_DELETE) return null;
    if (typeof row.anchor !== "string" || row.anchor.length === 0) return null;
    if (typeof row.anchor_event !== "string" || row.anchor_event.length === 0) return null;
    if (typeof row.call_id !== "string" || row.call_id.length === 0) return null;
    if (row.level !== 0) return null;
    if (
      !Number.isInteger(row.start_step) ||
      !Number.isInteger(row.end_step) ||
      row.start_step < 0 ||
      row.end_step < row.start_step
    ) {
      return null;
    }
    const range = stepRange(row.start_step, row.end_step);
    if (row.node_id !== range) return null;
    if (typeof row.summary !== "string") return null;
    if (row.left_id !== null || row.right_id !== null) return null;
    if (code === PENDING_DELETE && row.summary !== "") return null;
    let members: unknown;
    try {
      members = JSON.parse(row.members);
    } catch {
      return null;
    }
    if (!Array.isArray(members) || !members.every(member => typeof member === "string" && member.length > 0)) {
      return null;
    }
    if (code === PENDING_CREATE) {
      if (members.length === 0) return null;
    } else if (members.length !== 2) {
      return null;
    }
    return {
      seq: row.seq,
      code: code as StoredPending["code"],
      anchor: row.anchor,
      anchorEvent: row.anchor_event,
      callId: row.call_id,
      range,
      start: row.start_step,
      end: row.end_step,
      summary: row.summary,
      members,
    };
  }

  #restoreChanges(entries: readonly StoredChange[]): Change[] {
    const valid: { entry: StoredOperation; anchorIndex: number }[] = [];
    const pendingRows: StoredPending[] = [];
    for (const entry of entries) {
      if (isStoredPending(entry)) {
        pendingRows.push(entry);
        continue;
      }
      const anchorIndex = this.#anchors.get(entry.anchor);
      if (anchorIndex === undefined) continue;
      if (this.#anchorIdentity(anchorIndex, entry.anchor) !== entry.anchorEvent) continue;
      const endIndex = this.#steps.get(entry.node.end);
      if (endIndex === undefined || anchorIndex <= endIndex) continue;
      valid.push({ entry, anchorIndex });
    }

    const leafCandidates = new Map<string, { entry: StoredOperation; anchorIndex: number }[]>();
    for (const item of valid) {
      if (item.entry.revision || item.entry.node.children !== undefined) continue;
      const id = item.entry.node.id;
      const list = leafCandidates.get(id);
      if (list === undefined) leafCandidates.set(id, [item]);
      else list.push(item);
    }

    const leaves: { entry: StoredOperation; anchorIndex: number }[] = [];
    let expectedStart = 0;
    for (let leafIndex = 0; ; leafIndex += 1) {
      const candidates = leafCandidates.get(`n${leafIndex}`);
      if (candidates === undefined) break;
      let picked: { entry: StoredOperation; anchorIndex: number } | undefined;
      for (let index = candidates.length - 1; index >= 0; index -= 1) {
        const candidate = candidates[index]!;
        if (candidate.entry.node.start !== expectedStart) continue;
        if (!this.#coversLeaf(candidate.entry.node.start, candidate.entry.node.end, candidate.entry.members)) continue;
        picked = candidate;
        break;
      }
      if (picked === undefined) break;
      leaves.push(picked);
      expectedStart = picked.entry.node.end + 1;
    }

    const nodes = new Map<string, SummaryNode>();
    const leafOperations = new Map<number, Operation>();
    for (const item of leaves) {
      const copy = copyNode(item.entry.node);
      nodes.set(copy.id, copy);
      leafOperations.set(item.entry.seq, { anchor: item.entry.anchor, callId: item.entry.callId, node: copy });
    }

    const formal: { entry: StoredOperation; anchorIndex: number; operation: Operation }[] = [];
    for (const item of valid) {
      const { entry, anchorIndex } = item;
      if (entry.revision) {
        const target = nodes.get(entry.node.id);
        if (target === undefined) continue;
        if (!sameNodeShape(target, entry.node)) continue;
        const revised = copyNode(target);
        revised.summary = entry.node.summary;
        nodes.set(revised.id, revised);
        formal.push({
          entry,
          anchorIndex,
          operation: { anchor: entry.anchor, callId: entry.callId, node: revised, revision: true },
        });
        continue;
      }

      const node = entry.node;
      if (node.children === undefined) {
        const operation = leafOperations.get(entry.seq);
        if (operation !== undefined) formal.push({ entry, anchorIndex, operation });
        continue;
      }
      const left = nodes.get(node.children[0]);
      const right = nodes.get(node.children[1]);
      if (left === undefined || right === undefined) continue;
      if (left.end + 1 !== right.start) continue;
      if (node.start !== left.start || node.end !== right.end) continue;
      const copy = copyNode(node);
      nodes.set(copy.id, copy);
      formal.push({ entry, anchorIndex, operation: { anchor: entry.anchor, callId: entry.callId, node: copy } });
    }

    const pending = new Map<number, PendingRecord>();
    const changes: Change[] = [];
    const restored: RestoredOperation[] = [];
    let formalIndex = 0;
    let pendingIndex = 0;
    let nextStep = 0;
    while (formalIndex < formal.length || pendingIndex < pendingRows.length) {
      const item = formal[formalIndex];
      const row = pendingRows[pendingIndex];
      if (row === undefined || (item !== undefined && item.entry.seq < row.seq)) {
        formalIndex += 1;
        const operation = item!.operation;
        changes.push(operation);
        restored.push({ seq: item!.entry.seq, anchorIndex: item!.anchorIndex, operation });
        if (operation.revision !== true) {
          const { start, end } = operation.node;
          nextStep = Math.max(nextStep, end + 1);
          if (operation.node.children === undefined) {
            for (const [key, record] of pending) {
              if (record.start <= end && start <= record.end) pending.delete(key);
            }
          }
        }
        continue;
      }
      pendingIndex += 1;
      const change = this.#restorePending(row, pending, nextStep);
      if (change !== null) changes.push(change);
    }

    this.#restored = restored;
    this.#knownNodes = nodes;
    this.#pending = pending;
    return changes;
  }

  #restorePending(
    row: StoredPending,
    pending: Map<number, PendingRecord>,
    nextStep: number,
  ): Change | null {
    const anchorIndex = this.#anchors.get(row.anchor);
    if (anchorIndex === undefined) return null;
    if (this.#anchorIdentity(anchorIndex, row.anchor) !== row.anchorEvent) return null;
    const endIndex = this.#steps.get(row.end);
    if (endIndex === undefined || anchorIndex <= endIndex) return null;

    if (row.code === PENDING_CREATE) {
      if (row.start < nextStep) return null;
      if (!this.#coversLeaf(row.start, row.end, row.members)) return null;
      for (const record of pending.values()) {
        if (record.start <= row.end && row.start <= record.end) return null;
      }
      pending.set(row.start, {
        start: row.start,
        end: row.end,
        summary: row.summary,
        anchor: row.anchor,
        anchorEvent: row.anchorEvent,
      });
      return {
        anchor: row.anchor,
        callId: row.callId,
        pending: { start: row.start, end: row.end, summary: row.summary },
      };
    }

    const target = pending.get(row.start);
    if (target === undefined || target.end !== row.end) return null;
    if (row.members[0] !== target.anchor || row.members[1] !== target.anchorEvent) return null;
    if (row.code === PENDING_REPLACE) {
      target.summary = row.summary;
      return {
        anchor: row.anchor,
        callId: row.callId,
        pending: { start: row.start, end: row.end, summary: row.summary },
        revision: true,
      };
    }
    pending.delete(row.start);
    return {
      anchor: row.anchor,
      callId: row.callId,
      pending: { start: row.start, end: row.end, summary: null },
      revision: true,
    };
  }

  #coversLeaf(start: number, end: number, members: readonly string[]): boolean {
    const startIndex = this.#steps.get(start);
    const endIndex = this.#steps.get(end);
    if (startIndex === undefined || endIndex === undefined || startIndex > endIndex) return false;
    if (members.length !== endIndex - startIndex + 1) return false;

    let expected = start;
    for (let index = startIndex; index <= endIndex; index += 1) {
      const event = this.#events[index];
      if (event === undefined) return false;
      if ((this.#identities[index] ?? "") !== members[index - startIndex]) return false;
      if (event.kind === "step") {
        if (event.step !== expected) return false;
        if (event.complete === false) return false;
        expected += 1;
      }
    }
    return expected === end + 1;
  }

  #sourceDigest(count: number): string {
    const cached = this.#sourceDigestCache.get(count);
    if (cached !== undefined) return cached;

    const nodes = new Map<string, SummaryNode>();
    for (const item of this.#restored) {
      if (item.anchorIndex >= count) continue;
      if (item.operation.revision === true) continue;
      nodes.set(item.operation.node.id, item.operation.node);
    }

    const digest = createHash("sha256");
    for (const id of [...nodes.keys()].sort()) {
      const node = nodes.get(id)!;
      digest.update(
        JSON.stringify([
          node.id,
          node.start,
          node.end,
          node.level,
          node.children?.[0] ?? null,
          node.children?.[1] ?? null,
        ]),
      );
    }
    const value = digest.digest("hex");
    this.#sourceDigestCache.set(count, value);
    return value;
  }

  #chainAt(count: number): string {
    while (this.#chain.length < count) {
      const index = this.#chain.length;
      const previous = index === 0 ? VIEW_DIGEST_SEED : this.#chain[index - 1]!;
      this.#chain.push(chainDigest(previous, this.#identities[index] ?? ""));
    }
    return count === 0 ? VIEW_DIGEST_SEED : this.#chain[count - 1]!;
  }

  #matchingViews(rows: readonly ViewRow[]): ViewRow[] {
    const byCount = new Map<number, ViewRow[]>();
    let maxCount = 0;
    for (const row of rows) {
      if (!Number.isInteger(row.event_count) || row.event_count < 1) continue;
      if (row.event_count > this.#events.length) continue;
      if (row.prefix_digest.length === 0 || row.boundary_id.length === 0) continue;
      const list = byCount.get(row.event_count);
      if (list === undefined) byCount.set(row.event_count, [row]);
      else list.push(row);
      if (row.event_count > maxCount) maxCount = row.event_count;
    }

    const matches: ViewRow[] = [];
    for (let count = maxCount; count >= 1; count -= 1) {
      const list = byCount.get(count);
      if (list === undefined) continue;
      const boundary = this.#identities[count - 1] ?? "";
      if (boundary.length === 0) continue;
      const digest = this.#chainAt(count);
      for (const row of list) {
        if (row.prefix_digest === digest && row.boundary_id === boundary) matches.push(row);
      }
    }
    return matches;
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
        database.exec(STEP_SCHEMA);
        database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      } else {
        const version = (database.query("PRAGMA user_version").get() as { user_version?: number } | null)?.user_version ?? 0;
        if (version > SCHEMA_VERSION) {
          throw new Error(`context database schema ${version} is newer than supported ${SCHEMA_VERSION}`);
        }
        if (version !== SCHEMA_VERSION) {
          throw new Error(`context database schema ${version} is not supported; expected ${SCHEMA_VERSION}`);
        }
        this.#assertStepSchema(database);
      }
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

  #missingColumns(database: Database, table: string, required: readonly string[]): string[] {
    const actual = new Set(
      (database.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name),
    );
    return required.filter(column => !actual.has(column)).map(column => `${table}.${column}`);
  }

  #assertStepSchema(database: Database): void {
    const present = new Set(
      (database
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('step_operations', 'step_view_blobs', 'step_views')",
        )
        .all() as { name: string }[]).map(table => table.name),
    );
    const missing = STEP_TABLES.filter(table => !present.has(table)) as string[];
    if (missing.length === 0) {
      for (const [table, required] of Object.entries(STEP_COLUMNS)) {
        missing.push(...this.#missingColumns(database, table, required));
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `context database is corrupt at ${this.#databasePath}: missing ${missing.join(", ")}; refusing to rebuild it`,
      );
    }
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
