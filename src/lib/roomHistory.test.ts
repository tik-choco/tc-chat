import { describe, expect, it } from "vitest";
import { historyMessageKey, roomHistoryState } from "./roomHistory";
import { GLOBAL_ROOM_ID } from "./util";

const vault = { status: "searching", restoredPosts: false } as const;

describe("roomHistoryState", () => {
  it("does not claim an answer before the room is joined", () => {
    expect(roomHistoryState("r", "joining", "ready", vault)).toBe("loading");
    expect(roomHistoryState("r", "error", "loading", vault)).toBe("unavailable");
  });

  it("accepts either source, but not a vault without posts", () => {
    expect(roomHistoryState("r", "joined", "ready", vault)).toBe("ready");
    expect(roomHistoryState("r", "joined", "unavailable", { status: "saved", restoredPosts: true })).toBe("ready");
    expect(roomHistoryState("r", "joined", "unavailable", { status: "saved", restoredPosts: false })).toBe("unavailable");
    expect(roomHistoryState("r", "joined", "unavailable", { status: "restoring", restoredPosts: false })).toBe("loading");
  });

  it("never reports missing history for the live-only global room", () => {
    expect(roomHistoryState(GLOBAL_ROOM_ID, "joining", "loading", vault)).toBe("ready");
    expect(historyMessageKey("ready")).toBeNull();
  });
});
