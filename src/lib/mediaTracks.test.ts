import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEDIA_EVENT_TRACK_ADDED as ADDED, MEDIA_EVENT_TRACK_REMOVED as REMOVED, type MediaEventPayload } from "@tik-choco/mistlib-web";
import { createLocalTrackNames, createRemoteTrackNames, installTrackStreams, UNNAMED_VIDEO_DELAY_MS } from "./mediaTracks";

const media = (kind: string, id: string, fromId = "peer") => ({
  fromId, kind, trackId: `browser-${id}`, track: { readyState: "live" }, stream: { id: `stream-${id}` },
}) as unknown as MediaEventPayload;

describe("local track names", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends a named track uncopied, in the stream announced for it", () => {
    let count = 0;
    vi.stubGlobal("MediaStream", class { id = `own-${++count}`; });
    const addTrack = vi.fn();
    const connection = { addTrack } as unknown as RTCPeerConnection;
    installTrackStreams(connection);
    const local = createLocalTrackNames();
    expect(local.wire()).toBeNull();

    const mic = { clone: () => ({}) } as unknown as MediaStreamTrack;
    local.add("tc-chat-mic:1", mic);
    expect(mic.clone()).toBe(mic);
    connection.addTrack(mic, { id: "engine" } as MediaStream);
    expect(addTrack).toHaveBeenCalledWith(mic, expect.objectContaining({ id: "own-1" }));
    expect(local.wire()?.streams).toEqual({ "own-1": "tc-chat-mic:1" });

    const other = {} as MediaStreamTrack;
    connection.addTrack(other, { id: "engine" } as MediaStream);
    expect(addTrack).toHaveBeenLastCalledWith(other, { id: "engine" });
    local.remove("tc-chat-mic:1");
    expect(local.wire()).toBeNull();
  });
});

describe("remote track names", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const dispatch = vi.fn();
    const remote = createRemoteTrackNames(dispatch);
    return { remote, seen: () => dispatch.mock.calls.map(([type, p]) => [type, p.trackId]) };
  }

  it("names tracks whether the announcement comes before or after the media", () => {
    const { remote, seen } = setup();
    remote.onMedia(ADDED, media("video", "a"));
    expect(seen()).toEqual([]);
    remote.onWire("peer", { streams: { "stream-a": "tc-chat-cam:1", "stream-b": "tc-chat-mic:2" } });
    remote.onMedia(ADDED, media("audio", "b"));
    vi.advanceTimersByTime(UNNAMED_VIDEO_DELAY_MS);
    remote.onWire("peer", { streams: {} });
    remote.onMedia(REMOVED, media("video", "a"));
    expect(seen()).toEqual([[ADDED, "tc-chat-cam:1"], [ADDED, "tc-chat-mic:2"], [REMOVED, "tc-chat-cam:1"]]);
  });

  it("passes unnamed video on after a delay, and unnamed audio never", () => {
    const { remote, seen } = setup();
    remote.onMedia(ADDED, media("video", "a"));
    remote.onMedia(ADDED, media("audio", "b"));
    vi.advanceTimersByTime(UNNAMED_VIDEO_DELAY_MS);
    expect(seen()).toEqual([[ADDED, "browser-a"]]);
  });

  it("passes tc-streaming tracks on at once", () => {
    const { remote, seen } = setup();
    remote.onMedia(ADDED, media("audio", "a", "tc-streaming-1"));
    expect(seen()).toEqual([[ADDED, "browser-a"]]);
  });

  it("ignores malformed names, other peers' announcements and departed peers", () => {
    const { remote, seen } = setup();
    remote.onMedia(ADDED, media("audio", "a"));
    remote.onWire("peer", { streams: { "stream-a": 1 } });
    remote.onWire("peer", { streams: { "stream-a": "other:1" } });
    remote.onWire("peer", { streams: null });
    remote.onWire("someone", { streams: { "stream-a": "tc-chat-mic:1" } });
    remote.onPeerDisconnected("peer");
    remote.onWire("peer", { streams: { "stream-a": "tc-chat-mic:1" } });
    expect(seen()).toEqual([]);
  });
});
