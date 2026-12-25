import { evidenceJournal } from "../escrow/journal";
// Local persistence for chat history and known rooms. mistlib is
// content-addressed only (storage_add/storage_get by CID) — it has no
// concept of a room's message "history", so each peer keeps its own
// per-room message index in localStorage, keyed by room id.

import {
  DEFAULT_TEXT_CHANNEL_ID, GLOBAL_ROOM_ID, ROOM_TABS, isChannelId, roomSupportsChannels,
  type AppLocation, type RoomTab,
} from "./util";
import { loadRoomChannelsStore, MAX_ROOM_CHANNELS } from "./roomChannelsStore";
import type { PostEnc } from "../crypto/postCipher";
import { wireView } from "./postEnvelope";

// The global room is a wide-open public space, not a persistent chat log: it
// intentionally does NOT sync history to late joiners (see useHistorySync)
// and does NOT survive a page reload either. Rather than special-casing every
// read/write call site, everything keyed by roomId is routed through
// roomStorageGet/Set below, which redirect an ephemeral room's reads and
// writes to this in-memory Map instead of real localStorage. That keeps the
// existing read-after-write assumptions elsewhere in this module intact
// (e.g. re-reading posts after a reaction/edit/delete) for the lifetime of
// the page, while a fresh load starts this Map — and so the room — empty.
function isEphemeralRoom(roomId: string): boolean {
  return roomId === GLOBAL_ROOM_ID;
}

const ephemeralRoomStore = new Map<string, string>();

function roomStorageGet(roomId: string, key: string): string | null {
  return isEphemeralRoom(roomId) ? (ephemeralRoomStore.get(key) ?? null) : localStorage.getItem(key);
}

function roomStorageSet(roomId: string, key: string, value: string): void {
  if (isEphemeralRoom(roomId)) {
    ephemeralRoomStore.set(key, value);
    return;
  }
  localStorage.setItem(key, value);
}

/** Test-only: the ephemeral store is a module-level Map, not localStorage, so tests need their own way to reset it between cases. */
export function __clearEphemeralRoomStoreForTests(): void {
  ephemeralRoomStore.clear();
}

export interface RoomMeta {
  id: string;
  name: string;
  joinedAt: number;
}

/**
 * A single emoji reaction on a post, keyed by the reactor's DID so the same
 * person can't inflate a count and can toggle their own reaction off.
 */
export interface Reaction {
  emoji: string;
  fromId: string;
  fromName: string;
}

/** Which stream a post belongs to. Chat, board, calendar and gallery are
 * separate streams that share this one structure and one distribution engine
 * (see usePostStream). */
export type PostSurface = "chat" | "board" | "calendar" | "gallery";
export type PostKind = "text" | "media" | "file" | "project" | "event";

/**
 * The single structure behind chat, the board, AND the room calendar. A chat
 * message, a recruitment post, a thread's opening post, a nested comment, and
 * a calendar event are all `PostNode`s — they differ only in:
 *
 *   - `surface`  — which stream it lives in ("chat" | "board" | "calendar")
 *   - `parentId` — null = top-level; the board uses it to nest replies to any depth
 *   - `kind`     — a rendering hint ("text"/"media"/"file"/"project"/"event")
 *
 * Structured bodies (title/text/roles/tags/startsAt/endsAt/location) are
 * content-addressed via storage_add() and only the CID + metadata is
 * broadcast; `media`/`file` kinds point their CID straight at the file bytes.
 * `reactions` are merged in from a separate index so they can arrive before or
 * after the node itself.
 */
export interface PostNode {
  id: string;
  roomId: string;
  surface: PostSurface;
  channel?: string;
  parentId: string | null;
  fromId: string;
  fromName: string;
  timestamp: number;
  kind: PostKind;
  cid: string;
  text?: string;
  title?: string;
  roles?: string[];
  tags?: string[];
  mimeType?: string;
  fileName?: string;
  fileSize?: number;
  /** Calendar event fields (kind "event"); epoch ms. */
  startsAt?: number;
  endsAt?: number;
  location?: string;
  /** Optional thumbnail image for board posts: CID of the (downscaled) image bytes. */
  thumbCid?: string;
  thumbMimeType?: string;
  /** Recruitment capacity (project kind): how many members the post is looking for. */
  capacity?: number;
  /** Content-key envelope for encrypted bodies (see postCipher). Absent = legacy plaintext CID. */
  enc?: PostEnc;
  /** Tombstoned by its author (applyPostDelete): body cleared, position kept. */
  deleted?: boolean;
  /** Set when the author last edited the body (applyPostEdit). */
  editedAt?: number;
  /** Signed edit id, used to order edits with equal timestamps. */
  editId?: string;
  /** The author's signature doesn't name a room (older posts, some bots), so it may come from another one.
   * loadPosts fills this in for posts stored before it was recorded. */
  roomUnverified?: boolean;
  reactions: Reaction[];
}

