// The one distribution engine behind BOTH the chat and the board. A stream is
// bound to a room + a `surface` ("chat" | "board"); chat and board are just two
// instances of this hook over the same signed-wire protocol. Every entry — a
// chat message, a media/file attachment, a recruitment post, a thread's opening
// post, a nested comment — is a PostNode.
//
// Structured bodies (title/text/roles/tags) are content-addressed via
// storage_add() and only the CID + metadata is broadcast; media/file kinds
// point their CID straight at the file bytes. Reactions ride their own tiny
// signed wire and are merged from a shared per-room index. Every signed wire is
// logged (appendWireLog) so a late joiner can replay verifiable history.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  getNode,
  subscribeEvent,
  isRawEvent,
  decodeRawPayload,
  storage_add,
  storage_get,
  DELIVERY_RELIABLE,
} from "../lib/mistClient";
import {
  appendPost,
  appendWireLog,
  applyPostDelete,
  applyPostEdit,
  applyReaction,
  loadPosts,
  loadReactionStamp,
  loadWireLog,
  type PostNode,
  type PostSurface,
  type PostKind,
  type ReactionOp,
  type SignedWire,
} from "../lib/chatStore";
import { ensureDidIdentity } from "../crypto/didIdentity";
import { signPostWire, verifyWire } from "../lib/wireSign";
import { isRoomUnverified, wireView, wireViewInRoom } from "../lib/postEnvelope";
import type { TcStorageFileEntry } from "../interop/tcStorageFiles";
import { resolveTcStorageFileContent } from "../interop/tcStorageContent";
import { DEFAULT_TEXT_CHANNEL_ID, isChannelId, newId, roomSupportsChannels } from "../lib/util";
import {
  generatePostEnc,
  encryptPostBytes,
  decryptPostBytes,
  isPostEnc,
  type PostEnc,
} from "../crypto/postCipher";
import { shouldRelayRoom, AUTO_FETCH_MAX_BYTES, noteBody, releasePost, sweepRoom } from "../lib/relayCache";
import { isMuted } from "../lib/muteStore";
import { useMutes } from "./useMutes";

// Generic storage name for every encrypted blob (post body JSON, thumbnails,
// media/file bytes) so no filename/type leaks into the plaintext manifest
// mistlib keeps alongside the block.
const ENC_STORAGE_NAME = "enc.bin";

interface PostWire extends Record<string, unknown> {
  type: "tc-chat:post";
  surface: PostSurface;
  channel?: string;
  id: string;
  parentId: string | null;
  fromId: string;
  fromName: string;
  timestamp: number;
  kind: PostKind;
  cid: string;
  /** Content-key envelope for the encrypted body/thumbnail at `cid` (see postCipher). Absent = legacy plaintext CID. */
  enc?: PostEnc;
  mimeType?: string;
  fileName?: string;
  fileSize?: number;
  signature: string;
}

interface ReactionWire extends Record<string, unknown> {
  type: "tc-chat:reaction";
  id: string;
  targetId: string;
  emoji: string;
  op: ReactionOp;
  fromId: string;
  fromName: string;
  timestamp: number;
  signature: string;
}

// Author-only mutations of an existing post. Both are signed like every other
// wire, but the signature alone only proves the sender wrote the wire — what
// makes them author-ONLY is the receive-side rule that `fromId` must equal the
// targeted post's stored `fromId` (enforced in applyPostEdit/applyPostDelete).
interface PostEditWire extends Record<string, unknown> {
  type: "tc-chat:post-edit";
  id: string;
  surface: PostSurface;
  targetId: string;
  /** The edited JSON body, re-stored via storage_add (structured kinds only). */
  cid: string;
  /** Content-key envelope for the encrypted body at `cid` (see postCipher). Absent = legacy plaintext CID. */
  enc?: PostEnc;
  fromId: string;
  fromName: string;
  timestamp: number;
  signature: string;
}

