import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EVENT_PEER_CONNECTED, EVENT_PEER_DISCONNECTED, EVENT_RAW, MEDIA_EVENT_TRACK_ADDED, MEDIA_EVENT_TRACK_REMOVED } from '@tik-choco/mistlib-web';
import { renderHook, act, cleanup } from "@testing-library/preact";
import { useVoiceChat } from "./useVoiceChat";
import { voiceChannelKey, voiceTrackId } from "../lib/voiceChannels";

const registerLocalTrack = vi.fn();
const unpublishLocalTrack = vi.fn();
const removeLocalTrack = vi.fn();
const setLocalTrackEnabled = vi.fn();
const sendMessage = vi.fn();
let rawListener: ((event: number, id: string, payload: unknown, roomId: string) => void) | null = null;
let mediaListener: ((eventType: number, payload: unknown) => void) | null = null;

vi.mock("../lib/mistClient", async () => ({
  ...await vi.importActual<typeof import('@tik-choco/mistlib-web')>('@tik-choco/mistlib-web'),
  getNode: vi.fn(async () => ({
    registerLocalTrack,
    unpublishLocalTrack,
    removeLocalTrack,
    setLocalTrackEnabled,
    sendMessage,
  })),
  localNodeId: () => "self-node",
  isRawEvent: (event: number) => event === EVENT_RAW,
  decodeRawPayload: (payload: unknown) => payload,
  subscribeEvent: vi.fn((listener: NonNullable<typeof rawListener>) => {
    rawListener = listener;
    return () => { rawListener = null; };
  }),
  subscribeMediaEvent: vi.fn((listener: (eventType: number, payload: unknown) => void) => {
    mediaListener = listener;
    return () => {
      mediaListener = null;
    };
  }),
}));