// Back-compat aliases: chat and the board used to have their own types.
export type ChatMessage = PostNode;
export type BoardNode = PostNode;
export type BoardNodeKind = PostKind;

export type ReactionOp = "add" | "remove";

// Each surface keeps its own per-room index. The keys match the pre-unification
// ones so existing local history keeps loading.
const POSTS_KEY_PREFIX: Record<PostSurface, string> = {
  chat: "tc-chat:messages:",
  board: "tc-chat:board-nodes:",
  calendar: "tc-chat:calendar-events:",
  gallery: "tc-chat:gallery:",
};
// One reaction index per room, shared by both surfaces: target ids are unique
// across chat and board, and whichever view knows a target merges it in.
const REACTIONS_KEY_PREFIX = "tc-chat:reactions:";
// Deletes that named a target which hasn't hydrated locally yet (the post
// handler awaits a slow storage_get; the delete handler doesn't, so a signed
// delete wire can win the race). Keyed per surface+room, targetId -> the
// delete's authorId, so appendPost can tombstone the post the instant it
// lands instead of losing the delete.
const PENDING_DELETES_KEY_PREFIX = "tc-chat:pending-deletes:";
// Append-only log of the raw *signed* wires seen in a room (posts + reactions),
// so any peer can replay verifiable history to a late joiner. Only signatures
// make replay safe — a replayer can't forge content, and each wire is
// re-verified on receipt (see useHistorySync).
//
// Wires are bucketed per surface (post/edit/delete wires carry a `surface`
// field; reactions and anything surface-less land in "misc") so a busy chat
// stream can no longer evict board/calendar/gallery history out of one shared
// replay window. Rooms with a legacy single-key log are migrated into buckets
// on first touch; the legacy key is only removed once every bucket write
// confirmed (a failed migration just retries next time — the
// personalCalendarStore.migrateLegacy pattern).
const LEGACY_WIRE_LOG_KEY_PREFIX = "tc-chat:wirelog:";
const WIRE_LOG_BUCKET_KEY_PREFIX = "tc-chat:wirelog2:";
const WIRE_LOG_BUCKETS = [...ROOM_TABS, "misc"] as const;
type WireLogBucket = (typeof WIRE_LOG_BUCKETS)[number];
const ROOMS_KEY = "tc-chat:rooms";
const USERNAME_KEY = "tc-chat:username";
const MAX_POSTS_PER_ROOM = 500;
const MAX_WIRE_LOG_PER_BUCKET = 600;

type ReactionIndex = Record<string, Reaction[]>;

/** Ordering metadata survives removals and post trimming so stale replay cannot resurrect a reaction. */
export interface ReactionStamp { timestamp: number; id: string }
interface ReactionState { v: 1; reactions: ReactionIndex; stamps: Record<string, ReactionStamp> }

function loadReactionState(roomId: string): ReactionState {
  try {
    const raw = roomStorageGet(roomId, REACTIONS_KEY_PREFIX + roomId);
    if (raw) {
      const stored = JSON.parse(raw) as ReactionState | ReactionIndex;
      if (stored.v === 1) return stored as ReactionState;
      // Existing installs stored only targetId -> Reaction[]. Keep those visible
      // until a signed operation supplies ordering metadata for the same key.
      return { v: 1, reactions: stored as ReactionIndex, stamps: {} };
    }
  } catch {
    // Unavailable local persistence behaves like the other room stores.
  }
  return { v: 1, reactions: {}, stamps: {} };
}

/** Includes removal tombstones so a local toggle can advance the signed ordering. */
export function loadReactionStamp(
  roomId: string, targetId: string, fromId: string, emoji: string,
): ReactionStamp | undefined {
  return loadReactionState(roomId).stamps[JSON.stringify([targetId, fromId, emoji])];
}

function loadReactionIndex(roomId: string): ReactionIndex {
  return loadReactionState(roomId).reactions;
}

