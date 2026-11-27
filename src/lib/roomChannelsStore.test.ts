import { beforeEach, describe, expect, it } from "vitest";
import {
  loadRoomChannelsStore, MAX_CHANNEL_NAME, MAX_ROOM_CHANNELS, mergeRoomChannel,
  visibleRoomChannels, type RoomChannelRecord, type RoomChannelsStore,
} from "./roomChannelsStore";
import { AI_ROOM_ID, GLOBAL_ROOM_ID, PERSONAL_ROOM_ID } from "./util";

const names = { text: "General", voice: "Voice" };
const record = (fields: Partial<RoomChannelRecord> = {}): RoomChannelRecord => ({
  name: "Planning", kind: "text", updatedAt: 1, fromId: "alice", ...fields,
});

beforeEach(() => localStorage.clear());

describe("room channel registry", () => {
  it("merges by timestamp and then sender, reusing the store for stale and repeated updates", () => {
    const first = mergeRoomChannel({}, "room", "plan", record());
    const tied = mergeRoomChannel(first, "room", "plan", record({ fromId: "bob", name: "Team" }));
    expect(tied.room.plan.name).toBe("Team");
    expect(mergeRoomChannel(tied, "room", "plan", record())).toBe(tied);
    expect(mergeRoomChannel(tied, "room", "plan", tied.room.plan)).toBe(tied);
    const removed = mergeRoomChannel(tied, "room", "plan", record({ updatedAt: 2, deleted: true }));
    expect(mergeRoomChannel(removed, "room", "plan", tied.room.plan)).toBe(removed);
    expect(loadRoomChannelsStore()).toEqual(removed);
    expect(visibleRoomChannels(removed.room, ["plan"], names)).toHaveLength(2);
  });

  it("always includes localized defaults, accepts renames, and rejects deletion and kind changes", () => {
    expect(visibleRoomChannels({}, [], names)).toEqual([
      { id: "general", name: "General", kind: "text", builtin: true },
      { id: "voice", name: "Voice", kind: "voice", builtin: true },
    ]);
    const renamed = mergeRoomChannel({}, "room", "voice", record({ name: "Studio", kind: "voice" }));
    expect(visibleRoomChannels(renamed.room, [], names)[1].name).toBe("Studio");
    expect(mergeRoomChannel(renamed, "room", "voice", record({ kind: "voice", deleted: true }))).toBe(renamed);
    expect(mergeRoomChannel(renamed, "room", "voice", record({ updatedAt: 2 }))).toBe(renamed);
  });

  it("sorts custom channels by position then name and exposes channels with only posts", () => {
    const channels = visibleRoomChannels({
      b: record({ name: "Zulu", position: 2 }),
      c: record({ name: "Alpha", position: 2 }),
      d: record({ name: "Demo", kind: "voice", position: 1 }),
    }, ["unlisted-id", "unlisted-id"], names);
    expect(channels.map(({ id }) => id)).toEqual(["general", "voice", "d", "c", "b", "unlisted-id"]);
    expect(channels.at(-1)).toEqual({ id: "unlisted-id", name: "#unlist", kind: "text" });
  });

  it("bounds rooms, live channels and retained deletions, and skips older overflow records", () => {
    let store: RoomChannelsStore = {};
    for (let i = 0; i < 40; i++) {
      store = mergeRoomChannel(store, "room", `live-${i}`, record({ updatedAt: i + 1 }));
      store = mergeRoomChannel(store, "room", `deleted-${i}`, record({ updatedAt: i + 1, deleted: true }));
    }
    expect(visibleRoomChannels(store.room, [], names)).toHaveLength(MAX_ROOM_CHANNELS);
    expect(Object.values(store.room).filter((r) => r.deleted)).toHaveLength(MAX_ROOM_CHANNELS);
    expect(mergeRoomChannel(store, "room", "overflow", record({ updatedAt: 0 }))).toBe(store);
    for (let i = 0; i < 51; i++) {
      store = mergeRoomChannel(store, `room-${i}`, "work", record({ updatedAt: i + 100 }));
    }
    expect(Object.keys(loadRoomChannelsStore())).toHaveLength(50);
    expect(store.room).toBeUndefined();
  });

  it("rejects invalid ids and names and never persists global, DM or local-only channels", () => {
    const store = {};
    for (const room of [GLOBAL_ROOM_ID, PERSONAL_ROOM_ID, AI_ROOM_ID, "dm-" + "0".repeat(32)]) {
      expect(mergeRoomChannel(store, room, "work", record())).toBe(store);
    }
    expect(mergeRoomChannel(store, "room", "bad/id", record())).toBe(store);
    expect(mergeRoomChannel(store, "room", "work", record({ name: "x".repeat(MAX_CHANNEL_NAME + 1) }))).toBe(store);
    expect(localStorage.getItem("tc-chat:room-channels:v1")).toBeNull();
    localStorage.setItem("tc-chat:room-channels:v1", "bad JSON");
    expect(loadRoomChannelsStore()).toEqual({});
  });
});
