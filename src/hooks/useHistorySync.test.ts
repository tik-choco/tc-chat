import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EVENT_PEER_CONNECTED, EVENT_RAW } from '@tik-choco/mistlib-web';
import { act, renderHook } from "@testing-library/preact";
import { useHistorySync } from "./useHistorySync";
import { appendWireLog } from "../lib/chatStore";
import { GLOBAL_ROOM_ID } from "../lib/util";

const sendMessage = vi.fn();
const connected = vi.hoisted(() => ({ value: false }));
let eventListener: ((eventType: number, fromId: string, payload: unknown, roomId?: string) => void) | null = null;

vi.mock("../lib/mistClient", async () => ({
  ...await vi.importActual<typeof import('@tik-choco/mistlib-web')>('@tik-choco/mistlib-web'),
  getNode: vi.fn(async () => ({ sendMessage })),
  subscribeEvent: vi.fn((listener: (eventType: number, fromId: string, payload: unknown) => void) => {
    eventListener = listener;
    return () => {
      eventListener = null;
    };
  }),
  isRawEvent: vi.fn((eventType: number) => eventType === EVENT_RAW),
  decodeRawPayload: vi.fn((payload: unknown) => payload),
  localNodeId: vi.fn(() => "self"),
  hasConnectedPeer: vi.fn(() => connected.value),
}));

describe("useHistorySync", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    eventListener = null;
    connected.value = false;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("broadcasts a history-request shortly after joining", async () => {
    renderHook(() => useHistorySync("r1"));
    await vi.runAllTimersAsync();

    const req = sendMessage.mock.calls.find(
      ([, msg]) => (msg as { type?: string })?.type === "tc-chat:history-request",
    );
    expect(req).toBeTruthy();
    expect(req![0]).toBeNull(); // broadcast
    expect((req![1] as { roomId: string }).roomId).toBe("r1");
  });

  it("replays the signed wire log to a requesting peer", async () => {
    appendWireLog("r1", { id: "w1", type: "tc-chat:message", cid: "c1" });
    appendWireLog("r1", { id: "w2", type: "tc-chat:node", cid: "c2" });

    renderHook(() => useHistorySync("r1"));
    eventListener?.(EVENT_RAW, "peer-x", { type: "tc-chat:history-request", id: "q1", roomId: "r1" });
    await vi.runAllTimersAsync();

    const replayed = sendMessage.mock.calls.filter(([to]) => to === "peer-x");
    expect(replayed.map(([, msg]) => (msg as { id: string }).id)).toEqual(["w1", "w2"]);
  });

  it("ignores its own request echo (fromId is the local node id)", async () => {
    appendWireLog("r1", { id: "w1", type: "tc-chat:message" });
    renderHook(() => useHistorySync("r1"));
    eventListener?.(EVENT_RAW, "self", { type: "tc-chat:history-request", id: "q", roomId: "r1" });
    await vi.runAllTimersAsync();

    expect(sendMessage.mock.calls.some(([to]) => to === "self")).toBe(false);
  });

  it("does not replay history for a different room", async () => {
    appendWireLog("r1", { id: "w1", type: "tc-chat:message" });
    renderHook(() => useHistorySync("r1"));
    eventListener?.(EVENT_RAW, "peer-x", { type: "tc-chat:history-request", id: "q", roomId: "OTHER" });
    await vi.runAllTimersAsync();

    expect(sendMessage.mock.calls.some(([to]) => to === "peer-x")).toBe(false);
  });

  it("never requests or answers history for the ephemeral global room", async () => {
    appendWireLog(GLOBAL_ROOM_ID, { id: "w1", type: "tc-chat:message" });
    renderHook(() => useHistorySync(GLOBAL_ROOM_ID));
    eventListener?.(EVENT_RAW, "peer-x", {
      type: "tc-chat:history-request",
      id: "q",
      roomId: GLOBAL_ROOM_ID,
    });
    await vi.runAllTimersAsync();

    expect(sendMessage).not.toHaveBeenCalled();
  });

  const requests = () => sendMessage.mock.calls.filter(
    ([, msg]) => (msg as { type?: string }).type === "tc-chat:history-request");
  const oldPost = () => ({ type: "tc-chat:post", id: "p", roomId: "r1", timestamp: Date.now() - 60_000 });

  it("reports loading, then unavailable when nobody is there to answer", async () => {
    const { result } = renderHook(() => useHistorySync("r1"));
    expect(result.current).toBe("loading");
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(result.current).toBe("loading");
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(result.current).toBe("unavailable");
  });

  it("is ready once a peer replays an older post, but not on live or foreign-room traffic", async () => {
    const { result } = renderHook(() => useHistorySync("r1"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    act(() => {
      eventListener?.(EVENT_RAW, "peer-x", { ...oldPost(), timestamp: Date.now() }, "r1");
      eventListener?.(EVENT_RAW, "peer-x", { ...oldPost(), roomId: "other" }, "r1");
      eventListener?.(EVENT_RAW, "peer-x", oldPost(), "other");
      eventListener?.(EVENT_RAW, "", oldPost(), "r1"); // vault restore
    });
    expect(result.current).toBe("loading");
    act(() => eventListener?.(EVENT_RAW, "peer-x", oldPost(), "r1"));
    expect(result.current).toBe("ready");
  });

  it("treats a connected peer that stays silent as having no past posts", async () => {
    connected.value = true;
    const { result } = renderHook(() => useHistorySync("r1"));
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(result.current).toBe("ready");
  });

  it("asks a peer that connects later, once, and stops asking after an answer", async () => {
    const { result } = renderHook(() => useHistorySync("r1"));
    act(() => eventListener?.(EVENT_PEER_CONNECTED, "early", null, "r1")); // covered by the broadcast
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(result.current).toBe("unavailable");
    act(() => {
      eventListener?.(EVENT_PEER_CONNECTED, "late", null, "other");
      eventListener?.(EVENT_PEER_CONNECTED, "late", null, "r1");
      eventListener?.(EVENT_PEER_CONNECTED, "late", null, "r1");
    });
    expect(result.current).toBe("loading");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(requests().map(([to]) => to)).toEqual([null, "late"]);
    act(() => eventListener?.(EVENT_RAW, "late", oldPost(), "r1"));
    act(() => eventListener?.(EVENT_PEER_CONNECTED, "later", null, "r1"));
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(requests()).toHaveLength(2);
    expect(result.current).toBe("ready");
  });

  it("starts over when the room changes", async () => {
    connected.value = true;
    const { result, rerender } = renderHook(({ room }) => useHistorySync(room), { initialProps: { room: "r1" } });
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(result.current).toBe("ready");
    connected.value = false;
    rerender({ room: "r2" });
    expect(result.current).toBe("loading");
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(result.current).toBe("unavailable");
  });
});