function saveReactionState(roomId: string, state: ReactionState) {
  try {
    // One write keeps the visible reactions and their ordering stamps atomic.
    roomStorageSet(roomId, REACTIONS_KEY_PREFIX + roomId, JSON.stringify(state));
  } catch (error) {
    console.warn(`tc-chat: failed to persist reactions for room "${roomId}"`, error);
  }
}

function saveReactionIndex(roomId: string, index: ReactionIndex) {
  saveReactionState(roomId, { ...loadReactionState(roomId), reactions: index });
}

// targetId -> the delete wire's fromId, for deletes still waiting on their post.
type PendingDeletes = Record<string, string>;

function pendingDeletesKey(surface: PostSurface, roomId: string): string {
  return PENDING_DELETES_KEY_PREFIX + surface + ":" + roomId;
}

function loadPendingDeletes(surface: PostSurface, roomId: string): PendingDeletes {
  try {
    const raw = roomStorageGet(roomId, pendingDeletesKey(surface, roomId));
    return raw ? (JSON.parse(raw) as PendingDeletes) : {};
  } catch {
    return {};
  }
}

function savePendingDeletes(surface: PostSurface, roomId: string, pending: PendingDeletes) {
  try {
    roomStorageSet(roomId, pendingDeletesKey(surface, roomId), JSON.stringify(pending));
  } catch (error) {
    console.warn(`tc-chat: failed to persist pending deletes for room "${roomId}"`, error);
  }
}

/**
 * Clears a post's body content and marks it tombstoned, in place. The same end
 * state is reached whichever order the delete and the post arrive in — this is
 * the one place that decides what "deleted" looks like, used by applyPostDelete
 * (post already present) and appendPost (post landing after its delete).
 */
function tombstone(target: PostNode): void {
  target.deleted = true;
  target.cid = "";
  target.text = undefined;
  target.title = undefined;
  target.roles = undefined;
  target.tags = undefined;
  target.mimeType = undefined;
  target.fileName = undefined;
  target.fileSize = undefined;
  target.startsAt = undefined;
  target.endsAt = undefined;
  target.location = undefined;
  target.thumbCid = undefined;
  target.thumbMimeType = undefined;
  target.capacity = undefined;
  target.enc = undefined;
  target.editedAt = undefined;
}

/**
 * Reads one surface's posts for a room with reactions merged in. Posts and
 * reactions are stored separately (a reaction can be received before or after
 * the post it targets), so this is the single read path that stitches them.
 */
export function loadPosts(surface: PostSurface, roomId: string): PostNode[] {
  let posts: PostNode[];
  try {
    const raw = roomStorageGet(roomId, POSTS_KEY_PREFIX[surface] + roomId);
    posts = raw ? (JSON.parse(raw) as PostNode[]) : [];
  } catch {
    posts = [];
  }
  const reactions = loadReactionIndex(roomId);
  // Posts stored before roomUnverified was recorded: the signed original says
  // whether it names this room. Without one there is nothing to go by.
  const roomBound = posts.some((p) => p.roomUnverified === undefined) ? roomBoundPosts(roomId) : undefined;
  return posts.map((p) => ({
    ...p,
    roomUnverified: p.roomUnverified ?? roomBound?.get(p.id) !== p.fromId,
    surface,
    parentId: p.parentId ?? null,
    reactions: reactions[p.id] ?? [],
  }));
}

/** Post id -> author, for logged wires whose signature names this room (they were verified before being logged). */
function roomBoundPosts(roomId: string): Map<unknown, unknown> {
  return new Map(loadWireLog(roomId).map(wireView)
    .filter((view) => view?.type === "tc-chat:post" && view.roomId === roomId)
    .map((view) => [view!.id, view!.fromId]));
}

