import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/preact";
import { EVENT_PEER_CONNECTED, EVENT_RAW } from "@tik-choco/mistlib-web";
import { ensureDidIdentity } from "../crypto/didIdentity";
import { signWireFields, verifyWire } from "../lib/wireSign";
import { useRoomChannels } from "./useRoomChannels";

type Listener = (event: number, fromId: string, payload: unknown, roomId: string) => Promise<void>;
const { sendMessage } = vi.hoisted(() => ({ sendMessage: vi.fn() }));
let receive: Listener | undefined;

vi.mock("../lib/mistClient", async () => ({
  ...await vi.importActual<typeof import("@tik-choco/mistlib-web")>("@tik-choco/mistlib-web"),
  getNode: async () => ({ sendMessage }),
  decodeRawPayload: (payload: unknown) => payload,
  isRawEvent: (event: number) => event === EVENT_RAW,
  subscribeEvent: (listener: Listener) => {
    receive = listener;
    return () => { receive = undefined; };
  },
}));

beforeEach(() => {
  localStorage.clear();
  sendMessage.mockClear();
});
afterEach(cleanup);

it("applies only signed updates on the bound room and relays the original author's wire", async () => {
  const { did: fromId } = await ensureDidIdentity();
  const fields = {
    type: "tc-chat:channel", roomId: "room", channelId: "planning", name: "Planning",
    kind: "text", deleted: false, updatedAt: 17, fromId, position: 2,
  };
  const wire = { ...fields, signature: await signWireFields(fields) };
  const { result } = renderHook(() => useRoomChannels("room", true, [], "General", "Voice"));
  await act(async () => {
    await receive?.(EVENT_RAW, "author", wire, "other-room");
    await receive?.(EVENT_RAW, "author", { ...wire, name: "Tampered" }, "room");
  });
  expect(result.current.channels).toHaveLength(2);

  await act(async () => { await receive?.(EVENT_RAW, "author", wire, "room"); });
  expect(result.current.channels.at(-1)?.name).toBe("Planning");
  await act(async () => {
    await receive?.(EVENT_PEER_CONNECTED, "wrong-room-peer", null, "other-room");
    await receive?.(EVENT_PEER_CONNECTED, "late-peer", null, "room");
  });
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith("late-peer", wire, expect.any(Number), "room");
});

it("signs create, rename and delete updates and re-announces them from the stored registry", async () => {
  const hook = renderHook(() => useRoomChannels("room", true, [], "General", "Voice"));
  await act(async () => { expect(await hook.result.current.create("Studio", "voice")).toBe(true); });
  const id = hook.result.current.channels.at(-1)!.id;
  await act(async () => {
    expect(await hook.result.current.rename(id, "Second studio")).toBe(true);
    expect(await hook.result.current.rename("voice", "Main voice")).toBe(true);
  });
  expect(hook.result.current.channels[1].name).toBe("Main voice");
  await act(async () => { expect(await hook.result.current.remove(id)).toBe(true); });
  expect(hook.result.current.channels).toHaveLength(2);
  expect(await hook.result.current.remove("voice")).toBe(false);
  const published = sendMessage.mock.calls.map(([, wire]) => wire);
  expect(published).toHaveLength(4);
  for (const wire of published) expect(await verifyWire(wire)).toBe(true);
  expect(published[3]).toMatchObject({ channelId: id, deleted: true, name: "Second studio" });

  hook.unmount();
  sendMessage.mockClear();
  await act(async () => { renderHook(() => useRoomChannels("room", true, [], "General", "Voice")); });
  expect(sendMessage.mock.calls.map(([, wire]) => wire)).toEqual(expect.arrayContaining(published.slice(2)));
});
