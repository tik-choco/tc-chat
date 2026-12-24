import { act, cleanup, renderHook, waitFor } from "@testing-library/preact";
import { EVENT_RAW } from "@tik-choco/mistlib-web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDidIdentity, signStringWithDidIdentity } from "../crypto/didIdentity";
import { stableStringify, verifyWire } from "../lib/wireSign";
import { useRoomMeta } from "./useRoomMeta";

type Listener = (event: number, from: string, payload: unknown, room?: string) => void;
let listener: Listener | null = null;
const sendMessage = vi.fn();

vi.mock("../lib/mistClient", async () => ({
  ...await vi.importActual<typeof import("@tik-choco/mistlib-web")>("@tik-choco/mistlib-web"),
  getNode: vi.fn(async () => ({ sendMessage })),
  subscribeEvent: vi.fn((next: Listener) => { listener = next; return () => { listener = null; }; }),
  isRawEvent: (event: number) => event === EVENT_RAW,
  decodeRawPayload: (payload: unknown) => payload,
}));

beforeEach(() => { localStorage.clear(); sendMessage.mockClear(); });
afterEach(cleanup);

it("signs the room into its own updates", async () => {
  const { result } = renderHook(() => useRoomMeta("room-a"));
  act(() => result.current.setRoomMeta({ name: "Lounge" }));
  await waitFor(() => expect(sendMessage).toHaveBeenCalled());
  const wire = sendMessage.mock.calls[0][1] as Record<string, unknown>;
  expect(wire.roomId).toBe("room-a");
  expect(await verifyWire(wire)).toBe(true);
});

it("ignores a name signed for another room and still accepts older wires", async () => {
  const peer = await createDidIdentity();
  const signed = async (fields: Record<string, unknown>) => {
    const wire = { type: "tc-chat:room-meta", fromId: peer.did, iconCid: "", ...fields };
    return { ...wire, signature: await signStringWithDidIdentity(peer, stableStringify(wire)) };
  };
  const { result } = renderHook(() => useRoomMeta("room-a"));
  const elsewhere = await signed({ roomId: "room-b", name: "Elsewhere", updatedAt: 9 });
  const older = await signed({ name: "Older", updatedAt: 1 });
  act(() => { listener?.(EVENT_RAW, "peer", elsewhere, "room-a"); listener?.(EVENT_RAW, "peer", older, "room-a"); });
  await waitFor(() => expect(result.current.meta?.name).toBe("Older"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  expect(result.current.meta?.name).toBe("Older");
});
