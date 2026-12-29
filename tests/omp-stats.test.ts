import { afterEach, describe, expect, test } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { contextStatistics } from "../packages/omp/src/statistics.ts";
import { registerStats } from "../packages/omp/src/stats.ts";
import { ompPrompts } from "../packages/omp/src/prompts.ts";
import {
  assistantEntry,
  chain,
  compactionEntry,
  resetEntry,
  textBlock,
  toolCall,
  toolEntry,
  userEntry,
} from "./fixtures/session.ts";

let tokenizer: Tokenizer | undefined;

function tokenCount(text: string): number {
  tokenizer ??= new Tokenizer();
  return tokenizer.countTokens(text);
}

function usage(input: number, cacheRead: number, cacheWrite: number) {
  return {
    input,
    output: 0,
    cacheRead,
    cacheWrite,
    totalTokens: input + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function note(id: string, summary: string) {
  return toolCall(id, "ctx_note", { source: "s0", summary });
}

function revise(id: string, summary: string | null, target = "n0") {
  return toolCall(id, "ctx_revise", { target, summary });
}

describe("context statistics", () => {
  test("counts only summary bodies from ctx_note and ctx_revise", () => {
    const first = "first summary body";
    const second = "second revised summary body";
    const third = "third summary body";
    const entries = chain([
      userEntry("please compress"),
      assistantEntry([
        textBlock("I will save this stretch."),
        note("a", first),
        toolCall("b", "ctx_zoom", { source: "s0" }),
        toolCall("c", "ctx_search", { keyword: "first" }),
      ]),
      toolEntry("a", "ctx_note", `saved: ${first}`),
      assistantEntry([revise("d", second), note("e", third)]),
    ]);

    expect(contextStatistics(entries).tokens).toBe(
      tokenCount(first) + tokenCount(second) + tokenCount(third),
    );
  });

  test("ignores malformed summaries, non-assistant entries, and other tools", () => {
    const entries = chain([
      assistantEntry([
        toolCall("a", "ctx_note", { source: "s0" }),
        toolCall("b", "ctx_note", { source: "s0", summary: 42 }),
        toolCall("c", "ctx_note", { source: "s0", summary: "" }),
        toolCall("d", "ctx_zoom", { summary: "not a compression summary" }),
        toolCall("f", "ctx_revise", { target: "s13-20", summary: null }),
      ]),
      assistantEntry([note("e", "counted once")]),
      toolEntry("e", "ctx_note", "ignored tool result body"),
      userEntry("ignored user body"),
    ]);

    expect(contextStatistics(entries).tokens).toBe(tokenCount("counted once"));
  });

  test("counts a failed call and its rewritten duplicate separately", () => {
    const body = "the same attempted summary";
    const entries = chain([
      assistantEntry([note("a", body)]),
      toolEntry("a", "ctx_note", "Summary is too long.", { isError: true }),
      assistantEntry([note("b", body)]),
      toolEntry("b", "ctx_note", "saved"),
    ]);

    expect(contextStatistics(entries).tokens).toBe(2 * tokenCount(body));
  });

  test("keeps both counters across a native compaction", () => {
    const old = "summary before compaction";
    const kept = "summary after compaction";
    const entries = chain([
      assistantEntry([note("a", old)], { usage: usage(100, 900, 0) }),
      userEntry("later"),
      compactionEntry("compacted", "m-0"),
      assistantEntry([note("b", kept)], { usage: usage(10, 30, 10) }),
    ]);

    expect(contextStatistics(entries)).toEqual({
      tokens: tokenCount(old) + tokenCount(kept),
      hitRate: 930 / 1050,
    });
  });

  test("starts both counters after a reset boundary", () => {
    const entries = chain([
      assistantEntry([note("a", "before reset")], { usage: usage(1, 1, 1) }),
      resetEntry(),
      assistantEntry([note("b", "after reset")], { usage: usage(5, 15, 0) }),
    ]);

    expect(contextStatistics(entries)).toEqual({
      tokens: tokenCount("after reset"),
      hitRate: 0.75,
    });
  });

  test("uses the last reset, never compaction, as the window start", () => {
    const entries = chain([
      assistantEntry([note("a", "before reset")], { usage: usage(100, 100, 0) }),
      resetEntry(),
      assistantEntry([note("b", "between reset and compaction")], { usage: usage(5, 15, 0) }),
      compactionEntry("compacted", "m-0"),
      assistantEntry([note("c", "after compaction")], { usage: usage(5, 5, 0) }),
    ]);

    expect(contextStatistics(entries)).toEqual({
      tokens: tokenCount("between reset and compaction") + tokenCount("after compaction"),
      hitRate: 20 / 30,
    });
  });

  test("sums prompt-cache buckets in the active window", () => {
    const entries = chain([
      assistantEntry([], { usage: usage(10, 40, 5) }),
      assistantEntry([], { usage: usage(20, 0, 5) }),
    ]);

    expect(contextStatistics(entries)).toEqual({
      tokens: 0,
      hitRate: 40 / 80,
    });
  });

  test("reports zero when cache reads are zero but prompt tokens were billed", () => {
    const entries = chain([
      assistantEntry([], { usage: usage(10, 0, 5) }),
      assistantEntry([], { usage: usage(0, 0, 0) }),
    ]);

    expect(contextStatistics(entries).hitRate).toBe(0);
  });

  test("reports unknown cache rate when the branch has no prompt-token denominator", () => {
    const entries = chain([
      assistantEntry([], { usage: usage(0, 0, 0) }),
      assistantEntry([], { usage: undefined }),
    ]);

    expect(contextStatistics(entries).hitRate).toBeUndefined();
  });

  test("reports zero compression and unknown cache rate for an empty branch", () => {
    expect(contextStatistics([])).toEqual({ tokens: 0, hitRate: undefined });
  });
});

type Notice = { message: string; type?: "info" | "warning" | "error" };
type Key = { id: string; kind: string; raw: string };
type KeyHandler = (key: Key) => boolean;
type EventHandler = (event: never, ctx: ExtensionContext) => unknown;

function fakeManager(entries: readonly SessionEntry[], sessionId = "main") {
  return {
    getBranch: () => entries,
    getSessionId: () => sessionId,
  };
}

function fakeUi(notices: Notice[], editor: { text: string }, withComposer = true) {
  let onKey: KeyHandler | undefined;
  const ui = {
    notify: (message: string, type?: "info" | "warning" | "error") => {
      notices.push({ message, type });
    },
    ...(withComposer
      ? {
          composer: {
            addKeyHandler: (handler: KeyHandler) => {
              onKey = handler;
              return () => {
                if (onKey === handler) onKey = undefined;
              };
            },
          },
        }
      : {}),
    getEditorText: () => editor.text,
    setEditorText: (text: string) => {
      editor.text = text;
    },
  } as unknown as ExtensionUIContext;
  return {
    ui,
    key: (key: Key = { id: "enter", kind: "press", raw: "\r" }) => onKey?.(key) ?? false,
    installed: () => onKey !== undefined,
  };
}

function mainContextWithUi(
  entries: readonly SessionEntry[],
  ui: ExtensionUIContext,
  kind: "main" | "sub" = "main",
): ExtensionContext {
  return {
    sessionManager: fakeManager(entries),
    ui,
    agent: { kind, id: kind, name: kind, depth: kind === "main" ? 0 : 1 },
    mode: "tui",
    hasUI: true,
  } as unknown as ExtensionContext;
}

function fakeMainContext(
  entries: readonly SessionEntry[],
  notices: Notice[],
  editor: { text: string },
  options: { ui?: ExtensionUIContext; composer?: boolean; agentKind?: "main" | "sub" } = {},
) {
  const terminal = options.ui
    ? { ui: options.ui, key: () => false, installed: () => false }
    : fakeUi(notices, editor, options.composer ?? true);
  return {
    ctx: mainContextWithUi(entries, terminal.ui, options.agentKind ?? "main"),
    terminal,
  };
}

function fakeApi() {
  const handlers = new Map<string, EventHandler>();
  const tools: string[] = [];
  const sent: string[] = [];
  const api = {
    on: (name: string, handler: EventHandler) => {
      handlers.set(name, handler);
    },
    registerTool: (tool: { name: string }) => {
      tools.push(tool.name);
    },
    sendMessage: (message: unknown) => {
      sent.push(String(message));
    },
    sendUserMessage: (message: unknown) => {
      sent.push(String(message));
      return Promise.resolve();
    },
  } as unknown as ExtensionAPI;
  return {
    api,
    fire: (name: string, event: unknown, ctx: ExtensionContext) =>
      handlers.get(name)?.(event as never, ctx),
    tools,
    sent,
  };
}

function childSession(
  entries: readonly SessionEntry[],
  managerId = "child",
  providerId = managerId,
) {
  return {
    activeToolExecutionUpdates: () => {},
    sessionId: providerId,
    sessionManager: fakeManager(entries, managerId),
  };
}

const registered: string[] = [];

afterEach(() => {
  for (const id of registered.splice(0)) AgentRegistry.global().unregister(id);
});

function registerChild(entries: readonly SessionEntry[], managerId = "child", providerId = managerId) {
  const id = `ctx-stats-${crypto.randomUUID()}`;
  registered.push(id);
  AgentRegistry.global().register({
    id,
    displayName: "child",
    kind: "sub",
    session: childSession(entries, managerId, providerId) as never,
  });
  return id;
}

describe("ctx-stats command", () => {
  test("shows literal zero-hit output without a model tool or conversation write", () => {
    const { api, fire, tools, sent } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stats" };
    const entries = chain([assistantEntry([], { usage: usage(10, 0, 5) })]);
    const { ctx, terminal } = fakeMainContext(entries, notices, editor);

    fire("session_start", {}, ctx);
    expect(terminal.installed()).toBe(true);
    expect(terminal.key()).toBe(true);

    expect(notices).toEqual([
      {
        message: "Compression cost (summaries)  ~0 tokens\nCache hit rate  0.00%",
        type: "info",
      },
    ]);
    expect(editor.text).toBe("");
    expect(tools).toEqual([]);
    expect(sent).toEqual([]);
    fire("session_shutdown", {}, ctx);
  });

  test("shows literal unknown output when no prompt tokens were billed", () => {
    const { api, fire } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stats" };
    const entries = chain([assistantEntry([], { usage: usage(0, 0, 0) })]);
    const { ctx, terminal } = fakeMainContext(entries, notices, editor);

    fire("session_start", {}, ctx);
    expect(terminal.key()).toBe(true);

    expect(notices).toEqual([
      {
        message: "Compression cost (summaries)  ~0 tokens\nCache hit rate  unknown",
        type: "info",
      },
    ]);
    fire("session_shutdown", {}, ctx);
  });

  test("uses the child manager id when the provider session id differs", () => {
    const { api, fire } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stats" };
    const parentEntries = chain([
      assistantEntry([note("a", "parent fallback must not appear")], { usage: usage(10, 10, 0) }),
    ]);
    const childEntries = chain([
      assistantEntry([note("b", "tiny child summary")], { usage: usage(10, 10, 0) }),
    ]);
    const { ctx, terminal } = fakeMainContext(parentEntries, notices, editor);
    const id = registerChild(childEntries, "child-manager", "provider-old");

    fire("session_start", {}, ctx);
    fire("agent_view_changed", { agentId: id, sessionId: "child-manager" }, ctx);
    expect(terminal.key()).toBe(true);
    expect(notices[0]).toEqual({
      message: ompPrompts.stats(tokenCount("tiny child summary"), 0.5),
      type: "info",
    });
    expect(notices[0]!.message).not.toContain("parent fallback");

    editor.text = "/ctx-stats";
    fire("agent_view_changed", { agentId: id, sessionId: "provider-old" }, ctx);
    expect(terminal.key()).toBe(true);
    expect(notices[1]).toEqual({ message: ompPrompts.statsUnavailable, type: "warning" });
    fire("session_shutdown", {}, ctx);
  });

  test("rejects a stale focused session id without falling back to main", () => {
    const { api, fire } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stats" };
    const parentEntries = chain([
      assistantEntry([note("a", "parent fallback must not appear")], { usage: usage(10, 10, 0) }),
    ]);
    const childEntries = chain([
      assistantEntry([note("b", "child summary")], { usage: usage(10, 10, 0) }),
    ]);
    const { ctx, terminal } = fakeMainContext(parentEntries, notices, editor);
    const id = registerChild(childEntries, "child", "child");

    fire("session_start", {}, ctx);
    fire("agent_view_changed", { agentId: id, sessionId: "stale" }, ctx);
    expect(terminal.key()).toBe(true);
    expect(notices).toEqual([{ message: ompPrompts.statsUnavailable, type: "warning" }]);

    editor.text = "/ctx-stats";
    fire("agent_view_changed", { agentId: id, sessionId: "child" }, ctx);
    expect(terminal.key()).toBe(true);
    expect(notices[1]).toEqual({
      message: ompPrompts.stats(tokenCount("child summary"), 0.5),
      type: "info",
    });
    fire("session_shutdown", {}, ctx);
  });

  test("adopts a new manager after session_switch and never shows old main data", () => {
    const { api, fire } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stats" };
    const oldEntries = chain([
      assistantEntry([note("a", "old main summary")], { usage: usage(10, 10, 0) }),
    ]);
    const newEntries = chain([
      assistantEntry([note("b", "new main summary")], { usage: usage(10, 10, 0) }),
    ]);
    const { ctx, terminal } = fakeMainContext(oldEntries, notices, editor);

    fire("session_start", {}, ctx);
    expect(terminal.key()).toBe(true);

    editor.text = "/ctx-stats";
    fire("session_switch", { reason: "new", previousSessionFile: "/tmp/old" }, mainContextWithUi(newEntries, terminal.ui));
    expect(terminal.key()).toBe(true);
    expect(notices[1]).toEqual({
      message: ompPrompts.stats(tokenCount("new main summary"), 0.5),
      type: "info",
    });
    expect(notices[1]!.message).not.toContain("old main summary");
    fire("session_shutdown", {}, ctx);
  });

  test("adopts a new manager after session_branch and never shows old main data", () => {
    const { api, fire } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stats" };
    const oldEntries = chain([
      assistantEntry([note("a", "old branch summary")], { usage: usage(10, 10, 0) }),
    ]);
    const newEntries = chain([
      assistantEntry([note("b", "branched summary")], { usage: usage(10, 10, 0) }),
    ]);
    const { ctx, terminal } = fakeMainContext(oldEntries, notices, editor);

    fire("session_start", {}, ctx);
    expect(terminal.key()).toBe(true);

    editor.text = "/ctx-stats";
    fire("session_branch", { entryId: "m-0" }, mainContextWithUi(newEntries, terminal.ui));
    expect(terminal.key()).toBe(true);
    expect(notices[1]).toEqual({
      message: ompPrompts.stats(tokenCount("branched summary"), 0.5),
      type: "info",
    });
    expect(notices[1]!.message).not.toContain("old branch summary");
    fire("session_shutdown", {}, ctx);
  });

  test("falls through while a tool approval is pending", () => {
    const { api, fire } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stats" };
    const entries = chain([assistantEntry([], { usage: usage(10, 0, 5) })]);
    const { ctx, terminal } = fakeMainContext(entries, notices, editor);

    fire("session_start", {}, ctx);
    fire("tool_approval_requested", { approvalId: "approval-1" }, ctx);
    expect(terminal.key()).toBe(false);
    expect(notices).toEqual([]);
    expect(editor.text).toBe("/ctx-stats");

    fire("tool_approval_resolved", { approvalId: "approval-1" }, ctx);
    expect(terminal.key()).toBe(true);
    expect(notices).toEqual([
      {
        message: "Compression cost (summaries)  ~0 tokens\nCache hit rate  0.00%",
        type: "info",
      },
    ]);
    fire("session_shutdown", {}, ctx);
  });

  test("consumes only the exact command, not partials or trailing space", () => {
    const { api, fire } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stat" };
    const { ctx, terminal } = fakeMainContext([], notices, editor);

    fire("session_start", {}, ctx);
    expect(terminal.key()).toBe(false);
    editor.text = "/ctx-stats ";
    expect(terminal.key()).toBe(false);
    expect(terminal.key({ id: "enter", kind: "release", raw: "\r" })).toBe(false);

    editor.text = "/ctx-stats";
    expect(terminal.key()).toBe(true);
    expect(notices).toHaveLength(1);
    fire("session_shutdown", {}, ctx);
  });

  test("installs no handler without a composer", () => {
    const { api, fire } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stats" };
    const { ctx, terminal } = fakeMainContext([], notices, editor, { composer: false });

    fire("session_start", {}, ctx);
    expect(terminal.installed()).toBe(false);
    expect(terminal.key()).toBe(false);
    expect(notices).toEqual([]);
    fire("session_shutdown", {}, ctx);
  });

  test("does not install for a subagent runtime", () => {
    const { api, fire } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stats" };
    const { ctx, terminal } = fakeMainContext([], notices, editor);

    fire("session_start", {}, ctx);
    expect(terminal.installed()).toBe(true);

    const childNotices: Notice[] = [];
    const { ctx: childCtx, terminal: childTerminal } = fakeMainContext(
      [],
      childNotices,
      { text: "/ctx-stats" },
      { agentKind: "sub" },
    );
    fire("session_start", {}, childCtx);

    expect(childTerminal.installed()).toBe(false);
    expect(childNotices).toEqual([]);
    fire("session_shutdown", {}, ctx);
  });

  test("warns when the focused agent has no readable session", () => {
    const { api, fire } = fakeApi();
    registerStats(api);
    const notices: Notice[] = [];
    const editor = { text: "/ctx-stats" };
    const { ctx, terminal } = fakeMainContext([], notices, editor);

    fire("session_start", {}, ctx);
    fire("agent_view_changed", { agentId: "missing-child", sessionId: "missing" }, ctx);
    expect(terminal.key()).toBe(true);

    expect(notices).toEqual([{ message: ompPrompts.statsUnavailable, type: "warning" }]);
    expect(editor.text).toBe("");
    fire("session_shutdown", {}, ctx);
  });
});
