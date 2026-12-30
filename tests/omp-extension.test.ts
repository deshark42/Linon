import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  SessionManager,
  createAgentSession,
  discoverAuthStorage,
  type AgentSession,
  type AuthStorage,
  type ExtensionMode,
  type ExtensionUIContext,
  type PreparedExtension,
  type SessionBeforeCompactEvent,
} from "@oh-my-pi/pi-coding-agent";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import memoryContextExtension from "omp-linon";
import { ompPrompts } from "../packages/omp/src/prompts.ts";
import { isRecord } from "../packages/omp/src/serialize.ts";
import { prompts, summaryTokenLimit } from "@linon/core/prompts";
import {
  ScriptedResponsesServer,
  scriptedCodexModel,
  scriptedLooseModel,
  scriptedModel,
  scriptedVariantModel,
  type ScriptedReply,
} from "./fixtures/responses-server.ts";

const REPO = join(import.meta.dir, "..");
const OMP_EXTENSION_PATH = join(REPO, "packages/omp/src/index.ts");
/**
 * Bind the extension from this process's module graph. The SDK's normal
 * `additionalExtensionPaths` loader imports a rewritten copy tagged with
 * `?mtime=`, which gives the extension its own `prompts` object; a fault
 * injection patched here would not reach it.
 */
