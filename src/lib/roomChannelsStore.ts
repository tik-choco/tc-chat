import {
  DEFAULT_TEXT_CHANNEL_ID,
  DEFAULT_VOICE_CHANNEL_ID,
  isChannelId,
  roomSupportsChannels,
} from "./util";

export type ChannelKind = "text" | "voice";

export interface RoomChannelRecord {
  name: string;
  kind: ChannelKind;
  updatedAt: number;
  fromId: string;
  deleted?: boolean;
  position?: number;
  /** Retain the author's signature so any peer can relay the exact update. */
  signature?: string;
}

export type RoomChannelRecords = Record<string, RoomChannelRecord>;
export type RoomChannelsStore = Record<string, RoomChannelRecords>;

export interface RoomChannel {
  id: string;
  kind: ChannelKind;
  name: string;
  builtin?: boolean;
}

const KEY = "tc-chat:room-channels:v1";
export const MAX_ROOM_CHANNELS = 32;
export const MAX_CHANNEL_NAME = 40;
const MAX_ROOMS = 50;

const DEFAULTS = [
  { id: DEFAULT_TEXT_CHANNEL_ID, kind: "text" },
  { id: DEFAULT_VOICE_CHANNEL_ID, kind: "voice" },
] as const;

export function builtinChannelKind(id: string): ChannelKind | undefined {
  return DEFAULTS.find((channel) => channel.id === id)?.kind;
}

export function validChannelRecord(id: string, value: unknown): value is RoomChannelRecord {
  if (!isChannelId(id) || !value || typeof value !== "object") return false;
  const record = value as Partial<RoomChannelRecord>;
  const builtin = builtinChannelKind(id);
  return (record.kind === "text" || record.kind === "voice") &&
    (!builtin || record.kind === builtin && !record.deleted) &&
    typeof record.name === "string" && !!record.name.trim() && record.name.length <= MAX_CHANNEL_NAME &&
    typeof record.updatedAt === "number" && Number.isSafeInteger(record.updatedAt) && record.updatedAt >= 0 &&
    typeof record.fromId === "string" && !!record.fromId && record.fromId.length <= 256 &&
    (record.position === undefined || Number.isSafeInteger(record.position)) &&
    (record.deleted === undefined || typeof record.deleted === "boolean") &&
    (record.signature === undefined || typeof record.signature === "string" && record.signature.length <= 256);
}

function compareRecords(a: RoomChannelRecord, b: RoomChannelRecord): number {
  return a.updatedAt - b.updatedAt || (a.fromId > b.fromId ? 1 : a.fromId < b.fromId ? -1 : 0);
}

function limitRecords(entries: [string, RoomChannelRecord][]): RoomChannelRecords {
  const ordered = entries.sort(([aId, a], [bId, b]) =>
    compareRecords(b, a) || (aId < bId ? -1 : aId > bId ? 1 : 0));
  const defaults = ordered.filter(([id]) => builtinChannelKind(id));
  const live = ordered.filter(([id, value]) => !builtinChannelKind(id) && !value.deleted);
  const deleted = ordered.filter(([, value]) => value.deleted);
  // Keep a bounded replay window for deletions without consuming live slots.
  return Object.fromEntries([
    ...defaults,
    ...live.slice(0, MAX_ROOM_CHANNELS - DEFAULTS.length),
    ...deleted.slice(0, MAX_ROOM_CHANNELS),
  ]);
}

function limitRooms(entries: [string, RoomChannelRecords][]): RoomChannelsStore {
  const activity = (records: RoomChannelRecords) =>
    Math.max(0, ...Object.values(records).map((record) => record.updatedAt));
  return Object.fromEntries(entries.sort(([aId, a], [bId, b]) =>
    activity(b) - activity(a) || (aId < bId ? -1 : aId > bId ? 1 : 0)).slice(0, MAX_ROOMS));
}

export function loadRoomChannelsStore(): RoomChannelsStore {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!raw || typeof raw !== "object") return {};
    const entries: [string, RoomChannelRecords][] = [];
    for (const [id, records] of Object.entries(raw)) {
      if (!roomSupportsChannels(id) || !records || typeof records !== "object") continue;
      const valid = Object.entries(records).filter(
        (entry): entry is [string, RoomChannelRecord] => validChannelRecord(...entry),
      );
      if (valid.length) entries.push([id, limitRecords(valid)]);
    }
    return limitRooms(entries);
  } catch {
    return {};
  }
}

export function mergeRoomChannel(
  store: RoomChannelsStore,
  roomId: string,
  channelId: string,
  record: RoomChannelRecord,
): RoomChannelsStore {
  if (!roomSupportsChannels(roomId) || !validChannelRecord(channelId, record)) return store;
  const room = Object.hasOwn(store, roomId) ? store[roomId] : {};
  const previous = Object.hasOwn(room, channelId) ? room[channelId] : undefined;
  if (previous && compareRecords(previous, record) >= 0) return store;
  const records = limitRecords(Object.entries({ ...room, [channelId]: record }));
  if (!previous && !Object.hasOwn(records, channelId)) return store;
  const next = limitRooms(Object.entries({ ...store, [roomId]: records }));
  if (!Object.hasOwn(next, roomId)) return store;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch (error) {
    console.warn("tc-chat: failed to persist room channels", error);
  }
  return next;
}

export function channelFallbackName(id: string): string {
  return `#${id.slice(0, 6)}`;
}

export function visibleRoomChannels(
  records: RoomChannelRecords,
  postChannels: Iterable<string>,
  defaultNames: Record<ChannelKind, string>,
): RoomChannel[] {
  const defaults = DEFAULTS.map(({ id, kind }) => ({
    id, kind, name: records[id]?.name ?? defaultNames[kind], builtin: true,
  }));
  const custom = Object.entries(records)
    .filter(([id, record]) => !builtinChannelKind(id) && !record.deleted)
    .map(([id, { kind, name }]) => ({ id, kind, name }));
  for (const id of new Set(postChannels)) {
    if (!builtinChannelKind(id) && !Object.hasOwn(records, id) && isChannelId(id)) {
      custom.push({ id, kind: "text", name: channelFallbackName(id) });
    }
  }
  custom.sort((a, b) => (records[a.id]?.position ?? Infinity) - (records[b.id]?.position ?? Infinity) ||
    a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return [...defaults, ...custom];
}

