import type { ToolDefinition } from "@tik-choco/mistlib-mcp";

export const MAX_POST_TEXT = 4000;

export const chatToolSchemas = {
  get_status: { type: "object", additionalProperties: false, properties: {} },
  post_message: {
    type: "object",
    additionalProperties: false,
    required: ["roomId", "text"],
    properties: {
      roomId: { type: "string", minLength: 1, maxLength: 128 },
      channelId: { type: "string", minLength: 1, maxLength: 64, description: "Defaults to the room's first text channel." },
      text: { type: "string", minLength: 1, maxLength: MAX_POST_TEXT },
    },
  },
} satisfies Record<string, ToolDefinition["inputSchema"]>;
