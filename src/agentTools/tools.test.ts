import { describe, expect, it, vi } from "vitest";
import { ToolResult } from "@tik-choco/mistlib-mcp";
import type { AgentRoom } from "./target";
import { chatTools } from "./tools";

const ROOM: AgentRoom = {
  id: "room-1", name: "Friends", canPost: true, peers: 2,
  channels: [{ id: "general", name: "General" }, { id: "news", name: "News" }],
};

function setup(room: AgentRoom | null = ROOM) {
  const post = vi.fn(async () => {});
  const tools = chatTools({ room: () => room, post });
  const call = (name: string, args = {}, signal = new AbortController().signal) =>
    tools.find((tool) => tool.name === name)!.handler(args, { signal, requestId: 1 });
  return { tools, post, call };
}

describe("chatTools", () => {
  it("reports the open room, and null in local-only spaces", async () => {
    expect(await setup().call("get_status")).toEqual({ room: ROOM });
    expect(await setup(null).call("get_status")).toEqual({ room: null });
  });

  it("only lets post_message through the confirmed-write path", () => {
    const [status, post] = setup().tools;
    expect(status.definition.annotations).toEqual({ readOnlyHint: true });
    expect(post.definition.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
  });

  it("posts to the named channel, or the default one", async () => {
    const { call, post } = setup();
    expect(await call("post_message", { roomId: "room-1", channelId: "news", text: " hi " })).toEqual({ posted: true });
    await call("post_message", { roomId: "room-1", text: "hello" });
    expect(post.mock.calls).toEqual([["hi", "news"], ["hello", "general"]]);
  });

  it("posts to a room without channels", async () => {
    const { call, post } = setup({ ...ROOM, channels: [] });
    await call("post_message", { roomId: "room-1", text: "hello" });
    expect(post).toHaveBeenCalledWith("hello", undefined);
  });

  it.each([
    ["another room", ROOM, { roomId: "room-2", text: "x" }],
    ["no open room", null, { roomId: "room-1", text: "x" }],
    ["a room still connecting", { ...ROOM, canPost: false }, { roomId: "room-1", text: "x" }],
    ["an unknown channel", ROOM, { roomId: "room-1", channelId: "gone", text: "x" }],
    ["blank text", ROOM, { roomId: "room-1", text: "  " }],
  ])("refuses %s", async (_label, room, args) => {
    const { call, post } = setup(room);
    const result = await call("post_message", args);
    expect(result).toBeInstanceOf(ToolResult);
    expect((result as ToolResult).isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it("does not post after the request was cancelled", async () => {
    const { call, post } = setup();
    expect((await call("post_message", { roomId: "room-1", text: "x" }, AbortSignal.abort()) as ToolResult).isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });
});
