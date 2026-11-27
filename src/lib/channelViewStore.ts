import { isChannelId, roomSupportsChannels } from "./util";

const SELECTION_KEY = "tc-chat:channel-selection:v1";
const READ_KEY = "tc-chat:channel-last-read:v1";
const MAX_VIEW_ROOMS = 50;
const MAX_READ_CHANNELS = 32;

interface Selection {
  text?: string | null;
  voice?: string;
}

function load<T>(key: string): Record<string, T> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).filter(([id]) => roomSupportsChannels(id)));
    }
  } catch {
    // A blocked or malformed local store must not prevent navigation.
  }
  return {};
}

function save<T>(key: string, entries: [string, T][]) {
  try {
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(entries.slice(0, MAX_VIEW_ROOMS))));
  } catch {
    // Preferences are best effort.
  }
}

export function loadChannelSelection(roomId: string): Selection {
  if (!roomSupportsChannels(roomId)) return {};
  const selections = load<Selection>(SELECTION_KEY);
  const saved = Object.hasOwn(selections, roomId) ? selections[roomId] : undefined;
  return {
    text: isChannelId(saved?.text) ? saved.text : null,
    voice: isChannelId(saved?.voice) ? saved.voice : undefined,
  };
}

export function saveChannelSelection(roomId: string, change: Selection) {
  if (!roomSupportsChannels(roomId)) return;
  const selections = load<Selection>(SELECTION_KEY);
  const current = loadChannelSelection(roomId);
  if (Object.entries(change).every(([key, value]) => current[key as keyof Selection] === value)) return;
  save(SELECTION_KEY, [
    [roomId, { ...current, ...change }],
    ...Object.entries(selections).filter(([id]) => id !== roomId),
  ]);
}

export type ChannelReadTimes = Record<string, number>;

export function loadChannelReadTimes(roomId: string): ChannelReadTimes {
  if (!roomSupportsChannels(roomId)) return {};
  const all = load<ChannelReadTimes>(READ_KEY);
  const saved = Object.hasOwn(all, roomId) ? all[roomId] : null;
  if (!saved || typeof saved !== "object") return {};
  return Object.fromEntries(Object.entries(saved).filter(([id, time]) => isChannelId(id) && Number.isFinite(time)));
}

export function saveChannelReadTimes(roomId: string, times: ChannelReadTimes) {
  if (!roomSupportsChannels(roomId)) return;
  const current = Object.fromEntries(Object.entries(times).sort((a, b) => b[1] - a[1]).slice(0, MAX_READ_CHANNELS));
  save(READ_KEY, [[roomId, current], ...Object.entries(load<ChannelReadTimes>(READ_KEY)).filter(([id]) => id !== roomId)]);
}
