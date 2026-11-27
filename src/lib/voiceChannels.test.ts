import { describe, expect, it } from "vitest";
import { matchesVoiceTrack, voiceChannelKey, voiceTrackId, voiceTrackKey } from "./voiceChannels";

describe("voice channel track ids", () => {
  it("derives the first eight SHA-256 bytes from the versioned room and channel input", async () => {
    const key = await voiceChannelKey("room-a", "studio");
    expect(key).toBe("19b065472c55ccd8");
    expect(await voiceChannelKey("room-b", "studio")).not.toBe(key);
    expect(await voiceChannelKey("room-a", "lounge")).not.toBe(key);
    expect(voiceTrackId(key, "track-42")).toBe("tc-chat-mic:v1.19b065472c55ccd8:track-42");
  });

  it("plays only the matching mic key and reserves the legacy prefix for default voice", () => {
    const key = "19b065472c55ccd8";
    const legacy = voiceTrackId(null, "track-42");
    const keyed = voiceTrackId(key, "track-42");
    expect(legacy).toBe("tc-chat-mic:track-42");
    expect(matchesVoiceTrack(legacy, null)).toBe(true);
    expect(matchesVoiceTrack(legacy, key)).toBe(false);
    expect(matchesVoiceTrack(keyed, key)).toBe(true);
    expect(matchesVoiceTrack(keyed, null)).toBe(false);
    expect(matchesVoiceTrack(keyed, "0000000000000000")).toBe(false);
    for (const id of ["tc-chat-screen-audio:track", "tc-chat-cam:track", "tc-chat-mic:v1.bad:track", "tc-chat-mic:"]) {
      expect(voiceTrackKey(id)).toBeUndefined();
      expect(matchesVoiceTrack(id, null)).toBe(false);
    }
  });
});