interface PostDeleteWire extends Record<string, unknown> {
  type: "tc-chat:post-delete";
  id: string;
  surface: PostSurface;
  targetId: string;
  fromId: string;
  fromName: string;
  timestamp: number;
  signature: string;
}

/** JSON body used for the structured kinds (text/project/event). */
interface PostBody {
  title?: string;
  text?: string;
  roles?: string[];
  tags?: string[];
  startsAt?: number;
  endsAt?: number;
  location?: string;
  thumbCid?: string;
  thumbMimeType?: string;
  capacity?: number;
}

export interface CreatePostInput {
  channel?: string;
  parentId: string | null;
  kind: PostKind;
  title?: string;
  text?: string;
  roles?: string[];
  tags?: string[];
  startsAt?: number;
  endsAt?: number;
  location?: string;
  /** Downscaled thumbnail image to attach (board root posts). */
  thumb?: { bytes: Uint8Array; mimeType: string };
  /** Recruitment capacity (project kind): how many members the post is looking for. */
  capacity?: number;
}

function structuredKind(kind: PostKind): boolean {
  return kind === "text" || kind === "project" || kind === "event";
}

export function usePostStream(roomId: string | null, surface: PostSurface, localName: string) {
  const [nodes, setNodes] = useState<PostNode[]>([]);
  const activeStream = useRef({ roomId, surface });
  activeStream.current = { roomId, surface };
  const localNameRef = useRef(localName);
  localNameRef.current = localName;
  // Muting has two halves (see muteStore.ts). This is the reversible one:
  // posts already stored from a peer who was muted later are filtered out of
  // what this hook hands to the renderer, so unmuting brings them straight
  // back. The irreversible half — dropping a muted peer's *incoming* wires
  // before they're ever stored — lives in the receive handlers below.
  const { mutedDids } = useMutes();

  useEffect(() => {
    if (!roomId) {
      setNodes([]);
      return;
    }
    setNodes(loadPosts(surface, roomId));
    // Reconciles this room's relay pin index against posts still present
    // locally; cheap, fire-and-forget, safe to call once per surface mount.
    void sweepRoom(roomId);

    let cancelled = false;
    // Only accept wires that arrived on THIS room's swarm topic. The node may be
    // joined to several rooms at once, and every subscriber sees every room's
    // events, so without this a message from another room would be stored under
    // whichever room we happen to be viewing. The swarm topic is the raw room
    // id itself — no derived/obscured channel id.
    const channelId = roomId;

    // Each handler takes the flat view it reads and the signed original it
    // verifies and logs. The two are the same object for a v1 wire.
    async function hydratePost(wire: PostWire, signed: SignedWire) {
      try {
        if (!(await verifyWire(signed))) {
          console.warn("discarding post with invalid signature", wire.id);
          return;
        }
        // A muted peer's post is dropped outright — not stored, not logged for
        // replay, not fetched from the swarm. Checked after the signature so
        // `fromId` is known to belong to whoever signed the wire.
        if (cancelled || isMuted(wire.fromId)) return;
        if (wire.channel !== undefined &&
            (surface !== "chat" || !roomSupportsChannels(roomId) || !isChannelId(wire.channel))) return;
        appendWireLog(roomId!, signed);
        const identity = await ensureDidIdentity();
        // wire.enc is untrusted input off the wire — validate its shape
        // before ever handing it to the cipher. A malformed enc is treated
        // like any other body-fetch failure below (fail soft, no node).
        let enc: PostEnc | undefined;
        if (wire.enc !== undefined) {
          if (!isPostEnc(wire.enc)) {
            console.warn("discarding post with malformed enc", wire.id);
            return;
          }
          enc = wire.enc;
        }
        // Only structured kinds carry a JSON body worth fetching up front;
        // media/file resolve their CID lazily when rendered.
        let body: PostBody = {};
        if (structuredKind(wire.kind)) {
          const raw = await storage_get(wire.cid);
          if (cancelled) return;
          // Legacy wires (no enc) are still plaintext CIDs; new wires carry
          // an encrypted blob keyed by the wire's enc envelope.
          const plain = enc ? await decryptPostBytes(enc, raw) : raw;
          body = JSON.parse(new TextDecoder().decode(plain)) as PostBody;
          if (shouldRelayRoom(roomId!)) {
            void noteBody(roomId!, wire.id, wire.cid, raw.byteLength);
          }
        } else if (shouldRelayRoom(roomId!) && (wire.fileSize ?? 0) <= AUTO_FETCH_MAX_BYTES) {
          // Media/file kinds: proactively pull the (still-encrypted) bytes
          // into the local mistlib store so this peer can relay them to
          // others in the room. Best-effort, never decrypts, never blocks
          // hydration on the outcome.
          void (async () => {
            try {
              const bytes = await storage_get(wire.cid);
              await noteBody(roomId!, wire.id, wire.cid, bytes.byteLength);
            } catch (err) {
              console.warn("failed to prefetch/pin post body", wire.id, err);
            }
          })();
        }
        if (cancelled) return;
        setNodes(
          appendPost({
            id: wire.id,
            roomId: roomId!,
            surface,
            channel: wire.channel,
            parentId: wire.parentId,
            fromId: wire.fromId,
            fromName: wire.fromId === identity.did ? "自分" : wire.fromName,
            timestamp: wire.timestamp,
            kind: wire.kind,
            cid: wire.cid,
            enc,
            title: body.title,
            text: body.text,
            roles: body.roles,
            tags: body.tags,
            startsAt: body.startsAt,
            endsAt: body.endsAt,
            location: body.location,
            thumbCid: body.thumbCid,
            thumbMimeType: body.thumbMimeType,
            capacity: body.capacity,
            mimeType: wire.mimeType,
            fileName: wire.fileName,
            fileSize: wire.fileSize,
            roomUnverified: isRoomUnverified(wire),
            reactions: [],
          }),
        );
      } catch (err) {
        console.error("failed to hydrate post", err);
      }
    }

    async function hydrateReaction(wire: ReactionWire, signed: SignedWire) {
      try {
        if (!(await verifyWire(signed))) {
          console.warn("discarding reaction with invalid signature", wire.id);
          return;
        }
        // Same drop as posts: a muted peer can't put an emoji on our screen.
        // Edits and deletes are deliberately NOT dropped (see below).
        if (isMuted(wire.fromId)) return;
        appendWireLog(roomId!, signed);
        const identity = await ensureDidIdentity();
        if (cancelled) return;
        applyReaction(
          roomId!,
          wire.targetId,
          {
            emoji: wire.emoji,
            fromId: wire.fromId,
            fromName: wire.fromId === identity.did ? "自分" : wire.fromName,
          },
          wire.op,
          { timestamp: wire.timestamp, id: wire.id },
        );
        setNodes(loadPosts(surface, roomId!));
      } catch (err) {
        console.error("failed to apply reaction", err);
      }
    }

    // Edits and deletes from a muted peer are applied normally, unlike their
    // posts and reactions. Both only ever amend or remove that peer's OWN
    // content (enforced by applyPostEdit/applyPostDelete's author check), so
    // honouring them keeps local state truthful about content the peer has
    // retracted — and a mute exists to stop someone reaching you, never to
    // pin their words in place after they've deleted them.
    async function hydratePostEdit(wire: PostEditWire, signed: SignedWire) {
      try {
        if (!(await verifyWire(signed))) {
          console.warn("discarding post edit with invalid signature", wire.id);
          return;
        }
        appendWireLog(roomId!, signed);
        let enc: PostEnc | undefined;
        if (wire.enc !== undefined) {
          if (!isPostEnc(wire.enc)) {
            console.warn("discarding post edit with malformed enc", wire.id);
            return;
          }
          enc = wire.enc;
        }
        // Edits only exist for structured kinds, so the new CID is always a
        // JSON body worth fetching before applying.
        const raw = await storage_get(wire.cid);
        if (cancelled) return;
        const plain = enc ? await decryptPostBytes(enc, raw) : raw;
        const body = JSON.parse(new TextDecoder().decode(plain)) as PostBody;
        if (shouldRelayRoom(roomId!)) {
          void noteBody(roomId!, wire.targetId, wire.cid, raw.byteLength);
        }
        // applyPostEdit re-checks that wire.fromId matches the stored post's
        // author — a valid signature only proves the sender wrote the wire,
        // not that they own the target.
        applyPostEdit(surface, roomId!, wire.targetId, wire.fromId, {
          cid: wire.cid,
          enc,
          text: body.text,
          title: body.title,
          editedAt: wire.timestamp,
          editId: wire.id,
          startsAt: body.startsAt,
          endsAt: body.endsAt,
          location: body.location,
          thumbCid: body.thumbCid,
          thumbMimeType: body.thumbMimeType,
          capacity: body.capacity,
        });
        setNodes(loadPosts(surface, roomId!));
      } catch (err) {
        console.error("failed to apply post edit", err);
      }
    }

    async function hydratePostDelete(wire: PostDeleteWire, signed: SignedWire) {
      try {
        if (!(await verifyWire(signed))) {
          console.warn("discarding post delete with invalid signature", wire.id);
          return;
        }
        appendWireLog(roomId!, signed);
        if (cancelled) return;
        // Peek whether this delete will actually take effect BEFORE applying
        // it, so a forged delete from a non-author (rejected by
        // applyPostDelete's author check) can't trigger releasePost and
        // strand a legitimate post unpinned.
        const before = loadPosts(surface, roomId!).find((p) => p.id === wire.targetId);
        const willRelease = !before || before.fromId === wire.fromId;
        // Same author-only boundary as edits (see applyPostDelete).
        applyPostDelete(surface, roomId!, wire.targetId, wire.fromId);
        if (willRelease) void releasePost(roomId!, wire.targetId);
        setNodes(loadPosts(surface, roomId!));
      } catch (err) {
        console.error("failed to apply post delete", err);
      }
    }

    /**
     * Re-hydrates posts already stored without renderable content, from this
     * room's own signed wire log.
     *
     * A post lands incomplete when a receive path logged the wire but couldn't
     * read its body. The case this exists for: useMessageAlerts stores posts
     * for rooms that aren't on screen, and for a while it fetched the body
     * without decrypting it (bodies are encrypted at rest — see postCipher),
     * so background DMs were saved as a sender + timestamp with an empty body
     * and no `enc` key. Dedup-by-id then kept them empty forever.
     *
     * The wire log is written before the body is read, so it still holds the
     * original wire — including the `enc` key — and the repair is local except
     * for re-fetching the ciphertext. Nothing to repair is the common case and
     * costs one localStorage read; a body that still won't fetch is left alone
     * and retried the next time the room is opened.
     */
    async function repairIncompletePosts() {
      const byId = new Map(loadPosts(surface, roomId!).map((p) => [p.id, p]));
      const stale = loadWireLog(roomId!).filter((signed) => {
        const w = wireView(signed) as PostWire | null;
        if (w?.type !== "tc-chat:post" || w.surface !== surface) return false;
        const stored = byId.get(w.id);
        if (!stored || stored.deleted) return false;
        // Encrypted body stored without the key that opens it...
        if (w.enc !== undefined && stored.enc === undefined) return true;
        // ...or a structured body that never made it in at all.
        return structuredKind(stored.kind) && stored.text === undefined && stored.title === undefined;
      });
      // Sequential on purpose: each one may hit the swarm, and a room opened
      // after a long absence can have a lot of them.
      for (const signed of stale) {
        if (cancelled) return;
        await hydratePost(wireView(signed) as PostWire, signed);
      }
    }

    const unsubscribe = subscribeEvent((eventType, _fromId, payload, evtRoomId) => {
      if (!isRawEvent(eventType)) return;
      if (evtRoomId !== channelId) return; // not this room's traffic
      const signed = decodeRawPayload(payload) as SignedWire;
      // Null also for a wire signed for another room.
      const wire = wireViewInRoom(signed, evtRoomId);
      if (wire?.type === "tc-chat:post" && wire.surface === surface) {
        return hydratePost(wire as PostWire, signed);
      } else if (wire?.type === "tc-chat:reaction") {
        return hydrateReaction(wire as ReactionWire, signed);
      } else if (wire?.type === "tc-chat:post-edit" && wire.surface === surface) {
        return hydratePostEdit(wire as PostEditWire, signed);
      } else if (wire?.type === "tc-chat:post-delete" && wire.surface === surface) {
        return hydratePostDelete(wire as PostDeleteWire, signed);
      }
    });

    void repairIncompletePosts();

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [roomId, surface]);

  function channelFields(channel: string | undefined) {
    // Older peers ignore this signed field and show all posts in one stream.
    return surface === "chat" && roomSupportsChannels(roomId) && isChannelId(channel) &&
      channel !== DEFAULT_TEXT_CHANNEL_ID ? { channel } : {};
  }

  /**
   * Text / project / event posts and comments (a structured JSON body).
   * Rejects when the post was not sent, so that the composer keeps its text.
   */
  async function createPost(input: CreatePostInput) {
    if (!roomId) throw new Error("the room is not joined");
    // Every other kind requires body text, but a calendar event's description
    // is optional — only its title (checked here) and startsAt (enforced by
    // the calendar UI) are mandatory.
    if (!input.text?.trim() && !input.title?.trim()) return;
    const identity = await ensureDidIdentity();
    const id = newId();
    // One fresh content key per post; the same key safely encrypts both the
    // body JSON and the thumbnail (each blob carries its own random IV).
    const enc = generatePostEnc();
    let thumbCid: string | undefined;
    if (input.thumb) {
      const thumbBlob = await encryptPostBytes(enc, input.thumb.bytes);
      thumbCid = await storage_add(ENC_STORAGE_NAME, thumbBlob);
      if (shouldRelayRoom(roomId)) void noteBody(roomId, id, thumbCid, thumbBlob.byteLength);
    }
    const body: PostBody = {
      title: input.title?.trim() || undefined,
      text: input.text?.trim() || undefined,
      roles: input.roles?.length ? input.roles : undefined,
      tags: input.tags?.length ? input.tags : undefined,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      location: input.location?.trim() || undefined,
      thumbCid,
      thumbMimeType: thumbCid ? input.thumb!.mimeType : undefined,
      capacity:
        Number.isInteger(input.capacity) && input.capacity! > 0 ? input.capacity : undefined,
    };
    const bodyBlob = await encryptPostBytes(enc, new TextEncoder().encode(JSON.stringify(body)));
    const cid = await storage_add(ENC_STORAGE_NAME, bodyBlob);
    if (shouldRelayRoom(roomId)) void noteBody(roomId, id, cid, bodyBlob.byteLength);
    const timestamp = Date.now();
    const unsigned = {
      type: "tc-chat:post" as const,
      roomId,
      surface,
      id,
      parentId: input.parentId,
      ...channelFields(input.channel),
      fromId: identity.did,
      fromName: localNameRef.current,
      timestamp,
      kind: input.kind,
      cid,
      enc,
    };
    const wire = await signPostWire(unsigned);
    await publishPost(wire, {
      id,
      roomId,
      surface,
      parentId: input.parentId,
      ...channelFields(input.channel),
      fromId: identity.did,
      fromName: "自分",
      timestamp,
      kind: input.kind,
      cid,
      enc,
      ...body,
    });
  }

  /** A freshly uploaded media file (its bytes become the CID body). Rejects when it was not sent, like createPost. */
  async function createMedia(file: File, channel?: string) {
    if (!roomId) throw new Error("the room is not joined");
    const identity = await ensureDidIdentity();
    const id = newId();
    const enc = generatePostEnc();
    const plainBytes = new Uint8Array(await file.arrayBuffer());
    const cipherBytes = await encryptPostBytes(enc, plainBytes);
    const cid = await storage_add(ENC_STORAGE_NAME, cipherBytes);
    if (shouldRelayRoom(roomId)) void noteBody(roomId, id, cid, cipherBytes.byteLength);
    const timestamp = Date.now();
    // mimeType/fileName/fileSize stay visible on the wire as today — only
    // the body bytes are protected at rest; fileSize is the PLAINTEXT size
    // so the receive-side auto-fetch cap compares against real content size.
    const meta = { mimeType: file.type, fileName: file.name, fileSize: file.size };
    const unsigned = {
      type: "tc-chat:post" as const,
      roomId,
      surface,
      id,
      parentId: null,
      ...channelFields(channel),
      fromId: identity.did,
      fromName: localNameRef.current,
      timestamp,
      kind: "media" as const,
      cid,
      enc,
      ...meta,
    };
    const wire = await signPostWire(unsigned);
    await publishPost(wire, {
      id,
      roomId,
      surface,
      parentId: null,
      ...channelFields(channel),
      fromId: identity.did,
      fromName: "自分",
      timestamp,
      kind: "media",
      cid,
      enc,
      ...meta,
    });
  }

  /**
   * A file saved in tc-storage. Its own CID can't be reused on the wire —
   * tc-storage stores every file as a passphrase-encrypted envelope that only
   * this browser's local keys can open (see tcStorageContent.ts) — so posting
   * one means: decrypt locally, then re-add the PLAINTEXT bytes under a new
   * CID, exactly like a fresh upload. Sharing into a room is deliberately a
   * decryption boundary: everyone in the room gets viewable content. Throws
   * when no local key opens the envelope (the caller surfaces the failure).
   */
  async function createStoredFile(entry: TcStorageFileEntry, channel?: string) {
    if (!roomId) return;
    const identity = await ensureDidIdentity();
    const { bytes, mimeType } = await resolveTcStorageFileContent(entry);
    const id = newId();
    const enc = generatePostEnc();
    const cipherBytes = await encryptPostBytes(enc, bytes);
    const cid = await storage_add(ENC_STORAGE_NAME, cipherBytes);
    if (shouldRelayRoom(roomId)) void noteBody(roomId, id, cid, cipherBytes.byteLength);
    const timestamp = Date.now();
    const meta = {
      mimeType: mimeType || entry.mimeType,
      fileName: entry.name,
      fileSize: bytes.byteLength,
    };
    const unsigned = {
      type: "tc-chat:post" as const,
      roomId,
      surface,
      id,
      parentId: null,
      ...channelFields(channel),
      fromId: identity.did,
      fromName: localNameRef.current,
      timestamp,
      kind: "file" as const,
      cid,
      enc,
      ...meta,
    };
    const wire = await signPostWire(unsigned);
    await publishPost(wire, {
      id,
      roomId,
      surface,
      parentId: null,
      ...channelFields(channel),
      fromId: identity.did,
      fromName: "自分",
      timestamp,
      kind: "file",
      cid,
      enc,
      ...meta,
    });
  }

  function refreshPublishedNodes(next?: PostNode[]) {
    // A send started before switching rooms can finish afterward. Save it
    // under its original room and channel without replacing the live view.
    if (roomId && activeStream.current.roomId === roomId && activeStream.current.surface === surface) {
      setNodes(next ?? loadPosts(surface, roomId));
    }
  }

  async function publishPost(wire: SignedWire, optimistic: Omit<PostNode, "reactions">) {
    const node = await getNode();
    // Room-scoped so the wire only reaches peers in this room's swarm.
    node.sendMessage(null, wire, DELIVERY_RELIABLE, roomId!);
    appendWireLog(roomId!, wire);
    refreshPublishedNodes(appendPost({ ...optimistic, roomUnverified: false, reactions: [] }));
  }

  async function toggleReaction(targetId: string, emoji: string) {
    if (!roomId) return;
    const node = await getNode();
    const identity = await ensureDidIdentity();
    const already = loadPosts(surface, roomId)
      .find((n) => n.id === targetId)
      ?.reactions.some((r) => r.emoji === emoji && r.fromId === identity.did);
    const op: ReactionOp = already ? "remove" : "add";
    const previous = loadReactionStamp(roomId, targetId, identity.did, emoji);
    const timestamp = Math.max(Date.now(), (previous?.timestamp ?? -Infinity) + 1);
    const unsigned = {
      type: "tc-chat:reaction" as const,
      roomId,
      id: newId(),
      targetId,
      emoji,
      op,
      fromId: identity.did,
      fromName: localNameRef.current,
      timestamp,
    };
    const wire = await signPostWire(unsigned);
    node.sendMessage(null, wire, DELIVERY_RELIABLE, roomId);
    appendWireLog(roomId, wire);
    applyReaction(roomId, targetId, { emoji, fromId: identity.did, fromName: "自分" }, op,
      { timestamp: unsigned.timestamp, id: unsigned.id });
    refreshPublishedNodes();
  }

  /**
   * Edits the local author's OWN structured post (text/project/event). The
   * edited body is re-stored (new CID) and broadcast as a signed post-edit
   * wire. Media/file posts aren't editable — their CID is the file bytes.
   * Rejects when the edit was not sent, like createPost.
   */
  async function editPost(
    targetId: string,
    input: {
      text?: string;
      title?: string;
      startsAt?: number;
      endsAt?: number;
      location?: string;
      /** undefined = keep existing thumbnail, null = remove it, object = replace it. */
      thumb?: { bytes: Uint8Array; mimeType: string } | null;
      /** undefined = keep existing capacity, null = remove it, number = set it. */
      capacity?: number | null;
    },
  ) {
    if (!roomId) throw new Error("the room is not joined");
    const identity = await ensureDidIdentity();
    const target = loadPosts(surface, roomId).find((n) => n.id === targetId);
    // Never emit an edit for a post we don't own — receivers would reject it
    // anyway (applyPostEdit), this just keeps the guard on both sides.
    if (!target || target.fromId !== identity.did || target.deleted) return;
    if (!structuredKind(target.kind)) return;
    // A calendar event's description is optional (only title/startsAt are
    // mandatory) — every other structured kind still requires body text.
    if (!input.text?.trim() && !input.title?.trim() && target.kind !== "event") return;
    // Reuse the post's content key across edits — every blob carries its own
    // random IV, so key reuse is safe, and a thumbnail carried over unchanged
    // stays decryptable under the post's one key. Legacy plaintext posts get
    // a key on their first edit; their carried-over thumbnail is re-encrypted
    // under it below, so a post never mixes plaintext and encrypted blobs.
    const legacyTarget = !target.enc;
    const enc = target.enc ?? generatePostEnc();
    // thumb: undefined keeps the existing thumbnail, null drops it, and an
    // object replaces it with a freshly stored image.
    let thumbCid: string | undefined;
    if (input.thumb === undefined) {
      thumbCid = target.thumbCid;
      if (thumbCid && legacyTarget) {
        try {
          const plainThumb = await storage_get(thumbCid);
          const thumbBlob = await encryptPostBytes(enc, plainThumb);
          thumbCid = await storage_add(ENC_STORAGE_NAME, thumbBlob);
          if (shouldRelayRoom(roomId)) void noteBody(roomId, targetId, thumbCid, thumbBlob.byteLength);
        } catch (error) {
          console.warn("tc-chat: failed to re-encrypt legacy thumbnail on edit; dropping it", error);
          thumbCid = undefined;
        }
      }
    } else if (input.thumb === null) {
      thumbCid = undefined;
    } else {
      const thumbBlob = await encryptPostBytes(enc, input.thumb.bytes);
      thumbCid = await storage_add(ENC_STORAGE_NAME, thumbBlob);
      if (shouldRelayRoom(roomId)) void noteBody(roomId, targetId, thumbCid, thumbBlob.byteLength);
    }
    const thumbMimeType =
      input.thumb === undefined
        ? thumbCid // dropped alongside the CID if a legacy re-encrypt failed
          ? target.thumbMimeType
          : undefined
        : input.thumb === null
          ? undefined
          : input.thumb.mimeType;
    const body: PostBody = {
      // A caller that doesn't mention a field keeps the existing one (chat
      // edits only ever pass text); roles/tags always survive an edit.
      title: input.title !== undefined ? input.title.trim() || undefined : target.title,
      text: input.text !== undefined ? input.text.trim() || undefined : target.text,
      roles: target.roles?.length ? target.roles : undefined,
      tags: target.tags?.length ? target.tags : undefined,
      startsAt: input.startsAt ?? target.startsAt,
      endsAt: input.endsAt ?? target.endsAt,
      location: input.location !== undefined ? input.location.trim() || undefined : target.location,
      thumbCid,
      thumbMimeType,
      capacity: input.capacity === undefined ? target.capacity : (input.capacity ?? undefined),
    };
    const bodyBlob = await encryptPostBytes(enc, new TextEncoder().encode(JSON.stringify(body)));
    const cid = await storage_add(ENC_STORAGE_NAME, bodyBlob);
    if (shouldRelayRoom(roomId)) void noteBody(roomId, targetId, cid, bodyBlob.byteLength);
    // Read again after storing the body: a newer edit may have arrived meanwhile.
    const previous = loadPosts(surface, roomId).find((n) => n.id === targetId);
    const timestamp = Math.max(Date.now(), (previous?.editedAt ?? -Infinity) + 1);
    const unsigned = {
      type: "tc-chat:post-edit" as const,
      roomId,
      id: newId(),
      surface,
      targetId,
      cid,
      enc,
      fromId: identity.did,
      fromName: localNameRef.current,
      timestamp,
    };
    const wire = await signPostWire(unsigned);
    const node = await getNode();
    // Room-scoped so the wire only reaches peers in this room's swarm.
    node.sendMessage(null, wire, DELIVERY_RELIABLE, roomId);
    appendWireLog(roomId, wire);
    applyPostEdit(surface, roomId, targetId, identity.did, {
      cid,
      enc,
      text: body.text,
      title: body.title,
      editedAt: timestamp,
      editId: unsigned.id,
      startsAt: body.startsAt,
      endsAt: body.endsAt,
      location: body.location,
      thumbCid: body.thumbCid,
      thumbMimeType: body.thumbMimeType,
      capacity: body.capacity,
    });
    refreshPublishedNodes();
  }

  /** Tombstones the local author's OWN post (any kind) and broadcasts it. */
  async function deletePost(targetId: string) {
    if (!roomId) return;
    const identity = await ensureDidIdentity();
    const target = loadPosts(surface, roomId).find((n) => n.id === targetId);
    if (!target || target.fromId !== identity.did || target.deleted) return;
    const unsigned = {
      type: "tc-chat:post-delete" as const,
      roomId,
      id: newId(),
      surface,
      targetId,
      fromId: identity.did,
      fromName: localNameRef.current,
      timestamp: Date.now(),
    };
    const wire = await signPostWire(unsigned);
    const node = await getNode();
    node.sendMessage(null, wire, DELIVERY_RELIABLE, roomId);
    appendWireLog(roomId, wire);
    applyPostDelete(surface, roomId, targetId, identity.did);
    void releasePost(roomId, targetId);
    refreshPublishedNodes();
  }

  // Hide a muted peer's already-stored posts. Kept out of `nodes`' own state so
  // muting/unmuting re-filters without re-reading storage, and so nothing is
  // ever destroyed — unmuting restores the history intact. On the board this
  // also hides a muted author's whole thread, since buildForest promotes the
  // orphaned replies of a filtered-out parent to roots (their own authors'
  // words stay readable).
  const visibleNodes = useMemo(
    () => (mutedDids.size === 0 ? nodes : nodes.filter((n) => !mutedDids.has(n.fromId))),
    [nodes, mutedDids],
  );

  return {
    nodes: visibleNodes,
    createPost,
    createMedia,
    createStoredFile,
    toggleReaction,
    editPost,
    deletePost,
  };
}
