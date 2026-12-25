// Lets a peer who joins a room later catch up on prior chat + board history.
//
// On join, this hook broadcasts a `tc-chat:history-request`, and asks each peer
// that connects later once, until one has answered. Any peer already in the
// room replays its per-room signed wire log (see appendWireLog)
// directly to the requester. The replayed wires are ordinary
// `tc-chat:message` / `tc-chat:node` / `tc-chat:reaction` wires, so the
// requester's existing hooks hydrate and — crucially — re-verify each one's
// signature. Replay is therefore trust-free: a replayer can omit or reorder
// wires but cannot forge content or identity.
//
// The returned status only drives the display: "ready" means a peer sent older
// posts, or a connected peer stayed silent long enough to have none.
import { useEffect, useState } from "preact/hooks";
import {
  getNode,
  subscribeEvent,
  isRawEvent,
  decodeRawPayload,
  localNodeId,
  hasConnectedPeer,
  EVENT_PEER_CONNECTED,
  DELIVERY_RELIABLE,
} from "../lib/mistClient";
import { loadWireLog } from "../lib/chatStore";
import { wireViewInRoom } from "../lib/postEnvelope";
import type { RoomHistoryState } from "../lib/roomHistory";
import { GLOBAL_ROOM_ID, newId } from "../lib/util";

interface HistoryRequest extends Record<string, unknown> {
  type: "tc-chat:history-request";
  id: string;
  roomId: string;
}

const REQUEST_DELAY_MS = 700;
const ANSWER_THROTTLE_MS = 3000;
const ANSWER_WAIT_MS = 10_000;
const POST_TYPES = new Set<unknown>([
  "tc-chat:post", "tc-chat:reaction", "tc-chat:post-edit", "tc-chat:post-delete",
]);

export function useHistorySync(roomId: string | null): RoomHistoryState {
  const [result, setResult] = useState<{ roomId: string; state: RoomHistoryState } | null>(null);
  useEffect(() => {
    // The global room is a live-only public space (see chatStore's
    // isEphemeralRoom): it neither asks peers for prior history nor answers
    // others' history requests, so a visit only ever shows posts made while
    // actually connected.
    if (!roomId || roomId === GLOBAL_ROOM_ID) return;
    let cancelled = false;
    // The swarm topic is the raw room id itself — no derived/obscured channel
    // id, so any peer joining the same room name lands in the same swarm.
    const channelId = roomId;
    // Throttle replays per requester so a peer can't trigger a replay storm.
    const answeredAt = new Map<string, number>();
    const requestedAt = Date.now();
    const asked = new Set<string>();
    let broadcastSent = false;
    let answered = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    function waitForAnswer() {
      setResult((prev) => prev?.roomId === roomId && prev.state === "ready" ? prev : { roomId: roomId!, state: "loading" });
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        const state = hasConnectedPeer(channelId) ? "ready" : "unavailable";
        setResult((prev) => prev?.state === "ready" ? prev : { roomId: roomId!, state });
      }, ANSWER_WAIT_MS);
    }

    function request(toId: string | null) {
      waitForAnswer();
      getNode().then((node) => {
        if (cancelled) return;
        const wire: HistoryRequest = { type: "tc-chat:history-request", id: newId(), roomId: roomId! };
        node.sendMessage(toId, wire, DELIVERY_RELIABLE, channelId);
      }).catch((err) => console.debug("history request skipped:", err));
    }

    function replayTo(requesterId: string) {
      const now = Date.now();
      if (now - (answeredAt.get(requesterId) ?? 0) < ANSWER_THROTTLE_MS) return;
      answeredAt.set(requesterId, now);
      const log = loadWireLog(roomId!);
      if (log.length === 0) return;
      getNode().then((node) => {
        // A little jitter so multiple responders don't burst simultaneously.
        setTimeout(() => {
          if (cancelled) return;
          // Room-scoped even though it's a targeted reply, so the requester's
          // per-room roomId filter accepts it (see usePostStream).
          for (const wire of log) node.sendMessage(requesterId, wire, DELIVERY_RELIABLE, channelId);
        }, Math.random() * 400);
      });
    }

    const unsubscribe = subscribeEvent((eventType, fromId, payload, evtRoomId) => {
      if (eventType === EVENT_PEER_CONNECTED) {
        // Peers present before the broadcast are covered by it.
        if (evtRoomId !== channelId || !broadcastSent || answered || asked.has(fromId)) return;
        asked.add(fromId);
        request(fromId);
        return;
      }
      if (!isRawEvent(eventType)) return;
      if (evtRoomId && evtRoomId !== channelId) return; // another room's request
      if (fromId === localNodeId()) return; // ignore our own broadcast echo
      const decoded = decodeRawPayload(payload) as HistoryRequest | null;
      if (decoded?.type === "tc-chat:history-request" && decoded.roomId === roomId) {
        replayTo(fromId);
        return;
      }
      // A post from before we asked is a replay, not live traffic. An empty
      // sender id is a vault restore, reported by the escrow controller.
      if (answered || !fromId) return;
      const view = wireViewInRoom(decoded, channelId);
      if (view && POST_TYPES.has(view.type) && (view.timestamp as number) < requestedAt) {
        answered = true;
        clearTimeout(deadline);
        setResult({ roomId, state: "ready" });
      }
    });

    // Ask once, after the message/board subscribers have had time to mount.
    waitForAnswer();
    const timer = setTimeout(() => {
      broadcastSent = true;
      request(null);
    }, REQUEST_DELAY_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      unsubscribe();
    };
  }, [roomId]);

  if (!roomId || roomId === GLOBAL_ROOM_ID) return "ready";
  return result?.roomId === roomId ? result.state : "loading";
}
