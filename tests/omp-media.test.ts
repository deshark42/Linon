import { describe, expect, test } from "bun:test";
import * as zod from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { restore, type SummaryNode } from "../src/core.ts";
import { history } from "../src/omp/history.ts";
import { registerTools, type QuerySnapshot, type ToolHost } from "../src/omp/tools.ts";
import {
  assistantEntry,
  chain,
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
  };
  const tools = new Map<string, unknown>();
  const pi = {
    zod,
    registerTool(definition: { name: string }) {
      tools.set(definition.name, definition);
    },
  } as unknown as ExtensionAPI;
  registerTools(pi, host);
  return tools.get("decompress") as DecompressDefinition;
}

function images(result: AgentToolResult<unknown>): ImageContent[] {
  return result.content.filter((block): block is ImageContent => block.type === "image");
}

function text(result: AgentToolResult<unknown>): string {
  return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

async function decompress(target: string, snapshot: QuerySnapshot): Promise<AgentToolResult<unknown>> {
  return tool(snapshot).execute("call", { target }, undefined, undefined, {} as ExtensionContext);
}

function snapshotOf(entries: SessionEntry[]): QuerySnapshot {
  const events = history(entries);
  return { entries, events, ops: [], state: restore(events, []) };
}

describe("decompress media", () => {
  test("returns persisted images beside unchanged event text", async () => {
    const entries = fixtureEntries();
    const result = await decompress("E0-4", snapshotOf(entries));

    expect(result.content[0]?.type).toBe("text");
    const body = text(result);
    expect(body).toContain("look at this");
    expect(body).toContain("file body");
    expect(body).toContain("custom note");
    expect(body).toContain('<file path="pic.png">');
    expect(body).not.toContain("USER_IMAGE");
    expect(body).not.toContain("TOOL_IMAGE");
    expect(body).not.toContain("CUSTOM_IMAGE");
    expect(body).not.toContain("MENTION_IMAGE");

    expect(images(result).map((image) => image.data)).toEqual([
      "USER_IMAGE",
      "ASSISTANT_IMAGE",
      "TOOL_IMAGE",
      "CUSTOM_IMAGE",
      "MENTION_IMAGE",
    ]);
    expect(images(result).every((image) => image.mimeType === "image/png")).toBe(true);
  });

  test("keeps text-only decompression a single text block", async () => {
    const result = await decompress("E2", snapshotOf(fixtureEntries()));

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({ type: "text", text: "second text only" });
  });

  test("returns only the selected event's image", async () => {
    const result = await decompress("E1", snapshotOf(fixtureEntries()));

    expect(text(result)).toContain("file body");
    expect(images(result).map((image) => image.data)).toEqual(["ASSISTANT_IMAGE", "TOOL_IMAGE"]);
  });

  test("returns a bash execution's captured images", async () => {
    const entries = chain([bashEntry([imageBlock("BASH_IMAGE")])]);
    const result = await decompress("E0", snapshotOf(entries));

    expect(text(result)).toContain("$ capture");
    expect(images(result).map((image) => image.data)).toEqual(["BASH_IMAGE"]);
  });

  test("returns file mention text and image together", async () => {
    const result = await decompress("E4", snapshotOf(fixtureEntries()));

    expect(text(result)).toContain('<file path="pic.png">');
    expect(text(result)).toContain("<binary data>");
    expect(images(result).map((image) => image.data)).toEqual(["MENTION_IMAGE"]);
  });

  test("returns no images for child summaries of a merged node", async () => {
    const entries = fixtureEntries();
    const snapshot = snapshotOf(entries);
    const left: SummaryNode = { id: "N0", start: 0, end: 1, level: 1, summary: "left summary" };
    const right: SummaryNode = { id: "N1", start: 2, end: 3, level: 1, summary: "right summary" };
    const merged: SummaryNode = {
      id: "N0-1",
      start: 0,
      end: 3,
      level: 2,
      summary: "merged",
      children: ["N0", "N1"],
    };
    snapshot.state.nodes.set("N0", left);
    snapshot.state.nodes.set("N1", right);
    snapshot.state.nodes.set("N0-1", merged);
    snapshot.state.visible = [merged];

    const result = await decompress("N0-1", snapshot);
    expect(result.content).toHaveLength(1);
    expect(text(result)).toContain("left summary");
    expect(text(result)).toContain("right summary");
    expect(images(result)).toEqual([]);
  });

  test("returns a leaf's images by its event range only", async () => {
    const entries = fixtureEntries();
    const snapshot = snapshotOf(entries);
    const leaf: SummaryNode = { id: "N0", start: 0, end: 1, level: 1, summary: "leaf" };
    snapshot.state.nodes.set("N0", leaf);
    snapshot.state.visible = [leaf];

    const result = await decompress("N0", snapshot);
    expect(text(result)).toContain("look at this");
    expect(text(result)).not.toContain("second text only");
    expect(images(result).map((image) => image.data)).toEqual(["USER_IMAGE", "ASSISTANT_IMAGE", "TOOL_IMAGE"]);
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

    const result = await decompress("E0-1", snapshot);
    expect(text(result)).not.toContain("elsewhere");
    expect(images(result).map((image) => image.data)).toEqual(["USER_IMAGE", "ASSISTANT_IMAGE", "TOOL_IMAGE"]);
  });
});