const IN_PROCESS_EXTENSION: PreparedExtension = {
  path: OMP_EXTENSION_PATH,
  resolvedPath: OMP_EXTENSION_PATH,
  factory: memoryContextExtension,
  error: null,
};
type HarnessSession = AgentSession;
type Cleanup = () => Promise<void>;
const cleanups: Cleanup[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

type HarnessModel = "base" | "codex" | "loose";
type HarnessOptions = {
  model?: HarnessModel;
  contextWindow?: number;
  dir?: string;
  sessionFile?: string;
  mode?: ExtensionMode;
  ui?: ExtensionUIContext;
  preparedExtensions?: readonly PreparedExtension[];
  taskDepth?: number;
  parentTaskPrefix?: string;
  agentId?: string;
  parentAgentId?: string;
  agentName?: string;
};
type Harness = {
  session: HarnessSession;
  manager: SessionManager;
  server: ScriptedResponsesServer;
  dir: string;
  dispose: () => Promise<void>;
};

function modelFor(kind: HarnessModel, url: string, contextWindow?: number) {
  const model =
    kind === "codex"
      ? scriptedCodexModel(url)
      : kind === "loose"
        ? scriptedLooseModel(url)
        : scriptedModel(url);
  return contextWindow === undefined ? model : { ...model, contextWindow };
}

async function startHarness(
  replies: ScriptedReply[],
  options: HarnessOptions = {},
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
        : await SessionManager.open(options.sessionFile, undefined, undefined, {
            initialCwd: dir,
          });
    const created = await createAgentSession({
      cwd: dir,
      agentDir: join(dir, "agent"),
      sessionManager: manager,
      authStorage,
      bindProcessState: false,
      model: modelFor(options.model ?? "base", server.url, options.contextWindow),
      getApiKey: async () => "test-key",
      customSystemPrompt: "You are a test harness.",
      skills: [],
      rules: [],
      contextFiles: [],
      noContextFiles: true,
      enableMCP: false,
      enableLsp: false,
      disableExtensionDiscovery: true,
      ...(options.preparedExtensions === undefined
        ? { additionalExtensionPaths: [OMP_EXTENSION_PATH] }
        : { preloadedPreparedExtensions: options.preparedExtensions }),
      ...(options.taskDepth === undefined ? {} : { taskDepth: options.taskDepth }),
      ...(options.parentTaskPrefix === undefined
        ? {}
        : { parentTaskPrefix: options.parentTaskPrefix }),
      ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
      ...(options.parentAgentId === undefined
        ? {}
        : { parentAgentId: options.parentAgentId }),
      ...(options.agentName === undefined ? {} : { agentName: options.agentName }),
    });
    await initializeExtensions(created.session, {
      mode: options.mode ?? "print",
      uiContext: options.ui,
      reportSendError: (action, error) => {
        console.error(`extension ${action} failed: ${error.message}`);
      },
      reportRuntimeError: (error) => {
        console.error(`extension error (${error.extensionPath}): ${error.error}`);
      },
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


function findResult(
  session: HarnessSession,
  name: string,
  predicate: (result: ToolResultMessage) => boolean = () => true,
): ToolResultMessage {
  const matches = toolResults(session).filter(
    (result) => result.toolName === name && predicate(result),
  );
  const found = matches.at(-1);
  if (found === undefined) throw new Error(`missing ${name} tool result`);
  return found;
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}


function inputItems(server: ScriptedResponsesServer, index: number): Record<string, unknown>[] {
  const input = server.bodies()[index]?.input;
  return Array.isArray(input)
    ? input.filter(
        (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
      )
    : [];
}

function itemTexts(item: Record<string, unknown>): string[] {
  const content = item.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content
    .map((block) => {
      if (typeof block !== "object" || block === null || !("text" in block)) return undefined;
      return typeof block.text === "string" ? block.text : undefined;
    })
    .filter((text): text is string => text !== undefined);
}

function assistantText(server: ScriptedResponsesServer, index: number): string {
  return inputItems(server, index)
    .filter((item) => item.role === "assistant")
    .flatMap((item) => itemTexts(item))
    .join("\n");
}

function userInput(server: ScriptedResponsesServer, index: number): string {
  return JSON.stringify(inputItems(server, index).filter((item) => item.role === "user"));
}

function stepMarkers(
  server: ScriptedResponsesServer,
  index: number,
): { id: number; position: number }[] {
  const found: { id: number; position: number }[] = [];
  inputItems(server, index).forEach((item, position) => {
    for (const text of itemTexts(item)) {
      const match = /^<step-end id="s(\d+)" \/>$/.exec(text);
      if (match !== null) found.push({ id: Number(match[1]), position });
    }
  });
  return found;
}

function markerIds(server: ScriptedResponsesServer, index: number): number[] {
  return stepMarkers(server, index).map((marker) => marker.id);
}

function strippedItems(server: ScriptedResponsesServer, index: number): string[] {
  return inputItems(server, index).map((item) =>
    JSON.stringify(item, (key, value) => (key === "prompt_cache_breakpoint" ? undefined : value)),
  );
}

function expectAppendOnly(server: ScriptedResponsesServer, earlier: number, later: number): void {
  const prefix = strippedItems(server, earlier);
  const whole = strippedItems(server, later);
  expect(whole.slice(0, prefix.length)).toEqual(prefix);
}

function functionCallArguments(item: Record<string, unknown>): Record<string, unknown> {
  if (typeof item.arguments !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(item.arguments);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function recordingUi(notices: { message: string; type?: "info" | "warning" | "error" }[]) {
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: (message: string, type?: "info" | "warning" | "error") => {
      notices.push({ message, type });
    },
    onTerminalInput: () => () => {},
    rerenderMessage: () => {},
    setWidget: () => {},
  } as unknown as ExtensionUIContext;
}

const reply = (
  text: string,
  usage?: number | { input?: number; output?: number },
): ScriptedReply => ({
  items: [{ type: "text", text }],
  ...(usage === undefined
    ? {}
    : { usage: typeof usage === "number" ? { input: usage } : usage }),
});

const calls = (
  ...invocations: { name: string; arguments?: Record<string, unknown> }[]
): ScriptedReply => ({
  items: invocations.map((invocation) => ({
    type: "toolCall" as const,
    name: invocation.name,
    arguments: invocation.arguments ?? {},
  })),
});

function systemPayload(server: ScriptedResponsesServer, index: number): string {
  const instructions = server.bodies()[index]?.instructions;
  const input = inputItems(server, index)
    .filter((item) => item.role === "developer" || item.role === "system")
    .flatMap(itemTexts);
  return [typeof instructions === "string" ? instructions : "", ...input].join("\n\n");
}

function thresholdValues(payload: string): string[] {
  const threshold = /At ([\d,]+) tokens?, the harness will remind you/.exec(payload);
  const deadline = /before context usage reaches ([\d,]+) tokens?\./.exec(payload);
  return [threshold?.[1], deadline?.[1]].filter((value): value is string => value !== undefined);
}

function reminderTexts(server: ScriptedResponsesServer, index: number): string[] {
  return inputItems(server, index)
    .filter((item) => item.role !== "developer" && item.role !== "system")
    .flatMap(itemTexts)
    .filter((text) => text.includes("<context-reminder>"));
}

function rebuiltNotices(
  server: ScriptedResponsesServer,
  index: number,
): { position: number; text: string }[] {
  const found: { position: number; text: string }[] = [];
  inputItems(server, index).forEach((item, position) => {
    if (item.role === "developer" || item.role === "system") return;
    for (const text of itemTexts(item)) {
      if (text.includes("<context-rebuilt>")) found.push({ position, text });
    }
  });
  return found;
}

function reminderEntries(
  server: ScriptedResponsesServer,
  index: number,
): { position: number; text: string }[] {
  const found: { position: number; text: string }[] = [];
  inputItems(server, index).forEach((item, position) => {
    if (item.role === "developer" || item.role === "system") return;
    for (const text of itemTexts(item)) {
      if (text.includes("<context-reminder>")) found.push({ position, text });
    }
  });
  return found;
}

function reminderTokens(text: string): number | undefined {
  const match = /Context: ([\d,]+) tokens/.exec(text);
  return match === null ? undefined : Number(match[1]!.replace(/,/g, ""));
}

function childFile(parent: Harness, name: string): string {
  const file = parent.manager.getSessionFile();
  if (file === undefined) throw new Error("parent session file missing");
  if (!file.endsWith(".jsonl")) throw new Error(`unexpected session file: ${file}`);
  const artifacts = file.slice(0, -".jsonl".length);
  mkdirSync(artifacts, { recursive: true });
  return join(artifacts, `${name}.jsonl`);
}

function childOptions(
  parent: Harness,
  name: string,
  overrides: Partial<HarnessOptions> = {},
): HarnessOptions {
  const prepared = parent.session.preparedExtensions;
  if (prepared === undefined) throw new Error("prepared extensions missing");
  return {
    dir: join(parent.dir, `child-${name}`),
    sessionFile: childFile(parent, name),
    preparedExtensions: prepared,
    taskDepth: 1,
    parentTaskPrefix: name,
    agentId: name,
    parentAgentId: "main",
    agentName: name,
    ...overrides,
  };
}

const withEnv = async <T>(
  values: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> => {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

describe("omp extension", () => {
  test(
    "appends step markers and keeps the request prefix stable",
    async () => {
      const { session, server } = await startHarness([
        reply("reply zero"),
        reply("reply one"),
        reply("reply two"),
      ]);

      await session.prompt("alpha");
      await session.prompt("bravo");
      await session.prompt("charlie");

      expect(server.requestCount).toBe(3);
      expect(markerIds(server, 0)).toEqual([]);
      expect(markerIds(server, 1)).toEqual([0]);
      expect(markerIds(server, 2)).toEqual([0, 1]);
      expect(rebuiltNotices(server, 0)).toEqual([]);

      const guidance = systemPayload(server, 0);
      expect(thresholdValues(guidance)).toEqual(["128,000", "192,000"]);
      expect(guidance).not.toContain("75%");

      expectAppendOnly(server, 0, 1);
      expectAppendOnly(server, 1, 2);

      const users = JSON.stringify(
        inputItems(server, 2).filter((item) => item.role === "user"),
      );
      expect(users).toContain("alpha");
      expect(users).toContain("bravo");
      expect(users).toContain("charlie");
      expect(users.indexOf("alpha")).toBeLessThan(users.indexOf("bravo"));
      expect(users.indexOf("bravo")).toBeLessThan(users.indexOf("charlie"));

      const serialized = serializedBody(server, 2);
      expect(serialized).not.toMatch(/\[E\d/);
      expect(serialized).not.toContain("Summarized");
      expect(serialized).toContain("reply zero");
      expect(serialized).toContain("reply one");
    },
    30_000,
  );

  test(
    "renders the effective rebuild threshold as the cap, ratio and model window change",
    async () => {
      await withEnv(
        {
          OMP_CONTEXT_THRESHOLD_TOKENS: "10000",
          OMP_CONTEXT_THRESHOLD_RATIO: undefined,
        },
        async () => {
          const { session, server } = await startHarness(
            [reply("reply zero"), reply("reply one"), reply("reply two")],
            { contextWindow: 200_000 },
          );

          await session.prompt("alpha");
          const capped = systemPayload(server, 0);
          expect(thresholdValues(capped)).toEqual(["10,000", "179,943"]);
          expect(capped).not.toContain("128,000");
          expect(capped).not.toContain("75%");

          process.env.OMP_CONTEXT_THRESHOLD_TOKENS = "1000000";
          process.env.OMP_CONTEXT_THRESHOLD_RATIO = "0.12345";
          await session.prompt("bravo");
          const ratio = systemPayload(server, 1);
          expect(thresholdValues(ratio)).toEqual(["24,683", "179,943"]);
          expect(ratio).not.toContain("10,000");
          expect(ratio).not.toContain("75%");

          await session.setModel({
            ...scriptedVariantModel(server.url),
            contextWindow: 300_000,
          });
          await session.prompt("charlie");
          const switched = systemPayload(server, 2);
          expect(thresholdValues(switched)).toEqual(["37,028", "192,000"]);
          expect(switched).not.toContain("24,683");
          expect(switched).not.toContain("75%");
        },
      );
    },
    30_000,
  );

  test(
    "drives ctx_note, merge, ctx_revise, ctx_zoom, ctx_search and ctx_status",
    async () => {
      const { session, server } = await startHarness([
        calls({ name: "ctx_status" }),
        reply("alpha done"),
        calls({ name: "ctx_zoom", arguments: { target: "g0" } }),
        reply("bravo done"),
        calls(
          { name: "ctx_note", arguments: { source: "s0-1", summary: "leaf zero" } },
          { name: "ctx_note", arguments: { source: "s2-3", summary: "leaf one" } },
        ),
        calls({
          name: "ctx_note",
          arguments: { source: ["n0", "n1"], summary: "merged zero-one" },
        }),
        calls({
          name: "ctx_revise",
          arguments: { target: "n0", summary: "leaf zero revised" },
        }),
        calls(
          { name: "ctx_status" },
          { name: "ctx_zoom", arguments: { target: "n0-1" } },
          { name: "ctx_search", arguments: { keyword: "boundary" } },
        ),
        reply("done"),
      ]);

      await session.prompt("alpha");
      await session.prompt("boundary bravo");
      await session.prompt("charlie");

      expect(server.requestCount).toBe(9);

      expect(markerIds(server, 4)).toEqual([0, 1, 2, 3]);
      expect(markerIds(server, 6)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(markerIds(server, 8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

      const replayedCalls = inputItems(server, 6).filter(
        (item) => item.type === "function_call" && item.name === "ctx_note",
      );
      expect(replayedCalls).toHaveLength(3);
      expect(replayedCalls.map((item) => functionCallArguments(item))).toEqual([
        { source: "s0-1", summary: "leaf zero" },
        { source: "s2-3", summary: "leaf one" },
        { source: ["n0", "n1"], summary: "merged zero-one" },
      ]);
      expect(JSON.stringify(replayedCalls)).not.toContain("<step-end");
      const replayedOutputs = inputItems(server, 6).filter(
        (item) => item.type === "function_call_output",
      );
      expect(replayedOutputs.length).toBeGreaterThan(0);
      expect(JSON.stringify(replayedOutputs)).not.toContain("<step-end");

      const tokenizer = new Tokenizer(scriptedModel(server.url));
      // Short summaries often cost fewer model tokens than their UTF-8 bytes.
      expect(tokenizer.countTokens("leaf zero", "strict")).not.toBe(
        Buffer.byteLength("leaf zero"),
      );

      const [firstLeaf, secondLeaf] = toolResults(session).filter(
        (result) => result.toolName === "ctx_note" && details(result).node !== "n0-1",
      );
      if (firstLeaf === undefined || secondLeaf === undefined) {
        throw new Error("leaf ctx_note results missing");
      }
      expect(firstLeaf.isError).not.toBe(true);
      expect(details(firstLeaf).node).toBe("n0");
      expect(messageText(firstLeaf)).toBe(
        prompts.success("n0", tokenizer.countTokens("leaf zero", "strict"), true),
      );
      expect(messageText(firstLeaf)).not.toContain(prompts.pendingLabel);
      expect(secondLeaf.isError).not.toBe(true);
      expect(details(secondLeaf).node).toBe("n1");
      expect(messageText(secondLeaf)).toBe(
        `${prompts.success("n1", tokenizer.countTokens("leaf one", "strict"), true)}\n\n` +
          `${prompts.pendingLabel}\n${prompts.merge("n0", "n1")}`,
      );
      expect(messageText(secondLeaf)).not.toContain("n0-1");

      const merge = findResult(session, "ctx_note", (result) => details(result).node === "n0-1");
      expect(merge.isError).not.toBe(true);
      expect(messageText(merge)).toBe(
        prompts.success("n0-1", tokenizer.countTokens("merged zero-one", "strict"), true),
      );
      expect(messageText(merge)).not.toContain(prompts.pendingLabel);
      expect(details(merge).node).toBe("n0-1");

      const revision = findResult(session, "ctx_revise");
      expect(revision.isError).not.toBe(true);
      expect(messageText(revision)).toBe(
        `${prompts.revised("n0", tokenizer.countTokens("leaf zero revised", "strict"), true)}\n\n` +
          `${prompts.ancestorsLabel}\n${prompts.ancestor("n0-1", "merged zero-one")}`,
      );

      const expanded = findResult(
        session,
        "ctx_zoom",
        (result) => messageText(result).includes("leaf zero revised"),
      );
      const expandedText = messageText(expanded);
      const revisedAt = expandedText.indexOf("leaf zero revised");
      const boundaryAt = expandedText.indexOf("boundary bravo");
      const secondAt = expandedText.indexOf("leaf one");
      expect(expandedText).toContain("[n0 | s0-1]");
      expect(expandedText).toContain("[n1 | s2-3]");
      expect(revisedAt).toBeGreaterThanOrEqual(0);
      expect(boundaryAt).toBeGreaterThan(revisedAt);
      expect(secondAt).toBeGreaterThan(boundaryAt);
      expect(count(expandedText, "boundary bravo")).toBe(1);

      const originalGap = findResult(
        session,
        "ctx_zoom",
        (result) => messageText(result).includes("alpha"),
      );
      expect(messageText(originalGap)).not.toContain("boundary bravo");

      const searched = findResult(session, "ctx_search");
      expect(searched.isError).not.toBe(true);
      expect(messageText(searched)).toBe(prompts.noResults);

      const status = findResult(session, "ctx_status");
      const statusText = messageText(status);
      expect(statusText).toContain(prompts.nextLeafLabel);
      expect(statusText).toContain("n2");
      expect(statusText).not.toContain("<context-reminder>");
      expect(statusText).not.toContain(prompts.hint);
      expect(statusText).not.toContain(prompts.rebuildHint(1, 192_000));

      const final = serializedBody(server, 8);
      expect(final).toContain("alpha done");
      expect(final).toContain("bravo done");
      expect(final).toContain("boundary bravo");
      expect(final).not.toContain("[n0-1 | s0-3]");
    },
    30_000,
  );

  test(
    "searches only hidden history across a rebuild and a frozen revision",
    async () => {
      await withEnv(
        {
          OMP_CONTEXT_VISIBLE_SUMMARIES: "1",
          OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0",
        },
        async () => {
          const { session, server } = await startHarness(
            [
              reply("RAW_ZERO_MARK alpha"),
              reply("RAW_ONE_MARK shared_mark"),
              calls(
                { name: "ctx_note", arguments: { source: "s0", summary: "leaf zero mark" } },
                { name: "ctx_note", arguments: { source: "s1", summary: "leaf one mark" } },
              ),
              calls({
                name: "ctx_note",
                arguments: {
                  source: ["n0", "n1"],
                  summary: "ROOT_SUMMARY_MARK shared_mark root summary",
                },
              }),
              reply("notes complete"),
              reply("leaves shown"),
              calls(
                { name: "ctx_search", arguments: { keyword: "shared_mark" } },
                { name: "ctx_search", arguments: { keyword: "boundary_mark" } },
                { name: "ctx_search", arguments: { keyword: "leaf one mark" } },
                { name: "ctx_zoom", arguments: { target: "s1" } },
              ),
              calls({
                name: "ctx_revise",
                arguments: { target: "n0-1", summary: "REVISED_ROOT_MARK" },
              }),
              calls(
                { name: "ctx_search", arguments: { keyword: "REVISED_ROOT_MARK" } },
                { name: "ctx_search", arguments: { keyword: "ROOT_SUMMARY_MARK" } },
              ),
              reply("inspected"),
              calls({ name: "ctx_search", arguments: { keyword: "REVISED_ROOT_MARK" } }),
              reply("after complete"),
              calls(
                { name: "ctx_search", arguments: { keyword: "REVISED_ROOT_MARK" } },
                { name: "ctx_search", arguments: { keyword: "shared_mark" } },
                { name: "ctx_search", arguments: { keyword: "leaf one mark" } },
              ),
              reply("post complete"),
            ],
            { mode: "tui", ui: recordingUi([]) },
          );

          await session.prompt("alpha visible_boundary_mark");
          await session.prompt("bravo");
          await session.prompt("note leaves");
          expect(server.requestCount).toBe(5);
          const notes = toolResults(session).filter((result) => result.toolName === "ctx_note");
          expect(notes.every((result) => result.isError !== true)).toBe(true);
          expect(notes.map((result) => details(result).node)).toEqual(["n0", "n1", "n0-1"]);

          const runner = session.extensionRunner;
          if (runner === undefined) throw new Error("extension runner missing");
          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          expect(server.requestCount).toBe(5);

          await session.prompt("show leaves");
          expect(server.requestCount).toBe(6);
          const firstDisplay = serializedBody(server, 5);
          expect(firstDisplay).toContain("[n0 | s0]\\n\\nleaf zero mark");
          expect(firstDisplay).toContain("[n1 | s1]\\n\\nleaf one mark");
          expect(firstDisplay).not.toContain("[n0-1 | s0-1]");
          expect(firstDisplay).not.toContain("RAW_ZERO_MARK");
          expect(firstDisplay).not.toContain("RAW_ONE_MARK");
          expect(firstDisplay).toContain("alpha visible_boundary_mark");
          expect(firstDisplay).toContain("bravo");

          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          expect(server.requestCount).toBe(6);

          await session.prompt("inspect");
          expect(server.requestCount).toBe(10);
          const rebuilt = serializedBody(server, 6);
          expect(rebuilt).toContain(
            "[n0-1 | s0-1]\\n\\nROOT_SUMMARY_MARK shared_mark root summary",
          );
          expect(count(rebuilt, "[n0-1 | s0-1]")).toBe(1);
          expect(rebuilt).not.toContain("RAW_ZERO_MARK");
          expect(rebuilt).not.toContain("RAW_ONE_MARK");
          expect(rebuilt).toContain("alpha visible_boundary_mark");
          expect(rebuilt).toContain("bravo");
          expect(rebuilt).toContain("note leaves");

          await session.prompt("after");
          expect(server.requestCount).toBe(12);
          const beforeRebuild = serializedBody(server, 10);
          expect(beforeRebuild).toContain(
            "[n0-1 | s0-1]\\n\\nROOT_SUMMARY_MARK shared_mark root summary",
          );
          expect(beforeRebuild).not.toContain("[n0-1 | s0-1]\\n\\nREVISED_ROOT_MARK");

          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          expect(server.requestCount).toBe(12);
          await session.prompt("post");
          expect(server.requestCount).toBe(14);
          const afterRebuild = serializedBody(server, 12);
          expect(afterRebuild).toContain("[n0-1 | s0-1]\\n\\nREVISED_ROOT_MARK");
          expect(afterRebuild).not.toContain(
            "[n0-1 | s0-1]\\n\\nROOT_SUMMARY_MARK shared_mark root summary",
          );
          expect(count(afterRebuild, "[n0-1 | s0-1]")).toBe(1);

          const searches = toolResults(session).filter(
            (result) => result.toolName === "ctx_search",
          );
          expect(searches.map((result) => messageText(result))).toEqual([
            "s1 [assistant]: RAW_ONE_MARK shared_mark",
            prompts.noResults,
            "n1 [summary]: leaf one mark",
            prompts.noResults,
            prompts.noResults,
            prompts.noResults,
            prompts.noResults,
            "s1 [assistant]: RAW_ONE_MARK shared_mark",
            "n1 [summary]: leaf one mark",
          ]);
          const shared = messageText(searches[0]!);
          expect(count(shared, "shared_mark")).toBe(1);
          expect(shared).not.toContain("ROOT_SUMMARY_MARK");
          expect(shared).not.toContain("RAW_ZERO_MARK");
          expect(messageText(findResult(session, "ctx_zoom"))).toContain(
            "RAW_ONE_MARK shared_mark",
          );
        },
      );
    },
    30_000,
  );

  test(
    "searches below displayed leaves but not hidden ancestors for summaries or raw originals",
    async () => {
      const leavesShown = {
        env: {
          OMP_CONTEXT_VISIBLE_SUMMARIES: "2",
          OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0",
        },
        body: ["[n0 | s0]\\n\\nleaf zero mark", "[n1 | s1]\\n\\nleaf one mark"],
        hidden: ["[n0-1", "RAW_ZERO_MARK", "RAW_ONE_MARK"],
        searches: [
          prompts.noResults,
          prompts.noResults,
          "s1 [assistant]: RAW_ONE_MARK shared_mark",
          prompts.noResults,
          prompts.noResults,
          "s1 [assistant]: RAW_ONE_MARK shared_mark",
        ],
      };
      const rawShown = {
        env: {
          OMP_CONTEXT_VISIBLE_SUMMARIES: "2",
          OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "8000",
        },
        body: ["RAW_ZERO_MARK", "RAW_ONE_MARK"],
        hidden: ["[n0 | s0]", "[n1 | s1]", "[n0-1"],
        searches: [
          prompts.noResults,
          prompts.noResults,
          prompts.noResults,
          prompts.noResults,
          prompts.noResults,
          prompts.noResults,
        ],
      };
      for (const scenario of [leavesShown, rawShown]) {
        await withEnv(scenario.env, async () => {
          const { session, server } = await startHarness(
            [
              reply("RAW_ZERO_MARK alpha", { input: 100, output: 500 }),
              reply("RAW_ONE_MARK shared_mark", { input: 100, output: 500 }),
              calls(
                { name: "ctx_note", arguments: { source: "s0", summary: "leaf zero mark" } },
                { name: "ctx_note", arguments: { source: "s1", summary: "leaf one mark" } },
              ),
              calls({
                name: "ctx_note",
                arguments: {
                  source: ["n0", "n1"],
                  summary: "ROOT_SUMMARY_MARK shared_mark root summary",
                },
              }),
              reply("notes complete"),
              calls(
                { name: "ctx_search", arguments: { keyword: "ROOT_SUMMARY_MARK" } },
                { name: "ctx_search", arguments: { keyword: "leaf zero mark" } },
                { name: "ctx_search", arguments: { keyword: "RAW_ONE_MARK" } },
                { name: "ctx_zoom", arguments: { target: "n0-1" } },
              ),
              reply("inspected"),
              calls(
                { name: "ctx_search", arguments: { keyword: "ROOT_SUMMARY_MARK" } },
                { name: "ctx_search", arguments: { keyword: "leaf one mark" } },
                { name: "ctx_search", arguments: { keyword: "shared_mark" } },
              ),
              reply("done"),
            ],
            { mode: "tui", ui: recordingUi([]) },
          );

          await session.prompt("alpha");
          await session.prompt("bravo");
          await session.prompt("note leaves");
          expect(server.requestCount).toBe(5);
          const notes = toolResults(session).filter((result) => result.toolName === "ctx_note");
          expect(notes.map((result) => details(result).node)).toEqual(["n0", "n1", "n0-1"]);

          const runner = session.extensionRunner;
          if (runner === undefined) throw new Error("extension runner missing");
          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          expect(server.requestCount).toBe(5);

          await session.prompt("inspect");
          expect(server.requestCount).toBe(7);
          const body = serializedBody(server, 5);
          for (const text of scenario.body) expect(body).toContain(text);
          for (const text of scenario.hidden) expect(body).not.toContain(text);

          await session.prompt("after");
          expect(server.requestCount).toBe(9);
          const searches = toolResults(session).filter(
            (result) => result.toolName === "ctx_search",
          );
          expect(searches.map((result) => messageText(result))).toEqual(scenario.searches);
          const zoom = findResult(session, "ctx_zoom");
          expect(messageText(zoom)).toContain("[n0 | s0]");
          expect(messageText(zoom)).toContain("leaf zero mark");
          expect(messageText(zoom)).toContain("[n1 | s1]");
          expect(messageText(zoom)).toContain("leaf one mark");
        });
      }
    },
    30_000,
  );

  test(
    "folds context tool traffic out of rebuilt searches but keeps zoom readback",
    async () => {
      await withEnv(
        {
          OMP_CONTEXT_VISIBLE_SUMMARIES: "1",
          OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0",
        },
        async () => {
          const { session, server } = await startHarness(
            [
              reply("RAW_EVIDENCE_MARK alpha"),
              calls(
                { name: "ctx_search", arguments: { keyword: "FOLDED_QUERY_MARK" } },
                { name: "ctx_zoom", arguments: { target: "s0" } },
              ),
              calls(
                { name: "ctx_note", arguments: { source: "s0", summary: "LEAF_ZERO_MARK" } },
                { name: "ctx_note", arguments: { source: "s1", summary: "LEAF_ONE_MARK" } },
              ),
              calls({
                name: "ctx_note",
                arguments: { source: ["n0", "n1"], summary: "ROOT_SUMMARY_MARK" },
              }),
              reply("noted"),
              reply("leaves shown"),
              calls(
                { name: "ctx_search", arguments: { keyword: "FOLDED_QUERY_MARK" } },
                { name: "ctx_search", arguments: { keyword: "RAW_EVIDENCE_MARK" } },
                { name: "ctx_search", arguments: { keyword: "LEAF_ZERO_MARK" } },
                { name: "ctx_search", arguments: { keyword: "ROOT_SUMMARY_MARK" } },
                { name: "ctx_search", arguments: { keyword: "[n0-1 | s0-1]" } },
                { name: "ctx_zoom", arguments: { target: "s1" } },
              ),
              reply("inspected"),
            ],
            { mode: "tui", ui: recordingUi([]) },
          );

          await session.prompt("alpha");
          await session.prompt("note it");
          expect(server.requestCount).toBe(5);
          const notes = toolResults(session).filter(
            (result) => result.toolName === "ctx_note",
          );
          expect(notes.every((result) => result.isError !== true)).toBe(true);
          expect(notes.map((result) => details(result).node)).toEqual(["n0", "n1", "n0-1"]);

          const runner = session.extensionRunner;
          if (runner === undefined) throw new Error("extension runner missing");
          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          expect(server.requestCount).toBe(5);

          await session.prompt("show leaves");
          expect(server.requestCount).toBe(6);
          const firstDisplay = serializedBody(server, 5);
          expect(firstDisplay).toContain("[n0 | s0]\\n\\nLEAF_ZERO_MARK");
          expect(firstDisplay).toContain("[n1 | s1]\\n\\nLEAF_ONE_MARK");
          expect(firstDisplay).not.toContain("[n0-1 | s0-1]");
          expect(firstDisplay).not.toContain("RAW_EVIDENCE_MARK");
          expect(firstDisplay).toContain("alpha");

          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          expect(server.requestCount).toBe(6);

          await session.prompt("inspect");
          expect(server.requestCount).toBe(8);
          const rebuilt = serializedBody(server, 6);
          expect(rebuilt).toContain("[n0-1 | s0-1]\\n\\nROOT_SUMMARY_MARK");
          expect(count(rebuilt, "[n0-1 | s0-1]")).toBe(1);
          expect(rebuilt).not.toContain("RAW_EVIDENCE_MARK");
          expect(rebuilt).not.toContain("FOLDED_QUERY_MARK");

          const searches = toolResults(session).filter(
            (result) => result.toolName === "ctx_search",
          );
          expect(searches.map((result) => messageText(result))).toEqual([
            prompts.noResults,
            prompts.noResults,
            "s0 [assistant]: RAW_EVIDENCE_MARK alpha",
            "n0 [summary]: LEAF_ZERO_MARK",
            prompts.noResults,
            prompts.noResults,
          ]);

          const expanded = findResult(
            session,
            "ctx_zoom",
            (result) => messageText(result).includes("[toolCall ctx_search"),
          );
          expect(expanded.isError).not.toBe(true);
          const expandedText = messageText(expanded);
          expect(expandedText).toContain("[toolCall ctx_search ");
          expect(expandedText).toContain("FOLDED_QUERY_MARK");
          expect(expandedText).toContain("[toolResult ctx_search ");
          expect(expandedText).toContain(prompts.noResults);
          expect(expandedText).toContain("[toolCall ctx_zoom ");
          expect(expandedText).toContain("RAW_EVIDENCE_MARK");
        },
      );
    },
    30_000,
  );

  test(
    "reports actual sources for search hits in hidden steps and summaries",
    async () => {
      await withEnv(
        {
          OMP_CONTEXT_VISIBLE_SUMMARIES: "1",
          OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0",
        },
        async () => {
          const { session, server, dir } = await startHarness(
            [
              {
                items: [
                  {
                    type: "toolCall",
                    name: "read",
                    arguments: { path: "src/a.ts", i: "read the source file" },
                  },
                  {
                    type: "toolCall",
                    name: "read",
                    arguments: { path: "src/b.ts:2-3", i: "read a source range" },
                  },
                ],
              },
              reply("ASSISTANT_SOURCE_MARK alpha"),
              calls({
                name: "bash",
                arguments: { command: "cat src/out.txt", i: "print a marker" },
              }),
              reply("second command done"),
              calls(
                {
                  name: "ctx_note",
                  arguments: { source: "s0-1", summary: "LEAF_ZERO_SOURCE_MARK" },
                },
                { name: "ctx_note", arguments: { source: "s2-3", summary: "leaf one source" } },
                {
                  name: "ctx_note",
                  arguments: { source: ["n0", "n1"], summary: "ROOT_SOURCE_MARK" },
                },
              ),
              reply("notes complete"),
              reply("leaves shown"),
              calls(
                { name: "ctx_search", arguments: { keyword: "READ_SOURCE_MARK" } },
                { name: "ctx_search", arguments: { keyword: "ASSISTANT_SOURCE_MARK" } },
                { name: "ctx_search", arguments: { keyword: "BASH_SOURCE_MARK" } },
                { name: "ctx_search", arguments: { keyword: "RANGE_SOURCE_MARK" } },
                { name: "ctx_search", arguments: { keyword: "LEAF_ZERO_SOURCE_MARK" } },
              ),
              reply("inspected"),
            ],
            { mode: "tui", ui: recordingUi([]) },
          );
          mkdirSync(join(dir, "src"), { recursive: true });
          writeFileSync(join(dir, "src/a.ts"), "READ_SOURCE_MARK\nsecond line\n");
          writeFileSync(join(dir, "src/b.ts"), "header\nRANGE_SOURCE_MARK here\nfooter\n");
          writeFileSync(join(dir, "src/out.txt"), "BASH_SOURCE_MARK\n");

          await session.prompt("USER_ONE_MARK first turn");
          await session.prompt("USER_TWO_MARK second turn");
          await session.prompt("save sources");
          expect(server.requestCount).toBe(6);
          const notes = toolResults(session).filter((result) => result.toolName === "ctx_note");
          expect(notes.every((result) => result.isError !== true)).toBe(true);
          expect(notes.map((result) => details(result).node)).toEqual(["n0", "n1", "n0-1"]);

          const runner = session.extensionRunner;
          if (runner === undefined) throw new Error("extension runner missing");
          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);

          const leavesAt = server.requestCount;
          await session.prompt("show leaves");
          expect(server.requestCount).toBe(leavesAt + 1);
          const leaves = serializedBody(server, leavesAt);
          expect(leaves).toContain("[n0 | s0-1]");
          expect(leaves).toContain("[n1 | s2-3]");
          expect(leaves).not.toContain("[n0-1 | s0-3]");

          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          const rootAt = server.requestCount;
          await session.prompt("inspect sources");
          expect(server.requestCount).toBe(rootAt + 2);
          const root = serializedBody(server, rootAt);
          expect(root).toContain("[n0-1 | s0-3]\\n\\nROOT_SOURCE_MARK");
          expect(root).not.toContain("[n0 | s0-1]");
          expect(root).not.toContain("READ_SOURCE_MARK");
          expect(root).toContain("USER_ONE_MARK first turn");
          expect(root).toContain("USER_TWO_MARK second turn");

          const searches = toolResults(session).filter(
            (result) => result.toolName === "ctx_search",
          );
          expect(searches).toHaveLength(5);
          const resultFor = (marker: string): string => {
            const found = searches.find((result) => messageText(result).includes(marker));
            if (found === undefined) throw new Error(`missing search result for ${marker}`);
            return messageText(found);
          };
          const read = resultFor("READ_SOURCE_MARK");
          expect(read.startsWith("s0 [read src/a.ts]: ")).toBe(true);
          expect(read).toContain("READ_SOURCE_MARK");
          const assistant = resultFor("ASSISTANT_SOURCE_MARK");
          expect(assistant.startsWith("s1 [assistant]: ")).toBe(true);
          const bash = resultFor("BASH_SOURCE_MARK");
          expect(bash.startsWith("s2 [bash]: ")).toBe(true);
          const range = resultFor("RANGE_SOURCE_MARK");
          expect(range.startsWith("s0 [read src/b.ts:2-3]: ")).toBe(true);
          expect(range).toContain("RANGE_SOURCE_MARK");
          const summary = resultFor("LEAF_ZERO_SOURCE_MARK");
          expect(summary.startsWith("n0 [summary]: ")).toBe(true);
        },
      );
    },
    30_000,
  );

  test(
    "reports invalid ranges, duplicates and pending summaries, and still applies valid calls",
    async () => {
      const { session, server } = await startHarness([
        reply("alpha reply"),
        reply("bravo reply"),
        calls(
          { name: "ctx_note", arguments: { source: "s0-1", summary: "crosses user" } },
          { name: "ctx_note", arguments: { source: ["n6", "n7"], summary: "orphan merge" } },
        ),
        calls(
          { name: "ctx_note", arguments: { source: "s0", summary: "first leaf" } },
          { name: "ctx_note", arguments: { source: "s0", summary: "first leaf again" } },
        ),
        calls({ name: "ctx_note", arguments: { source: "s2", summary: "out of order" } }),
        calls({ name: "ctx_note", arguments: { source: "s1", summary: "second leaf" } }),
        reply("done"),
      ]);

      await session.prompt("alpha");
      await session.prompt("bravo");
      await session.prompt("charlie");

      expect(server.requestCount).toBe(7);
      expect(markerIds(server, 2)).toEqual([0, 1]);
      expect(markerIds(server, 6)).toEqual([0, 1, 2, 3, 4, 5]);

      const tokenizer = new Tokenizer(scriptedModel(server.url));
      const crossing = findResult(
        session,
        "ctx_note",
        (result) =>
          messageText(result).includes(
            prompts.errors.userBoundary([1], "s0-1", ["s0", "s1"]),
          ),
      );
      expect(crossing.isError).toBe(true);
      expect(messageText(crossing)).not.toContain("Context error:");
      const orphan = findResult(
        session,
        "ctx_note",
        (result) => messageText(result).includes(prompts.errors.missingChildren(["n6", "n7"])),
      );
      expect(orphan.isError).toBe(true);
      expect(messageText(orphan)).not.toContain("Context error:");

      const duplicate = findResult(
        session,
        "ctx_note",
        (result) => messageText(result).includes(prompts.errors.overlap(1)),
      );
      expect(duplicate.isError).toBe(true);
      expect(messageText(duplicate)).not.toContain("Context error:");

      const first = findResult(session, "ctx_note", (result) => details(result).node === "n0");
      expect(first.isError).not.toBe(true);
      expect(messageText(first)).toBe(
        prompts.success("n0", tokenizer.countTokens("first leaf", "strict"), true),
      );

      const pending = findResult(
        session,
        "ctx_note",
        (result) => details(result).pending === "s2",
      );
      expect(pending.isError).not.toBe(true);
      expect(
        messageText(pending).startsWith(
          prompts.pending("s2", tokenizer.countTokens("out of order", "strict"), true),
        ),
      ).toBe(true);
      expect(messageText(pending)).toContain(prompts.fillGap("s1"));

      const second = findResult(session, "ctx_note", (result) => details(result).node === "n1");
      expect(second.isError).not.toBe(true);
      expect(
        messageText(second).startsWith(
          prompts.success("n1", tokenizer.countTokens("second leaf", "strict"), true),
        ),
      ).toBe(true);
      expect(messageText(second)).toContain(prompts.automatic("n2", "s2"));
      expect(messageText(second)).toContain(
        `${prompts.pendingLabel}\n${prompts.merge("n0", "n1")}`,
      );
      expect(count(messageText(second), prompts.automaticLabel)).toBe(1);
      expect(messageText(second)).not.toContain("n0-1");

      const final = serializedBody(server, 6);
      expect(final).toContain("alpha reply");
      expect(final).toContain("bravo reply");
      expect(final).toContain("charlie");
      expect(count(final, "crosses user")).toBe(1);
      expect(final).not.toContain("[n2 | s2]");
    },
    30_000,
  );

  test(
    "snapshots reads before same-response writes",
    async () => {
      const { session, server } = await startHarness([
        reply("reply zero"),
        reply("reply one"),
        reply("reply two"),
        reply("reply three"),
        calls(
          { name: "ctx_note", arguments: { source: "s0", summary: "left leaf" } },
          { name: "ctx_note", arguments: { source: "s1", summary: "right leaf" } },
          { name: "ctx_zoom", arguments: { target: "n0" } },
        ),
        calls(
          { name: "ctx_zoom", arguments: { target: "n0" } },
          { name: "ctx_zoom", arguments: { target: "n1" } },
        ),
        reply("done"),
      ]);

      await session.prompt("alpha");
      await session.prompt("bravo");
      await session.prompt("charlie");
      await session.prompt("delta");
      await session.prompt("echo");

      expect(server.requestCount).toBe(7);
      expect(markerIds(server, 5)).toEqual([0, 1, 2, 3, 4]);

      const writes = toolResults(session).filter(
        (result) => result.toolName === "ctx_note" && result.isError !== true,
      );
      expect(writes.map((result) => details(result).node)).toEqual(["n0", "n1"]);

      const earlyRead = findResult(session, "ctx_zoom", (result) => result.isError === true);
      expect(messageText(earlyRead)).toContain(prompts.errors.unknownNode);

      const lateReads = toolResults(session)
        .filter((result) => result.toolName === "ctx_zoom" && result.isError !== true)
        .map((result) => messageText(result))
        .join("\n");
      expect(lateReads).toContain("reply zero");
      expect(lateReads).toContain("reply one");
    },
    30_000,
  );

  test(
    "fails rebuild in a mixed response with a failed note and rebuilds on retry",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const scratch = join(homedir(), "tmp", "memory");
        mkdirSync(scratch, { recursive: true });
        const dir = mkdtempSync(join(scratch, "omp-agent-"));
        const { session, server } = await startHarness(
          [
            reply("reply zero"),
            {
              items: [
                { type: "text", text: "reply one" },
                {
                  type: "toolCall",
                  name: "read",
                  arguments: { path: "mixed.txt", i: "read the mixed marker" },
                },
                {
                  type: "toolCall",
                  name: "ctx_note",
                  arguments: { source: "s0", summary: "leaf zero" },
                },
                {
                  type: "toolCall",
                  name: "ctx_note",
                  arguments: { source: "s0-1", summary: "bad leaf" },
                },
                { type: "toolCall", name: "ctx_rebuild", arguments: {} },
              ],
            },
            reply("gamma done"),
            calls({ name: "ctx_rebuild", arguments: {} }),
            reply("delta done"),
            reply("epsilon done"),
          ],
          { dir },
        );
        writeFileSync(join(dir, "mixed.txt"), "MIXED_READ_MARK\n");

        await session.prompt("alpha");
        await session.prompt("beta");
        expect(server.requestCount).toBe(3);
        expect(rebuiltNotices(server, 1)).toEqual([]);
        expect(reminderTexts(server, 1)).toEqual([]);

        const invalid = findResult(session, "ctx_note", (result) => result.isError === true);
        expect(messageText(invalid)).toBe(prompts.errors.notBeforeAnchor(1));
        expect(messageText(invalid)).not.toContain("Context error:");
        const note = findResult(session, "ctx_note", (result) => result.isError !== true);
        expect(details(note).node).toBe("n0");
        const failed = findResult(session, "ctx_rebuild");
        expect(failed.isError).toBe(true);
        expect(messageText(failed)).toBe(prompts.errors.otherToolFailures(["ctx_note"]));
        expect(details(failed).error).toBe(prompts.errors.otherToolFailures(["ctx_note"]));
        expect(rebuiltNotices(server, 2)).toEqual([]);
        expect(serializedBody(server, 2)).toContain("reply zero");
        expect(serializedBody(server, 2)).toContain("MIXED_READ_MARK");

        await session.prompt("gamma");
        expect(server.requestCount).toBe(5);
        const queued = findResult(session, "ctx_rebuild", (result) => result.isError !== true);
        expect(messageText(queued)).toBe(prompts.rebuildRequested);
        expect(details(queued).rebuild).toBe("queued");

        const rebuilt = serializedBody(server, 4);
        expect(rebuilt).not.toContain("reply zero");
        expect(rebuilt).toContain("reply one");
        expect(rebuilt).toContain("MIXED_READ_MARK");
        expect(rebuilt).toContain("[n0 | s0]\\n\\nleaf zero");
        expect(count(rebuilt, "[n0 | s0]")).toBe(1);
        expect(markerIds(server, 4)).toContain(1);
        expect(markerIds(server, 4)).not.toContain(0);
        const notice = rebuiltNotices(server, 4);
        expect(notice).toHaveLength(1);
        const rebuiltNotice = prompts.rebuildNotice(
          prompts.fileOperation(1, "read", "read the mixed marker", ["mixed.txt"]),
        );
        expect(notice[0]!.text).toBe(rebuiltNotice);
        const lastMarker = stepMarkers(server, 4).at(-1);
        expect(lastMarker).toBeDefined();
        expect(notice[0]!.position).toBe(lastMarker!.position + 1);
        expect(reminderTexts(server, 4)).toEqual([]);

        await session.prompt("delta");
        expect(server.requestCount).toBe(6);
        const reused = rebuiltNotices(server, 5);
        expect(reused).toHaveLength(1);
        expect(reused[0]!.text).toBe(rebuiltNotice);
        expect(reused[0]!.position).toBe(notice[0]!.position);
        expectAppendOnly(server, 4, 5);
      });
    },
    30_000,
  );

  test(
    "rebuilds on a model switch but not on a same-model resume",
    async () => {
      const previousOriginals = process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS;
      process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = "0";
      try {
        const alpha = `alpha reply ${Array.from({ length: 300 }, (_, index) => `alpha${index}`).join(" ")}`;
        const first = await startHarness([
          {
            items: [
              { type: "reasoning", encrypted: "enc-switch" },
              { type: "text", text: alpha },
            ],
            usage: { output: 5_000 },
          },
          calls({ name: "ctx_note", arguments: { source: "s0", summary: "switch summary" } }),
          reply("bravo reply"),
        ]);

        await first.session.prompt("alpha");
        await first.session.prompt("bravo");
        expect(first.server.requestCount).toBe(3);
        expect(markerIds(first.server, 2)).toEqual([0, 1]);

        const sessionFile = first.manager.getSessionFile();
        if (sessionFile === undefined) throw new Error("session file missing");
        await first.dispose();

        const sameModel = await startHarness(
          [
            calls({
              name: "ctx_revise",
              arguments: { target: "n0", summary: "switch summary revised" },
            }),
            reply("charlie reply"),
          ],
          { dir: first.dir, sessionFile },
        );
        await sameModel.session.prompt("charlie");
        expect(sameModel.server.requestCount).toBe(2);

        const sameFirst = serializedBody(sameModel.server, 0);
        expect(sameFirst).toContain("alpha reply");
        expect(sameFirst).toContain("enc-switch");
        expect(markerIds(sameModel.server, 0)).toEqual([0, 1, 2]);
        expect(sameFirst).not.toContain("[n0 | s0]");
        const tokenizer = new Tokenizer(scriptedModel(sameModel.server.url));
        const revised = findResult(sameModel.session, "ctx_revise");
        expect(revised.isError).not.toBe(true);
        expect(messageText(revised)).toBe(
          prompts.revised(
            "n0",
            tokenizer.countTokens("switch summary revised", "strict"),
            true,
          ),
        );
        await sameModel.dispose();

        const switched = await startHarness([reply("delta reply")], {
          dir: first.dir,
          sessionFile,
        });
        await switched.session.setModel(scriptedVariantModel(switched.server.url));
        await switched.session.prompt("delta");
        expect(switched.server.requestCount).toBe(1);

        const switchedFirst = serializedBody(switched.server, 0);
        expect(switchedFirst).not.toContain("alpha reply");
        expect(switchedFirst).not.toContain("enc-switch");
        expect(switchedFirst).toContain("bravo reply");
        expect(switchedFirst).toContain("[n0 | s0]\\n\\nswitch summary revised");
        expect(count(switchedFirst, "[n0 | s0]")).toBe(1);
        expect(count(switchedFirst, "bravo reply")).toBe(1);
        expect(count(switchedFirst, "charlie reply")).toBe(1);
        expect(markerIds(switched.server, 0)).toEqual([1, 2, 3, 4]);
        await switched.dispose();
      } finally {
        if (previousOriginals === undefined) {
          delete process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS;
        } else {
          process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = previousOriginals;
        }
      }
    },
    60_000,
  );

  test(
    "a rebuilt request lists the file working set after its steps are summarized",
    async () => {
      await withEnv(
        { OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0", OMP_CONTEXT_THRESHOLD_TOKENS: "1" },
        async () => {
          const { session, server, dir } = await startHarness([
            {
              items: [
                {
                  type: "toolCall",
                  name: "read",
                  arguments: { path: "src/a.ts:2-3,5-6", i: "inspect a ranges" },
                },
                {
                  type: "toolCall",
                  name: "read",
                  arguments: { path: "src/b.ts", i: "inspect b" },
                },
              ],
            },
            {
              items: [
                {
                  type: "toolCall",
                  name: "edit",
                  arguments: {
                    input:
                      '@@:open src/b.ts\n@@:find\nexport const greeting = "hello";\n@@:rep\nexport const greeting = "hi";',
                    i: "adjust b greeting",
                  },
                },
                {
                  type: "toolCall",
                  name: "write",
                  arguments: { path: "src/c.ts", content: "note\n", i: "add c note" },
                },
              ],
            },
            reply("alpha reply"),
            calls(
              {
                name: "ctx_note",
                arguments: { source: "s0-2", summary: "working set summary" },
              },
              { name: "ctx_rebuild", arguments: {} },
            ),
            reply("done"),
            reply("reuse"),
          ]);
          mkdirSync(join(dir, "src"), { recursive: true });
          writeFileSync(
            join(dir, "src/a.ts"),
            "ONE_SENTINEL\nTWO_SENTINEL\nTHREE_SENTINEL\nFOUR_SENTINEL\nFIVE_SENTINEL\nSIX_SENTINEL\nSEVEN_SENTINEL\n",
          );
          writeFileSync(join(dir, "src/b.ts"), 'export const greeting = "hello";\n');

          await session.prompt("alpha");
          await session.prompt("beta");
          expect(server.requestCount).toBe(5);

          const readBody = serializedBody(server, 1);
          expect(readBody).toContain("TWO_SENTINEL");
          expect(readBody).toContain("SIX_SENTINEL");
          expect(readBody).not.toContain("ONE_SENTINEL");
          expect(readBody).not.toContain("SEVEN_SENTINEL");

          const body = serializedBody(server, 4);
          expect(body).toContain("[n0 | s0-2]");
          expect(body).toContain("working set summary");
          expect(body).not.toContain("alpha reply");
          expect(body).not.toContain("TWO_SENTINEL");
          expect(body).not.toContain("SIX_SENTINEL");
          expect(count(body, "<context-rebuilt>")).toBe(1);
          expect(count(body, "<file-working-set>")).toBe(1);
          expect(count(body, "src/a.ts:2-3,5-6")).toBe(1);

          const notices = rebuiltNotices(server, 4);
          expect(notices).toHaveLength(1);
          const noticeText = notices[0]!.text;
          expect(noticeText).toContain(
            "[s0] read — inspect a ranges\n- src/a.ts:2-3,5-6",
          );
          expect(noticeText).toContain("[s0] read — inspect b\n- src/b.ts");
          expect(noticeText).toContain("[s1] edit — adjust b greeting\n- src/b.ts");
          expect(noticeText).toContain("[s1] write — add c note\n- src/c.ts");
          expect(noticeText.indexOf("[s1] edit")).toBeLessThan(
            noticeText.indexOf("[s0] read"),
          );
          expect(noticeText.indexOf("[s0] read — inspect a ranges")).toBeLessThan(
            noticeText.indexOf("[s0] read — inspect b"),
          );
          expect(count(noticeText, "[s0] read")).toBe(2);
          expect(
            reminderTexts(server, 4).filter((text) => text.includes("<context-rebuilt>")),
          ).toEqual([]);
          const lastMarker = stepMarkers(server, 4).at(-1);
          expect(lastMarker).toBeDefined();
          expect(notices[0]!.position).toBe(lastMarker!.position + 1);

          await session.prompt("reuse");
          expect(server.requestCount).toBe(6);
          const reused = rebuiltNotices(server, 5);
          expect(reused).toHaveLength(1);
          expect(reused[0]!.text).toBe(noticeText);
          expect(reused[0]!.position).toBe(notices[0]!.position);
          expect(count(serializedBody(server, 5), "<context-rebuilt>")).toBe(1);
          expect(count(serializedBody(server, 5), "[n0 | s0-2]")).toBe(1);
          expectAppendOnly(server, 4, 5);
        },
      );
    },
    30_000,
  );
});

describe("omp extension agent rebuilds", () => {
  test(
    "fails ctx_rebuild while pending merges remain and rebuilds after merging",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const { session, server } = await startHarness([
          reply("ALPHA_RAW", { input: 100, output: 700 }),
          reply("BRAVO_RAW", { input: 100, output: 700 }),
          calls(
            { name: "ctx_note", arguments: { source: "s0", summary: "leaf zero" } },
            { name: "ctx_note", arguments: { source: "s1", summary: "leaf one" } },
            { name: "ctx_rebuild", arguments: {} },
          ),
          reply("AFTER_SUMMARIES"),
          calls({ name: "ctx_rebuild", arguments: {} }),
          reply("AFTER_REJECTED"),
          calls(
            { name: "ctx_note", arguments: { source: ["n0", "n1"], summary: "merged zero-one" } },
            { name: "ctx_rebuild", arguments: {} },
          ),
          reply("AFTER_MERGE"),
        ]);

        await session.prompt("alpha");
        await session.prompt("bravo");
        await session.prompt("gamma");
        expect(server.requestCount).toBe(4);
        const pendingPairs: [string, string, string][] = [["n0", "n1", "n0-1"]];
        const first = findResult(session, "ctx_rebuild");
        expect(first.isError).toBe(true);
        expect(messageText(first)).toBe(prompts.errors.pendingMerges(pendingPairs));
        expect(rebuiltNotices(server, 3)).toEqual([]);
        expect(serializedBody(server, 3)).toContain("ALPHA_RAW");
        expect(serializedBody(server, 3)).toContain("BRAVO_RAW");

        await session.prompt("delta");
        expect(server.requestCount).toBe(6);
        const second = findResult(session, "ctx_rebuild");
        expect(second.isError).toBe(true);
        expect(messageText(second)).toBe(prompts.errors.pendingMerges(pendingPairs));
        expect(rebuiltNotices(server, 5)).toEqual([]);
        expect(serializedBody(server, 5)).toContain("ALPHA_RAW");
        expect(serializedBody(server, 5)).toContain("BRAVO_RAW");

        await session.prompt("epsilon");
        expect(server.requestCount).toBe(8);
        const third = findResult(session, "ctx_rebuild");
        expect(third.isError).not.toBe(true);
        expect(messageText(third)).toBe(prompts.rebuildRequested);
        expect(details(third).rebuild).toBe("queued");
        const rebuilt = serializedBody(server, 7);
        expect(rebuilt).toContain("[n0 | s0]\\n\\nleaf zero");
        expect(rebuilt).toContain("[n1 | s1]\\n\\nleaf one");
        expect(rebuilt).not.toContain("ALPHA_RAW");
        expect(rebuilt).not.toContain("BRAVO_RAW");
        expect(rebuiltNotices(server, 7)).toHaveLength(1);
      });
    },
    30_000,
  );

  test(
    "fails ctx_rebuild when another parallel tool fails",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const longSummary = "overflow ".repeat(summaryTokenLimit + 1).trim();
        const { session, server } = await startHarness(
          [
            reply("ALPHA_RAW"),
            calls(
              { name: "ctx_note", arguments: { source: "s0", summary: longSummary } },
              { name: "ctx_rebuild", arguments: {} },
            ),
            reply("AFTER_FAILED_REBUILD"),
            reply("AFTER_SECOND"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );

        await session.prompt("alpha");
        await session.prompt("bravo");
        expect(server.requestCount).toBe(3);
        const note = findResult(session, "ctx_note");
        expect(note.isError).toBe(true);
        const rebuild = findResult(session, "ctx_rebuild");
        expect(rebuild.isError).toBe(true);
        expect(messageText(rebuild)).toBe(prompts.errors.otherToolFailures(["ctx_note"]));
        expect(details(rebuild).error).toBe(prompts.errors.otherToolFailures(["ctx_note"]));
        expect(rebuiltNotices(server, 2)).toEqual([]);
        expect(serializedBody(server, 2)).toContain("ALPHA_RAW");
      });
    },
    30_000,
  );

  test(
    "fails ctx_rebuild when a non-context parallel tool fails",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const { session, server } = await startHarness(
          [
            reply("ALPHA_RAW"),
            calls(
              {
                name: "read",
                arguments: { path: "missing.txt", i: "read a missing file" },
              },
              { name: "ctx_rebuild", arguments: {} },
            ),
            reply("AFTER_FAILED_REBUILD"),
            reply("AFTER_SECOND"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );

        await session.prompt("alpha");
        await session.prompt("bravo");
        expect(server.requestCount).toBe(3);
        const read = findResult(session, "read");
        expect(read.isError).toBe(true);
        const rebuild = findResult(session, "ctx_rebuild");
        expect(rebuild.isError).toBe(true);
        expect(messageText(rebuild)).toBe(prompts.errors.otherToolFailures(["read"]));
        expect(rebuiltNotices(server, 2)).toEqual([]);
        expect(serializedBody(server, 2)).toContain("ALPHA_RAW");
      });
    },
    30_000,
  );

  test(
    "rebuilds when a non-context parallel tool succeeds",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const { session, server, dir } = await startHarness(
          [
            reply("ALPHA_RAW"),
            calls(
              {
                name: "read",
                arguments: { path: "present.txt", i: "read a present file" },
              },
              { name: "ctx_rebuild", arguments: {} },
            ),
            reply("AFTER_SUCCESSFUL_REBUILD"),
            reply("AFTER_SECOND"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );
        writeFileSync(join(dir, "present.txt"), "PRESENT_MARK");

        await session.prompt("alpha");
        await session.prompt("bravo");
        expect(server.requestCount).toBe(3);
        const read = findResult(session, "read");
        expect(read.isError).not.toBe(true);
        const rebuild = findResult(session, "ctx_rebuild");
        expect(rebuild.isError).not.toBe(true);
        expect(messageText(rebuild)).toBe(prompts.rebuildRequested);
        expect(details(rebuild).rebuild).toBe("queued");
        expect(rebuiltNotices(server, 2)).toHaveLength(1);
      });
    },
    30_000,
  );

  test(
    "coalesces duplicate rebuild requests and rebuilds again on a later request",
    async () => {
      const { session, server } = await startHarness([
        reply("alpha done"),
        calls(
          { name: "ctx_rebuild", arguments: {} },
          { name: "ctx_rebuild", arguments: {} },
        ),
        reply("beta done"),
        calls({ name: "ctx_rebuild", arguments: {} }),
        reply("gamma done"),
        reply("delta done"),
      ]);

      await session.prompt("alpha");
      await session.prompt("beta");
      expect(server.requestCount).toBe(3);
      expect(rebuiltNotices(server, 1)).toEqual([]);
      expect(rebuiltNotices(server, 2)).toHaveLength(1);

      const first = rebuiltNotices(server, 2);
      expect(first[0]!.text).toBe(prompts.rebuildNotice());
      const firstMarker = stepMarkers(server, 2).at(-1);
      expect(firstMarker).toBeDefined();
      expect(first[0]!.position).toBe(firstMarker!.position + 1);

      await session.prompt("gamma");
      expect(server.requestCount).toBe(5);
      const second = rebuiltNotices(server, 4);
      expect(second).toHaveLength(1);
      expect(second[0]!.text).toBe(prompts.rebuildNotice());
      expect(second[0]!.position).toBeGreaterThan(first[0]!.position);

      await session.prompt("delta");
      expect(server.requestCount).toBe(6);
      const reused = rebuiltNotices(server, 5);
      expect(reused).toHaveLength(1);
      expect(reused[0]!.text).toBe(prompts.rebuildNotice());
      expect(reused[0]!.position).toBe(second[0]!.position);
      expectAppendOnly(server, 4, 5);

      const rebuilds = toolResults(session).filter((result) => result.toolName === "ctx_rebuild");
      expect(rebuilds).toHaveLength(3);
      for (const result of rebuilds) {
        expect(result.isError).not.toBe(true);
        expect(messageText(result)).toBe(prompts.rebuildRequested);
        expect(details(result).rebuild).toBe("queued");
      }
      for (let index = 0; index < server.requestCount; index += 1) {
        expect(reminderTexts(server, index)).toEqual([]);
      }
    },
    30_000,
  );

  test(
    "walks every reminder stage on real usage and forces at the limit",
    async () => {
      const { session, server } = await startHarness([
        reply("alpha done", { input: 127_980, output: 20 }),
        reply("bravo done", { input: 159_980, output: 20 }),
        reply("charlie done", { input: 175_980, output: 20 }),
        reply("delta done", { input: 183_980, output: 20 }),
        reply("echo done", { input: 191_980, output: 20 }),
        reply("foxtrot done"),
      ]);

      await session.prompt("alpha");
      expect(reminderEntries(server, 0)).toEqual([]);
      expect(thresholdValues(systemPayload(server, 0))).toEqual(["128,000", "192,000"]);

      await session.prompt("bravo");
      expect(server.requestCount).toBe(2);
      const first = reminderEntries(server, 1);
      expect(first).toHaveLength(1);
      expect(first[0]!.text).toContain(prompts.rebuildHint(1, 192_000));
      expect(first[0]!.text).not.toContain(prompts.rebuildHint(2, 192_000));
      const firstTokens = reminderTokens(first[0]!.text);
      expect(firstTokens).toBeGreaterThanOrEqual(128_000);
      expect(firstTokens).toBeLessThan(160_000);
      expect(first[0]!.position).toBe(inputItems(server, 1).length - 1);

      await session.prompt("charlie");
      const second = reminderEntries(server, 2);
      expect(second).toHaveLength(2);
      expect(second[0]!.text).toBe(first[0]!.text);
      expect(second[1]!.text).toContain(prompts.rebuildHint(2, 192_000));
      expect(second[1]!.text).not.toContain(prompts.rebuildHint(3, 192_000));
      const secondTokens = reminderTokens(second[1]!.text);
      expect(secondTokens).toBeGreaterThanOrEqual(160_000);
      expect(secondTokens).toBeLessThan(176_000);
      expectAppendOnly(server, 1, 2);

      await session.prompt("delta");
      const third = reminderEntries(server, 3);
      expect(third).toHaveLength(3);
      expect(third.slice(0, 2).map((entry) => entry.text)).toEqual(
        second.map((entry) => entry.text),
      );
      expect(third[2]!.text).toContain(prompts.rebuildHint(3, 192_000));
      const thirdTokens = reminderTokens(third[2]!.text);
      expect(thirdTokens).toBeGreaterThanOrEqual(176_000);
      expect(thirdTokens).toBeLessThan(184_000);
      expectAppendOnly(server, 2, 3);

      await session.prompt("echo");
      const fourth = reminderEntries(server, 4);
      expect(fourth).toHaveLength(4);
      expect(fourth.slice(0, 3).map((entry) => entry.text)).toEqual(
        third.map((entry) => entry.text),
      );
      expect(fourth[3]!.text).toContain(prompts.rebuildHint(4, 192_000));
      for (const text of [systemPayload(server, 4), ...fourth.map((entry) => entry.text)]) {
        expect(text).toContain("`ctx_rebuild`");
        expect(text).not.toMatch(/automatically rebuild|rebuild\w* (?:your context )?automatically/i);
      }
      const fourthTokens = reminderTokens(fourth[3]!.text);
      expect(fourthTokens).toBeGreaterThanOrEqual(184_000);
      expect(fourthTokens).toBeLessThan(192_000);
      expectAppendOnly(server, 3, 4);
      expect(rebuiltNotices(server, 4)).toEqual([]);

      await session.prompt("foxtrot");
      expect(server.requestCount).toBe(6);
      expect(reminderEntries(server, 5)).toEqual([]);
      const forced = rebuiltNotices(server, 5);
      expect(forced).toHaveLength(1);
      expect(forced[0]!.text).toBe(prompts.rebuildNotice());
      const lastMarker = stepMarkers(server, 5).at(-1);
      expect(lastMarker).toBeDefined();
      expect(lastMarker!.id).toBe(4);
      expect(forced[0]!.position).toBe(lastMarker!.position + 1);
      expect(count(serializedBody(server, 5), "<context-rebuilt>")).toBe(1);
    },
    30_000,
  );

  test(
    "skips straight to the highest crossed reminder stage",
    async () => {
      const { session, server } = await startHarness([
        reply("alpha done"),
        reply("bravo done", { input: 177_980, output: 20 }),
        reply("charlie done"),
        reply("delta done"),
      ]);

      await session.prompt("alpha");
      await session.prompt("bravo");
      expect(reminderEntries(server, 1)).toEqual([]);

      await session.prompt("charlie");
      expect(server.requestCount).toBe(3);
      const reminders = reminderEntries(server, 2);
      expect(reminders).toHaveLength(1);
      expect(reminders[0]!.text).toContain(prompts.rebuildHint(3, 192_000));
      expect(reminders[0]!.text).not.toContain(prompts.rebuildHint(1, 192_000));
      expect(reminders[0]!.text).not.toContain(prompts.rebuildHint(2, 192_000));
      const tokens = reminderTokens(reminders[0]!.text);
      expect(tokens).toBeGreaterThanOrEqual(176_000);
      expect(tokens).toBeLessThan(184_000);

      await session.prompt("delta");
      const later = reminderEntries(server, 3);
      expect(later).toHaveLength(1);
      expect(later[0]!.text).toBe(reminders[0]!.text);
      expectAppendOnly(server, 2, 3);
    },
    30_000,
  );

  test(
    "reads the pre-response snapshot while applying a revision and a note at rebuild",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
          const { session, server } = await startHarness([
          reply("ALPHA_RAW", { input: 100, output: 700 }),
          calls({ name: "ctx_note", arguments: { source: "s0", summary: "leaf v1" } }),
          reply("BETA_DONE"),
          calls(
            { name: "ctx_revise", arguments: { target: "n0", summary: "leaf v2" } },
            { name: "ctx_note", arguments: { source: "s1-2", summary: "later leaf" } },
            {
              name: "ctx_note",
              arguments: { source: ["n0", "n1"], summary: "merged v2 and later" },
            },
            { name: "ctx_zoom", arguments: { target: "s0" } },
            { name: "ctx_status", arguments: {} },
            { name: "ctx_rebuild", arguments: {} },
          ),
          reply("GAMMA_DONE"),
          reply("DELTA_DONE"),
        ]);

        await session.prompt("alpha");
        await session.prompt("beta");
        expect(server.requestCount).toBe(3);
        expect(details(findResult(session, "ctx_note")).node).toBe("n0");

        await session.prompt("gamma");
        expect(server.requestCount).toBe(5);
        expect(details(findResult(session, "ctx_revise")).node).toBe("n0");
        expect(
          toolResults(session)
            .filter((result) => result.toolName === "ctx_note")
            .slice(-2)
            .map((result) => details(result).node),
        ).toEqual(["n1", "n0-1"]);
        expect(messageText(findResult(session, "ctx_zoom"))).toContain("ALPHA_RAW");
        expect(messageText(findResult(session, "ctx_zoom"))).not.toContain("leaf v2");
        const status = messageText(findResult(session, "ctx_status"));
        expect(status).toContain("s1");
        expect(status).not.toContain("s3");
        expect(messageText(findResult(session, "ctx_rebuild"))).toBe(prompts.rebuildRequested);
        expect(rebuiltNotices(server, 3)).toEqual([]);

        await session.prompt("delta");
        expect(server.requestCount).toBe(6);
        const rebuilt = serializedBody(server, 4);
        expect(rebuilt).toContain("[n0 | s0]\\n\\nleaf v2");
        expect(rebuilt).toContain("[n1 | s1-2]\\n\\nlater leaf");
        expect(rebuilt).not.toContain("[n0 | s0]\\n\\nleaf v1");
        expect(count(rebuilt, "[n0 | s0]\\n\\nleaf v2")).toBe(1);
        const notice = rebuiltNotices(server, 4);
        expect(notice).toHaveLength(1);
        const lastMarker = stepMarkers(server, 4).at(-1);
        expect(lastMarker).toBeDefined();
        expect(notice[0]!.position).toBe(lastMarker!.position + 1);

        const reused = rebuiltNotices(server, 5);
        expect(reused).toHaveLength(1);
        expect(reused[0]!.position).toBe(notice[0]!.position);
        expectAppendOnly(server, 4, 5);
      });
    },
    30_000,
  );

  test(
    "keeps the previous view after a rebuild failure and retries only on a new request",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const { session, server } = await startHarness([
          reply("ALPHA_RAW"),
          calls({ name: "ctx_note", arguments: { source: "s0", summary: "leaf one" } }),
          reply("BETA_DONE"),
          calls({ name: "ctx_rebuild", arguments: {} }),
          reply("AFTER_FAILURE"),
          reply("FOLLOWUP_DONE"),
          calls({ name: "ctx_rebuild", arguments: {} }),
          reply("RETRY_DONE"),
          reply("AFTER_DONE"),
        ], { preparedExtensions: [IN_PROCESS_EXTENSION] });

        await session.prompt("alpha");
        await session.prompt("beta");
        expect(server.requestCount).toBe(3);

        // Test-only fault injection at the prepareView call site: formatting the
        // rebuild notice throws once, then the real notice is restored.
        const original = prompts.rebuildNotice;
        prompts.rebuildNotice = () => {
          throw new Error("injected rebuild failure");
        };
        try {
          await session.prompt("gamma");
        } finally {
          prompts.rebuildNotice = original;
        }
        expect(server.requestCount).toBe(5);

        const failed = serializedBody(server, 4);
        expect(count(failed, prompts.rebuildRetry)).toBe(1);
        expect(failed).toContain("ALPHA_RAW");
        expect(failed).not.toContain("[n0 | s0]");
        expect(rebuiltNotices(server, 4)).toEqual([]);

        await session.prompt("delta");
        expect(server.requestCount).toBe(6);
        const followup = serializedBody(server, 5);
        expect(count(followup, prompts.rebuildRetry)).toBe(0);
        expect(followup).toContain("ALPHA_RAW");
        expect(followup).not.toContain("[n0 | s0]");
        expect(rebuiltNotices(server, 5)).toEqual([]);

        await session.prompt("epsilon");
        expect(server.requestCount).toBe(8);
        const rebuilt = serializedBody(server, 7);
        expect(rebuilt).toContain("[n0 | s0]\\n\\nleaf one");
        expect(rebuilt).not.toContain("ALPHA_RAW");
        expect(count(rebuilt, prompts.rebuildRetry)).toBe(0);
        const notice = rebuiltNotices(server, 7);
        expect(notice).toHaveLength(1);
        const lastMarker = stepMarkers(server, 7).at(-1);
        expect(lastMarker).toBeDefined();
        expect(notice[0]!.position).toBe(lastMarker!.position + 1);

        await session.prompt("zeta");
        expect(server.requestCount).toBe(9);
        const reused = rebuiltNotices(server, 8);
        expect(reused).toHaveLength(1);
        expect(reused[0]!.position).toBe(notice[0]!.position);
        expectAppendOnly(server, 7, 8);
      });
    },
    30_000,
  );

  test(
    "projects the original request with projectionFailed when no view can be prepared",
    async () => {
      await withEnv({ OMP_CONTEXT_THRESHOLD_TOKENS: "1" }, async () => {
        const { session, server } = await startHarness(
          [reply("ALPHA_DONE"), reply("BETA_DONE")],
          { preparedExtensions: [IN_PROCESS_EXTENSION] },
        );

        // No prior checkpoint exists on the first request, so a prepareView
        // failure has nothing to fall back to. Throw while formatting the
        // initial stage reminder, then restore the real formatter.
        const original = prompts.rebuildHint;
        prompts.rebuildHint = () => {
          throw new Error("injected prepare failure");
        };
        try {
          await session.prompt("alpha");
        } finally {
          prompts.rebuildHint = original;
        }
        expect(server.requestCount).toBe(1);

        const failed = serializedBody(server, 0);
        expect(count(failed, prompts.projectionFailed)).toBe(1);
        expect(failed).toContain("alpha");
        expect(failed).not.toContain("<context-reminder>");
        expect(failed).not.toContain("<context-rebuilt>");

        await session.prompt("beta");
        expect(server.requestCount).toBe(2);
        const recovered = serializedBody(server, 1);
        expect(count(recovered, prompts.projectionFailed)).toBe(0);
        expect(recovered).toContain("ALPHA_DONE");
        expect(rebuiltNotices(server, 1)).toEqual([]);
        const reminders = reminderEntries(server, 1);
        expect(reminders).toHaveLength(1);
        expect(reminders[0]!.text).toContain(prompts.rebuildHint(1, 192_000));
        expect(thresholdValues(systemPayload(server, 1))).toEqual(["1", "192,000"]);
      });
    },
    30_000,
  );
});