function trimPosts(surface: PostSurface, roomId: string, posts: PostNode[]): PostNode[] {
  if (posts.length <= MAX_POSTS_PER_ROOM && surface !== "chat") return posts;
  if (surface !== "chat" || !roomSupportsChannels(roomId)) return posts.slice(-MAX_POSTS_PER_ROOM);
  if (posts.length <= MAX_ROOM_CHANNELS) return posts;
  const newestFirst = [...posts].reverse();
  const channelFor = (post: PostNode) => post.channel ?? DEFAULT_TEXT_CHANNEL_ID;
  const groups = new Set(newestFirst.map(channelFor));
  let keptGroups = groups;
  if (groups.size > MAX_ROOM_CHANNELS) {
    // Valid ids can arrive before their channel records. Bound those groups
    // too, reserving space for current text channels ahead of old/orphan ids.
    const records = loadRoomChannelsStore()[roomId] ?? {};
    keptGroups = new Set([
      DEFAULT_TEXT_CHANNEL_ID,
      ...Object.entries(records).filter(([, r]) => r.kind === "text" && !r.deleted).map(([id]) => id),
    ]);
    for (const id of groups) {
      if (keptGroups.size >= MAX_ROOM_CHANNELS) break;
      keptGroups.add(id);
    }
  }
  const count = new Map<string, number>();
  return newestFirst.filter((post) => {
    const id = channelFor(post);
    const seen = count.get(id) ?? 0;
    if (!keptGroups.has(id) || seen >= MAX_POSTS_PER_ROOM) return false;
    count.set(id, seen + 1);
    return true;
  }).reverse();
}

function savePosts(surface: PostSurface, roomId: string, posts: PostNode[]): PostNode[] {
  const trimmed = trimPosts(surface, roomId, posts);
  // Reactions are stored separately. Persist the list before pruning so a
  // quota failure can't remove reactions from posts that remain on disk.
  const bare = trimmed.map(({ reactions: _reactions, ...p }) => p);
  try {
    roomStorageSet(roomId, POSTS_KEY_PREFIX[surface] + roomId, JSON.stringify(bare));
  } catch (error) {
    console.warn(`tc-chat: failed to persist posts for room "${roomId}"`, error);
    return trimmed;
  }
  // Posts trimmed out of any channel age out for good — prune their entries from
  // the room's reaction index too, or they'd accumulate forever as orphans
  // (ids are unique across chat/board, so this can't touch the other surface's
  // reactions; see the REACTIONS_KEY_PREFIX comment).
  if (trimmed.length < posts.length) {
    const keptIds = new Set(trimmed.map((p) => p.id));
    const dropped = posts.filter((p) => !keptIds.has(p.id));
    const index = loadReactionIndex(roomId);
    let changed = false;
    for (const p of dropped) {
      if (index[p.id]) {
        delete index[p.id];
        changed = true;
      }
    }
    if (changed) saveReactionIndex(roomId, index);
  }
  return trimmed;
}

/**
 * Whether `incoming` is a strictly better copy of an already-stored post, i.e.
 * the stored one can't render its content and this one can.
 *
 * A post lands incomplete when the receive path held the wire but couldn't read
 * its body — an unreachable cid, or (the case this exists for) an encrypted
 * body stored without the `enc` content key that opens it. The shell is saved,
 * so the row shows a sender and a timestamp with nothing in it, and normal
 * dedup-by-id would keep it that way forever.
 *
 * Guarded narrowly, because this is the one path that overwrites stored
 * content: same author (a peer must not inject a body into someone else's
 * post), same cid (a different cid is different content, not a repair — an
 * edit goes through applyPostEdit), and never a tombstone (a delete stays a
 * delete).
 */
function isRepairUpgrade(existing: PostNode, incoming: PostNode): boolean {
  if (existing.deleted) return false;
  if (existing.fromId !== incoming.fromId) return false;
  if (existing.cid !== incoming.cid) return false;
  // Encrypted body stored without the key that decrypts it.
  if (existing.enc === undefined && incoming.enc !== undefined) return true;
  // Structured body that never made it in at all.
  const structured =
    incoming.kind === "text" || incoming.kind === "project" || incoming.kind === "event";
  return (
    structured &&
    existing.text === undefined &&
    existing.title === undefined &&
    (incoming.text !== undefined || incoming.title !== undefined)
  );
}

