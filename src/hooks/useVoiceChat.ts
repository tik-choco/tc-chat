import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  decodeRawPayload, DELIVERY_RELIABLE, EVENT_PEER_CONNECTED, EVENT_PEER_DISCONNECTED,
  getNode, isRawEvent, localNodeId, MEDIA_EVENT_TRACK_ADDED, MEDIA_EVENT_TRACK_REMOVED,
  subscribeEvent, subscribeMediaEvent,
} from "../lib/mistClient";
import { DEFAULT_VOICE_CHANNEL_ID, isChannelId, roomSupportsChannels } from "../lib/util";
import { matchesVoiceTrack, voiceChannelKey, voiceTrackId, voiceTrackKey } from "../lib/voiceChannels";
import type { Peer } from "./usePresence";

export interface RemoteAudioTrack {
  trackId: string;
  fromId: string;
  stream: MediaStream;
}

interface VoiceStateWire extends Record<string, unknown> {
  type: "tc-chat:voice-state";
  roomId: string;
  channel: string | null;
}

interface LocalVoice {
  node: Awaited<ReturnType<typeof getNode>>;
  roomId: string;
  channel: string;
  key: string | null;
  trackId: string;
  stream: MediaStream;
}

function sendVoiceState(node: LocalVoice["node"], roomId: string, channel: string | null, target: string | null) {
  if (!roomSupportsChannels(roomId)) return;
  const wire: VoiceStateWire = { type: "tc-chat:voice-state", roomId, channel };
  try {
    node.sendMessage(target, wire, DELIVERY_RELIABLE, roomId);
  } catch (error) {
    console.debug("tc-chat: voice state send skipped", error);
  }
}

function stopCapture({ node, stream, trackId }: LocalVoice) {
  stream.getTracks().forEach((track) => track.stop());
  try {
    node.unpublishLocalTrack(trackId);
  } finally {
    node.removeLocalTrack(trackId);
  }
}