describe("omp extension manual compaction", () => {
  test(
    "bare /compact rebuilds once and the next request follows it",
    async () => {
      const previousOriginals = process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS;
      process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = "0";
      try {
        const ui: { message: string; type?: "info" | "warning" | "error" }[] = [];
        const notices: { level: "info" | "warning" | "error"; message: string }[] = [];
        const { session, manager, server } = await startHarness(
          [
            calls({ name: "ctx_status" }),
            reply("alpha done", { input: 180_000, output: 5_000 }),
            calls({
              name: "ctx_note",
              arguments: { source: "s0-1", summary: "manual leaf" },
            }),
            reply("manual done", 180_000),
            reply("delta done", 120_000),
          ],
          { mode: "tui", ui: recordingUi(ui) },
        );
        session.subscribe((event) => {
          if (event.type === "notice") notices.push({ level: event.level, message: event.message });
        });

        await session.prompt("alpha");
        await session.prompt("beta");
        expect(server.requestCount).toBe(4);

        const note = findResult(session, "ctx_note");
        expect(note.isError).not.toBe(true);
        expect(details(note).node).toBe("n0");

        const runner = session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");

        const statusOutput = messageText(findResult(session, "ctx_status"));
        expect(statusOutput.length).toBeGreaterThan(0);
        const branch = JSON.stringify(manager.getBranch());
        const usageBefore = session.getContextUsage();
        if (usageBefore === undefined) throw new Error("usage missing");
        const requests = server.requestCount;
        const uiBefore = ui.length;
        const noticesBefore = notices.length;

        const transition = await runner.emitInput("/compact", undefined, "interactive");
        expect(transition.handled).toBe(true);
        expect(server.requestCount).toBe(requests);
        expect(JSON.stringify(manager.getBranch())).toBe(branch);
        expect(JSON.stringify(manager.getBranch())).toContain("ctx_status");
        expect(JSON.stringify(manager.getBranch())).toContain("alpha done");
        expect(JSON.stringify(manager.getBranch())).toContain(
          JSON.stringify(statusOutput).slice(1, -1),
        );
        expect(ui.length).toBe(uiBefore);

        const rebuiltUsage = session.getContextUsage();
        if (rebuiltUsage === undefined) throw new Error("usage missing");
        const rebuiltBreakdown = await session.getContextBreakdown();
        if (rebuiltBreakdown === undefined) throw new Error("breakdown missing");
        expect(rebuiltUsage.tokens).toBeLessThan(usageBefore.tokens);
        expect(rebuiltBreakdown.usedTokens).toBe(rebuiltUsage.tokens);
        const expectedNotice = ompPrompts.rebuilt(rebuiltUsage.tokens, rebuiltUsage.contextWindow);
        expect(
          notices.slice(noticesBefore).filter((notice) => notice.message === expectedNotice),
        ).toHaveLength(1);

        // The saved selection wins over the changed policy on the next request.
        process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = "50";
        await session.prompt("delta");
        expect(server.requestCount).toBe(requests + 1);
        const next = serializedBody(server, requests);
        expect(next).toContain("[n0 | s0-1]");
        expect(next).toContain("manual leaf");
        expect(next).toContain("manual done");
        expect(next).not.toContain("alpha done");
        const nextItems = inputItems(server, requests);
        expect(JSON.stringify(nextItems)).not.toContain(JSON.stringify(statusOutput).slice(1, -1));
        expect(
          nextItems.filter(
            (item) => item.type === "function_call" && item.name === "ctx_status",
          ),
        ).toHaveLength(0);
        expect(count(next, "[n0 | s0-1]")).toBe(1);
        expect(markerIds(server, requests).filter((id) => id <= 1)).toEqual([]);

        const rebuiltNotice = rebuiltNotices(server, requests);
        expect(rebuiltNotice).toHaveLength(1);
        expect(rebuiltNotice[0]?.text).toBe(prompts.rebuildNotice());
        expect(count(next, "<context-rebuilt>")).toBe(1);
        expect(
          reminderTexts(server, requests).filter((text) => text.includes("<context-rebuilt>")),
        ).toEqual([]);
        const lastMarker = stepMarkers(server, requests).at(-1);
        expect(lastMarker).toBeDefined();
        expect(rebuiltNotice[0]?.position).toBe(lastMarker!.position + 1);

        // Real usage replaces the rebuild estimate without selecting again.
        const restoredUsage = session.getContextUsage();
        if (restoredUsage === undefined) throw new Error("usage missing");
        const restoredBreakdown = await session.getContextBreakdown();
        if (restoredBreakdown === undefined) throw new Error("breakdown missing");
        expect(restoredUsage.tokens).toBe(120_000);
        expect(restoredBreakdown.usedTokens).toBe(120_000);

        // A normal request reuses the notice without adding another copy.
        await session.prompt("reuse");
        expect(server.requestCount).toBe(requests + 2);
        const reusedNotice = rebuiltNotices(server, requests + 1);
        expect(reusedNotice).toHaveLength(1);
        expect(reusedNotice[0]?.text).toBe(prompts.rebuildNotice());
        expect(reusedNotice[0]?.position).toBe(rebuiltNotice[0]!.position);
        expect(count(serializedBody(server, requests + 1), "<context-rebuilt>")).toBe(1);
        expectAppendOnly(server, requests, requests + 1);

        process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = "0";
        const reissue = await runner.emitInput("/compact", undefined, "interactive");
        expect(reissue.handled).toBe(true);
        expect(server.requestCount).toBe(requests + 2);
        const reissuedUsage = session.getContextUsage();
        if (reissuedUsage === undefined) throw new Error("usage missing");
        const reissuedBreakdown = await session.getContextBreakdown();
        if (reissuedBreakdown === undefined) throw new Error("breakdown missing");
        expect(reissuedUsage.tokens).toBeLessThan(restoredUsage.tokens);
        expect(reissuedBreakdown.usedTokens).toBe(reissuedUsage.tokens);

        // A second rebuild replaces the previous notice at its new anchor.
        await session.prompt("echo");
        expect(server.requestCount).toBe(requests + 3);
        const replacedNotice = rebuiltNotices(server, requests + 2);
        expect(replacedNotice).toHaveLength(1);
        expect(replacedNotice[0]?.text).toBe(prompts.rebuildNotice());
        expect(replacedNotice[0]?.position).toBeGreaterThan(rebuiltNotice[0]!.position);
        expect(count(serializedBody(server, requests + 2), "<context-rebuilt>")).toBe(1);
        const finalMarker = stepMarkers(server, requests + 2).at(-1);
        expect(finalMarker).toBeDefined();
        expect(replacedNotice[0]?.position).toBe(finalMarker!.position + 1);
      } finally {
        if (previousOriginals === undefined) {
          delete process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS;
        } else {
          process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = previousOriginals;
        }
      }
    },
    60_000,
  );

  test(
    "a manual rebuild before any completed step places the notice first",
    async () => {
      const { session, server } = await startHarness([reply("first done")], {
        mode: "tui",
        ui: recordingUi([]),
      });
      const runner = session.extensionRunner;
      if (runner === undefined) throw new Error("extension runner missing");

      const transition = await runner.emitInput("/compact", undefined, "interactive");
      expect(transition.handled).toBe(true);
      expect(server.requestCount).toBe(0);

      await session.prompt("first");
      expect(server.requestCount).toBe(1);
      expect(markerIds(server, 0)).toEqual([]);
      const notices = rebuiltNotices(server, 0);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.text).toBe(prompts.rebuildNotice());
      expect(notices[0]?.position).toBe(0);
      expect(reminderTexts(server, 0)).toEqual([]);
    },
    30_000,
  );

  test(
    "only interactive bare /compact with a UI is intercepted",
    async () => {
      const ui: { message: string; type?: "info" | "warning" | "error" }[] = [];
      const { session, manager, server } = await startHarness([], {
        mode: "tui",
        ui: recordingUi(ui),
      });
      const runner = session.extensionRunner;
      if (runner === undefined) throw new Error("extension runner missing");
      const branch = JSON.stringify(manager.getBranch());

      const passthrough = await runner.emitInput("/status", undefined, "interactive");
      expect(passthrough.handled).not.toBe(true);
      expect(passthrough.text).toBeUndefined();
      expect(server.requestCount).toBe(0);

      expect(runner.getCommand("compress")).toBeUndefined();
      expect(runner.getRegisteredCommands().filter((command) => command.name === "compress")).toEqual([]);
      const uiBeforeCompress = ui.length;
      const compress = await runner.emitInput("/compress", undefined, "interactive");
      expect(compress.handled).not.toBe(true);
      expect(ui.length).toBe(uiBeforeCompress);
      expect(server.requestCount).toBe(0);

      const localHandoff = await runner.emitInput("/handoff --local", undefined, "interactive");
      expect(localHandoff.handled).not.toBe(true);
      expect(server.requestCount).toBe(0);

      const handoff = await runner.emitInput("/handoff", undefined, "interactive");
      expect(handoff.handled).toBe(true);
      expect(ui.at(-1)).toEqual({ message: ompPrompts.blocked, type: "warning" });

      const shake = await runner.emitInput("/shake", undefined, "interactive");
      expect(shake.handled).toBe(true);
      expect(ui.at(-1)).toEqual({ message: ompPrompts.blocked, type: "warning" });

      const withArgs = await runner.emitInput("/compact focus", undefined, "interactive");
      expect(withArgs.handled).toBe(true);
      expect(ui.at(-1)).toEqual({ message: ompPrompts.blocked, type: "warning" });

      const compactMode = await runner.emitInput("/compact:deep", undefined, "interactive");
      expect(compactMode.handled).toBe(true);
      expect(ui.at(-1)).toEqual({ message: ompPrompts.blocked, type: "warning" });
      expect(server.requestCount).toBe(0);
      expect(JSON.stringify(manager.getBranch())).toBe(branch);

      const rpc = await runner.emitInput("/compact", undefined, "rpc");
      expect(rpc.handled).not.toBe(true);
      expect(server.requestCount).toBe(0);

      const headless = await startHarness([]);
      const headlessRunner = headless.session.extensionRunner;
      if (headlessRunner === undefined) throw new Error("extension runner missing");
      const withoutUi = await headlessRunner.emitInput("/compact", undefined, "interactive");
      expect(withoutUi.handled).not.toBe(true);
      expect(headless.server.requestCount).toBe(0);
    },
    30_000,
  );

  test(
    "busy /compact only warns and adds no request",
    async () => {
      const ui: { message: string; type?: "info" | "warning" | "error" }[] = [];
      const notices: { level: "info" | "warning" | "error" }[] = [];
      const { session, server } = await startHarness([reply("alpha reply")], {
        mode: "tui",
        ui: recordingUi(ui),
      });
      const runner = session.extensionRunner;
      if (runner === undefined) throw new Error("extension runner missing");

      const started = Promise.withResolvers<void>();
      const unsubscribe = session.subscribe((event) => {
        if (event.type === "agent_start") started.resolve();
        if (event.type === "notice") notices.push({ level: event.level });
      });
      const active = session.prompt("alpha");
      try {
        await started.promise;
        const busy = await runner.emitInput("/compact", undefined, "interactive");
        expect(busy.handled).toBe(true);
        expect(ui.at(-1)).toEqual({ message: ompPrompts.compactBusy, type: "warning" });
        expect(notices).toEqual([]);
      } finally {
        await active;
        unsubscribe();
      }
      expect(server.requestCount).toBe(1);
    },
    30_000,
  );

  test(
    "a response without usage still restores the native context methods",
    async () => {
      const { session, server } = await startHarness(
        [
          reply("alpha reply", 180_000),
          { items: [{ type: "text", text: "no usage" }], usage: { input: 0, output: 0 } },
        ],
        { mode: "tui", ui: recordingUi([]) },
      );
      await session.prompt("alpha");
      const nativeUsage = session.getContextUsage;
      const nativeBreakdown = session.getContextBreakdown;
      const before = session.getContextUsage();
      if (before === undefined) throw new Error("usage missing");
      const runner = session.extensionRunner;
      if (runner === undefined) throw new Error("extension runner missing");

      expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
      expect(session.getContextUsage).not.toBe(nativeUsage);
      const projected = session.getContextUsage();
      if (projected === undefined) throw new Error("usage missing");
      expect(projected.tokens).toBeLessThan(before.tokens);

      await session.prompt("after");
      expect(server.requestCount).toBe(2);
      expect(session.getContextUsage).toBe(nativeUsage);
      expect(session.getContextBreakdown).toBe(nativeBreakdown);
    },
    30_000,
  );

  test(
    "a rebuilt selection survives a session restart",
    async () => {
      const previousOriginals = process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS;
      process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = "0";
      try {
        const first = await startHarness(
          [
            calls({ name: "ctx_status" }),
            reply("alpha done", { input: 100, output: 5_000 }),
            calls({
              name: "ctx_note",
              arguments: { source: "s0-1", summary: "restart leaf" },
            }),
            reply("manual done"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );
        await first.session.prompt("alpha");
        await first.session.prompt("beta");
        expect(findResult(first.session, "ctx_note").isError).not.toBe(true);
        const statusOutput = messageText(findResult(first.session, "ctx_status"));
        expect(statusOutput.length).toBeGreaterThan(0);
        const runner = first.session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        expect(first.server.requestCount).toBe(4);

        const sessionFile = first.manager.getSessionFile();
        if (sessionFile === undefined) throw new Error("session file missing");
        await first.session.dispose();

        // A larger budget after loading must still follow the saved selection.
        process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = "1000000";
        const resumed = await startHarness([reply("resume done"), reply("again done")], {
          dir: first.dir,
          sessionFile,
          mode: "tui",
          ui: recordingUi([]),
        });
        await resumed.session.prompt("resume");
        expect(resumed.server.requestCount).toBe(1);
        const body = serializedBody(resumed.server, 0);
        expect(body).toContain("[n0 | s0-1]");
        expect(body).toContain("restart leaf");
        expect(body).toContain("manual done");
        expect(body).not.toContain("alpha done");
        const resumedItems = inputItems(resumed.server, 0);
        const resumedInput = JSON.stringify(resumedItems);
        expect(resumedInput).not.toContain("ctx_status");
        expect(resumedInput).not.toContain(JSON.stringify(statusOutput).slice(1, -1));
        expect(count(body, "[n0 | s0-1]")).toBe(1);
        expect(markerIds(resumed.server, 0).filter((id) => id <= 1)).toEqual([]);

        const reopenedNotice = rebuiltNotices(resumed.server, 0);
        expect(reopenedNotice).toHaveLength(1);
        expect(reopenedNotice[0]?.text).toBe(prompts.rebuildNotice());
        expect(count(body, "<context-rebuilt>")).toBe(1);
        const reopenedMarker = stepMarkers(resumed.server, 0).at(-1);
        expect(reopenedMarker).toBeDefined();
        expect(reopenedNotice[0]?.position).toBe(reopenedMarker!.position + 1);
        expect(
          reminderTexts(resumed.server, 0).filter((text) => text.includes("<context-rebuilt>")),
        ).toEqual([]);

        // A model switch forces a rebuild from the saved summaries, but the
        // already collapsed leaf is not restored by the larger budget.
        await resumed.session.setModel(scriptedVariantModel(resumed.server.url));
        await resumed.session.prompt("again");
        expect(resumed.server.requestCount).toBe(2);
        const rebuilt = serializedBody(resumed.server, 1);
        expect(rebuilt).toContain("[n0 | s0-1]\\n\\nrestart leaf");
        expect(rebuilt).toContain("manual done");
        expect(rebuilt).not.toContain("alpha done");
        expect(count(rebuilt, "[n0 | s0-1]")).toBe(1);
        expect(markerIds(resumed.server, 1).filter((id) => id <= 1)).toEqual([]);
        const switchedNotice = rebuiltNotices(resumed.server, 1);
        expect(switchedNotice).toHaveLength(1);
        expect(switchedNotice[0]?.text).toBe(prompts.rebuildNotice());
        expect(count(rebuilt, "<context-rebuilt>")).toBe(1);
        expect(switchedNotice[0]?.position).toBeGreaterThan(reopenedNotice[0]!.position);
        const switchedMarkers = stepMarkers(resumed.server, 1);
        expect(switchedNotice[0]?.position).toBe(switchedMarkers.at(-1)!.position + 1);
        await resumed.session.dispose();
      } finally {
        if (previousOriginals === undefined) {
          delete process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS;
        } else {
          process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = previousOriginals;
        }
      }
    },
    60_000,
  );

  test(
    "an idle rebuild records the working set and a later clear drops it",
    async () => {
      await withEnv({ OMP_CONTEXT_THRESHOLD_TOKENS: "128000" }, async () => {
        const ui: { message: string; type?: "info" | "warning" | "error" }[] = [];
        const { session, server, dir } = await startHarness(
          [
            reply("alpha done"),
            {
              items: [
                {
                  type: "toolCall",
                  name: "read",
                  arguments: { path: "src/a.ts:2-3", i: "inspect a" },
                },
              ],
            },
            reply("beta done"),
            reply("gamma done"),
            reply("delta done"),
          ],
          { mode: "tui", ui: recordingUi(ui) },
        );
        mkdirSync(join(dir, "src"), { recursive: true });
        writeFileSync(
          join(dir, "src/a.ts"),
          "ONE_SENTINEL\nSECOND_SENTINEL\nTHIRD_SENTINEL\n",
        );

        await session.prompt("alpha");
        await session.prompt("beta");
        expect(server.requestCount).toBe(3);

        const runner = session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(
          true,
        );
        expect(server.requestCount).toBe(3);

        await session.prompt("gamma");
        expect(server.requestCount).toBe(4);
        const manual = rebuiltNotices(server, 3);
        expect(manual).toHaveLength(1);
        expect(manual[0]!.text).toContain("<file-working-set>");
        expect(manual[0]!.text).toContain("[s1] read — inspect a\n- src/a.ts:2-3");
        expect(count(serializedBody(server, 3), "<context-rebuilt>")).toBe(1);
        expect(serializedBody(server, 3)).toContain("SECOND_SENTINEL");

        await session.resetSessionContext();
        await session.prompt("delta");
        expect(server.requestCount).toBe(5);
        const cleared = serializedBody(server, 4);
        expect(rebuiltNotices(server, 4)).toEqual([]);
        expect(cleared).not.toContain("<file-working-set>");
        expect(cleared).not.toContain("src/a.ts");
        expect(cleared).not.toContain("SECOND_SENTINEL");
        expect(cleared).not.toContain("alpha done");
        expect(cleared).not.toContain("beta done");
        expect(cleared).not.toContain("gamma done");
        expect(markerIds(server, 4)).toEqual([]);
      });
    },
    30_000,
  );
});

describe("omp extension subagents", () => {
  test(
    "shares the parent extension with a subagent and includes the context prompt once",
    async () => {
      const parent = await startHarness([reply("PARENT_REPLY"), reply("PARENT_LATER")]);
      await parent.session.prompt("parent alpha");
      const child = await startHarness(
        [reply("CHILD_REPLY"), reply("CHILD_LATER")],
        childOptions(parent, "Scout"),
      );
      await child.session.prompt("child alpha");
      await child.session.prompt("child bravo");

      expect(parent.server.requestCount).toBe(1);
      expect(child.server.requestCount).toBe(2);
      expect(thresholdValues(systemPayload(parent.server, 0))).toEqual(["128,000", "192,000"]);
      expect(thresholdValues(systemPayload(child.server, 0))).toEqual(["128,000", "192,000"]);
      expect(thresholdValues(systemPayload(child.server, 1))).toEqual(["128,000", "192,000"]);
      expect(serializedBody(child.server, 0)).not.toContain("parent alpha");
      expect(serializedBody(child.server, 1)).not.toContain("PARENT_REPLY");
      expect(serializedBody(parent.server, 0)).not.toContain("child alpha");
      expect(serializedBody(parent.server, 0)).not.toContain("CHILD_REPLY");
    },
    30_000,
  );

  test(
    "renders each subagent's own threshold and injects it once on a cold wake",
    async () => {
      const parent = await startHarness([reply("PARENT_REPLY")]);
      await parent.session.prompt("parent alpha");
      expect(thresholdValues(systemPayload(parent.server, 0))).toEqual(["128,000", "192,000"]);

      await withEnv(
        {
          OMP_CONTEXT_THRESHOLD_TOKENS: "1000000",
          OMP_CONTEXT_THRESHOLD_RATIO: "0.1",
        },
        async () => {
          const child = await startHarness(
            [reply("CHILD_REPLY"), reply("CHILD_WAKE")],
            childOptions(parent, "Scout", { contextWindow: 200_000 }),
          );
          await child.session.prompt("child alpha");
          const childGuidance = systemPayload(child.server, 0);
          expect(thresholdValues(childGuidance)).toEqual(["19,994", "179,943"]);
          expect(childGuidance).not.toContain("128,000");
          expect(childGuidance).not.toContain("75%");

          await child.session.setModel({
            ...scriptedVariantModel(child.server.url),
            contextWindow: 100_000,
          });
          await child.session.agent.prompt("child wake");
          expect(child.server.requestCount).toBe(2);
          const wakeRequest = serializedBody(child.server, 1);
          expect(thresholdValues(wakeRequest)).toEqual(["9,994", "89,943"]);
          expect(wakeRequest).not.toContain("19,994");

          // A cold wake has no before_agent_start pass: the context hook alone
          // must add this child's current threshold exactly once.
          const wake = await startHarness(
            [],
            childOptions(parent, "Wake", { contextWindow: 200_000 }),
          );
          const runner = wake.session.extensionRunner;
          if (runner === undefined) throw new Error("extension runner missing");
          await runner.emit({ type: "agent_start" });
          const injected = (
            await runner.emitContext([{ role: "user", content: "wake", timestamp: 0 }])
          ).filter((message) => message.role === "developer");
          expect(injected).toHaveLength(1);
          expect(thresholdValues(messageText(injected[0]!))).toEqual(["19,994", "179,943"]);

          const again = await runner.emitContext([
            { role: "user", content: "wake again", timestamp: 0 },
          ]);
          const againGuidance = again.filter((message) => message.role === "developer");
          expect(againGuidance).toHaveLength(1);
          expect(thresholdValues(messageText(againGuidance[0]!))).toEqual(["19,994", "179,943"]);
        },
      );
    },
    30_000,
  );

  test(
    "keeps periodic reminders and step markers scoped to each subagent",
    async () => {
      await withEnv({ OMP_CONTEXT_REMINDER_STEPS: "2" }, async () => {
        const parent = await startHarness([reply("PARENT_ZERO"), reply("PARENT_ONE")]);
        await parent.session.prompt("parent alpha");
        const child = await startHarness(
          [reply("CHILD_ZERO"), reply("CHILD_ONE"), reply("CHILD_TWO")],
          childOptions(parent, "Scout"),
        );
        await child.session.prompt("child alpha");
        await child.session.prompt("child bravo");
        await child.session.prompt("child charlie");
        await parent.session.prompt("parent bravo");

        expect(child.server.requestCount).toBe(3);
        expect(markerIds(child.server, 1)).toEqual([0]);
        expect(reminderTexts(child.server, 1)).toEqual([]);
        expect(markerIds(child.server, 2)).toEqual([0, 1]);
        const reminders = reminderTexts(child.server, 2);
        expect(reminders).toHaveLength(1);
        expect(reminders[0]).toContain("s0");

        expect(parent.server.requestCount).toBe(2);
        expect(markerIds(parent.server, 1)).toEqual([0]);
        expect(reminderTexts(parent.server, 1)).toEqual([]);
      });
    },
    30_000,
  );

  test(
    "rebuilds a subagent on an agent request and restores an original with ctx_zoom",
    async () => {
      await withEnv(
        {
          OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0",
          OMP_CONTEXT_THRESHOLD_TOKENS: "1",
        },
        async () => {
          const parent = await startHarness([reply("PARENT_BASELINE")]);
          await parent.session.prompt("parent baseline");
          const noticeText = prompts.rebuildNotice().split("\n")[1]!;
          const child = await startHarness(
            [
              {
                items: [
                  { type: "text", text: "CHILD_ORIGINAL_MARK" },
                  { type: "toolCall", name: "ctx_search", arguments: { keyword: "original" } },
                ],
              },
              { items: [{ type: "text", text: "CHILD_SECOND_MARK" }] },
              calls(
                { name: "ctx_note", arguments: { source: "s0-1", summary: "child steps summary" } },
                { name: "ctx_rebuild", arguments: {} },
              ),
              calls(
                { name: "ctx_zoom", arguments: { target: "s0" } },
                {
                  name: "ctx_search",
                  arguments: { keyword: `<context-rebuilt>\n${noticeText}` },
                },
              ),
              reply("CHILD_RECOVERED"),
            ],
            childOptions(parent, "Scout"),
          );

          await child.session.prompt("child alpha");
          await child.session.prompt("child beta");

          expect(child.server.requestCount).toBe(5);
          expect(serializedBody(child.server, 1)).not.toContain("<context-rebuilt>");

          const compressed = serializedBody(child.server, 3);
          expect(compressed).not.toContain("CHILD_ORIGINAL_MARK");
          expect(compressed).not.toContain("CHILD_SECOND_MARK");
          expect(compressed).toContain("child steps summary");
          expect(count(compressed, "[n0 | s0-1]")).toBe(1);
          expect(markerIds(child.server, 3)).not.toContain(0);
          expect(markerIds(child.server, 3)).not.toContain(1);
          expect(serializedBody(parent.server, 0)).not.toContain("child steps summary");

          const notice = rebuiltNotices(child.server, 3);
          expect(notice).toHaveLength(1);
          expect(notice[0]!.text).toBe(prompts.rebuildNotice());
          expect(notice[0]!.text).not.toContain("<file-working-set>");
          expect(count(compressed, "<context-rebuilt>")).toBe(1);
          const lastMarker = stepMarkers(child.server, 3).at(-1);
          expect(lastMarker).toBeDefined();
          expect(notice[0]!.position).toBe(lastMarker!.position + 1);
          expect(
            reminderTexts(child.server, 3).filter((text) => text.includes("<context-rebuilt>")),
          ).toEqual([]);

          const notes = toolResults(child.session).filter((result) => result.toolName === "ctx_note");
          expect(notes.map((result) => details(result).node)).toEqual(["n0"]);
          const reusedNotice = rebuiltNotices(child.server, 4);
          expect(reusedNotice).toHaveLength(1);
          expect(reusedNotice[0]!.text).toBe(prompts.rebuildNotice());
          expect(reusedNotice[0]!.position).toBe(notice[0]!.position);
          expectAppendOnly(child.server, 3, 4);

          const zoom = findResult(child.session, "ctx_zoom");
          expect(zoom.isError).not.toBe(true);
          expect(messageText(zoom)).toContain("CHILD_ORIGINAL_MARK");
          expect(messageText(zoom)).not.toContain(noticeText);
          expect(serializedBody(child.server, 4)).toContain("CHILD_ORIGINAL_MARK");
          expect(serializedBody(child.server, 4)).not.toContain("CHILD_SECOND_MARK");

          const rebuiltSearch = findResult(child.session, "ctx_search");
          expect(rebuiltSearch.isError).not.toBe(true);
          expect(messageText(rebuiltSearch)).toBe(prompts.noResults);
          for (const result of toolResults(child.session)) {
            expect(messageText(result)).not.toContain(noticeText);
          }
          const rawMessages = child.session.messages.map(messageText).join("\n");
          expect(rawMessages).not.toContain(noticeText);
        },
      );
    },
    30_000,
  );

  test(
    "interleaves parent, sibling and nested children with independent state",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0", OMP_CONTEXT_THRESHOLD_TOKENS: "1" }, async () => {
        const replies = (
          original: string,
          summary: string,
          noted: string,
          switched: string,
          usage: number,
        ): ScriptedReply[] => [
          reply(original),
          calls({ name: "ctx_note", arguments: { source: "s0", summary } }),
          reply(noted),
          reply(switched, { input: usage, output: 1 }),
        ];
        const tokens = (harness: Harness): number => {
          const usage = harness.session.getContextUsage();
          if (usage === undefined) throw new Error("usage missing");
          return usage.tokens;
        };
        const flow = async (
          harness: Harness,
          original: string,
          summary: string,
          noted: string,
          usage: number,
        ): Promise<string> => {
          await harness.session.prompt(`${summary} alpha`);
          await harness.session.prompt(`${summary} note`);
          await harness.session.setModel(scriptedVariantModel(harness.server.url));
          await harness.session.prompt(`${summary} switch`);
          expect(harness.server.requestCount).toBe(4);
          expect(details(findResult(harness.session, "ctx_note")).node).toBe("n0");
          expect(tokens(harness)).toBe(usage);
          const body = serializedBody(harness.server, 3);
          expect(body).toContain(`[n0 | s0]\\n\\n${summary}`);
          expect(count(body, "[n0 | s0]")).toBe(1);
          expect(body).not.toContain(original);
          expect(body).toContain(noted);
          expect(thresholdValues(systemPayload(harness.server, 3))).toEqual(["1", "192,000"]);
          return body;
        };

        const parent = await startHarness([
          ...replies(
            "PARENT_ORIGINAL",
            "parent leaf",
            "PARENT_NOTED",
            "PARENT_SWITCH",
            120_000,
          ),
          reply("PARENT_LATER", { input: 125_000, output: 1 }),
        ]);
        const scout = await startHarness(
          replies("SCOUT_ORIGINAL", "scout leaf", "SCOUT_NOTED", "SCOUT_SWITCH", 130_000),
          childOptions(parent, "Scout"),
        );
        const explore = await startHarness(
          replies("EXPLORE_ORIGINAL", "explore leaf", "EXPLORE_NOTED", "EXPLORE_SWITCH", 140_000),
          childOptions(parent, "Explore"),
        );
        const detail = await startHarness(
          replies("DETAIL_ORIGINAL", "detail leaf", "DETAIL_NOTED", "DETAIL_SWITCH", 150_000),
          childOptions(scout, "Detail", {
            taskDepth: 2,
            parentAgentId: "Scout",
            agentName: "Detail",
          }),
        );

        // All four sessions rebuild under pressure at the same time; each must
        // select and persist only its own tree.
        const [parentBody, scoutBody, exploreBody, detailBody] = await Promise.all([
          flow(parent, "PARENT_ORIGINAL", "parent leaf", "PARENT_NOTED", 120_000),
          flow(scout, "SCOUT_ORIGINAL", "scout leaf", "SCOUT_NOTED", 130_000),
          flow(explore, "EXPLORE_ORIGINAL", "explore leaf", "EXPLORE_NOTED", 140_000),
          flow(detail, "DETAIL_ORIGINAL", "detail leaf", "DETAIL_NOTED", 150_000),
        ]);

        for (const [body, own, others] of [
          [parentBody, "parent leaf", ["scout leaf", "explore leaf", "detail leaf"]],
          [scoutBody, "scout leaf", ["parent leaf", "explore leaf", "detail leaf"]],
          [exploreBody, "explore leaf", ["parent leaf", "scout leaf", "detail leaf"]],
          [detailBody, "detail leaf", ["parent leaf", "scout leaf", "explore leaf"]],
        ] as const) {
          expect(body).toContain(own);
          for (const other of others) expect(body).not.toContain(other);
        }

        await scout.dispose();
        const reopened = await startHarness(
          [reply("SCOUT_REOPENED", { input: 135_000, output: 1 })],
          childOptions(parent, "Scout", { dir: join(parent.dir, "child-Scout-reopened") }),
        );
        await reopened.session.prompt("scout reopened");
        expect(reopened.server.requestCount).toBe(1);
        const reopenedBody = serializedBody(reopened.server, 0);
        expect(reopenedBody).toContain("scout leaf");
        expect(reopenedBody).not.toContain("SCOUT_ORIGINAL");
        expect(reopenedBody).not.toContain("parent leaf");
        expect(reopenedBody).not.toContain("explore leaf");
        expect(reopenedBody).not.toContain("detail leaf");
        expect(count(reopenedBody, "[n0 | s0]")).toBe(1);
        expect(thresholdValues(systemPayload(reopened.server, 0))).toEqual(["1", "192,000"]);
        expect(tokens(reopened)).toBe(135_000);

        await parent.session.prompt("parent later");
        expect(parent.server.requestCount).toBe(5);
        const laterBody = serializedBody(parent.server, 4);
        expect(laterBody).toContain("parent leaf");
        expect(laterBody).not.toContain("PARENT_ORIGINAL");
        expect(laterBody).not.toContain("scout leaf");
        expect(laterBody).not.toContain("detail leaf");
        expect(tokens(parent)).toBe(125_000);
      });
    },
    60_000,
  );

  test(
    "does not intercept /compact in a non-main session",
    async () => {
      const parent = await startHarness([reply("PARENT_READY")]);
      await parent.session.prompt("parent ready");
      const notices: { message: string; type?: "info" | "warning" | "error" }[] = [];
      const interactive = await startHarness([], {
        ...childOptions(parent, "ScoutUi"),
        mode: "tui",
        ui: recordingUi(notices),
      });
      const headless = await startHarness([], childOptions(parent, "ScoutHeadless"));

      for (const child of [interactive, headless]) {
        const runner = child.session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        const branch = JSON.stringify(child.manager.getBranch());
        const result = await runner.emitInput("/compact", undefined, "interactive");
        expect(result.handled).not.toBe(true);
        expect(result.text).toBeUndefined();
        expect(child.server.requestCount).toBe(0);
        expect(JSON.stringify(child.manager.getBranch())).toBe(branch);
      }
      expect(notices).toEqual([]);
    },
    30_000,
  );

  test(
    "side turns reuse the projected main display",
    async () => {
      await withEnv(
        {
          OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0",
          OMP_CONTEXT_THRESHOLD_TOKENS: "1",
        },
        async () => {
          const { session, server } = await startHarness([
            reply("MAIN_ORIGINAL_MARK", { input: 100, output: 1 }),
            calls({ name: "ctx_note", arguments: { source: "s0", summary: "MAIN_SUMMARY_MARK" } }),
            reply("noted", { input: 100, output: 1 }),
            reply("MAIN_SECOND_MARK", { input: 100, output: 1 }),
            reply("SIDE_REPLY", { input: 100, output: 1 }),
            reply("MAIN_THIRD_MARK", { input: 100, output: 1 }),
          ]);

          await session.prompt("alpha");
          await session.prompt("note alpha");
          await session.setModel(scriptedVariantModel(server.url));
          await session.prompt("bravo");
          await session.runEphemeralTurn({ promptText: "SIDE_PROMPT_MARK" });
          await session.prompt("charlie");

          expect(server.requestCount).toBe(6);
          const side = serializedBody(server, 4);
          expect(side).toContain("SIDE_PROMPT_MARK");
          expect(side).toContain("[n0 | s0]\\n\\nMAIN_SUMMARY_MARK");
          expect(side).not.toContain("MAIN_ORIGINAL_MARK");
          expect(markerIds(server, 4)).toEqual([1, 2, 3]);
          expectAppendOnly(server, 3, 4);

          const next = serializedBody(server, 5);
          expect(next).toContain("[n0 | s0]\\n\\nMAIN_SUMMARY_MARK");
          expect(next).not.toContain("MAIN_ORIGINAL_MARK");
          expect(next).not.toContain("SIDE_PROMPT_MARK");
          expect(markerIds(server, 5)).toEqual([1, 2, 3]);
        },
      );
    },
    30_000,
  );

  test(
    "side turns do not advance a subagent's reminders or pressure",
    async () => {
      await withEnv(
        {
          OMP_CONTEXT_REMINDER_STEPS: "3",
          OMP_CONTEXT_THRESHOLD_TOKENS: "1000000",
          OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0",
        },
        async () => {
          const parent = await startHarness([reply("PARENT_READY")]);
          await parent.session.prompt("parent ready");
          const child = await startHarness(
            [
              reply("CHILD_FIRST", { input: 100, output: 1 }),
              calls({ name: "ctx_note", arguments: { source: "s0", summary: "side leaf" } }),
              reply("CHILD_NOTE", { input: 100, output: 1 }),
              reply("SIDE_REPLY", { input: 2_000_000, output: 1 }),
              reply("CHILD_SECOND", { input: 100, output: 1 }),
              reply("CHILD_THIRD", { input: 100, output: 1 }),
              reply("CHILD_FOURTH", { input: 100, output: 1 }),
            ],
            childOptions(parent, "Scout"),
          );

          await child.session.prompt("child alpha");
          await child.session.prompt("child note");
          await child.session.runEphemeralTurn({ promptText: "CHILD_SIDE_PROMPT" });
          await child.session.prompt("child bravo");
          await child.session.prompt("child charlie");
          await child.session.prompt("child delta");

          expect(child.server.requestCount).toBe(7);
          const side = serializedBody(child.server, 3);
          expect(side).toContain("CHILD_SIDE_PROMPT");
          expect(side).toContain("CHILD_FIRST");
          expect(side).not.toContain("<context-reminder>");
          expect(side).not.toContain("<context-rebuilt>");
          expect(reminderTexts(child.server, 3)).toEqual([]);

          const next = serializedBody(child.server, 4);
          expect(next).toContain("CHILD_FIRST");
          expect(next).not.toContain("CHILD_SIDE_PROMPT");
          expect(reminderTexts(child.server, 4)).toEqual([]);
          expect(markerIds(child.server, 4)).toEqual([0, 1, 2]);
          expect(reminderTexts(child.server, 5)).toEqual([]);
          expect(markerIds(child.server, 5)).toEqual([0, 1, 2, 3]);

          const due = reminderTexts(child.server, 6);
          expect(due).toHaveLength(1);
          expect(due[0]).toContain("s1");
          expect(markerIds(child.server, 6)).toEqual([0, 1, 2, 3, 4]);
        },
      );
    },
    30_000,
  );
});

