import { toolResult, type ToolDefinition, type ToolHandler } from "@tik-choco/mistlib-mcp";
import { resolveTarget, type AgentRoom } from "./target";

export const MAX_POST_TEXT = 4000;

export interface ChatToolActions {
  /** The room on screen, or null in the personal notes and AI spaces. */
  room: () => AgentRoom | null;
  post: (text: string, channelId: string | undefined) => Promise<void>;
}

interface ChatTool {
  name: string;
  definition: ToolDefinition;
  handler: ToolHandler;
}

/**
 * post_message names its destination explicitly and only ever reaches the room
 * on screen, so switching rooms while the confirmation is open can't redirect
 * an approved message. Messages are never readable through these tools.
 */
export function chatTools(actions: ChatToolActions): ChatTool[] {
  return [
    {
      name: "get_status",
      definition: {
        title: "Open room status",
        description: "Read the room currently open in TC Chat: its ID, name, text channels, number of peers, and whether a message can be posted. Does not return messages.",
        inputSchema: { type: "object", additionalProperties: false, properties: {} },
        annotations: { readOnlyHint: true },
      },
      handler: () => {
        const room = actions.room();
        return { room: room && { ...room, channels: room.channels.map(({ id, name }) => ({ id, name })) } };
      },
    },
    {
      name: "post_message",
      definition: {
        title: "Post a message",
        description: "Post a text message as the user to the room currently open in TC Chat. Get roomId and channelId from get_status. The user must approve each message within 30 seconds.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["roomId", "text"],
          properties: {
            roomId: { type: "string", minLength: 1, maxLength: 128 },
            channelId: { type: "string", minLength: 1, maxLength: 64, description: "Defaults to the room's first text channel." },
            text: { type: "string", minLength: 1, maxLength: MAX_POST_TEXT },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      handler: async (args, { signal }) => {
        try {
          const text = String(args.text).trim();
          if (!text) throw new Error("text must not be blank");
          const { channelId } = resolveTarget(actions.room(), args);
          signal.throwIfAborted();
          await actions.post(text, channelId);
          return { posted: true };
        } catch (error) {
          return toolResult({
            isError: true,
            content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          });
        }
      },
    },
  ];
}
