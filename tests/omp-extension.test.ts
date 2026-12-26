import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
} from "@oh-my-pi/pi-coding-agent";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { prompts } from "../src/prompts.ts";
import {
  ScriptedResponsesServer,
  scriptedCodexModel,
  scriptedModel,
  scriptedVariantModel,
  type ScriptedReply,
} from "./fixtures/responses-server.ts";

const REPO = join(import.meta.dir, "..");
type HarnessSession = AgentSession;
type Cleanup = () => Promise<void>;
const cleanups: Cleanup[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

type HarnessModel = "base" | "codex";
type HarnessOptions = {
  model?: HarnessModel;
  dir?: string;
  sessionFile?: string;
  mode?: ExtensionMode;
  ui?: ExtensionUIContext;
};
type Harness = {
  session: HarnessSession;
  manager: SessionManager;
  server: ScriptedResponsesServer;
  dir: string;
  dispose: () => Promise<void>;
};

function modelFor(kind: HarnessModel, url: string) {
  return kind === "codex" ? scriptedCodexModel(url) : scriptedModel(url);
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
        : await SessionManager.open(options.sessionFile);
    const created = await createAgentSession({
      cwd: dir,
      agentDir: join(dir, "agent"),
      sessionManager: manager,
      authStorage,
      bindProcessState: false,
      model: modelFor(options.model ?? "base", server.url),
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

const reply = (text: string, input?: number): ScriptedReply => ({
  items: [{ type: "text", text }],
  ...(input === undefined ? {} : { usage: { input } }),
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
          arguments: { node: "n0", summary: "leaf zero revised" },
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

      const [firstLeaf, secondLeaf] = toolResults(session).filter(
        (result) => result.toolName === "ctx_note" && details(result).node !== "n0-1",
      );
      if (firstLeaf === undefined || secondLeaf === undefined) {
        throw new Error("leaf ctx_note results missing");
      }
      expect(firstLeaf.isError).not.toBe(true);
      expect(details(firstLeaf).node).toBe("n0");
      expect(messageText(firstLeaf)).toContain(prompts.success("n0"));
      expect(messageText(firstLeaf)).not.toContain("n0-1");
      expect(secondLeaf.isError).not.toBe(true);
      expect(details(secondLeaf).node).toBe("n1");
      expect(messageText(secondLeaf)).toContain(prompts.success("n1"));
      expect(messageText(secondLeaf)).toContain("n0-1");

      const merge = findResult(session, "ctx_note", (result) => details(result).node === "n0-1");
      expect(merge.isError).not.toBe(true);
      expect(messageText(merge)).toContain(prompts.success("n0-1"));
      expect(details(merge).node).toBe("n0-1");

      const revision = findResult(session, "ctx_revise");
      expect(revision.isError).not.toBe(true);
      expect(messageText(revision)).toContain(prompts.revised("n0"));
      expect(messageText(revision)).toContain("n0-1");
      expect(messageText(revision)).toContain("merged zero-one");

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
      expect(messageText(searched)).toMatch(/\bg2\b/);

      const status = findResult(session, "ctx_status");
      expect(messageText(status)).toContain(prompts.nextLeafLabel);
      expect(messageText(status)).toContain("n2");

      const final = serializedBody(server, 8);
      expect(final).toContain("alpha done");
      expect(final).toContain("bravo done");
      expect(final).not.toContain("[n0-1 | s0-3]");
    },
    30_000,
  );

  test(
    "reports invalid ranges, duplicates, gaps and still applies valid calls",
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

      const crossing = findResult(
        session,
        "ctx_note",
        (result) => messageText(result).includes(prompts.errors.userBoundary),
      );
      expect(crossing.isError).toBe(true);
      const orphan = findResult(
        session,
        "ctx_note",
        (result) => messageText(result).includes(prompts.errors.missingChildren),
      );
      expect(orphan.isError).toBe(true);

      const duplicate = findResult(
        session,
        "ctx_note",
        (result) => messageText(result).includes(prompts.errors.overlap),
      );
      expect(duplicate.isError).toBe(true);

      const first = findResult(session, "ctx_note", (result) => details(result).node === "n0");
      expect(first.isError).not.toBe(true);
      expect(messageText(first)).toContain(prompts.success("n0"));

      const gap = findResult(
        session,
        "ctx_note",
        (result) => messageText(result).includes(prompts.errors.gap),
      );
      expect(gap.isError).toBe(true);

      const second = findResult(session, "ctx_note", (result) => details(result).node === "n1");
      expect(second.isError).not.toBe(true);
      expect(messageText(second)).toContain(prompts.success("n1"));
      expect(messageText(second)).toContain("n0-1");

      const final = serializedBody(server, 6);
      expect(final).toContain("alpha reply");
      expect(final).toContain("bravo reply");
      expect(final).toContain("charlie");
      expect(count(final, "crosses user")).toBe(1);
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
    "rebuilds only after a successful compression under usage pressure",
    async () => {
      const previousSteps = process.env.OMP_CONTEXT_RECENT_STEPS;
      const previousTokens = process.env.OMP_CONTEXT_THRESHOLD_TOKENS;
      process.env.OMP_CONTEXT_RECENT_STEPS = "0";
      process.env.OMP_CONTEXT_THRESHOLD_TOKENS = "1";
      try {
        const { session, server } = await startHarness([
          reply("reply zero", 200_000),
          reply("reply one", 200_000),
          calls({ name: "ctx_note", arguments: { source: "s99", summary: "bad" } }),
          calls({ name: "ctx_note", arguments: { source: "s0", summary: "leaf zero" } }),
          reply("done", 200_000),
        ]);

        await session.prompt("alpha");
        await session.prompt("beta");
        await session.prompt("gamma");

        expect(server.requestCount).toBe(5);
        expect(markerIds(server, 0)).toEqual([]);
        expect(markerIds(server, 1)).toEqual([0]);
        expect(markerIds(server, 2)).toEqual([0, 1]);

        const pressureDelivered =
          serializedBody(server, 1).includes(prompts.pressureHint) ||
          serializedBody(server, 2).includes(prompts.pressureHint);
        expect(pressureDelivered).toBe(true);

        const failedBatch = serializedBody(server, 3);
        expect(failedBatch).toContain("reply zero");
        expect(markerIds(server, 3)).toEqual([0, 1, 2]);
        const invalid = findResult(session, "ctx_note", (result) => result.isError === true);
        expect(messageText(invalid)).toContain("s99");

        const rebuilt = serializedBody(server, 4);
        expect(rebuilt).not.toContain("reply zero");
        expect(rebuilt).toContain("reply one");
        expect(rebuilt).toContain("leaf zero");
        expect(count(rebuilt, "[n0 | s0]")).toBe(1);
        expect(count(rebuilt, "reply one")).toBe(1);
        expect(markerIds(server, 4)).toEqual([1, 2, 3]);
        expect(markerIds(server, 4)).not.toContain(0);
        expect(rebuilt).toContain("[n0 | s0]");
      } finally {
        if (previousSteps === undefined) delete process.env.OMP_CONTEXT_RECENT_STEPS;
        else process.env.OMP_CONTEXT_RECENT_STEPS = previousSteps;
        if (previousTokens === undefined) delete process.env.OMP_CONTEXT_THRESHOLD_TOKENS;
        else process.env.OMP_CONTEXT_THRESHOLD_TOKENS = previousTokens;
      }
    },
    30_000,
  );

  test(
    "rebuilds on a model switch but not on a same-model resume",
    async () => {
      const previousSteps = process.env.OMP_CONTEXT_RECENT_STEPS;
      process.env.OMP_CONTEXT_RECENT_STEPS = "0";
      try {
        const first = await startHarness([
          {
            items: [
              { type: "reasoning", encrypted: "enc-switch" },
              { type: "text", text: "alpha reply" },
            ],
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
              arguments: { node: "n0", summary: "switch summary revised" },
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
        const revised = findResult(sameModel.session, "ctx_revise");
        expect(revised.isError).not.toBe(true);
        expect(messageText(revised)).toContain(prompts.revised("n0"));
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
        if (previousSteps === undefined) delete process.env.OMP_CONTEXT_RECENT_STEPS;
        else process.env.OMP_CONTEXT_RECENT_STEPS = previousSteps;
      }
    },
    60_000,
  );
});

describe("omp extension manual compaction", () => {
  test(
    "bare /compact rebuilds once and the next request follows it",
    async () => {
      const previousSteps = process.env.OMP_CONTEXT_RECENT_STEPS;
      process.env.OMP_CONTEXT_RECENT_STEPS = "0";
      try {
        const ui: { message: string; type?: "info" | "warning" | "error" }[] = [];
        const notices: { level: "info" | "warning" | "error"; message: string }[] = [];
        const { session, manager, server } = await startHarness(
          [
            calls({ name: "ctx_status" }),
            reply("alpha done", 180_000),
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
        const expectedNotice = prompts.rebuilt(rebuiltUsage.tokens, rebuiltUsage.contextWindow);
        expect(
          notices.slice(noticesBefore).filter((notice) => notice.message === expectedNotice),
        ).toHaveLength(1);

        // The saved selection wins over the changed policy on the next request.
        process.env.OMP_CONTEXT_RECENT_STEPS = "50";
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

        // Real usage replaces the rebuild estimate without selecting again.
        const restoredUsage = session.getContextUsage();
        if (restoredUsage === undefined) throw new Error("usage missing");
        const restoredBreakdown = await session.getContextBreakdown();
        if (restoredBreakdown === undefined) throw new Error("breakdown missing");
        expect(restoredUsage.tokens).toBe(120_000);
        expect(restoredBreakdown.usedTokens).toBe(120_000);

        process.env.OMP_CONTEXT_RECENT_STEPS = "0";
        const reissue = await runner.emitInput("/compact", undefined, "interactive");
        expect(reissue.handled).toBe(true);
        expect(server.requestCount).toBe(requests + 1);
        const reissuedUsage = session.getContextUsage();
        if (reissuedUsage === undefined) throw new Error("usage missing");
        const reissuedBreakdown = await session.getContextBreakdown();
        if (reissuedBreakdown === undefined) throw new Error("breakdown missing");
        expect(reissuedUsage.tokens).toBeLessThan(restoredUsage.tokens);
        expect(reissuedBreakdown.usedTokens).toBe(reissuedUsage.tokens);
      } finally {
        if (previousSteps === undefined) delete process.env.OMP_CONTEXT_RECENT_STEPS;
        else process.env.OMP_CONTEXT_RECENT_STEPS = previousSteps;
      }
    },
    60_000,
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
      expect(ui.at(-1)).toEqual({ message: prompts.blocked, type: "warning" });

      const shake = await runner.emitInput("/shake", undefined, "interactive");
      expect(shake.handled).toBe(true);
      expect(ui.at(-1)).toEqual({ message: prompts.blocked, type: "warning" });

      const withArgs = await runner.emitInput("/compact focus", undefined, "interactive");
      expect(withArgs.handled).toBe(true);
      expect(ui.at(-1)).toEqual({ message: prompts.blocked, type: "warning" });

      const compactMode = await runner.emitInput("/compact:deep", undefined, "interactive");
      expect(compactMode.handled).toBe(true);
      expect(ui.at(-1)).toEqual({ message: prompts.blocked, type: "warning" });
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
        expect(ui.at(-1)).toEqual({ message: prompts.compactBusy, type: "warning" });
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
      const previousSteps = process.env.OMP_CONTEXT_RECENT_STEPS;
      process.env.OMP_CONTEXT_RECENT_STEPS = "0";
      try {
        const first = await startHarness(
          [
            calls({ name: "ctx_status" }),
            reply("alpha done"),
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

        const resumed = await startHarness([reply("resume done")], {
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
        await resumed.session.dispose();
      } finally {
        if (previousSteps === undefined) delete process.env.OMP_CONTEXT_RECENT_STEPS;
        else process.env.OMP_CONTEXT_RECENT_STEPS = previousSteps;
      }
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
