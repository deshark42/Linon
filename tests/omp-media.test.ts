import { describe, expect, test } from "bun:test";
import * as zod from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { restore, type SummaryNode } from "@linon/core";
import { history, project } from "../packages/omp/src/history.ts";
import { registerTools, type QuerySnapshot, type ToolHost } from "../packages/omp/src/tools.ts";
import {
  assistantEntry,
  chain,
  customEntry as journalEntry,
  hookEntry,
  messageEntry,
  textBlock,
  toolCall,
  userEntry,
} from "./fixtures/session.ts";

interface DecompressDefinition {
  execute(
    toolCallId: string,
    params: { target: string },
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ): Promise<AgentToolResult<unknown>>;
}

function imageBlock(data: string): ImageContent {
  return { type: "image", data, mimeType: "image/png" };
}

function customEntry(content: string | (TextContent | ImageContent)[]): SessionEntry {
  return {
    type: "custom_message",
    id: "custom-message",
    parentId: null,
    timestamp: new Date(1_700_000_000_000).toISOString(),
    customType: "note",
    content,
    display: true,
  };
}

function bashEntry(images: ImageContent[]): SessionEntry {
  return messageEntry({
    role: "bashExecution",
    command: "capture",
    output: "",
    exitCode: 0,
    cancelled: false,
    truncated: false,
    images,
    timestamp: 1,
  });
}

function fixtureEntries() {
  const user = messageEntry({
    role: "user",
    content: [textBlock("look at this"), imageBlock("USER_IMAGE")],
    timestamp: 1,
  });
  const assistant = assistantEntry([
    textBlock("calling"),
    imageBlock("ASSISTANT_IMAGE"),
    toolCall("call_img", "read", { path: "x.png" }),
  ]);
  const result = messageEntry({
    role: "toolResult",
    toolCallId: "call_img",
    toolName: "read",
    content: [textBlock("file body"), imageBlock("TOOL_IMAGE")],
    isError: false,
    timestamp: 1,
  });
  const second = userEntry("second text only");
  const custom = customEntry([textBlock("custom note"), imageBlock("CUSTOM_IMAGE")]);
  const mention = messageEntry({
    role: "fileMention",
    files: [{ path: "pic.png", content: "<binary data>", image: imageBlock("MENTION_IMAGE") }],
    timestamp: 1,
  });
  return chain([user, assistant, result, second, custom, mention]);
}

function tool(snapshot: QuerySnapshot): DecompressDefinition {
  const host: ToolHost = {
    snapshot: async () => snapshot,
    compress: async () => ({ error: "unused" }),
    requestRebuild: async () => ({ queued: true }),
  };
  const tools = new Map<string, unknown>();
  const pi = {
    zod,
    registerTool(definition: { name: string }) {
      tools.set(definition.name, definition);
    },
  } as unknown as ExtensionAPI;
  registerTools(pi, host);
  return tools.get("ctx_zoom") as DecompressDefinition;
}

function images(result: AgentToolResult<unknown>): ImageContent[] {
  return result.content.filter((block): block is ImageContent => block.type === "image");
}