describe("omp extension original selections", () => {
  test(
    "keeps a noncontiguous set of cheap originals under the extra-token budget",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "200" }, async () => {
        const { session, server } = await startHarness(
          [
            reply("OLD_BIG_MARK", { input: 100, output: 5_000 }),
            reply("OLD_SMALL_MARK", { input: 100, output: 1 }),
            reply("NEW_BIG_MARK", { input: 100, output: 5_000 }),
            reply("NEW_SMALL_MARK", { input: 100, output: 1 }),
            calls(
              { name: "ctx_note", arguments: { source: "s0", summary: "old big leaf" } },
              { name: "ctx_note", arguments: { source: "s1", summary: "old small leaf" } },
              { name: "ctx_note", arguments: { source: "s2", summary: "new big leaf" } },
              { name: "ctx_note", arguments: { source: "s3", summary: "new small leaf" } },
            ),
            reply("noted"),
            reply("final"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );

        await session.prompt("first");
        await session.prompt("second");
        await session.prompt("third");
        await session.prompt("fourth");
        await session.prompt("note them");
        expect(server.requestCount).toBe(6);
        const notes = toolResults(session).filter((result) => result.toolName === "ctx_note");
        expect(notes.every((result) => result.isError !== true)).toBe(true);
        expect(notes.map((result) => details(result).node)).toEqual(["n0", "n1", "n2", "n3"]);

        const runner = session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        const requests = server.requestCount;

        await session.prompt("after compact");
        expect(server.requestCount).toBe(requests + 1);
        const body = serializedBody(server, requests);
        expect(body).not.toContain("OLD_BIG_MARK");
        expect(body).not.toContain("NEW_BIG_MARK");
        expect(count(body, "OLD_SMALL_MARK")).toBe(1);
        expect(count(body, "NEW_SMALL_MARK")).toBe(1);
        expect(body).toContain("[n0 | s0]\\n\\nold big leaf");
        expect(body).toContain("[n2 | s2]\\n\\nnew big leaf");
        expect(count(body, "[n0 | s0]")).toBe(1);
        expect(count(body, "[n2 | s2]")).toBe(1);
        const positions = [
          body.indexOf("[n0 | s0]"),
          body.indexOf("OLD_SMALL_MARK"),
          body.indexOf("[n2 | s2]"),
          body.indexOf("NEW_SMALL_MARK"),
        ];
        expect(positions.every((position) => position >= 0)).toBe(true);
        expect(positions).toEqual([...positions].sort((left, right) => left - right));
        expect(markerIds(server, requests).filter((id) => id <= 3)).toEqual([1, 3]);
      });
    },
    60_000,
  );

  test(
    "keeps a newer cheap reply when an older tool result is large",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "100" }, async () => {
        const big = `TOOL_RESULT_SECRET ${"q".repeat(20_000)}`;
        const { session, server } = await startHarness(
          [
            calls({ name: "ctx_zoom", arguments: { target: "g0" } }),
            reply("zoomed cheap", { input: 100, output: 1 }),
            calls(
              { name: "ctx_note", arguments: { source: "s0", summary: "large tool leaf" } },
              { name: "ctx_note", arguments: { source: "s1", summary: "cheap reply leaf" } },
            ),
            reply("saved"),
            reply("final"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );

        await session.prompt(big);
        expect(server.requestCount).toBe(2);
        await session.prompt("save them");
        expect(server.requestCount).toBe(4);
        expect(count(serializedBody(server, 2), "TOOL_RESULT_SECRET")).toBe(2);
        const notes = toolResults(session).filter((result) => result.toolName === "ctx_note");
        expect(notes.every((result) => result.isError !== true)).toBe(true);
        expect(notes.map((result) => details(result).node)).toEqual(["n0", "n1"]);

        const runner = session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        const requests = server.requestCount;

        await session.prompt("after compact");
        expect(server.requestCount).toBe(requests + 1);
        const body = serializedBody(server, requests);
        expect(body).toContain("[n0 | s0]\\n\\nlarge tool leaf");
        expect(count(body, "TOOL_RESULT_SECRET")).toBe(1);
        expect(count(body, "zoomed cheap")).toBe(1);
        expect(count(body, "[n0 | s0]")).toBe(1);
        expect(markerIds(server, requests).filter((id) => id <= 1)).toEqual([1]);
      });
    },
    60_000,
  );

  test(
    "prices reply originals from output usage, not their text length",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const longText = `POST_USAGE_TEXT_MARK ${Array.from({ length: 400 }, (_, index) => `word${index}`).join(" ")}`;
        const { session, server } = await startHarness(
          [
            reply(longText, { input: 100, output: 1 }),
            reply("POST_USAGE_COST_MARK", { input: 100, output: 5_000 }),
            calls(
              { name: "ctx_note", arguments: { source: "s0", summary: "tiny cost leaf" } },
              { name: "ctx_note", arguments: { source: "s1", summary: "large cost leaf" } },
            ),
            reply("saved"),
            reply("final"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );

        await session.prompt("first");
        await session.prompt("second");
        await session.prompt("save");
        expect(server.requestCount).toBe(4);
        const notes = toolResults(session).filter((result) => result.toolName === "ctx_note");
        expect(notes.every((result) => result.isError !== true)).toBe(true);
        expect(notes.map((result) => details(result).node)).toEqual(["n0", "n1"]);

        const runner = session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        const requests = server.requestCount;

        await session.prompt("after compact");
        expect(server.requestCount).toBe(requests + 1);
        const body = serializedBody(server, requests);
        expect(count(body, "POST_USAGE_TEXT_MARK")).toBe(1);
        expect(body).not.toContain("POST_USAGE_COST_MARK");
        expect(body).toContain("[n1 | s1]\\n\\nlarge cost leaf");
        expect(body).not.toContain("[n0 | s0]");
        expect(markerIds(server, requests).filter((id) => id <= 1)).toEqual([0]);
      });
    },
    60_000,
  );

  test(
    "a manual rebuild keeps an already collapsed original collapsed",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const { session, server } = await startHarness(
          [
            reply("BIG_ORIGINAL_MARK", { input: 100, output: 5_000 }),
            reply("SMALL_ORIGINAL_MARK", { input: 100, output: 1 }),
            reply("CHEAP_ORIGINAL_MARK", { input: 100, output: 1 }),
            reply("SECOND_CHEAP_MARK", { input: 100, output: 1 }),
            calls(
              { name: "ctx_note", arguments: { source: "s0", summary: "big frozen leaf" } },
              { name: "ctx_note", arguments: { source: "s1", summary: "small frozen leaf" } },
              { name: "ctx_note", arguments: { source: "s2", summary: "cheap frozen leaf" } },
              { name: "ctx_note", arguments: { source: "s3", summary: "second cheap frozen leaf" } },
            ),
            reply("noted"),
            reply("LATE_CHEAP_MARK", { input: 100, output: 1 }),
            calls({ name: "ctx_note", arguments: { source: "s4", summary: "late leaf" } }),
            reply("late saved"),
            reply("final"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );

        await session.prompt("first");
        await session.prompt("second");
        await session.prompt("third");
        await session.prompt("fourth");
        await session.prompt("note them");
        expect(server.requestCount).toBe(6);
        const firstNotes = toolResults(session).filter(
          (result) => result.toolName === "ctx_note",
        );
        expect(firstNotes.every((result) => result.isError !== true)).toBe(true);
        expect(firstNotes).toHaveLength(4);
        const bigId = String(details(firstNotes[0]!).node);
        const cheapId = String(details(firstNotes[2]!).node);

        const runner = session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        let requests = server.requestCount;

        await session.prompt("late");
        expect(server.requestCount).toBe(requests + 1);
        const collapsed = serializedBody(server, requests);
        expect(collapsed).not.toContain("BIG_ORIGINAL_MARK");
        expect(count(collapsed, "SMALL_ORIGINAL_MARK")).toBe(1);
        expect(count(collapsed, "CHEAP_ORIGINAL_MARK")).toBe(1);
        expect(count(collapsed, "SECOND_CHEAP_MARK")).toBe(1);
        expect(collapsed).toContain(`[${bigId} | s0]\\n\\nbig frozen leaf`);
        expect(collapsed).not.toContain(`[${cheapId} | s2]`);
        expect(markerIds(server, requests).filter((id) => id <= 3)).toEqual([1, 2, 3]);

        await session.prompt("save late");
        expect(server.requestCount).toBe(requests + 3);
        const notes = toolResults(session).filter((result) => result.toolName === "ctx_note");
        expect(notes.every((result) => result.isError !== true)).toBe(true);
        expect(notes).toHaveLength(5);
        const lateId = String(details(notes[4]!).node);

        process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = "1000000";
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        requests = server.requestCount;

        await session.prompt("after compact");
        expect(server.requestCount).toBe(requests + 1);
        const body = serializedBody(server, requests);
        expect(body).not.toContain("BIG_ORIGINAL_MARK");
        expect(count(body, "SMALL_ORIGINAL_MARK")).toBe(1);
        expect(count(body, "CHEAP_ORIGINAL_MARK")).toBe(1);
        expect(count(body, "SECOND_CHEAP_MARK")).toBe(1);
        expect(count(body, "LATE_CHEAP_MARK")).toBe(1);
        expect(body).toContain(`[${bigId} | s0]\\n\\nbig frozen leaf`);
        expect(count(body, `[${bigId} | s0]`)).toBe(1);
        expect(body).not.toContain(`[${cheapId} | s2]`);
        expect(body).not.toContain(`[${lateId} | s4]`);
        expect(markerIds(server, requests).filter((id) => id <= 4)).toEqual([1, 2, 3, 4]);
      });
    },
    60_000,
  );

  test(
    "an automatic rebuild reselects from saved summaries and keeps collapsed originals collapsed",
    async () => {
      await withEnv(
        {
          OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0",
          OMP_CONTEXT_THRESHOLD_TOKENS: "1",
        },
        async () => {
          const pressureText = `PRESSURE_BIG_MARK ${Array.from({ length: 300 }, (_, index) => `pressure${index}`).join(" ")}`;
          const { session, server } = await startHarness(
            [
              reply("AUTO_BIG_MARK", { input: 100, output: 5_000 }),
              reply("AUTO_SMALL_MARK", { input: 100, output: 1 }),
              reply("AUTO_CHEAP_MARK", { input: 100, output: 1 }),
              reply("AUTO_CHEAP_TWO_MARK", { input: 100, output: 1 }),
              calls(
                { name: "ctx_note", arguments: { source: "s0", summary: "auto big leaf" } },
                { name: "ctx_note", arguments: { source: "s1", summary: "auto small leaf" } },
                { name: "ctx_note", arguments: { source: "s2", summary: "auto cheap leaf" } },
                { name: "ctx_note", arguments: { source: "s3", summary: "auto cheap two leaf" } },
              ),
              reply("noted"),
              reply(pressureText, { input: 100, output: 700 }),
              calls(
                { name: "ctx_note", arguments: { source: "s4-5", summary: "auto note leaf" } },
                { name: "ctx_note", arguments: { source: "s6", summary: "pressure leaf" } },
                { name: "ctx_note", arguments: { source: ["n0", "n1"], summary: "auto pair zero" } },
                { name: "ctx_note", arguments: { source: ["n2", "n3"], summary: "auto pair two" } },
                {
                  name: "ctx_note",
                  arguments: { source: ["n4", "n5"], summary: "auto pressure pair" },
                },
                { name: "ctx_rebuild", arguments: {} },
              ),
              reply("after pressure"),
            ],
            { mode: "tui", ui: recordingUi([]) },
          );

          await session.prompt("first");
          await session.prompt("second");
          await session.prompt("third");
          await session.prompt("fourth");
          await session.prompt("note them");
          expect(server.requestCount).toBe(6);

          const runner = session.extensionRunner;
          if (runner === undefined) throw new Error("extension runner missing");
          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);

          process.env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS = "50";
          await session.prompt("pressure");
          await session.prompt("note pressure");
          expect(server.requestCount).toBe(9);
          const notes = toolResults(session).filter((result) => result.toolName === "ctx_note");
          expect(notes.every((result) => result.isError !== true)).toBe(true);
          expect(notes).toHaveLength(9);
          const nodeId = (id: string): string => {
            const found = notes.find((result) => String(details(result).node) === id);
            if (found === undefined) throw new Error(`missing node ${id}`);
            return id;
          };
          const bigId = nodeId("n0");
          const cheapId = nodeId("n2");
          const noteId = nodeId("n4");
          const pressureId = nodeId("n5");
          const before = serializedBody(server, 7);
          expect(before).toContain("PRESSURE_BIG_MARK");
          expect(before).not.toContain(`[${pressureId} | s6]`);

          const body = serializedBody(server, 8);
          expect(body).not.toContain("AUTO_BIG_MARK");
          expect(count(body, "AUTO_SMALL_MARK")).toBe(1);
          expect(count(body, "AUTO_CHEAP_MARK")).toBe(1);
          expect(count(body, "AUTO_CHEAP_TWO_MARK")).toBe(1);
          expect(body).not.toContain("PRESSURE_BIG_MARK");
          expect(body).toContain(`[${bigId} | s0]\\n\\nauto big leaf`);
          expect(body).toContain(`[${noteId} | s4-5]\\n\\nauto note leaf`);
          expect(body).toContain(`[${pressureId} | s6]\\n\\npressure leaf`);
          expect(count(body, `[${bigId} | s0]`)).toBe(1);
          expect(body).not.toContain(`[${cheapId} | s2]`);
          expect(markerIds(server, 8).filter((id) => id <= 6)).toEqual([1, 2, 3]);
        },
      );
    },
    60_000,
  );
});