export function appendPost(node: PostNode): PostNode[] {
  const posts = loadPosts(node.surface, node.roomId);
  const existingIndex = posts.findIndex((p) => p.id === node.id);
  if (existingIndex !== -1) {
    // Already known — keep it, unless this copy can render content the stored
    // one couldn't (see isRepairUpgrade).
    if (!isRepairUpgrade(posts[existingIndex], node)) return posts;
    const repaired = [...posts];
    repaired[existingIndex] = { ...node, reactions: posts[existingIndex].reactions };
    return savePosts(node.surface, node.roomId, repaired);
  }
  // A delete for this id may have already landed while this post was still
  // hydrating; consume the pending entry either way so it can't pile up.
  const pending = loadPendingDeletes(node.surface, node.roomId);
  const pendingAuthor = pending[node.id];
  if (pendingAuthor !== undefined) {
    delete pending[node.id];
    savePendingDeletes(node.surface, node.roomId, pending);
  }
  let toInsert = node;
  if (pendingAuthor !== undefined && pendingAuthor === node.fromId) {
    toInsert = { ...node };
    tombstone(toInsert);
    const index = loadReactionIndex(node.roomId);
    if (index[node.id]) {
      delete index[node.id];
      saveReactionIndex(node.roomId, index);
    }
  }
  const next = [...posts, toInsert].sort((a, b) => a.timestamp - b.timestamp);
  return savePosts(node.surface, node.roomId, next);
}

/**
 * Applies one reaction toggle to the room's shared reaction index (used by both
 * surfaces). Signed operations converge by newest (timestamp, id) per
 * (targetId, fromId, emoji), including removal tombstones. `remove` drops that
 * person's reaction of that emoji. Callers reload their own list (loadPosts)
 * afterwards to pick up the merge.
 */
export function applyReaction(
  roomId: string,
  targetId: string,
  reaction: Reaction,
  op: ReactionOp,
  stamp?: ReactionStamp,
): void {
  const state = loadReactionState(roomId);
  const key = JSON.stringify([targetId, reaction.fromId, reaction.emoji]);
  const previous = state.stamps[key];
  if (stamp) {
    if (!Number.isFinite(stamp.timestamp) || typeof stamp.id !== "string") return;
    if (previous && (stamp.timestamp < previous.timestamp ||
      (stamp.timestamp === previous.timestamp && stamp.id <= previous.id))) return;
    state.stamps[key] = { timestamp: stamp.timestamp, id: stamp.id };
  } else if (previous) {
    // Legacy unstamped callers cannot overwrite signed state.
    return;
  }
  const index = state.reactions;
  const current = index[targetId] ?? [];
  const withoutThis = current.filter(
    (r) => !(r.emoji === reaction.emoji && r.fromId === reaction.fromId),
  );
  const next = op === "add" ? [...withoutThis, reaction] : withoutThis;
  if (next.length > 0) index[targetId] = next;
  else delete index[targetId];
  saveReactionState(roomId, state);
}

/**
 * Applies an author's edit to their own post. `authorId` must equal the stored
 * post's `fromId` — that check is the security boundary: an edit wire can be
 * validly signed by anyone (over their OWN DID), so the only thing that makes
 * edits author-only is refusing to mutate a post whose author doesn't match.
 * Deleted posts and media/file kinds (whose CID *is* the file bytes) are never
 * edited. Missing targets no-op — an edit can arrive before its post.
 */
export function applyPostEdit(
  surface: PostSurface,
  roomId: string,
  targetId: string,
  authorId: string,
  patch: {
    cid: string;
    /** Content-key envelope for the re-encrypted body at `cid` (see postCipher). Absent = legacy plaintext CID. */
    enc?: PostEnc;
    text?: string;
    title?: string;
    editedAt: number;
    editId?: string;
    startsAt?: number;
    endsAt?: number;
    location?: string;
    thumbCid?: string;
    thumbMimeType?: string;
    capacity?: number;
  },
): void {
  const posts = loadPosts(surface, roomId);
  const target = posts.find((p) => p.id === targetId);
  if (!target || target.fromId !== authorId || target.deleted) return;
  if (target.kind !== "text" && target.kind !== "project" && target.kind !== "event") return;
  // Hydration and replay may complete out of order. Compare at application time.
  if (target.editedAt !== undefined && (patch.editedAt < target.editedAt ||
      patch.editedAt === target.editedAt && (patch.editId ?? "") <= (target.editId ?? ""))) return;
  target.cid = patch.cid;
  target.enc = patch.enc;
  target.text = patch.text;
  target.title = patch.title;
  target.editedAt = patch.editedAt;
  target.editId = patch.editId;
  target.startsAt = patch.startsAt;
  target.endsAt = patch.endsAt;
  target.location = patch.location;
  target.thumbCid = patch.thumbCid;
  target.thumbMimeType = patch.thumbMimeType;
  target.capacity = patch.capacity;
  savePosts(surface, roomId, posts);
}

