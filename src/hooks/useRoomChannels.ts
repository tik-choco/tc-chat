import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ensureDidIdentity } from "../crypto/didIdentity";
import type { PostNode } from "../lib/chatStore";
import {
  decodeRawPayload, DELIVERY_RELIABLE, EVENT_PEER_CONNECTED, getNode, isRawEvent, subscribeEvent,
} from "../lib/mistClient";
import {
  builtinChannelKind, MAX_ROOM_CHANNELS, loadRoomChannelsStore, mergeRoomChannel,
  validChannelRecord, visibleRoomChannels, type ChannelKind, type RoomChannelRecord,
  type RoomChannelRecords,
} from "../lib/roomChannelsStore";
import { newId, roomSupportsChannels } from "../lib/util";
import { signWireFields, verifyWire } from "../lib/wireSign";

interface ChannelWire extends Record<string, unknown>, RoomChannelRecord {
  type: "tc-chat:channel";
  roomId: string;
  channelId: string;
  deleted: boolean;
  signature: string;
}

const EMPTY: RoomChannelRecords = {};

function channelFields(roomId: string, channelId: string, record: RoomChannelRecord) {
  return {
    type: "tc-chat:channel" as const,
    roomId,
    channelId,
    name: record.name,
    kind: record.kind,
    deleted: record.deleted ?? false,
    ...(record.position === undefined ? {} : { position: record.position }),
    updatedAt: record.updatedAt,
    fromId: record.fromId,
  };
}

export function useRoomChannels(
  roomId: string | null,
  joined: boolean,
  posts: PostNode[],
  defaultTextName: string,
  defaultVoiceName: string,
) {
  const room = roomSupportsChannels(roomId) ? roomId : null;
  const [store, setStore] = useState(loadRoomChannelsStore);
  const current = useRef(store);
  const joinedRoom = joined ? room : null;
  const joinedRoomRef = useRef(joinedRoom);
  joinedRoomRef.current = joinedRoom;

  const records = room && Object.hasOwn(store, room) ? store[room] : EMPTY;
  const channels = useMemo(() => room ? visibleRoomChannels(
    records,
    posts.flatMap((post) => post.roomId === room && post.channel ? [post.channel] : []),
    { text: defaultTextName, voice: defaultVoiceName },
  ) : [], [room, records, posts, defaultTextName, defaultVoiceName]);

  const merge = useCallback((id: string, channelId: string, record: RoomChannelRecord) => {
    const next = mergeRoomChannel(current.current, id, channelId, record);
    if (next === current.current) return false;
    current.current = next;
    setStore(next);
    return true;
  }, []);

  useEffect(() => {
    if (!joinedRoom) return;
    let cancelled = false;

    async function greet(target: string | null) {
      const node = await getNode();
      if (cancelled || !joinedRoom || joinedRoomRef.current !== joinedRoom) return;
      const known = Object.hasOwn(current.current, joinedRoom) ? current.current[joinedRoom] : EMPTY;
      for (const [id, record] of Object.entries(known)) {
        if (!record.signature) continue;
        // Forward the original signature. Signing it again as this peer
        // would change the author used to break equal-timestamp ties.
        const wire: ChannelWire = { ...channelFields(joinedRoom, id, record), signature: record.signature };
        node.sendMessage(target, wire, DELIVERY_RELIABLE, joinedRoom);
      }
    }

    const unsubscribe = subscribeEvent(async (event, fromId, payload, evtRoomId) => {
      if (evtRoomId !== joinedRoom || cancelled || joinedRoomRef.current !== joinedRoom) return;
      if (event === EVENT_PEER_CONNECTED) {
        await greet(fromId).catch(() => {});
        return;
      }
      if (!isRawEvent(event)) return;
      const wire = decodeRawPayload(payload) as ChannelWire | null;
      if (wire?.type !== "tc-chat:channel" || wire.roomId !== evtRoomId ||
          typeof wire.deleted !== "boolean" || !wire.signature || !validChannelRecord(wire.channelId, wire)) return;
      const fields = channelFields(evtRoomId, wire.channelId, wire);
      const canonical = { ...fields, signature: wire.signature };
      if (Object.keys(wire).length !== Object.keys(canonical).length || !await verifyWire(canonical) ||
          cancelled || joinedRoomRef.current !== joinedRoom) return;
      const { name, kind, deleted, position, updatedAt } = fields;
      merge(evtRoomId, wire.channelId, {
        name, kind, deleted, position, updatedAt, fromId: fields.fromId, signature: canonical.signature,
      });
    });
    void greet(null).catch(() => {});
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [joinedRoom, merge]);

  async function update(id: string, name: string, kind: ChannelKind, deleted: boolean, creating = false) {
    if (!joinedRoom) return false;
    try {
      const [node, identity] = await Promise.all([getNode(), ensureDidIdentity()]);
      if (joinedRoomRef.current !== joinedRoom) return false;
      const getRecords = () => Object.hasOwn(current.current, joinedRoom) ? current.current[joinedRoom] : EMPTY;
      const stored = getRecords();
      const previous = Object.hasOwn(stored, id) ? stored[id] : undefined;
      const atCapacity = (records: RoomChannelRecords) => Object.entries(records).filter(([key, record]) =>
        !builtinChannelKind(key) && !record.deleted).length >= MAX_ROOM_CHANNELS - 2;
      if ((creating && atCapacity(stored)) || previous?.deleted) return false;
      const record: RoomChannelRecord = {
        name: name.trim(), kind, deleted, position: previous?.position,
        updatedAt: Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1), fromId: identity.did,
      };
      if (!validChannelRecord(id, record)) return false;
      const fields = channelFields(joinedRoom, id, record);
      const signature = await signWireFields(fields);
      if (joinedRoomRef.current !== joinedRoom || creating && atCapacity(getRecords())) return false;
      // Broadcast only a record that won the merge, and retain it to
      // re-announce if sending fails while the room connection changes.
      if (!merge(joinedRoom, id, { ...record, signature })) return false;
      try {
        node.sendMessage(null, { ...fields, signature } satisfies ChannelWire, DELIVERY_RELIABLE, joinedRoom);
      } catch (error) {
        console.debug("tc-chat: channel update saved for re-announcing", error);
      }
      return true;
    } catch (error) {
      console.warn("tc-chat: failed to update room channel", error);
      return false;
    }
  }

  return {
    channels,
    records,
    create: (name: string, kind: ChannelKind) => update(newId(), name, kind, false, true),
    rename: (channelId: string, name: string) => {
      const channel = channels.find(({ id }) => id === channelId);
      return channel ? update(channel.id, name, channel.kind, false) : Promise.resolve(false);
    },
    remove: (channelId: string) => {
      const channel = channels.find(({ id }) => id === channelId);
      return channel && !channel.builtin
        ? update(channel.id, channel.name, channel.kind, true) : Promise.resolve(false);
    },
  };
}

