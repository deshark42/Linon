import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  SessionManager,
  createAgentSession,
  discoverAuthStorage,
  type AgentSession,
  type AuthStorage,
} from "@oh-my-pi/pi-coding-agent";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { history } from "../src/omp/history.ts";
import {
  ScriptedResponsesServer,
  scriptedCodexModel,
  scriptedModel,
  type ScriptedReply,
} from "./fixtures/responses-server.ts";

const REPO = join(import.meta.dir, "..");
type HarnessSession = AgentSession;
type Cleanup = () => Promise<void>;
const cleanups: Cleanup[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

type Harness = {
  session: HarnessSession;
  manager: SessionManager;
  server: ScriptedResponsesServer;
  dir: string;
  dispose: () => Promise<void>;
};

async function startHarness(
  replies: ScriptedReply[],
  options: { codex?: boolean; dir?: string; sessionFile?: string } = {},
): Promise<Harness> {
  const server = new ScriptedResponsesServer(replies);
  server.start();
  const scratch = join(homedir(), "tmp", "memory");
  mkdirSync(scratch, { recursive: true });
  const dir = options.dir ?? mkdtempSync(join(scratch, "omp-extension-"));
  mkdirSync(join(dir, "agent"), { recursive: true });
  let session: HarnessSession | undefined;
  let authStorage: AuthStorage | undefined;
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed || session === undefined) return;
    disposed = true;
    try {
      await session.dispose();
    } finally {
      authStorage?.close();
      authStorage = undefined;
    }
  };
  cleanups.push(async () => {
    try {
      await dispose();
    } finally {
      authStorage?.close();
      server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  try {
    authStorage = await discoverAuthStorage(join(dir, "agent"));
    authStorage.keys.setRuntime("openai", "test-key");
    const manager =
      options.sessionFile === undefined
        ? SessionManager.create(dir, join(dir, "sessions"))
        : await SessionManager.open(options.sessionFile);
    const created = await createAgentSession({
      cwd: dir,
      agentDir: join(dir, "agent"),
      sessionManager: manager,
      authStorage,
      bindProcessState: false,
      model: options.codex === true ? scriptedCodexModel(server.url) : scriptedModel(server.url),
      getApiKey: async () => "test-key",
      customSystemPrompt: "You are a test harness.",
      skills: [],
      rules: [],
      contextFiles: [],
      noContextFiles: true,
      enableMCP: false,
      enableLsp: false,
      disableExtensionDiscovery: true,
      additionalExtensionPaths: [join(REPO, "src/omp/index.ts")],
    });
    session = created.session;
    return { session, manager, server, dir, dispose };
  } catch (error) {
    await cleanups.pop()?.();
    throw error;
  }
}

function serializedBody(server: ScriptedResponsesServer, index: number): string {
  const body = server.bodies()[index];
  if (body === undefined) throw new Error(`missing request ${index}`);
  return JSON.stringify(body);
}

function toolResults(session: HarnessSession): ToolResultMessage[] {
  return session.messages.filter(
    (message): message is ToolResultMessage => message.role === "toolResult",
  );
}

function details(result: ToolResultMessage): Record<string, unknown> {
  return typeof result.details === "object" && result.details !== null
    ? (result.details as Record<string, unknown>)
    : {};
}

function messageText(message: HarnessSession["messages"][number]): string {
  if (message.role === "user" || message.role === "developer") {
    return typeof message.content === "string"
      ? message.content
      : message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  }
  if (message.role === "assistant") {
    return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  }
  if (message.role === "toolResult") {
    return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  }
  return "";
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function inputRecords(server: ScriptedResponsesServer, index: number): Record<string, unknown>[] {
  const input = server.bodies()[index]?.input;
  return Array.isArray(input)
    ? input.filter(
        (item): item is Record<string, unknown> =>
          typeof item === "object" && item !== null,
      )
    : [];
}

function countInput(server: ScriptedResponsesServer, index: number, needle: string): number {
  return count(JSON.stringify(inputRecords(server, index)), needle);
}

function userInput(server: ScriptedResponsesServer, index: number): string {
  return JSON.stringify(inputRecords(server, index).filter((item) => item.role === "user"));
}

function compressCalls(
  server: ScriptedResponsesServer,
  index: number,
): { source: unknown; summary: unknown }[] {
  return inputRecords(server, index)
    .filter((item) => item.type === "function_call" && item.name === "compress")
    .map((item) => {
      let args: Record<string, unknown> = {};
      if (typeof item.arguments === "string") {
        try {
          const parsed: unknown = JSON.parse(item.arguments);
          if (typeof parsed === "object" && parsed !== null) args = parsed as Record<string, unknown>;
        } catch {
          args = {};
        }
      }
      return { source: args.source, summary: args.summary };
    });
}

const testOneReplies: ScriptedReply[] = [
  { items: [{ type: "reasoning", encrypted: "enc-a" }, { type: "text", text: "reply zero" }] },
  { items: [{ type: "reasoning", encrypted: "enc-b" }, { type: "text", text: "reply one" }] },
  {
    items: [
      { type: "toolCall", name: "context_status", arguments: {} },
      { type: "toolCall", name: "search_context", arguments: { keyword: "alpha" } },
      { type: "toolCall", name: "decompress", arguments: { target: "E0-1" } },
      { type: "toolCall", name: "compress", arguments: { source: "E0-1", summary: "sum first" } },
    ],
  },
  { items: [{ type: "text", text: "done" }] },
];

describe("omp extension", () => {
  test(
    "maps outbound history, status, duplicate ids and post-hook reminders",
    async () => {
      const { session, manager, server } = await startHarness(testOneReplies);

      await session.prompt("alpha");
      await session.prompt("alpha");
      await session.prompt("gamma");

      expect(server.requestCount).toBe(4);
      expect(count(userInput(server, 0), "[E0]"), userInput(server, 0)).toBe(1);
      const beforeTools = serializedBody(server, 2);
      expect(beforeTools).toContain("[E0]");
      expect(beforeTools).toContain("[E1]");
      expect(beforeTools).toContain("[E2]");
      expect(beforeTools).toContain("[E3]");
      expect(count(beforeTools, "[E0]")).toBe(1);
      expect(count(beforeTools, "[E2]")).toBe(1);
      expect(beforeTools).toContain("Today:");
      expect(beforeTools).toContain("current working directory");

      const afterTools = serializedBody(server, 3);
      expect(afterTools).toContain("[N0 | E0-1]");
      expect(countInput(server, 3, "sum first")).toBe(1);
      const compressedArgs = compressCalls(server, 3);
      expect(compressedArgs).toHaveLength(1);
      expect(compressedArgs[0]?.source).toBe("E0-1");
      expect(afterTools).not.toContain("enc-a");
      expect(afterTools).toContain("enc-b");
      expect(count(afterTools, "[E0]")).toBe(0);

      const results = toolResults(session);
      const status = results.find((result) => result.toolName === "context_status");
      const searched = results.find((result) => result.toolName === "search_context");
      const decompressed = results.find((result) => result.toolName === "decompress");
      const compressed = results.find((result) => result.toolName === "compress");
      expect(status).toBeDefined();
      expect(searched).toBeDefined();
      expect(decompressed).toBeDefined();
      expect(compressed).toBeDefined();
      if (status === undefined || searched === undefined || decompressed === undefined || compressed === undefined) {
        throw new Error("missing tool results");
      }
      expect(messageText(status)).toContain("<context-reminder>");
      expect(messageText(status)).toContain("E0");
      expect(messageText(searched)).toContain("alpha");
      expect(messageText(searched)).not.toContain("sum first");
      expect(messageText(decompressed)).toContain("reply zero");
      expect(messageText(decompressed)).toContain("Today:");
      expect(messageText(decompressed)).toContain("alpha");
      expect(compressed.isError).toBe(false);
      expect(details(compressed).node).toBe("N0");

      const entries = manager.getBranch();
      const events = history(entries);
      expect(events.length).toBeGreaterThanOrEqual(7);
      const userEvents = events.filter((event) => event.read().includes("alpha"));
      expect(userEvents.length).toBeGreaterThanOrEqual(2);
      expect(userEvents[0].ids[0]).not.toBe(userEvents[1].ids[0]);

      const sessionFile = manager.getSessionFile();
      if (sessionFile === undefined) throw new Error("session file missing");
      await session.dispose();
      expect(existsSync(sessionFile)).toBe(true);
      const databasePath = `${sessionFile.slice(0, -".jsonl".length)}/context.sqlite`;
      expect(existsSync(databasePath)).toBe(true);
      const database = new Database(databasePath, { readonly: true });
      try {
        const rows = database.query("SELECT summary FROM operations").all() as { summary: string }[];
        expect(rows.map((row) => row.summary)).toContain("sum first");
      } finally {
        database.close();
      }
    },
    30_000,
  );

  test(
    "applies an out-of-order assistant batch without hiding a read snapshot",
    async () => {
      const replies: ScriptedReply[] = [
        { items: [{ type: "text", text: "reply zero" }] },
        { items: [{ type: "text", text: "reply one" }] },
        { items: [{ type: "text", text: "reply two" }] },
        { items: [{ type: "text", text: "reply three" }] },
        {
          items: [
            { type: "toolCall", name: "compress", arguments: { source: "E0-1", summary: "sum A" } },
            { type: "toolCall", name: "compress", arguments: { source: "E4-5", summary: "sum B" } },
          ],
        },
        { items: [{ type: "text", text: "batch A done" }] },
        {
          items: [
            { type: "toolCall", name: "decompress", arguments: { target: "E2-3" } },
            { type: "toolCall", name: "search_context", arguments: { keyword: "charlie" } },
            { type: "toolCall", name: "compress", arguments: { source: "E4-5", summary: "sum C" } },
            { type: "toolCall", name: "compress", arguments: { source: "E2-3", summary: "sum B2" } },
          ],
        },
        { items: [{ type: "text", text: "batch B done" }] },
        {
          items: [
            { type: "toolCall", name: "compress", arguments: { source: ["N0", "N2"], summary: "bad merge" } },
            { type: "toolCall", name: "compress", arguments: { source: "E6-7", summary: "sum D" } },
            { type: "toolCall", name: "compress", arguments: { source: "E2-3", summary: "overlap" } },
          ],
        },
        { items: [{ type: "text", text: "batch C done" }] },
      ];
      const { session, server } = await startHarness(replies);

      await session.prompt("alpha");
      await session.prompt("bravo");
      await session.prompt("charlie");
      await session.prompt("delta");
      await session.prompt("echo");
      await session.prompt("foxtrot");
      await session.prompt("golf");

      expect(server.requestCount).toBe(10);
      const afterA = serializedBody(server, 5);
      expect(afterA).toContain("[N0 | E0-1]");
      expect(afterA).not.toContain("[N1 | E4-5]");
      expect(countInput(server, 5, "sum B"), JSON.stringify(compressCalls(server, 5))).toBe(1);
      expect(compressCalls(server, 5).find((call) => call.source === "E4-5")?.summary).toBe("sum B");

      const afterB = serializedBody(server, 7);
      const firstSummary = afterB.indexOf("[N0 | E0-1]");
      const secondSummary = afterB.indexOf("[N1 | E2-3]");
      const thirdSummary = afterB.indexOf("[N2 | E4-5]");
      expect(firstSummary).toBeGreaterThanOrEqual(0);
      expect(secondSummary).toBeGreaterThan(firstSummary);
      expect(thirdSummary).toBeGreaterThan(secondSummary);
      expect(afterB).toContain("sum B2");
      expect(afterB).toContain("sum C");

      const results = toolResults(session);
      const decompressed = results.find((result) => result.toolName === "decompress");
      const searched = results.find(
        (result) => result.toolName === "search_context" && messageText(result).includes("charlie"),
      );
      if (decompressed === undefined || searched === undefined) throw new Error("missing read results");
      expect(messageText(decompressed)).toContain("bravo");
      expect(messageText(decompressed)).toContain("reply one");
      expect(messageText(decompressed)).not.toContain("sum B2");
      expect(messageText(searched)).not.toContain("sum C");

      const nodes = results
        .filter((result) => result.toolName === "compress")
        .map((result) => details(result).node)
        .filter((node): node is string => typeof node === "string");
      expect(nodes).toEqual(["N0", "N2", "N1", "N3"]);

      const errors = results
        .filter((result) => result.toolName === "compress" && result.isError)
        .map((result) => details(result).error);
      expect(errors.length).toBeGreaterThanOrEqual(3);

      const afterC = serializedBody(server, 9);
      expect(afterC).toContain("[N3 | E6-7]");
      expect(afterC).toContain("sum D");
      expect(afterC).not.toContain("[N0-2");
      expect(countInput(server, 9, "bad merge"), JSON.stringify(compressCalls(server, 9))).toBe(1);
      const failedMerge = compressCalls(server, 9).find((call) => Array.isArray(call.source));
      expect(failedMerge?.source).toEqual(["N0", "N2"]);
      expect(failedMerge?.summary).toBe("bad merge");
    },
    30_000,
  );
});

describe("omp extension session lifecycle", () => {
  test(
    "leaves native compaction disabled in session settings",
    async () => {
      const { session, dir } = await startHarness([{ items: [{ type: "text", text: "ready" }] }]);
      await session.prompt("ready");
      const rerun = findScopedSettings(dir);
      const scope = rerun ?? session.settings;
      const trace = {
        rerunIsSessionSettings: rerun === session.settings,
        rerunIsScope: rerun !== undefined && rerun === scope,
        rerunCwd: rerun?.getCwd(),
        sessionCwd: session.settings.getCwd(),
        cwd: dir,
      };
      const ids = [
        "compaction.enabled",
        "compaction.idleEnabled",
        "compaction.asyncEnabled",
        "compaction.midTurnEnabled",
        "compaction.supersedeReads",
        "compaction.dropUseless",
        "compaction.remoteStreamingV2Enabled",
        "compaction.experimentalContextManagement",
        "branchSummary.enabled",
      ];

      const enabled = ids.filter((id) => lookupSetting(id)?.get(scope) !== false);
      expect(enabled, `settings trace ${JSON.stringify({ ...trace, enabled })}`).toEqual([]);
    },
    30_000,
  );
  test(
    "a reset boundary hides the old branch from the next request",
    async () => {
      const replies: ScriptedReply[] = [
        { items: [{ type: "text", text: "reply zero" }] },
        { items: [{ type: "text", text: "reply one" }] },
      ];
      const { session, manager, server } = await startHarness(replies);

      await session.prompt("alpha before clear");
      manager.appendResetBoundary();
      await session.prompt("bravo after clear");

      expect(server.requestCount).toBe(2);
      expect(count(userInput(server, 0), "[E0]"), userInput(server, 0)).toBe(1);
      expect(userInput(server, 0)).toContain("alpha before clear");
      const second = serializedBody(server, 1);
      expect(second).toContain("bravo after clear");
      expect(count(userInput(server, 1), "[E0]"), userInput(server, 1)).toBe(1);
      expect(second).not.toContain("alpha before clear");
    },
    30_000,
  );
});

describe("omp extension artifacts", () => {
  test(
    "a large decompress spills to a local artifact",
    async () => {
      const replies: ScriptedReply[] = [
        { items: [{ type: "text", text: "stored" }] },
        { items: [{ type: "toolCall", name: "decompress", arguments: { target: "E0" } }] },
        { items: [{ type: "text", text: "done" }] },
      ];
      const { session, server } = await startHarness(replies);

      await session.prompt("z".repeat(70_000));
      await session.prompt("spill it");

      expect(server.requestCount).toBe(3);
      const result = toolResults(session).find((tool) => tool.toolName === "decompress");
      if (result === undefined) throw new Error("decompress result missing");
      expect(messageText(result)).toContain("local://");
      expect(messageText(result).length).toBeLessThan(70_000);
    },
    30_000,
  );
});

describe("omp extension resume", () => {
  test(
    "retains summaries, compressed sources and encrypted reasoning",
    async () => {
      for (const codex of [false, true]) {
        const first = await startHarness(
          [
            { items: [{ type: "text", text: "reply zero" }] },
            {
              items: [
                { type: "reasoning", encrypted: "enc-resume-a" },
                {
                  type: "toolCall",
                  name: "compress",
                  arguments: { source: "E0-1", summary: "resume sum" },
                },
              ],
            },
            { items: [{ type: "text", text: "compressed" }] },
            { items: [{ type: "text", text: "reply three" }] },
          ],
          { codex },
        );

        await first.session.prompt("alpha");
        await first.session.prompt("beta");
        await first.session.prompt("gamma");
        expect(first.server.requestCount).toBe(4);
        const beforeResume = serializedBody(first.server, 3);
        expect(beforeResume).toContain("[N0 | E0-1]");
        expect(beforeResume).toContain("resume sum");
        expect(beforeResume).toContain("enc-resume-a");

        const sessionFile = first.manager.getSessionFile();
        if (sessionFile === undefined) throw new Error("session file missing");
        await first.dispose();

        const resumed = await startHarness(
          [
            {
              items: [
                { type: "reasoning", encrypted: "enc-resume-b" },
                {
                  type: "toolCall",
                  name: "compress",
                  arguments: { source: "E2-3", summary: "resume next" },
                },
              ],
            },
            { items: [{ type: "text", text: "resumed" }] },
            { items: [{ type: "text", text: "resumed again" }] },
          ],
          { codex, dir: first.dir, sessionFile },
        );

        await resumed.session.prompt("delta");
        await resumed.session.prompt("epsilon");
        expect(resumed.server.requestCount).toBe(3);

        const afterResume = serializedBody(resumed.server, 0);
        expect(afterResume).toContain("[N0 | E0-1]");
        expect(afterResume).toContain("resume sum");
        expect(afterResume).toContain("enc-resume-a");
        expect(afterResume).not.toContain("[E0]");

        const afterNext = serializedBody(resumed.server, 2);
        expect(afterNext).toContain("[N1 | E2-3]");
        expect(afterNext).toContain("resume next");

        const results = toolResults(resumed.session).filter((result) => result.toolName === "compress");
        const leaf = results.find((result) => details(result).node === "N1");
        if (leaf === undefined) throw new Error("resumed compress missing");
        expect(leaf.isError).toBe(false);
        const call = resumed.session.messages
          .filter((message) => message.role === "assistant")
          .flatMap((message) => message.content)
          .find(
            (block) =>
              block.type === "toolCall" &&
              block.name === "compress" &&
              block.arguments["source"] === "E2-3",
          );
        expect(call).toBeDefined();
        await resumed.dispose();
      }
    },
    60_000,
  );
});

describe("omp extension codex transport", () => {
  test(
    "replays encrypted Codex reasoning and registered tools",
    async () => {
      const replies: ScriptedReply[] = [
        { items: [{ type: "reasoning", encrypted: "enc-codex-a" }, { type: "text", text: "codex zero" }] },
        { items: [{ type: "toolCall", name: "context_status", arguments: {} }] },
        { items: [{ type: "reasoning", encrypted: "enc-codex-b" }, { type: "text", text: "codex done" }] },
      ];
      const { session, server } = await startHarness(replies, { codex: true });

      await session.prompt("codex alpha");
      await session.prompt("codex beta");

      expect(server.requestCount).toBe(3);
      const second = serializedBody(server, 1);
      expect(second).toContain("enc-codex-a");
      expect(second).toContain("[E0]");
      expect(serializedBody(server, 2)).toContain("<context-reminder>");
      const results = toolResults(session).filter((result) => result.toolName === "context_status");
      expect(results).toHaveLength(1);
      expect(results[0]?.isError).not.toBe(true);
    },
    30_000,
  );
});
