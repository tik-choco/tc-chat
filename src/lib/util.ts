export function newId(): string {
  return crypto.randomUUID();
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const GLOBAL_ROOM_ID = "global";
/**
 * The global room is hidden for now: it isn't listed in the sidebar and
 * nothing lands on it (a stored last view or a `#/global` link falls through
 * to {@link LANDING_ROOM_ID}). Its storage/relay rules stay intact, so flipping
 * this back to `true` restores the feature as it was.
 */
export const GLOBAL_ROOM_VISIBLE = false;
export const DEFAULT_TEXT_CHANNEL_ID = "general";
export const DEFAULT_VOICE_CHANNEL_ID = "voice";

export function isChannelId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export function roomSupportsChannels(roomId: string | null): roomId is string {
  return !!roomId && roomId !== GLOBAL_ROOM_ID && !isLocalOnlyRoom(roomId) &&
    !/^dm-[a-f0-9]{32}$/.test(roomId);
}

/**
 * The personal notes space. It occupies a slot in the room list and switches
 * like a room, but it is NOT a swarm topic: nothing is ever joined, signed,
 * broadcast or replayed under this id (see personalNotesStore.ts).
 *
 * The colon is load-bearing. `isValidRoomId` (chatStore) accepts only
 * `[A-Za-z0-9_-]`, so this string can never be typed into the join form or
 * reached by a shared invite link — it cannot collide with a real room the
 * way a bare word like "personal" could. A hand-crafted URL hash can still
 * land here, which is harmless: it only ever opens the visitor's own notes.
 */
export const PERSONAL_ROOM_ID = "tc-chat:personal";

/** Where the app lands with nothing better to show (first visit, after leaving a room). */
export const LANDING_ROOM_ID = GLOBAL_ROOM_VISIBLE ? GLOBAL_ROOM_ID : PERSONAL_ROOM_ID;

/** A view onto the hidden global room is redirected to the landing room. */
export function visibleLocation(loc: AppLocation): AppLocation {
  return !GLOBAL_ROOM_VISIBLE && loc.roomId === GLOBAL_ROOM_ID
    ? { roomId: LANDING_ROOM_ID, tab: "chat", threadId: null, channelId: null }
    : loc;
}

export function isPersonalRoom(roomId: string | null): boolean {
  return roomId === PERSONAL_ROOM_ID;
}

/**
 * The AI chat space. Same shape and same promise as PERSONAL_ROOM_ID — a pinned
 * slot that switches like a room but is never a swarm topic (the colon keeps it
 * out of `isValidRoomId`'s reach for the same reason). A prompt leaves the
 * device only toward the model provider the user picked, never onto a tc-chat
 * room; conversations persist in the OPFS KV store (aiChatStore.ts).
 */
export const AI_ROOM_ID = "tc-chat:ai";

export function isAiRoom(roomId: string | null): boolean {
  return roomId === AI_ROOM_ID;
}

/** True for every built-in space that must never be joined as a swarm topic. */
export function isLocalOnlyRoom(roomId: string | null): boolean {
  return isPersonalRoom(roomId) || isAiRoom(roomId);
}

/** The four surfaces of a room, in the order the tab bar shows them. */
export const ROOM_TABS = ["chat", "board", "calendar", "gallery"] as const;
export type RoomTab = (typeof ROOM_TABS)[number];

/**
 * Everything the URL needs to say "what's on screen": the room, which of its
 * tabs, and the selected text channel or board thread.
 */
export type AppLocation = {
  roomId: string;
  tab: RoomTab;
  /** Open board thread (a root node id); only shown in the hash on "board". */
  threadId: string | null;
  /** Non-default text channel, shown in the hash on "chat". */
  channelId: string | null;
};

/**
 * The on-screen location is mirrored into the URL hash — `#/<roomId>` for
 * chat (the historical form, so old links keep working), `#/<roomId>/<tab>`
 * for the other tabs, plus `/<threadId>` when a board thread is open. A custom
 * text channel uses `#/<roomId>/chat/<channelId>`. This lets the
 * address bar always deep-links / bookmarks exactly what's visible. Kept in
 * the hash rather than the real path so it needs no server rewrite and works
 * identically from the installed PWA.
 */
export function hashForLocation(loc: AppLocation): string {
  let hash = `#/${encodeURIComponent(loc.roomId)}`;
  if (loc.tab !== "chat") hash += `/${loc.tab}`;
  if (loc.tab === "board" && loc.threadId) hash += `/${encodeURIComponent(loc.threadId)}`;
  if (loc.tab === "chat" && roomSupportsChannels(loc.roomId) &&
      isChannelId(loc.channelId) && loc.channelId !== DEFAULT_TEXT_CHANNEL_ID) {
    hash += `/chat/${loc.channelId}`;
  }
  return hash;
}

/**
 * Inverse of {@link hashForLocation}. Returns null for an empty hash (caller
 * decides the fallback — e.g. the last-visited view) or a garbled room
 * segment; an unknown tab segment degrades to "chat". Splitting before
 * decoding is safe because room/thread ids are percent-encoded on the way in,
 * so a literal "/" can only be a separator.
 */
export function locationFromHash(hash: string): AppLocation | null {
  const raw = hash.replace(/^#\/?/, "").trim();
  if (!raw) return null;
  const [roomSeg = "", tabSeg = "", threadSeg = ""] = raw.split("/");
  let roomId: string;
  try {
    roomId = decodeURIComponent(roomSeg);
  } catch {
    return null;
  }
  if (!roomId) return null;
  const tab = (ROOM_TABS as readonly string[]).includes(tabSeg) ? (tabSeg as RoomTab) : "chat";
  let detail: string | null = null;
  if (threadSeg) {
    try {
      detail = decodeURIComponent(threadSeg);
    } catch {
      // A malformed detail leaves the room and tab navigable.
    }
  }
  return {
    roomId,
    tab,
    threadId: tab === "board" ? detail : null,
    channelId: tabSeg === "chat" && roomSupportsChannels(roomId) &&
      isChannelId(detail) && detail !== DEFAULT_TEXT_CHANNEL_ID ? detail : null,
  };
}

/** Hash for a room's chat tab — the shape notification deep links use. */
export function hashForRoomId(roomId: string): string {
  return hashForLocation({ roomId, tab: "chat", threadId: null, channelId: null });
}

/** Just the room from a hash; an empty/garbled hash falls back to global. */
export function roomIdFromHash(hash: string): string {
  return locationFromHash(hash)?.roomId ?? GLOBAL_ROOM_ID;
}

/** Shortened did:key for compact, non-intrusive "verified" UI badges. */
export function shortDid(did: string): string {
  return did.length <= 20 ? did : `${did.slice(0, 12)}…${did.slice(-6)}`;
}

/**
 * A deterministic hue (0–359) derived from any stable id (a DID, a node id).
 * Lets every participant get a consistent avatar/accent color across the UI
 * without any coordination, even before we know their full profile.
 */
export function hueFromId(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return hash % 360;
}

/** First visible (grapheme-ish) character of a name, upper-cased, for avatars. */
export function initialOf(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  return Array.from(trimmed)[0].toUpperCase();
}