function makeTrack(id = "track-1", kind = "audio") {
  const listeners: Record<string, () => void> = {};
  return {
    id,
    kind,
    stop: vi.fn(),
    addEventListener: vi.fn((event: string, handler: () => void) => {
      listeners[event] = handler;
    }),
    fireEnded: () => listeners["ended"]?.(),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useVoiceChat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("MediaStream", class {
      constructor(tracks: unknown[]) {
        Object.assign(this, { tracks });
      }
    });
    mediaListener = null;
    rawListener = null;
  });

  it("joins: getUserMedia audio-only, track published under the tc-chat-mic prefix", async () => {
    const track = makeTrack();
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    const getUserMedia = vi.fn(async () => stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

    const { result } = renderHook(() => useVoiceChat("room-1"));
    await act(async () => {
      await result.current.join();
    });

    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    expect(registerLocalTrack).toHaveBeenCalledWith(
      expect.stringContaining("track-1"),
      track,
      { publish: true, enabled: true },
    );
    expect(result.current.joined).toBe(true);
    expect(result.current.muted).toBe(false);
  });

  it("leaves: unpublish + track.stop() called", async () => {
    const track = makeTrack();
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => stream) } });

    const { result } = renderHook(() => useVoiceChat("room-1"));
    await act(async () => {
      await result.current.join();
    });
    await act(async () => {
      result.current.leave();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(unpublishLocalTrack).toHaveBeenCalled();
    expect(removeLocalTrack).toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
    expect(result.current.joined).toBe(false);
  });

  it("toggleMute flips muted and disables the local track", async () => {
    const track = makeTrack();
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => stream) } });

    const { result } = renderHook(() => useVoiceChat("room-1"));
    await act(async () => {
      await result.current.join();
    });
    await act(async () => {
      await result.current.toggleMute();
    });

    expect(setLocalTrackEnabled).toHaveBeenCalledWith(expect.stringContaining("track-1"), false);
    expect(result.current.muted).toBe(true);
  });

  it("plays a remote mic only while joined, and cleans up on track removal, ended and room disconnect", async () => {
    const track = makeTrack("remote-1");
    const local = makeTrack();
    const stream = { getAudioTracks: () => [local], getTracks: () => [local] };
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => stream) } });
    const peers = [{ id: "peer-1", name: "Bob" }];
    const { result } = renderHook(() => useVoiceChat("room-1", peers));
    const remote = {
      kind: "audio", trackId: "tc-chat-mic:remote-1", fromId: "peer-1", track, stream: { id: "s1" },
    };
    await act(async () => { mediaListener?.(MEDIA_EVENT_TRACK_ADDED, remote); });
    expect(result.current.remoteTracks).toHaveLength(0);
    expect(result.current.participantsByChannel.get("voice")).toEqual(peers);

    await act(async () => { await result.current.join(); });
    expect(result.current.remoteTracks).toHaveLength(1);
    await act(async () => { mediaListener?.(MEDIA_EVENT_TRACK_REMOVED, remote); });
    expect(result.current.remoteTracks).toHaveLength(0);
    await act(async () => { mediaListener?.(MEDIA_EVENT_TRACK_ADDED, remote); });
    await act(async () => { track.fireEnded(); });
    expect(result.current.remoteTracks).toHaveLength(0);
    await act(async () => { mediaListener?.(MEDIA_EVENT_TRACK_ADDED, remote); });
    await act(async () => { rawListener?.(EVENT_PEER_DISCONNECTED, "peer-1", null, "elsewhere"); });
    expect(result.current.remoteTracks).toHaveLength(1);
    await act(async () => { rawListener?.(EVENT_PEER_DISCONNECTED, "peer-1", null, "room-1"); });
    expect(result.current.remoteTracks).toHaveLength(0);
  });

  it("switches keyed audio, greets late joiners and tracks voice state on the room topic", async () => {
    const first = makeTrack("mic-1");
    const second = makeTrack("mic-2");
    const capture = (track: ReturnType<typeof makeTrack>) => ({
      getAudioTracks: () => [track], getTracks: () => [track],
    });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn()
      .mockResolvedValueOnce(capture(first)).mockResolvedValueOnce(capture(second)) } });
    const peers = [{ id: "bob-node", name: "Bob" }];
    const { result } = renderHook(() => useVoiceChat("room-1", peers, "Alice"));
    await act(async () => { await result.current.join(); });
    await act(async () => { await result.current.join("studio"); });
    const key = await voiceChannelKey("room-1", "studio");
    expect(registerLocalTrack.mock.calls.map(([id]) => id)).toEqual([
      "tc-chat-mic:mic-1", voiceTrackId(key, "mic-2"),
    ]);
    expect(first.stop).toHaveBeenCalledOnce();
    expect(result.current.channelId).toBe("studio");

    const state = { type: "tc-chat:voice-state", roomId: "room-1", channel: "studio" };
    await act(async () => {
      rawListener?.(EVENT_PEER_CONNECTED, "late", null, "room-1");
      rawListener?.(EVENT_RAW, "bob-node", state, "elsewhere");
    });
    expect(sendMessage).toHaveBeenCalledWith("late", state, expect.any(Number), "room-1");
    expect(result.current.participantsByChannel.get("studio")).toEqual([{ id: "self-node", name: "Alice" }]);

    await act(async () => {
      rawListener?.(EVENT_RAW, "bob-node", state, "room-1");
      for (const [fromId, trackId] of [
        ["bob-node", voiceTrackId(key, "bob-mic")], ["bob-node", "tc-chat-mic:legacy"],
        ["self-node", voiceTrackId(key, "loopback")],
      ]) {
        mediaListener?.(MEDIA_EVENT_TRACK_ADDED, { fromId, trackId, kind: "audio", track: makeTrack(), stream: {} });
      }
    });
    expect(result.current.participantsByChannel.get("studio")?.map(({ name }) => name)).toEqual(["Bob", "Alice"]);
    expect(result.current.remoteTracks.map(({ trackId }) => trackId)).toEqual([voiceTrackId(key, "bob-mic")]);
    await act(async () => {
      rawListener?.(EVENT_RAW, "bob-node", { ...state, channel: null }, "room-1");
      result.current.leave();
    });
    expect(result.current.participantsByChannel.size).toBe(0);
    expect(sendMessage).toHaveBeenLastCalledWith(null, { ...state, channel: null }, expect.any(Number), "room-1");
  });

  it("ignores our own mic looped back by the mesh", async () => {
    const { result } = renderHook(() => useVoiceChat("room-1"));
    await act(async () => {
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "self-node",
        trackId: "tc-chat-mic:mine-1",
        kind: "audio",
        track: makeTrack("mine-1"),
        stream: { id: "s-self" },
      });
    });
    expect(result.current.remoteTracks).toHaveLength(0);
  });

  it("blocks a second join() while the first getUserMedia call is still pending", async () => {
    const track = makeTrack();
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    let resolveMedia: (s: typeof stream) => void;
    const mediaPromise = new Promise<typeof stream>((resolve) => {
      resolveMedia = resolve;
    });
    const getUserMedia = vi.fn(() => mediaPromise);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

    const { result } = renderHook(() => useVoiceChat("room-1"));
    let firstDone: Promise<void>;
    await act(async () => {
      firstDone = result.current.join();
      // Second call issued while the first's media promise is still unresolved.
      await result.current.join();
    });

    expect(getUserMedia).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveMedia(stream);
      await firstDone;
    });

    expect(registerLocalTrack).toHaveBeenCalledTimes(1);
    expect(result.current.joined).toBe(true);
  });

  it("discards the capture if leave() runs while getUserMedia is still pending", async () => {
    const track = makeTrack();
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    let resolveMedia: (s: typeof stream) => void;
    const mediaPromise = new Promise<typeof stream>((resolve) => {
      resolveMedia = resolve;
    });
    const getUserMedia = vi.fn(() => mediaPromise);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

    const { result } = renderHook(() => useVoiceChat("room-1"));
    let joinDone: Promise<void>;
    await act(async () => {
      joinDone = result.current.join();
      // Let the getNode() await ahead of getUserMedia settle first, so the
      // pending await when leave() runs below is genuinely getUserMedia.
      await Promise.resolve();
      await Promise.resolve();
    });

    // leave() (e.g. the room-change/unmount cleanup) runs before getUserMedia
    // resolves -- localStreamRef is still null at this point.
    await act(async () => {
      result.current.leave();
    });

    await act(async () => {
      resolveMedia(stream);
      await joinDone;
    });

    expect(track.stop).toHaveBeenCalled();
    expect(registerLocalTrack).not.toHaveBeenCalled();
    expect(result.current.joined).toBe(false);
  });

  it("bails out of join() if leave() runs while getNode() is still pending", async () => {
    const { getNode } = await import("../lib/mistClient");
    let resolveNode: (node: unknown) => void;
    const nodePromise = new Promise((resolve) => {
      resolveNode = resolve;
    });
    (getNode as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => nodePromise);

    const track = makeTrack();
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    const getUserMedia = vi.fn(async () => stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

    const { result } = renderHook(() => useVoiceChat("room-1"));
    let joinDone: Promise<void>;
    act(() => {
      joinDone = result.current.join();
    });

    // leave() runs while still awaiting getNode() -- getUserMedia must never
    // even be called once the join is cancelled.
    await act(async () => {
      result.current.leave();
    });

    await act(async () => {
      resolveNode({ registerLocalTrack, unpublishLocalTrack, removeLocalTrack, setLocalTrackEnabled });
      await joinDone;
    });

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(registerLocalTrack).not.toHaveBeenCalled();
    expect(result.current.joined).toBe(false);
  });
});
