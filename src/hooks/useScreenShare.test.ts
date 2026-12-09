import { describe, it, expect, vi, beforeEach } from "vitest";
import { DELIVERY_RELIABLE, EVENT_PEER_CONNECTED, EVENT_PEER_DISCONNECTED, EVENT_RAW, MEDIA_EVENT_TRACK_ADDED, MEDIA_EVENT_TRACK_REMOVED } from '@tik-choco/mistlib-web';
import { renderHook, act } from "@testing-library/preact";
import { useScreenShare } from "./useScreenShare";

const registerLocalTrack = vi.fn();
const setLocalTrackEncoding = vi.fn((_trackId: string, _encoding: unknown) => true);
const unpublishLocalTrack = vi.fn();
const removeLocalTrack = vi.fn();
const sendMessage = vi.fn();
let mediaListener: ((eventType: number, payload: unknown) => void) | null = null;
let rawListener:
  | ((eventType: number, fromId: string, payload: unknown, roomId: string) => void)
  | null = null;

vi.mock("../lib/mistClient", async () => ({
  ...await vi.importActual<typeof import('@tik-choco/mistlib-web')>('@tik-choco/mistlib-web'),
  getNode: vi.fn(async () => ({
    registerLocalTrack,
    unpublishLocalTrack,
    removeLocalTrack,
    sendMessage,
  })),
  localNodeId: () => "self-node",
  // Lazy: the vi.mock factory is hoisted above the const it forwards to.
  setLocalTrackEncoding: (trackId: string, encoding: unknown) =>
    setLocalTrackEncoding(trackId, encoding),
  subscribeMediaEvent: vi.fn((listener: (eventType: number, payload: unknown) => void) => {
    mediaListener = listener;
    return () => {
      mediaListener = null;
    };
  }),
  subscribeEvent: vi.fn(
    (listener: (eventType: number, fromId: string, payload: unknown, roomId: string) => void) => {
      rawListener = listener;
      return () => {
        rawListener = null;
      };
    },
  ),
  isRawEvent: (eventType: number) => eventType === EVENT_RAW,
  // Tests pass the decoded object directly as the payload.
  decodeRawPayload: (payload: unknown) => payload,
}));