/**
 * Tombstones an author's own post (same author-only boundary as
 * applyPostEdit). The node is kept — id/fromId/timestamp/parentId survive so
 * board reply threads keep their parent — but every piece of content is
 * cleared and `deleted` is set. Reactions on it are dropped from the shared
 * index. A delete can arrive before its post (the post handler awaits a slow
 * storage_get; the delete handler doesn't), so a missing target is recorded in
 * the pending-deletes map instead of being dropped — appendPost consults it
 * and tombstones the node the moment it lands.
 */
export function applyPostDelete(
  surface: PostSurface,
  roomId: string,
  targetId: string,
  authorId: string,
): void {
  const posts = loadPosts(surface, roomId);
  const target = posts.find((p) => p.id === targetId);
  if (!target) {
    const pending = loadPendingDeletes(surface, roomId);
    pending[targetId] = authorId;
    savePendingDeletes(surface, roomId, pending);
    return;
  }
  if (target.fromId !== authorId) return;
  tombstone(target);
  savePosts(surface, roomId, posts);
  const index = loadReactionIndex(roomId);
  if (index[targetId]) {
    delete index[targetId];
    saveReactionIndex(roomId, index);
  }
  const pending = loadPendingDeletes(surface, roomId);
  if (pending[targetId] !== undefined) {
    delete pending[targetId];
    savePendingDeletes(surface, roomId, pending);
  }
}

/** A signed original: flat v1, or a v2 envelope (read it through wireView). */
export type SignedWire = Record<string, unknown> & { id?: string };

function wireId(wire: SignedWire): string | undefined {
  const id = wireView(wire)?.id;
  return typeof id === "string" ? id : undefined;
}

function wireTimestamp(wire: SignedWire): number {
  const timestamp = wireView(wire)?.timestamp;
  return typeof timestamp === "number" ? timestamp : 0;
}

function wireBucket(wire: SignedWire): WireLogBucket {
  if (wire.type === "tc-chat:escrow-config") return "misc";
  const surface = wireView(wire)?.surface;
  return typeof surface === "string" && (ROOM_TABS as readonly string[]).includes(surface)
    ? (surface as WireLogBucket)
    : "misc";
}

function wireLogBucketKey(bucket: WireLogBucket, roomId: string): string {
  return WIRE_LOG_BUCKET_KEY_PREFIX + bucket + ":" + roomId;
}

function loadWireLogBucket(bucket: WireLogBucket, roomId: string): SignedWire[] {
  try {
    const raw = localStorage.getItem(wireLogBucketKey(bucket, roomId));
    return raw ? (JSON.parse(raw) as SignedWire[]) : [];
  } catch {
    return [];
  }
}

/** Trims to the bucket cap and persists; returns whether the write stuck. */
function saveWireLogBucket(bucket: WireLogBucket, roomId: string, log: SignedWire[]): boolean {
  // Pretend the write "stuck" for an ephemeral room — there's nothing to
  // retry, and migrateLegacyWireLog uses this to know it can drop the old
  // (pre-ephemeral) legacy key once every bucket has "confirmed".
  if (isEphemeralRoom(roomId)) return true;
  const trimmed =
    log.length > MAX_WIRE_LOG_PER_BUCKET ? log.slice(log.length - MAX_WIRE_LOG_PER_BUCKET) : log;
  try {
    localStorage.setItem(wireLogBucketKey(bucket, roomId), JSON.stringify(trimmed));
    return true;
  } catch (error) {
    console.warn(`tc-chat: failed to persist wire log for room "${roomId}"`, error);
    return false;
  }
}

/** Appends only wires whose (string) id isn't already present, keeping order. */
function mergeWires(base: SignedWire[], extra: SignedWire[]): SignedWire[] {
  const seen = new Set(base.map(wireId).filter((id) => id !== undefined));
  const fresh = extra.filter((w) => !seen.has(wireId(w) ?? ""));
  return fresh.length === 0 ? base : [...base, ...fresh];
}

