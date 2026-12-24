import { describe, it, expect, vi, beforeEach } from "vitest";
import { EVENT_RAW } from '@tik-choco/mistlib-web';
import { renderHook, act, waitFor } from "@testing-library/preact";
import { useMessageAlerts } from "./useMessageAlerts";
import {
  createDidIdentity,
  ensureDidIdentity,
  signStringWithDidIdentity,
} from "../crypto/didIdentity";
import { appendPost, loadPosts, loadWireLog } from "../lib/chatStore";
import { mutePeer, __resetMuteCacheForTests } from "../lib/muteStore";
import { setRoomAlerts, __resetRoomAlertCacheForTests } from "../lib/roomNotifyStore";
import type { Friend } from "../lib/friendsStore";
import { signEnvelopeV2 } from "../lib/postEnvelope";
import { generatePostEnc, encryptPostBytes } from "../crypto/postCipher";
import { storage_get } from "../lib/mistClient";

type EventListener = (
  eventType: number,
  fromId: string,
  payload: unknown,
  roomId?: string,
  restored?: boolean,
) => void | Promise<void>;

const sendMessage = vi.fn();
const joinRoomAsync = vi.fn(async (_roomId: string) => {});
let eventListener: EventListener | null = null;

vi.mock("../lib/mistClient", async () => ({
  ...await vi.importActual<typeof import('@tik-choco/mistlib-web')>('@tik-choco/mistlib-web'),
  getNode: vi.fn(async () => ({ sendMessage, joinRoomAsync })),
  joinAppRoom: vi.fn((roomId: string) => joinRoomAsync(roomId)),
  subscribeEvent: vi.fn((listener: EventListener) => {
    eventListener = listener;
    return () => {
      eventListener = null;
    };
  }),
  isRawEvent: vi.fn((eventType: number) => eventType === EVENT_RAW),
  decodeRawPayload: vi.fn((payload: unknown) => payload),
  storage_get: vi.fn(async () =>
    new TextEncoder().encode(JSON.stringify({ text: "hello there" })),
  ),
}));