function makeTrack(id = "track-1", kind = "video") {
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

describe("useScreenShare", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mediaListener = null;
    rawListener = null;
  });

  it("starts sharing: getDisplayMedia called with video+audio, video track published", async () => {
    const track = makeTrack();
    const stream = { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] };
    const getDisplayMedia = vi.fn(async () => stream);
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });

    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      await result.current.start();
    });

    expect(getDisplayMedia).toHaveBeenCalledWith({
      video: {
        width: { max: 1920 },
        height: { max: 1080 },
        frameRate: { ideal: 30, max: 30 },
      },
      audio: true,
    });
    expect(setLocalTrackEncoding).toHaveBeenCalledWith(
      expect.stringMatching(/^tc-chat-screen:/),
      { maxBitrateBps: 8_000_000, maxFramerate: 30 },
    );
    expect(registerLocalTrack).toHaveBeenCalledWith(
      expect.stringContaining("track-1"),
      track,
      { publish: true, enabled: true },
    );
    expect(result.current.sharing).toBe(true);
  });

  it("registers and publishes a second track when the stream includes audio", async () => {
    const videoTrack = makeTrack("video-1", "video");
    const audioTrack = makeTrack("audio-1", "audio");
    const stream = {
      getVideoTracks: () => [videoTrack],
      getAudioTracks: () => [audioTrack],
      getTracks: () => [videoTrack, audioTrack],
    };
    vi.stubGlobal("navigator", {
      mediaDevices: { getDisplayMedia: vi.fn(async () => stream) },
    });

    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      await result.current.start();
    });

    expect(registerLocalTrack).toHaveBeenCalledTimes(2);
    expect(registerLocalTrack).toHaveBeenCalledWith(
      expect.stringContaining("video-1"),
      videoTrack,
      { publish: true, enabled: true },
    );
    expect(registerLocalTrack).toHaveBeenCalledWith(
      expect.stringContaining("audio-1"),
      audioTrack,
      { publish: true, enabled: true },
    );

    await act(async () => {
      result.current.stop();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(unpublishLocalTrack).toHaveBeenCalledTimes(2);
    expect(removeLocalTrack).toHaveBeenCalledTimes(2);
    expect(videoTrack.stop).toHaveBeenCalled();
    expect(audioTrack.stop).toHaveBeenCalled();
  });

  it("publishes only video when the stream has no audio track (no throw)", async () => {
    const videoTrack = makeTrack("video-1", "video");
    const stream = {
      getVideoTracks: () => [videoTrack],
      getAudioTracks: () => [],
      getTracks: () => [videoTrack],
    };
    vi.stubGlobal("navigator", {
      mediaDevices: { getDisplayMedia: vi.fn(async () => stream) },
    });

    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      await expect(result.current.start()).resolves.toBeUndefined();
    });

    expect(registerLocalTrack).toHaveBeenCalledTimes(1);
    expect(result.current.sharing).toBe(true);
    expect(result.current.error).toBeNull();
    // Silent-success case: getDisplayMedia resolved fine, but there's no
    // audio to publish -- the user likely didn't tick "share audio" in the
    // browser's picker. Surfaced as a non-blocking hint, not `error`.
    expect(result.current.audioMissing).toBe(true);
  });

  it("does not flag audioMissing when the stream includes an audio track", async () => {
    const videoTrack = makeTrack("video-1", "video");
    const audioTrack = makeTrack("audio-1", "audio");
    const stream = {
      getVideoTracks: () => [videoTrack],
      getAudioTracks: () => [audioTrack],
      getTracks: () => [videoTrack, audioTrack],
    };
    vi.stubGlobal("navigator", {
      mediaDevices: { getDisplayMedia: vi.fn(async () => stream) },
    });

    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      await result.current.start();
    });

    expect(result.current.audioMissing).toBe(false);
  });

  it("clears audioMissing after stop, so a later re-share starts clean", async () => {
    const videoTrack = makeTrack("video-1", "video");
    const stream = {
      getVideoTracks: () => [videoTrack],
      getAudioTracks: () => [],
      getTracks: () => [videoTrack],
    };
    vi.stubGlobal("navigator", {
      mediaDevices: { getDisplayMedia: vi.fn(async () => stream) },
    });

    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      await result.current.start();
    });
    expect(result.current.audioMissing).toBe(true);

    await act(async () => {
      result.current.stop();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.audioMissing).toBe(false);
  });

  it("stops sharing: unpublish + track.stop() called", async () => {
    const track = makeTrack();
    const stream = {
      getVideoTracks: () => [track],
      getAudioTracks: () => [],
      getTracks: () => [track],
    };
    vi.stubGlobal("navigator", {
      mediaDevices: { getDisplayMedia: vi.fn(async () => stream) },
    });

    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      await result.current.start();
    });
    await act(async () => {
      result.current.stop();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(unpublishLocalTrack).toHaveBeenCalled();
    expect(removeLocalTrack).toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
    expect(result.current.sharing).toBe(false);
  });

  it("sets error state on getDisplayMedia rejection without throwing", async () => {
    const getDisplayMedia = vi.fn(async () => {
      throw new Error("Permission denied");
    });
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });

    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      await expect(result.current.start()).resolves.toBeUndefined();
    });

    expect(result.current.error).toBeTruthy();
    expect(result.current.sharing).toBe(false);
  });

  it("triggers cleanup/unpublish on native 'ended' event", async () => {
    const track = makeTrack();
    const stream = {
      getVideoTracks: () => [track],
      getAudioTracks: () => [],
      getTracks: () => [track],
    };
    vi.stubGlobal("navigator", {
      mediaDevices: { getDisplayMedia: vi.fn(async () => stream) },
    });

    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      await result.current.start();
    });
    await act(async () => {
      track.fireEnded();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(unpublishLocalTrack).toHaveBeenCalled();
    expect(result.current.sharing).toBe(false);
  });

  it("adds remote video track on TRACK_ADDED and removes it on TRACK_REMOVED", async () => {
    const { result } = renderHook(() => useScreenShare("room-1"));

    const remoteTrack = { id: "remote-1" };
    await act(async () => {
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "peer-1",
        trackId: "remote-1",
        kind: "video",
        track: remoteTrack,
        stream: { id: "s1" },
      });
    });
    expect(result.current.remoteTracks).toHaveLength(1);
    expect(result.current.remoteTracks[0].trackId).toBe("remote-1");

    await act(async () => {
      mediaListener?.(MEDIA_EVENT_TRACK_REMOVED, {
        fromId: "peer-1",
        trackId: "remote-1",
        kind: "video",
        track: remoteTrack,
      });
    });
    expect(result.current.remoteTracks).toHaveLength(0);
  });

  it("ignores our own display track looped back by the mesh", async () => {
    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "self-node", // our own node id (see mock localNodeId)
        trackId: "mine-1",
        kind: "video",
        track: { id: "mine-1" },
        stream: { id: "s-self" },
      });
    });
    expect(result.current.remoteTracks).toHaveLength(0);
  });

  it("ignores camera tracks (tc-chat-cam prefix) -- those render in VideoCallStage instead", async () => {
    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "peer-1",
        trackId: "tc-chat-cam:not-a-screen",
        kind: "video",
        track: { id: "not-a-screen" },
        stream: { id: "s1" },
      });
    });
    expect(result.current.remoteTracks).toHaveLength(0);
  });

  it("keeps one tile per sharer: a re-share replaces the sender's previous track", async () => {
    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "peer-1",
        trackId: "screen-a",
        kind: "video",
        track: { id: "screen-a" },
        stream: { id: "sa" },
      });
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "peer-1",
        trackId: "screen-b", // same sender re-shares with a new track
        kind: "video",
        track: { id: "screen-b" },
        stream: { id: "sb" },
      });
    });
    expect(result.current.remoteTracks).toHaveLength(1);
    expect(result.current.remoteTracks[0].trackId).toBe("screen-b");

    // A late removal for the stale track must not tear down the current tile.
    await act(async () => {
      mediaListener?.(MEDIA_EVENT_TRACK_REMOVED, { fromId: "peer-1", trackId: "screen-a", kind: "video", track: {} });
    });
    expect(result.current.remoteTracks).toHaveLength(1);
    expect(result.current.remoteTracks[0].trackId).toBe("screen-b");
  });

  it("stop() broadcasts a share-stopped message on the share room's channel", async () => {
    const track = makeTrack();
    const stream = {
      getVideoTracks: () => [track],
      getAudioTracks: () => [],
      getTracks: () => [track],
    };
    vi.stubGlobal("navigator", {
      mediaDevices: { getDisplayMedia: vi.fn(async () => stream) },
    });

    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      await result.current.start();
    });
    await act(async () => {
      result.current.stop();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendMessage).toHaveBeenCalledWith(
      null,
      { type: "tc-chat:screen-share-stopped" },
      DELIVERY_RELIABLE,
      "room-1",
    );
  });

  it("removes the sender's tile when their share-stopped broadcast arrives", async () => {
    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "peer-1",
        trackId: "remote-1",
        kind: "video",
        track: { id: "remote-1" },
        stream: { id: "s1" },
      });
    });
    expect(result.current.remoteTracks).toHaveLength(1);

    await act(async () => {
      rawListener?.(EVENT_RAW, "peer-1", { type: "tc-chat:screen-share-stopped" }, "room-1");
    });
    expect(result.current.remoteTracks).toHaveLength(0);
  });

  it("removes a peer's tile when the peer disconnects (no broadcast ever arrives)", async () => {
    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "peer-1",
        trackId: "remote-1",
        kind: "video",
        track: { id: "remote-1" },
        stream: { id: "s1" },
      });
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "peer-2",
        trackId: "remote-2",
        kind: "video",
        track: { id: "remote-2" },
        stream: { id: "s2" },
      });
    });
    expect(result.current.remoteTracks).toHaveLength(2);

    await act(async () => {
      rawListener?.(EVENT_PEER_CONNECTED, "peer-1", new TextEncoder().encode("joined"), "");
    });
    expect(result.current.remoteTracks).toHaveLength(2);

    await act(async () => {
      rawListener?.(EVENT_PEER_DISCONNECTED, "peer-1", new TextEncoder().encode("left"), "");
    });
    expect(result.current.remoteTracks).toHaveLength(1);
    expect(result.current.remoteTracks[0].fromId).toBe("peer-2");
  });

  it("blocks a second start() while the first getDisplayMedia call is still pending", async () => {
    const track = makeTrack();
    const stream = { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] };
    let resolveMedia: (s: typeof stream) => void;
    const mediaPromise = new Promise<typeof stream>((resolve) => {
      resolveMedia = resolve;
    });
    const getDisplayMedia = vi.fn(() => mediaPromise);
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });

    const { result } = renderHook(() => useScreenShare("room-1"));
    let firstDone: Promise<void>;
    await act(async () => {
      firstDone = result.current.start();
      // Second call issued while the first's media promise is still unresolved.
      await result.current.start();
    });

    expect(getDisplayMedia).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveMedia(stream);
      await firstDone;
    });

    expect(registerLocalTrack).toHaveBeenCalledTimes(1);
    expect(result.current.sharing).toBe(true);
  });

  it("discards the capture if stop() runs while getDisplayMedia is still pending", async () => {
    const track = makeTrack();
    const stream = { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] };
    let resolveMedia: (s: typeof stream) => void;
    const mediaPromise = new Promise<typeof stream>((resolve) => {
      resolveMedia = resolve;
    });
    const getDisplayMedia = vi.fn(() => mediaPromise);
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });

    const { result } = renderHook(() => useScreenShare("room-1"));
    let startDone: Promise<void>;
    act(() => {
      startDone = result.current.start();
    });

    // stop() (e.g. the room-change/unmount cleanup) runs before the picker
    // resolves -- localStreamRef is still null at this point.
    await act(async () => {
      result.current.stop();
    });

    await act(async () => {
      resolveMedia(stream);
      await startDone;
    });

    expect(track.stop).toHaveBeenCalled();
    expect(registerLocalTrack).not.toHaveBeenCalled();
    expect(result.current.sharing).toBe(false);
  });

  it("removes the tile when the receiving track itself ends (last-resort teardown)", async () => {
    const remoteTrack = makeTrack("remote-1");
    const { result } = renderHook(() => useScreenShare("room-1"));
    await act(async () => {
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "peer-1",
        trackId: "remote-1",
        kind: "video",
        track: remoteTrack,
        stream: { id: "s1" },
      });
    });
    expect(result.current.remoteTracks).toHaveLength(1);

    await act(async () => {
      remoteTrack.fireEnded();
    });
    expect(result.current.remoteTracks).toHaveLength(0);
  });

  describe("tc-streaming broadcast", () => {
    class FakeStream {
      private readonly tracks: { kind: string }[];
      constructor(tracks: { kind: string }[]) { this.tracks = tracks; }
      getTracks() { return this.tracks; }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
    }
    const SENDER = "tc-streaming-1";
    const video = makeTrack("v", "video");
    const audio = makeTrack("a", "audio");
    // mistlib delivers each track in its own stream, under an id unrelated to
    // the one the sender registered.
    const add = (track: ReturnType<typeof makeTrack>, fromId = SENDER) => act(() =>
      mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId, trackId: `random-${track.id}`, kind: track.kind, track, stream: new FakeStream([track]),
      }));
    const send = (payload: object, roomId: string) => act(() => rawListener?.(EVENT_RAW, SENDER, payload, roomId));

    beforeEach(() => vi.stubGlobal("MediaStream", FakeStream));

    it.each([["video first", [video, audio]], ["audio first", [audio, video]]])(
      "plays the sound with the picture (%s)", (_label, order) => {
        const { result } = renderHook(() => useScreenShare("room-1"));
        order.forEach((track) => add(track));
        expect(result.current.remoteTracks).toHaveLength(1);
        expect(result.current.remoteTracks[0].stream.getTracks()).toEqual([video, audio]);

        send({ type: "tc-chat:screen-share-stopped" }, "room-1");
        expect(result.current.remoteTracks).toEqual([]);
        add(video);
        expect(result.current.remoteTracks[0].stream.getTracks()).toEqual([video]);
      });

    it("never attaches another peer's audio, which may be a microphone", () => {
      const { result } = renderHook(() => useScreenShare("room-1"));
      add(video, "peer-1");
      add(audio, "peer-1");
      expect(result.current.remoteTracks[0].stream.getTracks()).toEqual([video]);
    });

    it("plays the sound of another tc-chat user's share, recognised by its track name", () => {
      const { result } = renderHook(() => useScreenShare("room-1"));
      add(video, "peer-1");
      act(() => mediaListener?.(MEDIA_EVENT_TRACK_ADDED, {
        fromId: "peer-1", trackId: "tc-chat-screen-audio:a", kind: "audio", track: audio,
      }));
      expect(result.current.remoteTracks[0].stream.getTracks()).toEqual([video, audio]);
    });

    it("shows the broadcast only in the room it was announced in", () => {
      const { result, rerender } = renderHook(({ room }) => useScreenShare(room), { initialProps: { room: "room-1" } });
      send({ type: "tc-chat:presence", name: "TC Streaming" }, "room-1");
      add(video);
      expect(result.current.remoteTracks).toHaveLength(1);
      rerender({ room: "room-2" });
      expect(result.current.remoteTracks).toHaveLength(0);
      rerender({ room: "room-1" });
      expect(result.current.remoteTracks).toHaveLength(1);
    });
  });
});