function migrateLegacyWireLog(roomId: string): void {
  let legacy: SignedWire[] = [];
  try {
    const raw = localStorage.getItem(LEGACY_WIRE_LOG_KEY_PREFIX + roomId);
    if (!raw) return;
    legacy = JSON.parse(raw) as SignedWire[];
  } catch {
    // Unreadable legacy log: nothing to carry over, just clear it below.
  }
  let allSaved = true;
  for (const bucket of WIRE_LOG_BUCKETS) {
    const forBucket = legacy.filter((w) => wireBucket(w) === bucket);
    if (forBucket.length === 0) continue;
    // Legacy wires predate anything already bucketed, so they go first.
    const merged = mergeWires(forBucket, loadWireLogBucket(bucket, roomId));
    if (!saveWireLogBucket(bucket, roomId, merged)) allSaved = false;
  }
  if (allSaved) {
    try {
      localStorage.removeItem(LEGACY_WIRE_LOG_KEY_PREFIX + roomId);
    } catch {
      // Retried on the next load/append.
    }
  }
}

/** A room's full replayable wire history, merged across buckets in timestamp order. */
export function loadWireLog(roomId: string): SignedWire[] {
  migrateLegacyWireLog(roomId);
  const merged: SignedWire[] = [];
  for (const bucket of WIRE_LOG_BUCKETS) merged.push(...loadWireLogBucket(bucket, roomId));
  return merged.sort((a, b) => wireTimestamp(a) - wireTimestamp(b));
}

const wireLogListeners = new Set<(roomId: string) => void>();
export function subscribeWireLog(listener: (roomId: string) => void): () => void {
  wireLogListeners.add(listener);
  return () => { wireLogListeners.delete(listener); };
}

/** Records a signed wire for later replay, deduped by wire id, newest kept. */
export function appendWireLog(roomId: string, wire: SignedWire): void {
  const evidenceChanged = evidenceJournal.record(roomId, wire);
  migrateLegacyWireLog(roomId);
  const bucket = wireBucket(wire);
  const log = loadWireLogBucket(bucket, roomId);
  const id = wireId(wire);
  if (id !== undefined && log.some((w) => wireId(w) === id)) {
    // A distinct signed record with the same ID still changes checkpoint evidence.
    if (evidenceChanged) for (const listener of wireLogListeners) listener(roomId);
    return;
  }
  saveWireLogBucket(bucket, roomId, [...log, wire]);
  for (const listener of wireLogListeners) listener(roomId);
}

/**
 * One-time cleanup for browsers that persisted global-room content back when
 * it wasn't ephemeral yet (see isEphemeralRoom above). Removes every real
 * localStorage key the global room ever wrote under the old behavior, so
 * upgrading doesn't leave stale history sitting around unread forever. Safe
 * to call on every launch — a no-op once already clean — and never touches
 * any other room.
 */
export function purgeStaleGlobalRoomStorage(): void {
  try {
    for (const surface of ROOM_TABS) {
      localStorage.removeItem(POSTS_KEY_PREFIX[surface] + GLOBAL_ROOM_ID);
      localStorage.removeItem(pendingDeletesKey(surface, GLOBAL_ROOM_ID));
    }
    localStorage.removeItem(REACTIONS_KEY_PREFIX + GLOBAL_ROOM_ID);
    localStorage.removeItem(LEGACY_WIRE_LOG_KEY_PREFIX + GLOBAL_ROOM_ID);
    for (const bucket of WIRE_LOG_BUCKETS) {
      localStorage.removeItem(wireLogBucketKey(bucket, GLOBAL_ROOM_ID));
    }
  } catch (error) {
    console.warn("tc-chat: failed to purge stale global room storage", error);
  }
}

export function loadRooms(): RoomMeta[] {
  try {
    const raw = localStorage.getItem(ROOMS_KEY);
    return raw ? (JSON.parse(raw) as RoomMeta[]) : [];
  } catch {
    return [];
  }
}

function saveRooms(rooms: RoomMeta[]) {
  try {
    localStorage.setItem(ROOMS_KEY, JSON.stringify(rooms));
  } catch (error) {
    console.warn("tc-chat: failed to persist room list", error);
  }
}

export function addRoom(id: string, name: string): RoomMeta[] {
  const rooms = loadRooms();
  if (rooms.some((r) => r.id === id)) return rooms;
  const next = [...rooms, { id, name, joinedAt: Date.now() }];
  saveRooms(next);
  return next;
}

export function removeRoom(id: string): RoomMeta[] {
  const next = loadRooms().filter((r) => r.id !== id);
  saveRooms(next);
  return next;
}

export function loadUsername(): string {
  return localStorage.getItem(USERNAME_KEY) ?? "";
}

export function saveUsername(name: string) {
  try {
    localStorage.setItem(USERNAME_KEY, name);
  } catch (error) {
    console.warn("tc-chat: failed to persist username", error);
  }
}

