export interface AgentRoom {
  id: string;
  name: string;
  /** False for local-only spaces and while the room is still connecting. */
  canPost: boolean;
  peers: number;
  /** Writable text channels; empty for rooms without channels (DMs). */
  channels: { id: string; name: string }[];
}

/** Checks a post_message destination against the room on screen; throws when it can't be posted to. */
export function resolveTarget(room: AgentRoom | null, args: Record<string, unknown>) {
  if (!room || room.id !== args.roomId) throw new Error("That room is not open in TC Chat. Call get_status again.");
  if (!room.canPost) throw new Error("The room is not connected yet");
  if (args.channelId === undefined) {
    const [first] = room.channels;
    return { roomName: room.name, channelId: first?.id, channelName: first?.name };
  }
  const channel = room.channels.find(({ id }) => id === args.channelId);
  if (!channel) throw new Error("Unknown or read-only channel. Call get_status again.");
  return { roomName: room.name, channelId: channel.id, channelName: channel.name };
}
