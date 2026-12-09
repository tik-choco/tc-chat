import { createProvider, type ConfirmRequest } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import { acquireRoom, getNode, localNodeId, subscribeRoomEvent } from "../lib/mistClient";
import { chatTools, type ChatToolActions } from "./tools";

export function startAgentTools(
  actions: ChatToolActions,
  confirm: (request: ConfirmRequest) => Promise<boolean>,
) {
  const provider = createProvider({
    namespace: "tc-chat",
    title: "TC Chat",
    // Runs on the page's only node; mistClient's leases keep the pairing room
    // and the chat rooms from closing each other.
    transport: fromMistseed({
      currentNodeId: localNodeId,
      ensureNode: getNode,
      acquireRoom,
      subscribeRoom: (room, cb) => subscribeRoomEvent(room, (event, from, payload) => cb(event, from, payload)),
    }),
    confirm,
  });
  for (const { name, definition, handler } of chatTools(actions)) {
    provider.registerTool(name, definition, handler);
  }
  return provider;
}