describe("omp extension demand-driven summaries", () => {
  test(
    "shows only required merges under a low budget and keeps protected users raw",
    async () => {
      await withEnv(
        {
          OMP_CONTEXT_VISIBLE_SUMMARIES: "1",
          OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0",
        },
        async () => {
          const { session, server } = await startHarness(
            [
              reply("FIRST_USER_MARK alpha"),
              reply("SECOND_USER_MARK bravo"),
              reply("THIRD_USER_MARK charlie"),
              reply("FOURTH_USER_MARK delta"),
              calls(
                { name: "ctx_note", arguments: { source: "s0", summary: "leaf zero" } },
                { name: "ctx_note", arguments: { source: "s1", summary: "leaf one" } },
                { name: "ctx_note", arguments: { source: "s2", summary: "leaf two" } },
                { name: "ctx_note", arguments: { source: "s3", summary: "leaf three" } },
              ),
              reply("noted leaves"),
              reply("leaves shown"),
              calls(
                { name: "ctx_note", arguments: { source: ["n0", "n1"], summary: "pair zero" } },
                { name: "ctx_note", arguments: { source: ["n2", "n3"], summary: "pair two" } },
                {
                  name: "ctx_note",
                  arguments: { source: ["n0-1", "n2-3"], summary: "early parent" },
                },
              ),
              reply("pairs noted"),
              calls(
                { name: "ctx_status" },
                { name: "ctx_search", arguments: { keyword: "leaf zero" } },
              ),
              reply("pairs shown"),
              calls({ name: "ctx_note", arguments: { source: ["n0-1", "n2-3"], summary: "root summary" } }),
              reply("root noted"),
              reply("root shown"),
            ],
            { mode: "tui", ui: recordingUi([]) },
          );

          await session.prompt("FIRST_USER_MARK alpha");
          await session.prompt("SECOND_USER_MARK bravo");
          await session.prompt("THIRD_USER_MARK charlie");
          await session.prompt("FOURTH_USER_MARK delta");
          await session.prompt("save leaves");
          expect(server.requestCount).toBe(6);
          const leaves = toolResults(session).filter((result) => result.toolName === "ctx_note");
          expect(leaves.every((result) => result.isError !== true)).toBe(true);
          expect(leaves.map((result) => details(result).node)).toEqual(["n0", "n1", "n2", "n3"]);
          const tokenizer = new Tokenizer(scriptedModel(server.url));
          expect(messageText(leaves[3]!)).toBe(
            `${prompts.success("n3", tokenizer.countTokens("leaf three", "strict"), true)}\n\n` +
              `${prompts.pendingLabel}\n${prompts.merge("n0", "n1")}\n${prompts.merge("n2", "n3")}`,
          );
          expect(
            leaves.slice(0, 3).some((result) => messageText(result).includes(prompts.pendingLabel)),
          ).toBe(false);

          const runner = session.extensionRunner;
          if (runner === undefined) throw new Error("extension runner missing");
          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);

          const leavesAt = server.requestCount;
          await session.prompt("show leaves");
          expect(server.requestCount).toBe(leavesAt + 1);
          const leafBody = serializedBody(server, leavesAt);
          expect(leafBody).toContain("[n0 | s0]\\n\\nleaf zero");
          expect(leafBody).toContain("[n1 | s1]\\n\\nleaf one");
          expect(leafBody).toContain("[n2 | s2]\\n\\nleaf two");
          expect(leafBody).toContain("[n3 | s3]\\n\\nleaf three");
          expect(leafBody).not.toContain("[n0-1 |");

          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          const mergeAt = server.requestCount;
          await session.prompt("merge pairs");
          expect(server.requestCount).toBe(mergeAt + 2);
          const merges = toolResults(session).filter((result) => result.toolName === "ctx_note");
          const early = merges.filter((result) => result.isError === true);
          expect(early).toHaveLength(1);
          expect(messageText(early[0]!)).toBe(prompts.errors.notNeeded);
          expect(
            merges
              .filter((result) => result.isError !== true)
              .map((result) => details(result).node),
          ).toEqual(["n0", "n1", "n2", "n3", "n0-1", "n2-3"]);
          expect(messageText(merges[4]!)).toBe(
            prompts.success("n0-1", tokenizer.countTokens("pair zero", "strict"), true),
          );
          expect(messageText(merges[5]!)).toBe(
            prompts.success("n2-3", tokenizer.countTokens("pair two", "strict"), true),
          );

          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          const pairsAt = server.requestCount;
          await session.prompt("show pairs");
          expect(server.requestCount).toBe(pairsAt + 2);
          const pairBody = serializedBody(server, pairsAt);
          expect(pairBody).toContain("[n0-1 | s0-1]\\n\\npair zero");
          expect(pairBody).toContain("[n2-3 | s2-3]\\n\\npair two");
          expect(pairBody).not.toContain("[n0 | s0]");
          expect(pairBody).not.toContain("[n3 | s3]");
          const status = findResult(session, "ctx_status");
          expect(messageText(status)).toContain(
            `${prompts.pendingLabel}\n${prompts.merge("n0-1", "n2-3")}`,
          );
          expect(messageText(findResult(session, "ctx_search"))).toContain(
            "n0 [summary]: leaf zero",
          );

          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          const rootAt = server.requestCount;
          await session.prompt("merge root");
          expect(server.requestCount).toBe(rootAt + 2);
          const root = findResult(session, "ctx_note");
          expect(root.isError).not.toBe(true);
          expect(details(root).node).toBe("n0-3");
          expect(messageText(root)).toBe(
            prompts.success("n0-3", tokenizer.countTokens("root summary", "strict"), true),
          );

          expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
          const finalAt = server.requestCount;
          await session.prompt("show root");
          expect(server.requestCount).toBe(finalAt + 1);
          const body = serializedBody(server, finalAt);
          expect(body).toContain("[n0-3 | s0-3]\\n\\nroot summary");
          expect(body).not.toContain("[n0-1 |");
          expect(body).not.toContain("[n0 | s0]");
          expect(body).not.toContain("[n1 | s1]");
          expect(body).toContain("FIRST_USER_MARK alpha");
          expect(body).toContain("SECOND_USER_MARK bravo");
          expect(body).toContain("THIRD_USER_MARK charlie");
          expect(body).toContain("FOURTH_USER_MARK delta");
        },
      );
    },
    60_000,
  );
});

