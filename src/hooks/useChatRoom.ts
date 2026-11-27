// Joins/leaves the given room on the shared mistlib node and composes the
// presence + message hooks that depend on being in that room.
import { useEffect, useState } from "preact/hooks";
import { getNode, joinAppRoom } from "../lib/mistClient";
import { usePresence } from "./usePresence";
import { usePostStream } from "./usePostStream";
import { useTyping } from "./useTyping";
import { GLOBAL_ROOM_ID } from "../lib/util";
import type { TcStorageFileEntry } from "../interop/tcStorageFiles";

export type RoomStatus = "idle" | "joining" | "joined" | "error";

export function useChatRoom(roomId: string | null, localName: string) {
  const [joinState, setJoinState] = useState<{ roomId: string; status: RoomStatus } | null>(null);
  const status: RoomStatus = !roomId ? "idle" :
    joinState?.roomId === roomId ? joinState.status : "joining";

  useEffect(() => {
    if (!roomId) {
      setJoinState(null);
      return;
    }
    let cancelled = false;
    setJoinState({ roomId, status: "joining" });
    (async () => {
      try {
        await getNode();
        if (cancelled) return;
        // roomId is the human-facing/display + local-storage id, and it's also
        // the raw P2P swarm topic on the wire — no derived/obscured channel id,
        // so any peer (and the external `mistl` relay used for the VRChat
        // bridge) that types the same room ID lands in the same swarm.
        // Presence/posts/voice/screen all ride inside this joined swarm — this
        // is the only place the topic is set.
        //
        // joinRoomAsync resolves only once mistlib has actually built the room's
        // swarm session (plain joinRoom is fire-and-forget), so once we flip to
        // "joined" here, room-scoped sends are safe. This is what closes the
        // "Room not joined" race that used to hit presence/post sends fired in
        // the gap before the session existed. Rejects if the build fails.
        // A session lease shares ownership with escrow, even when escrow joined first.
        await joinAppRoom(roomId);
        if (cancelled) return;
        setJoinState({ roomId, status: "joined" });
      } catch (err) {
        console.error("failed to join room", err);
        if (!cancelled) setJoinState({ roomId, status: "error" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [roomId]);

  const peers = usePresence(status === "joined" ? roomId : null, localName);
  // Chat is the "chat" surface of the shared post engine (see usePostStream);
  // it's a flat stream, so every message is a top-level post (parentId null).
  const { nodes, createPost, createMedia, createStoredFile, toggleReaction, editPost, deletePost } =
    usePostStream(status === "joined" ? roomId : null, "chat", localName);
  // No typing indicator in the global room — it's a wide-open public space
  // where "who's typing" among an unbounded crowd isn't useful signal.
  const { typingNames, notifyTyping } = useTyping(
    status === "joined" && roomId !== GLOBAL_ROOM_ID ? roomId : null,
    localName,
  );

  // A reply is an ordinary `tc-chat:post` wire with `parentId` set to the
  // message it quotes — PostNode/PostWire have carried `parentId` since the
  // board's arbitrary-depth nesting (see boardTree.ts), so replies need NO
  // wire-protocol change at all. An older tc-chat peer or the Rust CLI bot
  // (cli/) that doesn't know about "replies" just renders it as a normal
  // flat top-level message; parentId is metadata they're free to ignore.
  const sendText = (text: string, parentId?: string | null, channel?: string) =>
    createPost({ parentId: parentId ?? null, kind: "text", text, channel });
  const sendFile = (file: File, channel?: string) => createMedia(file, channel);
  // Fire-and-forget from MessageInput; a stored file whose tc-storage envelope
  // no local key opens rejects (see createStoredFile) — log instead of leaving
  // an unhandled rejection.
  const sendStoredFile = (entry: TcStorageFileEntry, channel?: string) =>
    createStoredFile(entry, channel).catch((err) => console.error("failed to attach stored file", err));
  const editMessage = (id: string, text: string) => editPost(id, { text });
  const deleteMessage = (id: string) => deletePost(id);

  return {
    status,
    peers,
    messages: nodes,
    sendText,
    sendFile,
    sendStoredFile,
    toggleReaction,
    editMessage,
    deleteMessage,
    typingNames,
    notifyTyping,
  };
}