export function useVoiceChat(roomId: string | null, peers: Peer[] = [], selfName = "") {
  const [local, setLocal] = useState<LocalVoice | null>(null);
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState(false);
  const [tracks, setTracks] = useState<RemoteAudioTrack[]>([]);
  const [peerChannels, setPeerChannels] = useState(new Map<string, string | null>());
  const localRef = useRef<LocalVoice | null>(null);
  const mutedRef = useRef(false);
  const roomRef = useRef(roomId);
  roomRef.current = roomId;
  // Capture is single-flight. Teardown invalidates both pending key derivation
  // and pending getUserMedia before either can publish into a departed room.
  const joiningRef = useRef(false);
  const generationRef = useRef(0);

  const leave = useCallback(() => {
    generationRef.current++;
    const current = localRef.current;
    localRef.current = null;
    setLocal(null);
    mutedRef.current = false;
    setMuted(false);
    setError(false);
    if (!current) return;
    sendVoiceState(current.node, current.roomId, null, null);
    try {
      stopCapture(current);
    } catch (error) {
      console.debug("tc-chat: voice track already unregistered", error);
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    const removeTrack = (fromId: string, trackId: string) =>
      setTracks((previous) => previous.filter((t) => t.fromId !== fromId || t.trackId !== trackId));
    // Media is node-wide and mistlib keeps previously visited rooms joined.
    // Retain live tracks across room switches and choose what plays below.
    const unsubscribe = subscribeMediaEvent((event, { kind, fromId, trackId, track }) => {
      const key = voiceTrackKey(trackId);
      if (kind !== "audio" || key === undefined || fromId === localNodeId()) return;
      if (event === MEDIA_EVENT_TRACK_ADDED && track.readyState !== "ended") {
        const remote = { trackId, fromId, stream: new MediaStream([track]) };
        setTracks((previous) => [
          ...previous.filter((t) => t.fromId !== fromId || !matchesVoiceTrack(t.trackId, key)),
          remote,
        ]);
        track.addEventListener("ended", () => {
          if (!disposed) removeTrack(fromId, trackId);
        }, { once: true });
      } else if (event === MEDIA_EVENT_TRACK_REMOVED) {
        removeTrack(fromId, trackId);
      }
    });

    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    setPeerChannels(new Map());
    if (!roomId) return;
    let disposed = false;

    async function announce(target: string | null) {
      if (!roomSupportsChannels(roomId)) return;
      const node = await getNode();
      if (disposed || roomRef.current !== roomId) return;
      const current = localRef.current;
      sendVoiceState(node, roomId, current?.roomId === roomId ? current.channel : null, target);
    }

    const unsubscribe = subscribeEvent((event, fromId, payload, evtRoomId) => {
      if (evtRoomId !== roomId || roomRef.current !== roomId || fromId === localNodeId()) return;
      if (event === EVENT_PEER_CONNECTED) {
        void announce(fromId).catch(() => {});
      } else if (event === EVENT_PEER_DISCONNECTED) {
        setPeerChannels((previous) => {
          const next = new Map(previous);
          next.delete(fromId);
          return next;
        });
        setTracks((previous) => previous.filter((t) => t.fromId !== fromId));
      } else if (roomSupportsChannels(roomId) && isRawEvent(event)) {
        const wire = decodeRawPayload(payload) as VoiceStateWire | null;
        if (wire?.type !== "tc-chat:voice-state" || wire.roomId !== roomId ||
            (wire.channel !== null && !isChannelId(wire.channel))) return;
        setPeerChannels((previous) => new Map(previous).set(fromId, wire.channel));
        if (wire.channel === null) {
          // This may be a peer returning to a room whose transport session
          // never closed. Re-greet it if we have active voice to announce.
          const current = localRef.current;
          if (current?.roomId === roomId) sendVoiceState(current.node, roomId, current.channel, fromId);
        }
      }
    });

    void announce(null).catch(() => {});
    return () => {
      disposed = true;
      unsubscribe();
      leave();
    };
  }, [roomId, leave]);

  async function join(channel = DEFAULT_VOICE_CHANNEL_ID) {
    const previous = localRef.current;
    if (!roomId || roomRef.current !== roomId || !isChannelId(channel) ||
        (channel !== DEFAULT_VOICE_CHANNEL_ID && !roomSupportsChannels(roomId)) ||
        previous?.channel === channel || joiningRef.current) return;
    joiningRef.current = true;
    setError(false);
    const generation = generationRef.current;
    const isCurrent = () => roomRef.current === roomId && generation === generationRef.current;
    let capture: MediaStream | undefined;
    try {
      const node = await getNode();
      const key = channel === DEFAULT_VOICE_CHANNEL_ID ? null : await voiceChannelKey(roomId, channel);
      if (!isCurrent()) return;
      capture = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (!isCurrent()) return;
      const [track] = capture.getAudioTracks();
      const trackId = voiceTrackId(key, track.id);
      const next = { node, roomId, channel, key, trackId, stream: capture };
      node.registerLocalTrack(trackId, track, { publish: true, enabled: !mutedRef.current });
      capture = undefined;
      localRef.current = next;
      setLocal(next);
      track.addEventListener("ended", () => {
        if (localRef.current === next) leave();
      }, { once: true });
      sendVoiceState(node, roomId, channel, null);
      if (previous) stopCapture(previous);
    } catch (err) {
      if (isCurrent() && localRef.current === previous) setError(true);
      console.debug("tc-chat: voice join failed", err);
    } finally {
      capture?.getTracks().forEach((track) => track.stop());
      joiningRef.current = false;
    }
  }

  function toggleMute() {
    const current = localRef.current;
    if (!current) return;
    current.node.setLocalTrackEnabled(current.trackId, mutedRef.current);
    mutedRef.current = !mutedRef.current;
    setMuted(mutedRef.current);
  }

  const active = roomId && local?.roomId === roomId ? local : null;
  const peersById = useMemo(() => new Map(peers.map((peer) => [peer.id, peer])), [peers]);
  const remoteTracks = active ? tracks.filter((track) =>
    matchesVoiceTrack(track.trackId, active.key) &&
    (peerChannels.has(track.fromId) ? peerChannels.get(track.fromId) === active.channel
      : active.key !== null || peersById.has(track.fromId)),
  ) : [];
  const participantsByChannel = new Map<string, Peer[]>();
  function addParticipant(channel: string, peer: Peer) {
    const list = participantsByChannel.get(channel) ?? [];
    list.push(peer);
    participantsByChannel.set(channel, list);
  }
  for (const [id, channel] of peerChannels) {
    if (channel !== null) addParticipant(channel, peersById.get(id) ?? { id, name: "" });
  }
  // Legacy peers don't announce voice state. Their room presence associates
  // their legacy mic track with the currently viewed room when possible.
  for (const id of new Set(tracks.filter((track) => matchesVoiceTrack(track.trackId, null)).map((t) => t.fromId))) {
    const peer = peersById.get(id);
    if (peer && !peerChannels.has(id)) addParticipant(DEFAULT_VOICE_CHANNEL_ID, peer);
  }
  if (active) addParticipant(active.channel, { id: localNodeId(), name: selfName });

  return {
    joined: !!active,
    channelId: active?.channel ?? null,
    muted, error, remoteTracks, participantsByChannel, join, leave, toggleMute,
  };
}
