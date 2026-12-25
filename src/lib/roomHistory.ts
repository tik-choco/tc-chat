import type { EscrowView } from "../escrow/controller";
import type { RoomStatus } from "../hooks/useChatRoom";
import { GLOBAL_ROOM_ID } from "./util";

/** Whether a room's past posts, which live with its peers and vault, have been obtained. */
export type RoomHistoryState = "loading" | "unavailable" | "ready";

/** Either source is enough. An empty vault proves nothing: other members may not have saved to it. */
export function roomHistoryState(
  roomId: string, status: RoomStatus, peers: RoomHistoryState, vault: Pick<EscrowView, "status" | "restoredPosts">,
): RoomHistoryState {
  // The global room keeps no history to fetch.
  if (roomId === GLOBAL_ROOM_ID) return "ready";
  if (status === "error") return "unavailable";
  if (status !== "joined") return "loading";
  if (peers === "ready" || vault.restoredPosts) return "ready";
  return vault.status === "restoring" ? "loading" : peers;
}

/** Until the past posts are obtained, a view with nothing to show must not claim to be empty. */
export function historyMessageKey(state: RoomHistoryState): "chat.historyLoading" | "chat.historyUnavailable" | null {
  return state === "ready" ? null : state === "loading" ? "chat.historyLoading" : "chat.historyUnavailable";
}
