const MIC_PREFIX = "tc-chat-mic:";

export async function voiceChannelKey(roomId: string, channelId: string): Promise<string> {
  const input = new TextEncoder().encode(`tc-chat/voice/v1\n${roomId}\n${channelId}`);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest, 0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function voiceTrackId(key: string | null, trackId: string): string {
  return `${MIC_PREFIX}${key === null ? "" : `v1.${key}:`}${trackId}`;
}

/** null is a legacy mic; undefined is another track kind or an invalid mic id. */
export function voiceTrackKey(trackId: string): string | null | undefined {
  if (!trackId.startsWith(MIC_PREFIX)) return undefined;
  const suffix = trackId.slice(MIC_PREFIX.length);
  if (suffix.startsWith("v1.")) return /^v1\.([a-f0-9]{16}):.+$/.exec(suffix)?.[1];
  return suffix && !suffix.includes(":") ? null : undefined;
}

export function matchesVoiceTrack(trackId: string, key: string | null): boolean {
  return voiceTrackKey(trackId) === key;
}