describe("omp extension session lifecycle", () => {
  test(
    "leaves native compaction disabled in session settings",
    async () => {
      const { session, dir } = await startHarness([reply("ready")]);
      await session.prompt("ready");
      const rerun = findScopedSettings(dir);
      const scope = rerun ?? session.settings;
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
      expect(enabled).toEqual([]);
    },
    30_000,
  );

  test(
    "releases and restores native compaction when ctx_note is toggled",
    async () => {
      const { session, manager, server, dir } = await startHarness([reply("ready")], {
        mode: "tui",
        ui: recordingUi([]),
      });
      await session.prompt("ready");

      const runner = session.extensionRunner;
      if (runner === undefined) throw new Error("extension runner missing");
      const scope = findScopedSettings(dir) ?? session.settings;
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
      const restorable = ids.filter(
        (id) => id !== "compaction.experimentalContextManagement" && id !== "branchSummary.enabled",
      );
      const enabledSettings = () =>
        ids.filter((id) => lookupSetting(id)?.get(scope) !== false);

      expect(enabledSettings()).toEqual([]);
      const tools = session.getEnabledToolNames();
      await session.setActiveToolsByName(tools.filter((name) => name !== "ctx_note"));

      const requests = server.requestCount;
      expect((await runner.emitInput("/compact", undefined, "interactive")).handled).not.toBe(true);
      expect(server.requestCount).toBe(requests);
      const compactEvent = {
        type: "session_before_compact",
        preparation: {},
        branchEntries: manager.getBranch(),
        signal: new AbortController().signal,
      } as SessionBeforeCompactEvent;
      expect(await runner.emit(compactEvent)).toBeUndefined();
      expect(enabledSettings()).toEqual(restorable);

      await session.setActiveToolsByName([...new Set([...session.getEnabledToolNames(), "ctx_note"])]);
      expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
      expect(server.requestCount).toBe(requests);
      const canceled = await runner.emit(compactEvent);
      expect(canceled?.cancel).toBe(true);
      expect(enabledSettings()).toEqual([]);
    },
    30_000,
  );

  test(
    "a reset boundary hides the old branch from the next request",
    async () => {
      const { session, server } = await startHarness([
        reply("reply zero"),
        reply("reply one"),
      ]);

      await session.prompt("alpha before clear");
      await session.resetSessionContext();
      await session.prompt("bravo after clear");

      expect(server.requestCount).toBe(2);
      expect(userInput(server, 0)).toContain("alpha before clear");
      const second = serializedBody(server, 1);
      expect(second).toContain("bravo after clear");
      expect(second).not.toContain("alpha before clear");
      expect(second).not.toContain("reply zero");
      expect(markerIds(server, 1)).toEqual([]);
    },
    30_000,
  );
});