// Minimal Notification stand-in — jsdom has none. Instances are collected so
// tests can assert on what would have been shown.
class FakeNotification {
  static permission: NotificationPermission = "granted";
  static instances: FakeNotification[] = [];
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  onclick: (() => void) | null = null;
  close = vi.fn();
  title: string;
  options?: { body?: string; tag?: string };
  constructor(title: string, options?: { body?: string; tag?: string }) {
    this.title = title;
    this.options = options;
    FakeNotification.instances.push(this);
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

async function createRemotePeer() {
  const identity = await createDidIdentity();
  return {
    did: identity.did,
    sign: (fields: Record<string, unknown>) =>
      signStringWithDidIdentity(identity, stableStringify(fields)),
  };
}

async function signedChatPost(
  peer: Awaited<ReturnType<typeof createRemotePeer>>,
  overrides: Record<string, unknown> = {},
) {
  const unsigned = {
    type: "tc-chat:post",
    surface: "chat",
    id: `post-${Math.random().toString(36).slice(2)}`,
    parentId: null,
    fromId: peer.did,
    fromName: "Bob",
    timestamp: Date.now(),
    kind: "text",
    cid: "cid-1",
    ...overrides,
  };
  return { ...unsigned, signature: await peer.sign(unsigned) };
}

async function signedDeleteWire(
  peer: Awaited<ReturnType<typeof createRemotePeer>>,
  targetId: string,
  overrides: Record<string, unknown> = {},
) {
  const unsigned = {
    type: "tc-chat:post-delete",
    id: `del-${Math.random().toString(36).slice(2)}`,
    surface: "chat",
    targetId,
    fromId: peer.did,
    fromName: "Bob",
    timestamp: Date.now(),
    ...overrides,
  };
  return { ...unsigned, signature: await peer.sign(unsigned) };
}

async function signedEditWire(
  peer: Awaited<ReturnType<typeof createRemotePeer>>,
  targetId: string,
  overrides: Record<string, unknown> = {},
) {
  const unsigned = {
    type: "tc-chat:post-edit",
    id: `edit-${Math.random().toString(36).slice(2)}`,
    surface: "chat",
    targetId,
    cid: "cid-1",
    fromId: peer.did,
    fromName: "Bob",
    timestamp: Date.now(),
    ...overrides,
  };
  return { ...unsigned, signature: await peer.sign(unsigned) };
}

/** Stores a background chat post directly (bypassing the wire path) so a
 * delete/edit test has something to target. */
function seedPost(roomId: string, fromId: string, overrides: Record<string, unknown> = {}) {
  const id = `seed-${Math.random().toString(36).slice(2)}`;
  appendPost({
    id,
    roomId,
    surface: "chat",
    parentId: null,
    fromId,
    fromName: "Bob",
    timestamp: Date.now(),
    kind: "text",
    cid: "cid-1",
    text: "original",
    reactions: [],
    ...overrides,
  });
  return id;
}

describe("useMessageAlerts", () => {
  let selfDid: string;

  beforeEach(async () => {
    localStorage.clear();
    // muteStore keeps a module-level Set cache that localStorage.clear() alone
    // wouldn't drop, so a mute from one case would leak into the next.
    __resetMuteCacheForTests();
    __resetRoomAlertCacheForTests();
    vi.clearAllMocks();
    eventListener = null;
    FakeNotification.instances = [];
    FakeNotification.permission = "granted";
    vi.stubGlobal("Notification", FakeNotification);
    const identity = await ensureDidIdentity();
    selfDid = identity.did;
  });

  function friendFixture(did: string): Friend {
    return { did, name: "Bob", addedAt: 1, roomId: "dm-1", status: "accepted" };
  }

  it("suppresses badges and notifications for escrow replay without consuming live alert dedupe", async () => {
    const peer = await createRemotePeer();
    const { result } = renderHook(() => useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]));
    const wire = await signedChatPost(peer);
    await act(async () => { eventListener?.(EVENT_RAW, "transport", wire, "dm-1", true); await new Promise(r => setTimeout(r, 10)); });
    expect(FakeNotification.instances).toHaveLength(0);
    expect(result.current.unread["dm-1"]).toBeUndefined();
    await act(async () => { eventListener?.(EVENT_RAW, "transport", wire, "dm-1"); });
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
  });

  it("counts a verified message from a non-active room as unread", async () => {
    const peer = await createRemotePeer();
    const { result } = renderHook(() => useMessageAlerts("room-a", selfDid, []));

    const wire = await signedChatPost(peer);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "room-b");
    });