/**
 * How chat messages are laid out. "list" shows each message as an avatar + name
 * + text row (like a feed); "bubble" is the left/right chat-bubble style.
 */
export type ChatDisplay = "list" | "bubble";

const CHAT_DISPLAY_KEY = "tc-chat:chat-display";

export function loadChatDisplay(): ChatDisplay {
  return localStorage.getItem(CHAT_DISPLAY_KEY) === "bubble" ? "bubble" : "list";
}

export function saveChatDisplay(display: ChatDisplay) {
  try {
    localStorage.setItem(CHAT_DISPLAY_KEY, display);
  } catch (error) {
    console.warn("tc-chat: failed to persist chat display setting", error);
  }
}

const DEV_MODE_KEY = "tc-chat:dev-mode";

export function loadDevMode(): boolean {
  return localStorage.getItem(DEV_MODE_KEY) === "1";
}

export function saveDevMode(enabled: boolean) {
  try {
    localStorage.setItem(DEV_MODE_KEY, enabled ? "1" : "0");
  } catch (error) {
    console.warn("tc-chat: failed to persist dev mode setting", error);
  }
}

const LAST_VIEW_KEY = "tc-chat:last-view";

/**
 * The last place the user was looking at (room + tab + open board thread).
 * Written on every navigation and read back on launch when the URL hash
 * doesn't already say where to go, so reopening the app lands on the same
 * screen as last time.
 */
export function loadLastView(): AppLocation | null {
  try {
    const raw = localStorage.getItem(LAST_VIEW_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AppLocation>;
    if (typeof parsed.roomId !== "string" || !parsed.roomId) return null;
    const tab = (ROOM_TABS as readonly string[]).includes(parsed.tab as string)
      ? (parsed.tab as RoomTab)
      : "chat";
    const threadId = typeof parsed.threadId === "string" && parsed.threadId ? parsed.threadId : null;
    const channelId = roomSupportsChannels(parsed.roomId) && isChannelId(parsed.channelId) &&
      parsed.channelId !== DEFAULT_TEXT_CHANNEL_ID ? parsed.channelId : null;
    return { roomId: parsed.roomId, tab, threadId, channelId };
  } catch {
    return null;
  }
}

export function saveLastView(view: AppLocation) {
  try {
    localStorage.setItem(LAST_VIEW_KEY, JSON.stringify(view));
  } catch (error) {
    console.warn("tc-chat: failed to persist last view", error);
  }
}

const MEDIA_CAUTION_KEY = "tc-chat:media-caution";

/**
 * Whether MediaCautionDialog should gate camera/screen-share starts. Default
 * TRUE (shown) when unset -- broadcasting your camera or screen to everyone
 * currently in the room is easy to trigger without thinking about who that
 * is, so the caution is opt-out rather than opt-in.
 */
export function loadMediaCaution(): boolean {
  return localStorage.getItem(MEDIA_CAUTION_KEY) !== "0";
}

export function saveMediaCaution(enabled: boolean) {
  try {
    localStorage.setItem(MEDIA_CAUTION_KEY, enabled ? "1" : "0");
  } catch (error) {
    console.warn("tc-chat: failed to persist media caution setting", error);
  }
}

const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidRoomId(id: string): boolean {
  return ROOM_ID_PATTERN.test(id);
}

// GIPHY replaced Tenor (Google shut the Tenor API down 2026-06-30), so the
// old "tc-chat:tenor-key" entry is dead — a fresh key under a fresh name.
const GIPHY_KEY_STORAGE_KEY = "tc-chat:giphy-key";

/**
 * GIPHY API key for the GIF picker. Only the sender needs one — the fetched
 * GIF bytes travel through the normal media pipeline, so receivers render it
 * as a plain image/gif post with no GIPHY involvement. Falls back to a
 * build-time env var so a self-hosted deployment can bake in a shared key.
 */
export function loadGiphyApiKey(): string {
  const stored = localStorage.getItem(GIPHY_KEY_STORAGE_KEY);
  if (stored) return stored;
  return (import.meta.env.VITE_GIPHY_API_KEY as string | undefined) ?? "";
}

export function saveGiphyApiKey(key: string): void {
  try {
    localStorage.setItem(GIPHY_KEY_STORAGE_KEY, key);
  } catch (error) {
    console.warn("tc-chat: failed to persist GIPHY API key", error);
  }
}
