// Carries tc-chat's track names ("tc-chat-mic:…", "tc-chat-cam:…", see the media
// hooks) to other peers. mistlib uses the name a track is registered under only
// locally; a remote peer sees ids chosen by the browser, which say nothing about
// whether audio is a microphone or a screen's sound. What does survive the trip
// is the id of the MediaStream a track is sent in, so every local track gets a
// stream of its own and peers are told which name belongs to which stream id.
import {
  MEDIA_EVENT_TRACK_ADDED,
  MEDIA_EVENT_TRACK_REMOVED,
  type MediaEventPayload,
} from "@tik-choco/mistlib-web";

export const MEDIA_TRACKS_TYPE = "tc-chat:media-tracks";

export interface MediaTracksWire extends Record<string, unknown> {
  type: typeof MEDIA_TRACKS_TYPE;
  /** Every track the sender has registered: stream id -> track name. */
  streams: Record<string, string>;
}

const NAME_PREFIX = "tc-chat-";
/**
 * tc-streaming broadcasts into a room by joining it under a node id with this
 * prefix. It doesn't announce names, and publishes only screen tracks.
 */
export const BROADCASTER_PREFIX = "tc-streaming-";
/** How long an unnamed video may wait for its name before it's shown as a screen share. */
export const UNNAMED_VIDEO_DELAY_MS = 5000;
const MAX_NAMES = 16;
const MAX_LENGTH = 256;

const sendStreams = new WeakMap<MediaStreamTrack, MediaStream>();

/** Makes mistlib send a track prepared by `nameLocalTrack` in its own known stream. */
export function installTrackStreams(prototype: Pick<RTCPeerConnection, "addTrack">): void {
  const addTrack = prototype.addTrack;
  prototype.addTrack = function (this: RTCPeerConnection, track, ...streams) {
    const stream = sendStreams.get(track);
    return addTrack.call(this, track, ...(stream ? [stream] : streams));
  };
}

/** The names of this page's own tracks. */
export function createLocalTrackNames() {
  const names = new Map<string, string>();
  return {
    /** Call before registering the track with mistlib. */
    add(name: string, track: MediaStreamTrack): void {
      // mistlib calls clone() on tracks it only means to reference. A real copy
      // would lose the stream above, and keep the microphone or camera open
      // after the original is stopped.
      track.clone = () => track;
      const stream = sendStreams.get(track) ?? new MediaStream([track]);
      sendStreams.set(track, stream);
      names.set(name, stream.id);
    },
    remove: (name: string) => void names.delete(name),
    wire: (): MediaTracksWire | null => names.size === 0 ? null : {
      type: MEDIA_TRACKS_TYPE,
      streams: Object.fromEntries([...names].map(([name, streamId]) => [streamId, name])),
    },
  };
}

function readNames(wire: { streams?: unknown }): Map<string, string> {
  if (!wire.streams || typeof wire.streams !== "object") return new Map();
  return new Map(Object.entries(wire.streams).slice(0, MAX_NAMES).filter((entry): entry is [string, string] => {
    const [streamId, name] = entry as [string, unknown];
    return streamId.length <= MAX_LENGTH && typeof name === "string" &&
      name.startsWith(NAME_PREFIX) && name.length <= MAX_LENGTH;
  }));
}

type Dispatch = (eventType: number, payload: MediaEventPayload) => void;

/**
 * Rewrites the `trackId` of remote media events to the sender's name for the
 * track. Media and messages race each other, so a track whose name isn't known
 * yet is held back. Unnamed audio is never passed on: it could be a microphone
 * from a voice channel we aren't in.
 */
export function createRemoteTrackNames(dispatch: Dispatch) {
  const names = new Map<string, Map<string, string>>();
  const waiting = new Map<string, { payload: MediaEventPayload; timer?: ReturnType<typeof setTimeout> }>();
  const named = new Map<string, { fromId: string; name: string }>();
  const keyOf = (payload: MediaEventPayload) => JSON.stringify([payload.fromId, payload.trackId]);

  function forget(key: string) {
    clearTimeout(waiting.get(key)?.timer);
    waiting.delete(key);
  }

  function release(key: string, payload: MediaEventPayload): boolean {
    const name = names.get(payload.fromId)?.get(payload.stream?.id ?? "");
    if (name === undefined) return false;
    forget(key);
    if (payload.track.readyState === "ended") return true;
    named.set(key, { fromId: payload.fromId, name });
    dispatch(MEDIA_EVENT_TRACK_ADDED, { ...payload, trackId: name });
    return true;
  }

  return {
    onMedia(eventType: number, payload: MediaEventPayload): void {
      const key = keyOf(payload);
      if (eventType === MEDIA_EVENT_TRACK_REMOVED) {
        forget(key);
        const name = named.get(key)?.name ?? payload.trackId;
        named.delete(key);
        dispatch(eventType, { ...payload, trackId: name });
        return;
      }
      if (eventType !== MEDIA_EVENT_TRACK_ADDED || payload.trackId.startsWith(NAME_PREFIX) ||
          payload.fromId.startsWith(BROADCASTER_PREFIX)) {
        dispatch(eventType, payload);
        return;
      }
      if (release(key, payload)) return;
      forget(key);
      waiting.set(key, {
        payload,
        // Screen shares from peers that don't announce names keep working.
        timer: payload.kind !== "video" ? undefined : setTimeout(() => {
          waiting.delete(key);
          if (payload.track.readyState !== "ended") dispatch(eventType, payload);
        }, UNNAMED_VIDEO_DELAY_MS),
      });
    },
    onWire(fromId: string, wire: { streams?: unknown }): void {
      names.set(fromId, readNames(wire));
      for (const [key, { payload }] of [...waiting]) {
        if (payload.fromId === fromId) release(key, payload);
      }
    },
    onPeerDisconnected(fromId: string): void {
      names.delete(fromId);
      for (const [key, { payload }] of [...waiting]) if (payload.fromId === fromId) forget(key);
      for (const [key, track] of [...named]) if (track.fromId === fromId) named.delete(key);
    },
  };
}