describe("omp extension artifacts", () => {
  test(
    "a large ctx_zoom spills to a local artifact",
    async () => {
      const { session, server } = await startHarness([
        reply("stored"),
        calls({ name: "ctx_zoom", arguments: { target: "g0" } }),
        reply("done"),
      ]);

      await session.prompt("z".repeat(70_000));
      await session.prompt("spill it");

      expect(server.requestCount).toBe(3);
      const result = findResult(session, "ctx_zoom");
      expect(messageText(result)).toContain("local://");
      expect(messageText(result).length).toBeLessThan(70_000);
    },
    30_000,
  );
});

describe("omp extension codex transport", () => {
  test(
    "emits one marker after a parallel tool batch and replays it on resume",
    async () => {
      const { session, server, manager, dir } = await startHarness(
        [
          {
            items: [
              { type: "reasoning", encrypted: "enc-a" },
              { type: "toolCall", name: "ctx_status", arguments: {} },
              { type: "toolCall", name: "ctx_search", arguments: { keyword: "alpha" } },
            ],
          },
          reply("alpha done"),
          reply("beta done"),
        ],
        { model: "codex" },
      );

      await session.prompt("alpha");
      await session.prompt("beta");

      expect(server.requestCount).toBe(3);
      expect(markerIds(server, 1)).toEqual([0]);
      expect(markerIds(server, 2)).toEqual([0, 1]);

      const items = inputItems(server, 1);
      const outputs = items
        .map((item, position) => ({ item, position }))
        .filter(({ item }) => item.type === "function_call_output");
      expect(outputs).toHaveLength(2);
      const marker = stepMarkers(server, 1)[0];
      if (marker === undefined) throw new Error("step marker missing");
      expect(marker.position).toBeGreaterThan(outputs[0]?.position ?? -1);
      expect(marker.position).toBeGreaterThan(outputs[1]?.position ?? -1);
      expect(serializedBody(server, 1)).toContain("enc-a");
      expect(toolResults(session).filter((result) => result.isError === true)).toEqual([]);

      const sessionFile = manager.getSessionFile();
      if (sessionFile === undefined) throw new Error("session file missing");
      await session.dispose();

      const resumed = await startHarness([reply("gamma done")], {
        model: "codex",
        dir,
        sessionFile,
      });
      await resumed.session.prompt("gamma");
      expect(resumed.server.requestCount).toBe(1);
      expect(markerIds(resumed.server, 0)).toEqual([0, 1, 2]);
      const resumedBody = serializedBody(resumed.server, 0);
      expect(resumedBody).toContain("enc-a");
      expect(resumedBody).toContain("alpha done");
      expect(resumedBody).toContain("beta done");
      expect(
        inputItems(resumed.server, 0).filter((item) => item.type === "function_call_output"),
      ).toHaveLength(2);
      await resumed.dispose();
    },
    60_000,
  );
});

describe("omp extension summary token limits", () => {
  test(
    "rejects overlong notes and revisions while keeping the saved summary",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const longSummary = "overflow ".repeat(summaryTokenLimit + 1).trim();
        const retrySummary = " detail".repeat(summaryTokenLimit);
        const { session, server } = await startHarness(
          [
            reply("alpha reply", { input: 100, output: 5_000 }),
            calls({ name: "ctx_note", arguments: { source: "s0", summary: longSummary } }),
            calls({ name: "ctx_note", arguments: { source: "s0", summary: retrySummary } }),
            calls({ name: "ctx_revise", arguments: { target: "n0", summary: longSummary } }),
            reply("revision rejected"),
            reply("shown"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );

        await session.prompt("alpha");
        await session.prompt("bravo");
        expect(server.requestCount).toBe(5);

        const tokenizer = new Tokenizer(scriptedModel(server.url));
        expect(tokenizer.countTokens(retrySummary, "strict")).toBe(summaryTokenLimit);
        const tokens = tokenizer.countTokens(longSummary, "strict");
        expect(tokens).toBe(summaryTokenLimit + 1);
        const expected = prompts.errors.summaryTooLong(tokens, true);

        const failedNote = findResult(session, "ctx_note", (result) => result.isError === true);
        expect(details(failedNote).error).toBe(expected);
        expect(messageText(failedNote)).toBe(expected);
        expect(messageText(failedNote)).not.toContain("Context error:");
        expect(serializedBody(server, 2)).toContain(expected);

        const saved = findResult(session, "ctx_note", (result) => result.isError !== true);
        expect(details(saved).node).toBe("n0");
        expect(messageText(saved)).toBe(
          prompts.success("n0", tokenizer.countTokens(retrySummary, "strict"), true),
        );

        const failedRevision = findResult(session, "ctx_revise");
        expect(failedRevision.isError).toBe(true);
        expect(details(failedRevision).error).toBe(expected);
        expect(messageText(failedRevision)).toBe(expected);
        expect(messageText(failedRevision)).not.toContain("Context error:");

        const runner = session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        expect(server.requestCount).toBe(5);

        await session.prompt("show");
        expect(server.requestCount).toBe(6);
        const body = serializedBody(server, 5);
        expect(body).toContain(`[n0 | s0]\\n\\n${retrySummary}`);
        expect(count(body, "[n0 | s0]")).toBe(1);
      });
    },
    30_000,
  );
});

