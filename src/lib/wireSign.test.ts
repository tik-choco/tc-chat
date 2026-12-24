import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyEnvelope } from "@tik-choco/mistseed/envelope";
import { ensureDidIdentity, signStringWithDidIdentity } from "../crypto/didIdentity";
import { wireView, wireViewInRoom } from "./postEnvelope";
import { signPostWire, stableStringify, verifyWire } from "./wireSign";

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllEnvs());

async function postFields(overrides: Record<string, unknown> = {}) {
  return {
    type: "tc-chat:post", id: "p1", roomId: "room-a", fromId: (await ensureDidIdentity()).did, timestamp: 1000,
    surface: "chat", parentId: null, fromName: "Alice", kind: "text", cid: "c1", channel: "general",
    enc: { v: 1, alg: "A256GCM", key: "dummy" }, fileName: undefined, ...overrides,
  };
}

describe("signing payload key order", () => {
  // Every key tc-chat signs, plus the ones mistl's bots and delegation add.
  const wires = [
    ["type", "roomId", "surface", "id", "parentId", "channel", "fromId", "fromName", "timestamp", "kind", "cid", "enc",
      "mimeType", "fileName", "fileSize", "fromApp", "delegation"],
    ["type", "roomId", "id", "targetId", "emoji", "op", "surface", "cid", "enc", "fromId", "fromName", "timestamp"],
    ["type", "roomId", "id", "v", "rev", "mode", "mistlRoom", "fromId", "timestamp"],
    ["type", "roomId", "channelId", "name", "kind", "deleted", "position", "updatedAt", "fromId"],
    ["type", "roomId", "fromId", "name", "iconCid", "updatedAt"],
    ["type", "fromId", "displayName", "avatarCid", "bio", "updatedAt"],
    ["type", "fromId", "toDid", "accept", "name", "sentAt"],
    ["v", "alg", "key"],
    ["v", "root", "leaf", "iat", "exp", "sig"],
  ];
  const signedOrder = (keys: string[]) =>
    Object.keys(JSON.parse(stableStringify(Object.fromEntries(keys.map((key) => [key, 1])))) as object);

  it.each(wires)("keeps existing signatures valid: %s, ...", (...keys) => {
    for (const locale of ["en", "ja"]) {
      expect(signedOrder(keys)).toEqual([...keys].sort((a, b) => a.localeCompare(b, locale)));
    }
  });

  it("does not follow the user's locale", () => {
    const original = String.prototype.localeCompare;
    const czech = vi.spyOn(String.prototype, "localeCompare")
      .mockImplementation(function (this: string, other: string) { return original.call(this, other, "cs"); });
    try {
      expect("channel".localeCompare("cid")).toBeGreaterThan(0);
      expect(stableStringify({ cid: 1, channel: 2, updated_at: 3, updatedAt: 4 }))
        .toBe('{"channel":2,"cid":1,"updatedAt":4,"updated_at":3}');
    } finally {
      czech.mockRestore();
    }
  });
});

describe("post wire formats", () => {
  it("signs v1 with the room by default", async () => {
    const wire = await signPostWire(await postFields());
    expect(wire).toMatchObject({ type: "tc-chat:post", id: "p1", roomId: "room-a" });
    expect(await verifyWire(wire)).toBe(true);
    expect(await verifyWire({ ...wire, roomId: "room-b" })).toBe(false);
  });

  it("signs a standard v2 record when enabled, readable through the same view", async () => {
    vi.stubEnv("VITE_POST_ENVELOPE_V2", "1");
    const fields = await postFields();
    const wire = await signPostWire(fields);
    expect(wire).toMatchObject({
      v: 2, kind: "record", type: "tc-chat:post", collection: "tc-chat:room:room-a", recordId: "p1", rev: 1, op: "put", ts: 1000,
    });
    expect((await verifyEnvelope(JSON.stringify(wire), { channel: "record" })).ok).toBe(true);
    expect(await verifyWire(wire)).toBe(true);
    const { fileName: _undefined, ...expected } = fields;
    expect(wireViewInRoom(wire, "room-a")).toEqual({ ...expected, signature: wire.signature });
  });

  it("rejects v2 wires for another room, tampering and v1 fallback", async () => {
    vi.stubEnv("VITE_POST_ENVELOPE_V2", "1");
    const wire = await signPostWire(await postFields());
    expect(wireViewInRoom(wire, "room-b")).toBeNull();
    const moved = { ...wire, collection: "tc-chat:room:room-b" };
    expect(wireViewInRoom(moved, "room-b")).not.toBeNull();
    expect(await verifyWire(moved)).toBe(false);
    expect(await verifyWire({ ...wire, body: { ...(wire.body as object), cid: "other" } })).toBe(false);

    // A flat wire correctly signed under the v1 rules but claiming v2.
    const { fileName: _undefined, ...fields } = await postFields({ v: 2 });
    const flat = { ...fields, signature: await signStringWithDidIdentity(await ensureDidIdentity(), stableStringify(fields)) };
    expect(wireViewInRoom(flat, "room-a")).toBeNull();
    expect(await verifyWire(flat)).toBe(false);
  });

  it("rejects malformed v2 records, and future ones on arrival", async () => {
    vi.stubEnv("VITE_POST_ENVELOPE_V2", "1");
    const wire = await signPostWire(await postFields());
    for (const change of [{ kind: "peer" }, { type: "tc-chat:other" }, { rev: 2 }, { op: "delete" }, { collection: "room-a" },
      { body: null }, { body: { roomId: "room-b" } }, { body: { fromId: "did:key:zOther" } }]) {
      expect(wireView({ ...wire, ...change })).toBeNull();
    }
    const future = await signPostWire(await postFields({ timestamp: Date.now() + 600_000 }));
    expect(wireViewInRoom(future, "room-a")).toBeNull();
    expect(await verifyWire(future)).toBe(true); // stored history survives a wrong clock
  });
});