    await waitFor(() => expect(result.current.unread["room-b"]).toBe(1));
  });

  it("raises no badge, no notification and stores nothing for a muted peer", async () => {
    const peer = await createRemotePeer();
    mutePeer(peer.did, "Spammer");
    // A DM, so this would otherwise be the loudest possible case: unread badge,
    // desktop notification AND background persistence.
    const { result } = renderHook(() =>
      useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]),
    );

    const wire = await signedChatPost(peer);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "dm-1");
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(result.current.unread["dm-1"]).toBeUndefined();
    expect(FakeNotification.instances).toHaveLength(0);
    expect(loadPosts("chat", "dm-1")).toHaveLength(0);
  });

  // Silencing a room gates ONLY the two alerting side effects, and each one
  // independently — the wire is still verified and still persisted. That's the
  // whole difference from muting a person (above), and it spans roomNotifyStore
  // + this hook, so it's covered here rather than in either one's own tests.
  describe("per-room alert settings", () => {
    it("suppresses the unread badge but still stores the message when badges are off", async () => {
      const peer = await createRemotePeer();
      setRoomAlerts("dm-1", { badge: false });
      const { result } = renderHook(() =>
        useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]),
      );

      const wire = await signedChatPost(peer);
      await act(async () => {
        eventListener?.(EVENT_RAW, "transport", wire, "dm-1");
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(result.current.unread["dm-1"]).toBeUndefined();
      // Delivery is untouched — the DM is there when the user opens it, and a
      // notification still fires because only `badge` was turned off.
      expect(loadPosts("chat", "dm-1")).toHaveLength(1);
      expect(FakeNotification.instances).toHaveLength(1);
    });

    it("suppresses the desktop notification but still badges and stores when notifications are off", async () => {
      const peer = await createRemotePeer();
      setRoomAlerts("dm-1", { notify: false });
      const { result } = renderHook(() =>
        useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]),
      );

      const wire = await signedChatPost(peer);
      await act(async () => {
        eventListener?.(EVENT_RAW, "transport", wire, "dm-1");
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(FakeNotification.instances).toHaveLength(0);
      await waitFor(() => expect(result.current.unread["dm-1"]).toBe(1));
      expect(loadPosts("chat", "dm-1")).toHaveLength(1);
    });

    it("leaves an unrelated room's alerts alone", async () => {
      const peer = await createRemotePeer();
      setRoomAlerts("dm-1", { notify: false, badge: false });
      const { result } = renderHook(() => useMessageAlerts("room-a", selfDid, []));

      const wire = await signedChatPost(peer);
      await act(async () => {
        eventListener?.(EVENT_RAW, "transport", wire, "room-b");
      });

      await waitFor(() => expect(result.current.unread["room-b"]).toBe(1));
    });
  });

  it("ignores messages in the active room while the tab is visible", async () => {
    const peer = await createRemotePeer();
    const { result } = renderHook(() => useMessageAlerts("room-a", selfDid, []));

    const wire = await signedChatPost(peer);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "room-a");
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(result.current.unread["room-a"]).toBeUndefined();
  });

  it("ignores our own messages and unsigned/forged wires", async () => {
    const peer = await createRemotePeer();
    const attacker = await createRemotePeer();
    const { result } = renderHook(() => useMessageAlerts("room-a", selfDid, []));

    const own = await signedChatPost(peer, { fromId: selfDid });
    const forgedUnsigned = {
      type: "tc-chat:post",
      surface: "chat",
      id: "forged",
      parentId: null,
      fromId: peer.did,
      fromName: "Bob",
      timestamp: Date.now(),
      kind: "text",
      cid: "cid-1",
    };
    const forged = { ...forgedUnsigned, signature: await attacker.sign(forgedUnsigned) };
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", own, "room-b");
      eventListener?.(EVENT_RAW, "transport", forged, "room-b");
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(result.current.unread["room-b"]).toBeUndefined();
  });

  it("counts a duplicate wire only once", async () => {
    const peer = await createRemotePeer();
    const { result } = renderHook(() => useMessageAlerts("room-a", selfDid, []));

    const wire = await signedChatPost(peer);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "room-b");
      eventListener?.(EVENT_RAW, "transport", wire, "room-b");
    });

    await waitFor(() => expect(result.current.unread["room-b"]).toBe(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(result.current.unread["room-b"]).toBe(1);
  });

  it("persists a background DM message and raises a notification with a text snippet", async () => {
    const peer = await createRemotePeer();
    renderHook(() => useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]));

    const wire = await signedChatPost(peer);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "dm-1");
    });

    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
    expect(FakeNotification.instances[0].title).toBe("Bob");
    expect(FakeNotification.instances[0].options?.body).toBe("hello there");
    const stored = loadPosts("chat", "dm-1");
    expect(stored).toContainEqual(
      expect.objectContaining({ id: wire.id, fromId: peer.did, text: "hello there" }),
    );
  });

  it("decrypts an encrypted-at-rest background DM body instead of storing it blank", async () => {
    // Regression test: post bodies are encrypted-at-rest (see postCipher) and
    // the `enc` envelope rides the wire. This hook has its own storage_get +
    // JSON.parse path (separate from usePostStream's), which previously never
    // decrypted — a background DM's text silently came back empty (JSON.parse
    // on ciphertext throws, swallowed by the catch) even though the row still
    // appeared once the room was opened.
    const peer = await createRemotePeer();
    const enc = generatePostEnc();
    const cipherBytes = await encryptPostBytes(
      enc,
      new TextEncoder().encode(JSON.stringify({ text: "secret hello" })),
    );
    // handlePost fetches the body once, then snippetFor fetches it again for
    // the notification — both calls hit the same (encrypted) cid.
    vi.mocked(storage_get).mockResolvedValueOnce(cipherBytes).mockResolvedValueOnce(cipherBytes);
    renderHook(() => useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]));

    const wire = await signedChatPost(peer, { enc });
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "dm-1");
    });

    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
    expect(FakeNotification.instances[0].options?.body).toBe("secret hello");
    const stored = loadPosts("chat", "dm-1").find((p) => p.id === wire.id);
    expect(stored?.text).toBe("secret hello");
    expect(stored?.enc).toEqual(enc);
  });

  it("raises no notification without permission", async () => {
    const peer = await createRemotePeer();
    FakeNotification.permission = "default";
    const { result } = renderHook(() =>
      useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]),
    );

    const wire = await signedChatPost(peer);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "dm-1");
    });

    // The unread badge still counts even though nothing pops up.
    await waitFor(() => expect(result.current.unread["dm-1"]).toBe(1));
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it("clears a room's unread count when it becomes the active room", async () => {
    const peer = await createRemotePeer();
    const { result, rerender } = renderHook(
      ({ active }: { active: string }) => useMessageAlerts(active, selfDid, []),
      { initialProps: { active: "room-a" } },
    );

    const wire = await signedChatPost(peer);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "room-b");
    });
    await waitFor(() => expect(result.current.unread["room-b"]).toBe(1));

    rerender({ active: "room-b" });
    await waitFor(() => expect(result.current.unread["room-b"]).toBeUndefined());
  });

  it("tombstones a post and logs the wire when a background-room delete arrives", async () => {
    const peer = await createRemotePeer();
    const targetId = seedPost("dm-1", peer.did);
    renderHook(() => useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]));

    const wire = await signedDeleteWire(peer, targetId);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "dm-1");
    });

    await waitFor(() => {
      const stored = loadPosts("chat", "dm-1").find((p) => p.id === targetId);
      expect(stored?.deleted).toBe(true);
    });
    const stored = loadPosts("chat", "dm-1").find((p) => p.id === targetId);
    expect(stored?.text).toBeUndefined();
    expect(loadWireLog("dm-1")).toContainEqual(expect.objectContaining({ id: wire.id }));
  });

  it("leaves an active-room delete alone (usePostStream owns it)", async () => {
    const peer = await createRemotePeer();
    const targetId = seedPost("room-a", peer.did);
    renderHook(() => useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]));

    const wire = await signedDeleteWire(peer, targetId);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "room-a");
      await new Promise((r) => setTimeout(r, 30));
    });

    const stored = loadPosts("chat", "room-a").find((p) => p.id === targetId);
    expect(stored?.deleted).toBeFalsy();
    expect(stored?.text).toBe("original");
    expect(loadWireLog("room-a")).not.toContainEqual(expect.objectContaining({ id: wire.id }));
  });

  it("discards a delete with an invalid signature", async () => {
    const peer = await createRemotePeer();
    const attacker = await createRemotePeer();
    const targetId = seedPost("dm-1", peer.did);
    renderHook(() => useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]));

    const unsigned = {
      type: "tc-chat:post-delete",
      id: "forged-delete",
      surface: "chat",
      targetId,
      fromId: peer.did,
      fromName: "Bob",
      timestamp: Date.now(),
    };
    const forged = { ...unsigned, signature: await attacker.sign(unsigned) };
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", forged, "dm-1");
      await new Promise((r) => setTimeout(r, 30));
    });

    const stored = loadPosts("chat", "dm-1").find((p) => p.id === targetId);
    expect(stored?.deleted).toBeFalsy();
    expect(loadWireLog("dm-1")).not.toContainEqual(expect.objectContaining({ id: "forged-delete" }));
  });

  it("updates a post's text from a background-room edit", async () => {
    const peer = await createRemotePeer();
    const targetId = seedPost("dm-1", peer.did);
    renderHook(() => useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]));

    const wire = await signedEditWire(peer, targetId);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "dm-1");
    });

    await waitFor(() => {
      const stored = loadPosts("chat", "dm-1").find((p) => p.id === targetId);
      expect(stored?.text).toBe("hello there");
    });
    const stored = loadPosts("chat", "dm-1").find((p) => p.id === targetId);
    expect(stored?.editedAt).toBe(wire.timestamp);
    expect(loadWireLog("dm-1")).toContainEqual(expect.objectContaining({ id: wire.id }));
  });

  it("decrypts an encrypted-at-rest background-room edit", async () => {
    const peer = await createRemotePeer();
    const targetId = seedPost("dm-1", peer.did);
    renderHook(() => useMessageAlerts("room-a", selfDid, [friendFixture(peer.did)]));

    const enc = generatePostEnc();
    const cipherBytes = await encryptPostBytes(
      enc,
      new TextEncoder().encode(JSON.stringify({ text: "edited secret" })),
    );
    vi.mocked(storage_get).mockResolvedValueOnce(cipherBytes);
    const wire = await signedEditWire(peer, targetId, { enc });
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "dm-1");
    });

    await waitFor(() => {
      const stored = loadPosts("chat", "dm-1").find((p) => p.id === targetId);
      expect(stored?.text).toBe("edited secret");
    });
    const stored = loadPosts("chat", "dm-1").find((p) => p.id === targetId);
    expect(stored?.enc).toEqual(enc);
  });

  it("applies a self-authored delete from another device in a background room", async () => {
    const identity = await ensureDidIdentity();
    const selfPeer = {
      did: identity.did,
      sign: (fields: Record<string, unknown>) =>
        signStringWithDidIdentity(identity, stableStringify(fields)),
    };
    const targetId = seedPost("dm-1", selfDid);
    renderHook(() => useMessageAlerts("room-a", selfDid, [friendFixture("did:key:zBob")]));

    const wire = await signedDeleteWire(selfPeer, targetId);
    await act(async () => {
      eventListener?.(EVENT_RAW, "transport", wire, "dm-1");
    });

    await waitFor(() => {
      const stored = loadPosts("chat", "dm-1").find((p) => p.id === targetId);
      expect(stored?.deleted).toBe(true);
    });
  });

  it("joins every accepted friend's DM room in the background (pending ones excluded)", async () => {
    const pending: Friend = {
      did: "did:key:zPending",
      name: "Carol",
      addedAt: 1,
      roomId: "dm-pending",
      status: "pending-out",
    };
    renderHook(() =>
      useMessageAlerts("room-a", selfDid, [friendFixture("did:key:zBob"), pending]),
    );

    await waitFor(() => expect(joinRoomAsync).toHaveBeenCalledWith("dm-1"));
    expect(joinRoomAsync).not.toHaveBeenCalledWith("dm-pending");
  });
});