describe("omp extension pending summaries", () => {
  test(
    "keeps a gapped summary pending across reads and promotes it after the gap fills",
    async () => {
      const { session, server } = await startHarness([
        reply("ALPHA_RAW"),
        reply("BRAVO_RAW"),
        calls(
          { name: "ctx_note", arguments: { source: "s1", summary: "pending body" } },
          { name: "ctx_status", arguments: {} },
          { name: "ctx_zoom", arguments: { target: "s1" } },
        ),
        calls(
          { name: "ctx_zoom", arguments: { target: "s1" } },
          { name: "ctx_search", arguments: { keyword: "pending body" } },
        ),
        calls(
          { name: "ctx_note", arguments: { source: "s0", summary: "first leaf" } },
          { name: "ctx_status", arguments: {} },
        ),
        reply("FILLED"),
        calls({ name: "ctx_status", arguments: {} }),
        reply("STATUS_DONE"),
      ]);

      await session.prompt("alpha");
      await session.prompt("bravo");
      await session.prompt("stash");
      expect(server.requestCount).toBe(6);

      const tokenizer = new Tokenizer(scriptedModel(server.url));
      const pending = findResult(
        session,
        "ctx_note",
        (result) => details(result).pending === "s1",
      );
      expect(pending.isError).not.toBe(true);
      expect(
        messageText(pending).startsWith(
          prompts.pending("s1", tokenizer.countTokens("pending body", "strict"), true),
        ),
      ).toBe(true);
      expect(messageText(pending)).toContain(prompts.fillGap("s0"));

      const zooms = toolResults(session).filter((result) => result.toolName === "ctx_zoom");
      expect(zooms).toHaveLength(2);
      for (const zoom of zooms) {
        expect(messageText(zoom)).toContain("BRAVO_RAW");
        expect(messageText(zoom)).not.toContain("pending body");
      }
      expect(messageText(findResult(session, "ctx_search"))).toBe(prompts.noResults);

      await session.prompt("status");
      expect(server.requestCount).toBe(8);
      const fill = findResult(
        session,
        "ctx_note",
        (result) => details(result).node === "n0",
      );
      expect(
        messageText(fill).startsWith(
          prompts.success("n0", tokenizer.countTokens("first leaf", "strict"), true),
        ),
      ).toBe(true);
      expect(messageText(fill)).toContain(prompts.automatic("n1", "s1"));
      expect(count(messageText(fill), prompts.automaticLabel)).toBe(1);

      const statuses = toolResults(session).filter(
        (result) => result.toolName === "ctx_status",
      );
      expect(statuses).toHaveLength(3);
      expect(messageText(statuses[0]!)).not.toContain(prompts.pendingSummariesLabel);
      expect(messageText(statuses[0]!)).toContain(`${prompts.nextStepLabel} s0`);
      expect(messageText(statuses[1]!)).toContain(`${prompts.pendingSummariesLabel}\ns1`);
      expect(messageText(statuses[1]!)).toContain(`${prompts.nextLeafLabel} n0`);
      const finalStatus = messageText(statuses[2]!);
      expect(finalStatus).not.toContain(prompts.pendingSummariesLabel);
      expect(finalStatus).toContain(`${prompts.nextStepLabel} s2`);
      expect(finalStatus).toContain(`${prompts.nextLeafLabel} n2`);
    },
    30_000,
  );

  test(
    "applies a pending revision before a same-batch fill promotes it",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const { session, server } = await startHarness(
          [
            reply("ALPHA_RAW"),
            reply("BRAVO_RAW"),
            calls({
              name: "ctx_note",
              arguments: { source: "s1", summary: "pending original" },
            }),
            reply("STORED"),
            calls(
              { name: "ctx_note", arguments: { source: "s0", summary: "fill leaf" } },
              {
                name: "ctx_revise",
                arguments: { target: "s1", summary: "pending revised" },
              },
            ),
            reply("DONE"),
            reply("SHOWN"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );

        await session.prompt("alpha");
        await session.prompt("bravo");
        await session.prompt("stash");
        await session.prompt("fill");
        expect(server.requestCount).toBe(6);

        const tokenizer = new Tokenizer(scriptedModel(server.url));
        const revise = findResult(session, "ctx_revise");
        expect(revise.isError).not.toBe(true);
        expect(details(revise).pending).toBe("s1");
        expect(
          messageText(revise).startsWith(
            prompts.pendingUpdated(
              "s1",
              tokenizer.countTokens("pending revised", "strict"),
              true,
            ),
          ),
        ).toBe(true);

        const note = findResult(
          session,
          "ctx_note",
          (result) => details(result).node === "n0",
        );
        expect(
          messageText(note).startsWith(
            prompts.success("n0", tokenizer.countTokens("fill leaf", "strict"), true),
          ),
        ).toBe(true);

        const writes = toolResults(session).filter(
          (result) =>
            result.toolName === "ctx_note" || result.toolName === "ctx_revise",
        );
        const automatic = writes.filter((result) =>
          messageText(result).includes(prompts.automaticLabel),
        );
        expect(automatic).toHaveLength(1);
        expect(messageText(automatic[0]!)).toContain(prompts.automatic("n1", "s1"));
        expect(count(messageText(automatic[0]!), prompts.automaticLabel)).toBe(1);

        const runner = session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        const rebuiltAt = server.requestCount;
        await session.prompt("show");
        expect(server.requestCount).toBe(rebuiltAt + 1);
        const body = serializedBody(server, rebuiltAt);
        expect(body).toContain("[n0 | s0]\\n\\nfill leaf");
        expect(body).toContain("[n1 | s1]\\n\\npending revised");
        expect(count(body, "[n1 | s1]")).toBe(1);
        const assistantWire = assistantText(server, rebuiltAt);
        expect(assistantWire).not.toContain("ALPHA_RAW");
        expect(assistantWire).not.toContain("BRAVO_RAW");
      });
    },
    30_000,
  );

  test(
    "discards one pending summary with an explicit null and rejects formal deletions",
    async () => {
      const { session, server } = await startHarness([
        reply("ALPHA_RAW"),
        reply("BRAVO_RAW"),
        calls({ name: "ctx_note", arguments: { source: "s1", summary: "delete me" } }),
        reply("STORED"),
        calls(
          { name: "ctx_note", arguments: { source: "s0", summary: "fill leaf" } },
          { name: "ctx_revise", arguments: { target: "s1", summary: null } },
        ),
        reply("DELETED"),
        calls({ name: "ctx_note", arguments: { source: "s1", summary: "after delete" } }),
        reply("REFILLED"),
        calls(
          { name: "ctx_revise", arguments: { target: "n0", summary: null } },
          { name: "ctx_revise", arguments: { target: "s0-1", summary: null } },
        ),
        reply("REJECTED"),
      ]);

      await session.prompt("alpha");
      await session.prompt("bravo");
      await session.prompt("stash");
      await session.prompt("delete");
      await session.prompt("refill");
      await session.prompt("reject");
      expect(server.requestCount).toBe(10);

      const tokenizer = new Tokenizer(scriptedModel(server.url));
      const deletion = findResult(
        session,
        "ctx_revise",
        (result) => details(result).discarded === "s1",
      );
      expect(deletion.isError).not.toBe(true);
      expect(messageText(deletion).startsWith(prompts.discarded("s1"))).toBe(true);
      expect(messageText(deletion)).not.toContain(prompts.automaticLabel);

      const fill = findResult(
        session,
        "ctx_note",
        (result) => details(result).node === "n0",
      );
      expect(messageText(fill)).toBe(
        prompts.success("n0", tokenizer.countTokens("fill leaf", "strict"), true),
      );

      const refill = findResult(
        session,
        "ctx_note",
        (result) => details(result).node === "n1",
      );
      expect(refill.isError).not.toBe(true);
      expect(
        messageText(refill).startsWith(
          prompts.success("n1", tokenizer.countTokens("after delete", "strict"), true),
        ),
      ).toBe(true);
      expect(messageText(refill)).not.toContain(prompts.automaticLabel);

      const formal = findResult(
        session,
        "ctx_revise",
        (result) => messageText(result).includes(prompts.errors.formalDelete("n0")),
      );
      expect(formal.isError).toBe(true);
      expect(messageText(formal)).not.toContain("Context error:");

      const missing = findResult(
        session,
        "ctx_revise",
        (result) => messageText(result).includes(prompts.errors.pendingMissing("s0-1")),
      );
      expect(missing.isError).toBe(true);
      expect(messageText(missing)).not.toContain("Context error:");
    },
    30_000,
  );

  test(
    "rejects a missing summary without discarding and keeps the batch snapshot",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const { session, server } = await startHarness(
          [
            reply("ALPHA_RAW"),
            reply("BRAVO_RAW"),
            calls({
              name: "ctx_note",
              arguments: { source: "s1", summary: "pending editable" },
            }),
            reply("STORED"),
            calls(
              { name: "ctx_revise", arguments: { target: "s1" } },
              { name: "ctx_revise", arguments: { summary: "missing target" } },
              { name: "ctx_note", arguments: { source: "s3", summary: "valid sibling" } },
              { name: "ctx_status", arguments: {} },
              { name: "ctx_zoom", arguments: { target: "s1" } },
            ),
            reply("DONE"),
            calls({
              name: "ctx_revise",
              arguments: { target: "s1", summary: "edited after rejection" },
            }),
            reply("EDITED"),
            calls({ name: "ctx_note", arguments: { source: "s0", summary: "fill now" } }),
            reply("FILLED"),
            reply("SHOWN"),
          ],
          { mode: "tui", ui: recordingUi([]) },
        );

        await session.prompt("alpha");
        await session.prompt("bravo");
        await session.prompt("stash");
        expect(server.requestCount).toBe(4);
        await session.prompt("invalid");
        expect(server.requestCount).toBe(6);

        const rejected = toolResults(session).filter(
          (result) => result.toolName === "ctx_revise" && result.isError === true,
        );
        expect(rejected).toHaveLength(2);
        for (const result of rejected) {
          expect(messageText(result).length).toBeGreaterThan(0);
        }

        const sibling = findResult(
          session,
          "ctx_note",
          (result) => details(result).pending === "s3",
        );
        expect(sibling.isError).not.toBe(true);

        const status = findResult(session, "ctx_status");
        expect(messageText(status)).toContain(`${prompts.pendingSummariesLabel}\ns1`);
        expect(messageText(status)).not.toContain("s3");
        expect(messageText(status)).toContain(`${prompts.nextLeafLabel} n0`);

        const zoom = findResult(session, "ctx_zoom");
        expect(messageText(zoom)).toContain("BRAVO_RAW");
        expect(messageText(zoom)).not.toContain("pending editable");

        await session.prompt("edit");
        expect(server.requestCount).toBe(8);
        const edit = findResult(
          session,
          "ctx_revise",
          (result) => result.isError !== true,
        );
        expect(details(edit).pending).toBe("s1");
        const tokenizer = new Tokenizer(scriptedModel(server.url));
        expect(
          messageText(edit).startsWith(
            prompts.pendingUpdated(
              "s1",
              tokenizer.countTokens("edited after rejection", "strict"),
              true,
            ),
          ),
        ).toBe(true);

        await session.prompt("fill");
        expect(server.requestCount).toBe(10);
        const fill = findResult(
          session,
          "ctx_note",
          (result) => details(result).node === "n0",
        );
        expect(messageText(fill)).toContain(prompts.automatic("n1", "s1"));

        const runner = session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        const rebuiltAt = server.requestCount;
        await session.prompt("show");
        expect(server.requestCount).toBe(rebuiltAt + 1);
        const body = serializedBody(server, rebuiltAt);
        expect(body).toContain("[n0 | s0]\\n\\nfill now");
        expect(body).toContain("[n1 | s1]\\n\\nedited after rejection");
        expect(count(body, "[n1 | s1]")).toBe(1);
        const assistantWire = assistantText(server, rebuiltAt);
        expect(assistantWire).not.toContain("ALPHA_RAW");
        expect(assistantWire).not.toContain("BRAVO_RAW");
      });
    },
    60_000,
  );

  test(
    "displaces a pending summary when a later response fills across it",
    async () => {
      const { session, server } = await startHarness([
        calls({ name: "ctx_status", arguments: {} }),
        calls({ name: "ctx_status", arguments: {} }),
        calls({ name: "ctx_status", arguments: {} }),
        calls({ name: "ctx_note", arguments: { source: "s1", summary: "displace me" } }),
        reply("BUILT"),
        calls({ name: "ctx_note", arguments: { source: "s0-2", summary: "wide leaf" } }),
        reply("WIDE"),
        calls({ name: "ctx_status", arguments: {} }),
        reply("STATUS_DONE"),
      ]);

      await session.prompt("build");
      await session.prompt("mask");
      await session.prompt("status");
      expect(server.requestCount).toBe(9);

      const tokenizer = new Tokenizer(scriptedModel(server.url));
      const pending = findResult(
        session,
        "ctx_note",
        (result) => details(result).pending === "s1",
      );
      expect(pending.isError).not.toBe(true);

      const wide = findResult(
        session,
        "ctx_note",
        (result) => details(result).node === "n0",
      );
      expect(wide.isError).not.toBe(true);
      expect(
        messageText(wide).startsWith(
          prompts.success("n0", tokenizer.countTokens("wide leaf", "strict"), true),
        ),
      ).toBe(true);
      expect(messageText(wide)).toContain(prompts.displaced("s1"));
      expect(messageText(wide)).not.toContain(prompts.automaticLabel);

      const status = messageText(findResult(session, "ctx_status"));
      expect(status).not.toContain(prompts.pendingSummariesLabel);
      expect(status).toContain(`${prompts.nextStepLabel} s3`);
      expect(status).toContain(`${prompts.nextLeafLabel} n1`);
    },
    30_000,
  );

  test(
    "attaches the failed batch report to its last call without storing its range",
    async () => {
      const { session, server } = await startHarness([
        reply("ALPHA_RAW"),
        reply("BRAVO_RAW"),
        reply("CHARLIE_RAW"),
        calls(
          { name: "ctx_note", arguments: { source: "s2", summary: "pending survives" } },
          { name: "ctx_note", arguments: { source: "s0-1", summary: "crosses user" } },
        ),
        reply("REPORTED"),
      ]);

      await session.prompt("alpha");
      await session.prompt("bravo");
      await session.prompt("charlie");
      await session.prompt("stash");
      expect(server.requestCount).toBe(5);

      const tokenizer = new Tokenizer(scriptedModel(server.url));
      const pending = findResult(
        session,
        "ctx_note",
        (result) => details(result).pending === "s2",
      );
      expect(messageText(pending)).toBe(
        prompts.pending("s2", tokenizer.countTokens("pending survives", "strict"), true),
      );

      const failed = findResult(
        session,
        "ctx_note",
        (result) =>
          messageText(result).includes(
            prompts.errors.userBoundary([1], "s0-1", ["s0", "s1"]),
          ),
      );
      expect(failed.isError).toBe(true);
      expect(messageText(failed)).toContain(prompts.fillGaps(["s0", "s1"]));
      expect(messageText(failed)).not.toContain("Context error:");
    },
    30_000,
  );

  test(
    "keeps a pending summary across a reopen and rebuild, then promotes it",
    async () => {
      await withEnv({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: "0" }, async () => {
        const first = await startHarness([
          reply("ALPHA_RAW"),
          reply("BRAVO_RAW"),
          calls({
            name: "ctx_note",
            arguments: { source: "s1", summary: "PERSISTED_BODY_MARK" },
          }),
          reply("STORED"),
        ]);
        await first.session.prompt("alpha");
        await first.session.prompt("bravo");
        await first.session.prompt("stash");
        expect(first.server.requestCount).toBe(4);
        const stored = findResult(first.session, "ctx_note");
        expect(details(stored).pending).toBe("s1");

        const sessionFile = first.manager.getSessionFile();
        if (sessionFile === undefined) throw new Error("session file missing");
        await first.session.dispose();

        const resumed = await startHarness(
          [
            reply("SHOWN"),
            calls({ name: "ctx_note", arguments: { source: "s0", summary: "after reopen" } }),
            reply("REOPENED"),
            reply("SHOWN_AGAIN"),
          ],
          { dir: first.dir, sessionFile, mode: "tui", ui: recordingUi([]) },
        );

        const runner = resumed.session.extensionRunner;
        if (runner === undefined) throw new Error("extension runner missing");
        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        await resumed.session.prompt("show");
        expect(resumed.server.requestCount).toBe(1);
        const pendingBody = serializedBody(resumed.server, 0);
        expect(pendingBody).toContain("BRAVO_RAW");
        expect(pendingBody).not.toContain("[n1 | s1]");
        expect(pendingBody).not.toContain("[n0 | s0]");

        await resumed.session.prompt("fill");
        expect(resumed.server.requestCount).toBe(3);
        const fill = findResult(
          resumed.session,
          "ctx_note",
          (result) => details(result).node === "n0",
        );
        expect(fill.isError).not.toBe(true);
        expect(messageText(fill)).toContain(prompts.automatic("n1", "s1"));

        expect((await runner.emitInput("/compact", undefined, "interactive")).handled).toBe(true);
        await resumed.session.prompt("show again");
        expect(resumed.server.requestCount).toBe(4);
        const promotedBody = serializedBody(resumed.server, 3);
        expect(promotedBody).toContain("[n0 | s0]\\n\\nafter reopen");
        expect(promotedBody).toContain("[n1 | s1]\\n\\nPERSISTED_BODY_MARK");
        expect(count(promotedBody, "[n1 | s1]")).toBe(1);
        expect(promotedBody).not.toContain("ALPHA_RAW");
        expect(promotedBody).not.toContain("BRAVO_RAW");
      });
    },
    60_000,
  );

  test(
    "declares target and summary as required ctx_revise inputs on the wire",
    async () => {
      const toolFor = (bodyText: string): Record<string, unknown> => {
        const body: unknown = JSON.parse(bodyText);
        if (!isRecord(body) || !Array.isArray(body.tools)) {
          throw new Error("missing wire tools");
        }
        const tool = body.tools.find(
          (entry: unknown) => isRecord(entry) && entry.name === "ctx_revise",
        );
        if (!isRecord(tool)) throw new Error("missing ctx_revise tool");
        return tool;
      };

      for (const model of ["base", "loose"] as const) {
        const { session, server, dispose } = await startHarness([reply("schema checked")], {
          model,
        });
        try {
          await session.prompt("schema");
          const tool = toolFor(serializedBody(server, 0));
          const parameters = tool.parameters;
          if (!isRecord(parameters)) throw new Error("missing ctx_revise parameters");
          const properties = isRecord(parameters.properties) ? parameters.properties : {};
          const required = Array.isArray(parameters.required) ? parameters.required : [];
          expect(required).toEqual(expect.arrayContaining(["target", "summary"]));
          expect(Object.keys(properties)).toEqual(
            expect.arrayContaining(["target", "summary"]),
          );
          expect(properties).not.toHaveProperty("node");
          if (model === "loose") expect(tool.strict).toBeUndefined();
        } finally {
          await dispose();
        }
      }
    },
    60_000,
  );
});