function text(result: AgentToolResult<unknown>): string {
  return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function decompress(target: string, snapshot: QuerySnapshot): Promise<AgentToolResult<unknown>> {
  return tool(snapshot).execute("call", { target }, undefined, undefined, {} as ExtensionContext);
}

function snapshotOf(entries: SessionEntry[]): QuerySnapshot {
  const events = history(entries);
  return { entries, events, ops: [], state: restore(events, []) };
}

function entryMessages(entries: readonly SessionEntry[]): AgentMessage[] {
  return entries.flatMap((entry) =>
    entry.type === "message" ? [entry.message as AgentMessage] : [],
  );
}

describe("ctx_zoom media", () => {
  test("returns persisted images beside unchanged step text", async () => {
    const entries = fixtureEntries();
    const events = history(entries);
    expect(events.map((event) => event.kind)).toEqual(["user", "step", "user", "other", "other"]);

    const result = await decompress("s0-0", snapshotOf(entries));

    expect(result.content[0]?.type).toBe("text");
    const body = text(result);
    expect(body).toContain("calling");
    expect(body).toContain("file body");
    expect(body).not.toContain("look at this");
    expect(body).not.toContain("ASSISTANT_IMAGE");
    expect(body).not.toContain("TOOL_IMAGE");

    expect(images(result).map((image) => image.data)).toEqual(["ASSISTANT_IMAGE", "TOOL_IMAGE"]);
    expect(images(result).every((image) => image.mimeType === "image/png")).toBe(true);
  });

  test("a step range includes a user message between its steps", async () => {
    const first = assistantEntry([textBlock("first"), imageBlock("FIRST_IMAGE")]);
    const between = userEntry("user between");
    const second = assistantEntry([textBlock("second"), imageBlock("SECOND_IMAGE")]);
    const entries = chain([first, between, second]);
    const events = history(entries);
    expect(events.map((event) => [event.kind, event.step])).toEqual([
      ["step", 0],
      ["user", 1],
      ["step", 1],
    ]);

    const result = await decompress("s0-1", snapshotOf(entries));

    expect(text(result)).toContain("first");
    expect(text(result)).toContain("[user]\nuser between");
    expect(text(result)).toContain("second");
    expect(images(result).map((image) => image.data)).toEqual(["FIRST_IMAGE", "SECOND_IMAGE"]);
  });

  test("a multi-step range includes messages between the steps", async () => {
    const first = assistantEntry([textBlock("first"), toolCall("call_a", "read", {})]);
    const result = messageEntry({
      role: "toolResult",
      toolCallId: "call_a",
      toolName: "read",
      content: [textBlock("a body"), imageBlock("A_IMAGE")],
      isError: false,
      timestamp: 1,
    });
    const between = hookEntry("background-task", "background done");
    const second = assistantEntry([textBlock("second"), toolCall("call_b", "read", {})]);
    const last = messageEntry({
      role: "toolResult",
      toolCallId: "call_b",
      toolName: "read",
      content: [textBlock("b body"), imageBlock("B_IMAGE")],
      isError: false,
      timestamp: 1,
    });
    const entries = chain([first, result, between, second, last]);
    const snapshot = snapshotOf(entries);

    const decompressed = await decompress("s0-1", snapshot);
    expect(text(decompressed)).toContain("first");
    expect(text(decompressed)).toContain("background done");
    expect(text(decompressed)).toContain("second");
    expect(images(decompressed).map((image) => image.data)).toEqual(["A_IMAGE", "B_IMAGE"]);
  });

  test("keeps text-only decompression a single text block", async () => {
    const entries = chain([userEntry("second text only")]);
    const result = await decompress("g0", snapshotOf(entries));

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({ type: "text", text: "[user]\nsecond text only" });
  });

  test("a gap returns every message in it in order without steps", async () => {
    const entries = fixtureEntries();
    const result = await decompress("g1", snapshotOf(entries));

    expect(text(result)).toContain("[user]\nsecond text only");
    expect(text(result)).toContain("[custom]\ncustom note");
    expect(text(result)).toContain('[fileMention]\n<file path="pic.png">');
    expect(text(result)).not.toContain("file body");
    expect(images(result).map((image) => image.data)).toEqual(["CUSTOM_IMAGE", "MENTION_IMAGE"]);
  });

  test("returns only the selected step's image", async () => {
    const entries = fixtureEntries();
    const events = history(entries);
    expect(events.map((event) => [event.kind, event.step])).toEqual([
      ["user", 0],
      ["step", 0],
      ["user", 1],
      ["other", 1],
      ["other", 1],
    ]);

    const result = await decompress("s0", snapshotOf(entries));

    expect(text(result)).toContain("file body");
    expect(images(result).map((image) => image.data)).toEqual(["ASSISTANT_IMAGE", "TOOL_IMAGE"]);
  });

  test("returns a bash execution's captured images", async () => {
    const entries = chain([bashEntry([imageBlock("BASH_IMAGE")])]);
    const result = await decompress("g0", snapshotOf(entries));

    expect(text(result)).toContain("[bashExecution]\n$ capture");
    expect(images(result).map((image) => image.data)).toEqual(["BASH_IMAGE"]);
  });

  test("returns file mention text and image together", async () => {
    const mention = messageEntry({
      role: "fileMention",
      files: [{ path: "pic.png", content: "<binary data>", image: imageBlock("MENTION_IMAGE") }],
      timestamp: 1,
    });
    const entries = chain([userEntry("go"), assistantEntry([textBlock("done")]), mention]);

    const result = await decompress("g1", snapshotOf(entries));

    expect(text(result)).toContain('[fileMention]\n<file path="pic.png">');
    expect(text(result)).toContain("<binary data>");
    expect(images(result).map((image) => image.data)).toEqual(["MENTION_IMAGE"]);
  });

  test("includes both gaps but not child step images in a merged node", async () => {
    const firstUser = userEntry("first words");
    const leading = messageEntry({ role: "developer", content: "leading words", timestamp: 1 });
    const first = assistantEntry([textBlock("left raw"), imageBlock("CHILD_LEFT")]);
    const between = messageEntry({
      role: "user",
      content: [textBlock("gap words"), imageBlock("GAP_IMAGE")],
      timestamp: 1,
    });
    const second = assistantEntry([textBlock("right raw"), imageBlock("CHILD_RIGHT")]);
    const entries = chain([firstUser, leading, first, between, second]);
    const snapshot = snapshotOf(entries);
    const left: SummaryNode = { id: "n0", start: 0, end: 0, level: 1, summary: "left summary" };
    const right: SummaryNode = { id: "n1", start: 1, end: 1, level: 1, summary: "right summary" };
    const merged: SummaryNode = {
      id: "n0-1",
      start: 0,
      end: 1,
      level: 2,
      summary: "merged",
      children: ["n0", "n1"],
    };
    snapshot.state.nodes.set("n0", left);
    snapshot.state.nodes.set("n1", right);
    snapshot.state.nodes.set("n0-1", merged);
    snapshot.state.visible = [merged];

    const result = await decompress("n0-1", snapshot);
    expect(result.content).toHaveLength(2);
    expect(result.content.filter((block) => block.type === "text")).toHaveLength(1);
    expect(text(result)).not.toContain("first words");
    expect(text(result)).toContain("[developer]\nleading words");
    expect(text(result)).toContain("left summary");
    expect(text(result)).toContain("[user]\ngap words");
    expect(text(result)).toContain("right summary");
    expect(images(result).map((image) => image.data)).toEqual(["GAP_IMAGE"]);
  });

  test("keeps each original role in a mixed user and Harness gap", async () => {
    const user = userEntry("real words");
    const stamp = (user as { message: { timestamp: number } }).message.timestamp;
    const harness = messageEntry({ role: "developer", content: "harness words", timestamp: 2 });
    const control = journalEntry("date-cwd-reminder", {
      conversation: `user:${stamp}:`,
      turn: `user:${stamp}:`,
      reminder: "date reminder",
      placement: "control",
    });
    const entries = chain([user, harness, control]);

    const result = await decompress("g0", snapshotOf(entries));
    const body = text(result);

    expect(body.startsWith("[user]\nreal words")).toBe(true);
    expect(body).toContain("[developer]\ndate reminder");
    expect(body).toContain("[developer]\nharness words");
    expect(body.indexOf("date reminder")).toBeLessThan(body.indexOf("harness words"));
  });

  test("returns a leaf's images by its step range only", async () => {
    const entries = fixtureEntries();
    const snapshot = snapshotOf(entries);
    const leaf: SummaryNode = { id: "n0", start: 0, end: 0, level: 1, summary: "leaf" };
    snapshot.state.nodes.set("n0", leaf);
    snapshot.state.visible = [leaf];

    const result = await decompress("n0", snapshot);
    expect(text(result)).toContain("calling");
    expect(text(result)).not.toContain("second text only");
    expect(images(result).map((image) => image.data)).toEqual(["ASSISTANT_IMAGE", "TOOL_IMAGE"]);
  });

  test("retains the first and latest users' images but hides an older user's image in projection", () => {
    const entries: SessionEntry[] = [];
    for (let index = 0; index < 12; index += 1) {
      entries.push(
        messageEntry({
          role: "user",
          content: [textBlock(`USER_${index}_MARK`), imageBlock(`USER_IMAGE_${index}`)],
          timestamp: index,
        }),
        assistantEntry([textBlock(`ANSWER_${index}_MARK`)]),
      );
    }
    const linked = chain(entries);
    const events = history(linked);
    const node: SummaryNode = {
      id: "n0-11",
      start: 0,
      end: 11,
      level: 2,
      summary: "covered every turn",
    };
    const state = restore(events, []);
    state.visible = [node];

    const projected = project(entryMessages(linked), events, state, linked);
    const users = projected.filter((message) => message.role === "user");
    const projectedImages = users.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((block): block is ImageContent => block.type === "image")
        : [],
    );

    expect(users).toHaveLength(11);
    expect(projectedImages.map((image) => image.data)).toEqual([
      "USER_IMAGE_0",
      "USER_IMAGE_2",
      "USER_IMAGE_3",
      "USER_IMAGE_4",
      "USER_IMAGE_5",
      "USER_IMAGE_6",
      "USER_IMAGE_7",
      "USER_IMAGE_8",
      "USER_IMAGE_9",
      "USER_IMAGE_10",
      "USER_IMAGE_11",
    ]);
  });

  test("ignores branch entries no decompressed event references", async () => {
    const entries = fixtureEntries();
    const foreign = messageEntry({
      role: "user",
      content: [textBlock("elsewhere"), imageBlock("FOREIGN_IMAGE")],
      timestamp: 1,
    });
    const snapshot: QuerySnapshot = {
      entries: [...entries, foreign],
      events: history(entries),
      ops: [],
      state: restore(history(entries), []),
    };

    const result = await decompress("s0", snapshot);
    expect(text(result)).not.toContain("elsewhere");
    expect(images(result).map((image) => image.data)).toEqual(["ASSISTANT_IMAGE", "TOOL_IMAGE"]);
  });
});