describe('SPEC2 W3 background escrow replay', () => {
  it('hydrates accepted background DMs silently through the same awaited path, including reactions and author mutations', async () => {
    localStorage.clear(); __resetMuteCacheForTests(); __resetRoomAlertCacheForTests(); FakeNotification.instances = [];
    const peer = await createRemotePeer(), self = await ensureDidIdentity();
    const friend: Friend = { did: peer.did, name: 'Bob', addedAt: 1, roomId: 'dm-replay', status: 'accepted' };
    const h = renderHook(() => useMessageAlerts('active', self.did, [friend]));
    const post = await signedChatPost(peer, { roomId: friend.roomId, id: 'replay-post', timestamp: 1 });
    await act(async () => { await eventListener?.(EVENT_RAW, 'provider', post, friend.roomId, true); });
    expect(loadPosts('chat', friend.roomId)[0]?.text).toBe('hello there');
    const reactionFields = { type: 'tc-chat:reaction', roomId: friend.roomId, id: 'reaction-add', targetId: post.id,
      emoji: '👍', op: 'add', fromId: peer.did, fromName: 'Bob', timestamp: 2 };
    const reaction = { ...reactionFields, signature: await peer.sign(reactionFields) };
    await act(async () => { await eventListener?.(EVENT_RAW, 'provider', reaction, friend.roomId, true); });
    expect(loadPosts('chat', friend.roomId)[0].reactions).toHaveLength(1);
    const edit = await signedEditWire(peer, post.id, { roomId: friend.roomId, timestamp: 3 });
    await act(async () => { await eventListener?.(EVENT_RAW, 'provider', edit, friend.roomId, true); });
    expect(loadPosts('chat', friend.roomId)[0].editedAt).toBe(3);
    const deletion = await signedDeleteWire(peer, post.id, { roomId: friend.roomId, timestamp: 4 });
    await act(async () => { await eventListener?.(EVENT_RAW, 'provider', deletion, friend.roomId, true); });
    expect(loadPosts('chat', friend.roomId)[0].deleted).toBe(true);
    expect(loadWireLog(friend.roomId)).toContainEqual(reaction); expect(FakeNotification.instances).toHaveLength(0);
    expect(h.result.current.unread[friend.roomId]).toBeUndefined(); h.unmount();
  });
  it('rejects room-bound posts, edits, deletes and reactions delivered on another DM, while accepting legacy wires', async () => {
    localStorage.clear(); __resetMuteCacheForTests(); __resetRoomAlertCacheForTests(); FakeNotification.instances = [];
    const peer = await createRemotePeer(), self = await ensureDidIdentity();
    const friend: Friend = { did: peer.did, name: 'Bob', addedAt: 1, roomId: 'dm-filter', status: 'accepted' };
    const targetId = seedPost(friend.roomId, peer.did);
    const h = renderHook(() => useMessageAlerts('active', self.did, [friend]));
    const post = await signedChatPost(peer, { roomId: 'different' });
    const edit = await signedEditWire(peer, targetId, { roomId: 'different' });
    const deletion = await signedDeleteWire(peer, targetId, { roomId: 'different' });
    const fields = { type: 'tc-chat:reaction', roomId: 'different', id: 'wrong-reaction', targetId, emoji: '👍', op: 'add',
      fromId: peer.did, fromName: 'Bob', timestamp: 1 };
    const reaction = { ...fields, signature: await peer.sign(fields) };
    await act(async () => { for (const w of [post, edit, deletion, reaction]) await eventListener?.(EVENT_RAW, 'peer', w, friend.roomId); });
    expect(loadWireLog(friend.roomId)).toEqual([]); expect(loadPosts('chat', friend.roomId)[0].deleted).toBeFalsy();
    expect(loadPosts('chat', friend.roomId)[0].text).toBe('original'); expect(loadPosts('chat', friend.roomId)[0].reactions).toEqual([]);
    const legacy = await signedChatPost(peer);
    await act(async () => { await eventListener?.(EVENT_RAW, 'peer', legacy, friend.roomId, true); });
    expect(loadPosts('chat', friend.roomId)).toContainEqual(expect.objectContaining({ id: legacy.id })); h.unmount();
  });
  it('stores v2 posts and reactions for a background DM and rejects those signed for another room', async () => {
    localStorage.clear(); __resetMuteCacheForTests(); __resetRoomAlertCacheForTests(); FakeNotification.instances = [];
    const identity = await createDidIdentity(), self = await ensureDidIdentity();
    const friend: Friend = { did: identity.did, name: 'Bob', addedAt: 1, roomId: 'dm-v2', status: 'accepted' };
    const h = renderHook(() => useMessageAlerts('active', self.did, [friend]));
    const base = { fromId: identity.did, fromName: 'Bob', timestamp: 1 };
    const wires = (roomId: string) => Promise.all([
      signEnvelopeV2(identity, { ...base, type: 'tc-chat:post', roomId, id: 'v2-post', surface: 'chat', parentId: null, kind: 'text', cid: 'cid-1' }),
      signEnvelopeV2(identity, { ...base, type: 'tc-chat:reaction', roomId, id: 'v2-reaction', targetId: 'v2-post', emoji: '👍', op: 'add' }),
    ]);
    const receive = (list: unknown[]) => act(async () => { for (const w of list) await eventListener?.(EVENT_RAW, 'peer', w, friend.roomId); });
    await receive(await wires('different'));
    expect(loadWireLog(friend.roomId)).toEqual([]); expect(loadPosts('chat', friend.roomId)).toEqual([]);
    expect(h.result.current.unread[friend.roomId]).toBeUndefined();
    const valid = await wires(friend.roomId);
    await receive(valid);
    expect(loadPosts('chat', friend.roomId)).toEqual([expect.objectContaining({ id: 'v2-post', text: 'hello there', reactions: [expect.objectContaining({ emoji: '👍' })] })]);
    expect(loadWireLog(friend.roomId)).toEqual(valid);
    expect(h.result.current.unread[friend.roomId]).toBe(1); h.unmount();
  });
});
