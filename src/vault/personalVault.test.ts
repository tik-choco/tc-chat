import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64 } from "../crypto/cryptoEncoding";
import { ensureDidIdentity } from "../crypto/didIdentity";
import { encryptPostBytes, generatePostEnc } from "../crypto/postCipher";
import type { CheckpointOptions } from "../escrow/client";
import { deriveAutoRoom, deriveEscrowKeys, utf8 } from "../escrow/crypto";
import { buildHead, DEFAULT_MAX_BLOB, headHash, type EscrowHead } from "../escrow/head";
import { deleteAiConversation, loadAiConversation, saveAiConversation, summarizeAiConversation } from "../lib/aiChatStore";
import type { AiConversation } from "../lib/aiChatTypes";
import { addPersonalEvent, loadPersonalEvents, removePersonalEvent } from "../lib/personalCalendarStore";
import { addPersonalTextNote, loadPersonalNotes, removePersonalNote, type PersonalNote } from "../lib/personalNotesStore";
import { storage_add_pinned, storage_get, storage_kv_set } from "../lib/mistClient";
import {
  APP, CIPHER_OVERHEAD, emptyCheckpoint, encodeCheckpoint, MAX_ATTACHMENT, MAX_ATTACHMENTS, parseCheckpoint, SCHEMA,
  type PersonalCheckpoint,
} from "./checkpoint";
import { collectAttachments, fitCheckpoint } from "./data";
import { subscribePersonalData } from "./personalDataEvents";
import { derivePersonalVaultSecret, PersonalVaultController, type PersonalVaultClient } from "./personalVault";

const kv = new Map<string, Uint8Array>();
const unreadable = new Set<string>();
const pinned = new Map<string, Uint8Array>();
const NOTES = "tc-chat:personal-notes";
const EVENTS = "tc-chat:personal-events";
const AI_INDEX = "tc-chat:ai-chat:index:v1";
const AI_PREFIX = "tc-chat:ai-chat:conv:v1:";
let attachmentResult = "";

vi.mock("../lib/mistClient", () => ({
  storage_kv_get: vi.fn(async (key: string) => {
    if (unreadable.has(key)) throw new Error("OPFS unavailable");
    return kv.get(key);
  }),
  storage_kv_set: vi.fn(async (key: string, bytes: Uint8Array) => { kv.set(key, bytes); }),
  storage_kv_delete: vi.fn(async (key: string) => { kv.delete(key); }),
  storage_is_pinned: vi.fn(async (cid: string) => pinned.has(cid)),
  storage_get: vi.fn(async (cid: string) => {
    const bytes = pinned.get(cid);
    if (!bytes) throw new Error("Unexpected fetch of an unpinned personal CID");
    return bytes;
  }),
  storage_add_pinned: vi.fn(async (_name: string, bytes: Uint8Array) => {
    pinned.set(attachmentResult, bytes);
    return attachmentResult;
  }),
  storage_unpin: vi.fn(async (cid: string) => { pinned.delete(cid); }),
}));

const note = (id: string, text = id): PersonalNote => ({ id, kind: "text", text, createdAt: 1 });
const chat = (id: string): AiConversation => ({ id, title: id, createdAt: 1, updatedAt: 1, effort: "medium", messages: [] });
const setting = { mode: "custom", customRoom: "test/personal:provider" } as const;
const controllers: PersonalVaultController[] = [];

async function provider({ available = true }: { available?: boolean } = {}) {
  const identity = await ensureDidIdentity();
  const secret = await derivePersonalVaultSecret(identity);
  const keys = await deriveEscrowKeys(APP, secret);
  const callbacks = new Set<() => void>();
  const providers = new Map<string, { maxBlob: number }>();
  let head: EscrowHead | null = null;
  let hash: string | null = null;
  let plaintext = encodeCheckpoint(emptyCheckpoint());
  function announce() {
    providers.set("mistl", { maxBlob: DEFAULT_MAX_BLOB });
    for (const callback of callbacks) callback();
  }
  if (available) announce();
  async function write(next: Uint8Array<ArrayBuffer>, schema: string) {
    const seq = (head?.seq ?? 0) + 1;
    head = await buildHead(keys, { cid: "encrypted-" + seq, comp: "none", parent: hash, seq,
      schema, sha256: "0".repeat(64), size: next.length + 28 });
    hash = await headHash(head);
    plaintext = next;
    return { type: "ack" as const, head, hash, slot: head.slot, seq };
  }
  const join = vi.fn(async () => {});
  const dispose = vi.fn(() => {});
  const fetchLatest = vi.fn(async (_app: string, _secret: string) => head ? { head, plaintext } : null);
  const saveCheckpoint = vi.fn(async (_app: string, _secret: string, bytes: Uint8Array, options: CheckpointOptions) => {
    if (options.parent !== hash || options.seq !== (head?.seq ?? 0) + 1) return { type: "conflict" as const, head };
    return write(new Uint8Array(bytes), options.schema);
  });
  const client: PersonalVaultClient = { providers, join, dispose, fetchLatest, saveCheckpoint, onProvider: (fn) => {
    callbacks.add(fn);
    return () => { callbacks.delete(fn); };
  } };
  const makeClient = vi.fn(() => client);
  const controller = new PersonalVaultController(identity.did, () => {}, makeClient);
  controllers.push(controller);
  return {
    controller, identity, secret, announce, fetchLatest, saveCheckpoint, makeClient, dispose,
    publish: (checkpoint: PersonalCheckpoint, schema = SCHEMA) => write(encodeCheckpoint(checkpoint), schema),
  };
}

beforeEach(() => {
  localStorage.clear();
  kv.clear();
  pinned.clear();
  unreadable.clear();
  attachmentResult = "";
  vi.clearAllMocks();
});

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  vi.useRealTimers();
});

describe("personal vault controller", () => {
  it("starts without blocking on providers, restores all stores, and keeps the provider room separate from the secret", async () => {
    const remote = { ...emptyCheckpoint(), notes: [note("remote")],
      events: [{ id: "e", title: "Schedule", startsAt: 2, createdAt: 1 }], ai: [chat("ai")] };
    const p = await provider({ available: false });
    const parent = await p.publish(remote);
    const restored = new Set<string>();
    const unsubscribe = subscribePersonalData(({ kind, source }) => {
      if (source === "restore") restored.add(kind);
    });
    try {
      await p.controller.configure({ mode: "auto", customRoom: "" });
      const room = await deriveAutoRoom(APP, p.secret);
      expect(p.makeClient).toHaveBeenCalledWith(room);
      expect(p.controller.view.status).toBe("searching");
      expect(p.fetchLatest).not.toHaveBeenCalled();
      const beforeRestore = await addPersonalTextNote("local");
      p.announce();
      await vi.waitFor(() => expect(p.controller.view.status).toBe("ready"));
      expect(p.fetchLatest).toHaveBeenCalledWith(APP, p.secret);
      expect(await loadPersonalNotes()).toEqual([remote.notes[0], ...beforeRestore]);
      expect(await loadPersonalEvents()).toEqual(remote.events);
      expect(await loadAiConversation("ai")).toEqual(remote.ai[0]);
      expect(restored).toEqual(new Set(["notes", "events", "ai"]));
      expect(p.saveCheckpoint).not.toHaveBeenCalled();

      await p.controller.saveNow();
      const [app, secret, bytes, options] = p.saveCheckpoint.mock.calls[0];
      expect([app, secret]).toEqual([APP, p.secret]);
      expect(parseCheckpoint(bytes).notes).toEqual([remote.notes[0], ...beforeRestore]);
      expect(options).toMatchObject({ parent: parent.hash, seq: 2, schema: SCHEMA });
      expect(p.controller.view).toMatchObject({ status: "saved", room, omitted: [] });
      const key = "tc-chat:personal-vault:ack:v1:" + JSON.stringify([p.identity.did, room]);
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({ lastSeq: 2, savedAt: p.controller.view.savedAt });
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)!;
        expect(key + localStorage.getItem(key)).not.toContain(p.secret);
      }

      await p.controller.configure({ mode: "off", customRoom: "" });
      expect(p.controller.view.status).toBe("off");
      expect(p.dispose).toHaveBeenCalledOnce();
    } finally { unsubscribe(); }
  });

  it("refetches on CAS conflict, persists the union, and keeps deletions from all three stores", async () => {
    const [localNote] = await addPersonalTextNote("deleted note");
    const [localEvent] = await addPersonalEvent({ title: "deleted event", startsAt: 1 });
    const localChat = chat("deleted conversation");
    await saveAiConversation(localChat);
    const p = await provider();
    const initial = { ...emptyCheckpoint(), notes: [note("already-remote")] };
    const first = await p.publish(initial);
    await p.controller.configure(setting);
    await vi.waitFor(() => expect(p.controller.view.status).toBe("ready"));
    await Promise.all([removePersonalNote(localNote.id), removePersonalEvent(localEvent.id), deleteAiConversation(localChat.id)]);

    const next = {
      ...initial, notes: [...initial.notes, note("other-device"), localNote], events: [localEvent], ai: [localChat],
    };
    const competing = await p.publish(next);
    await p.controller.saveNow();

    expect(p.fetchLatest).toHaveBeenCalledTimes(2);
    expect(p.saveCheckpoint).toHaveBeenCalledTimes(2);
    expect(p.saveCheckpoint.mock.calls.map(([, , , options]) => [options.seq, options.parent]))
      .toEqual([[2, first.hash], [3, competing.hash]]);
    const winner = parseCheckpoint(p.saveCheckpoint.mock.calls[1][2]);
    expect(winner.notes.map(({ id }) => id)).toEqual(["already-remote", "other-device"]);
    expect(winner.events).toEqual([]);
    expect(winner.ai).toEqual([]);
    expect(Object.keys(winner.tombstones.notes)).toEqual([localNote.id]);
    expect(Object.keys(winner.tombstones.events)).toEqual([localEvent.id]);
    expect(Object.keys(winner.tombstones.ai)).toEqual([localChat.id]);
    expect(await loadPersonalNotes()).toEqual(winner.notes);
    expect(await loadPersonalEvents()).toEqual([]);
    expect(await loadAiConversation(localChat.id)).toBeNull();
    expect(p.controller.view.status).toBe("saved");
  });

  it("debounces local store notifications and refreshes a later remote head while idle", async () => {
    vi.useFakeTimers();
    const p = await provider();
    await p.controller.configure(setting);
    await vi.waitFor(() => expect(p.controller.view.status).toBe("ready"));
    await addPersonalTextNote("one");
    await vi.advanceTimersByTimeAsync(4_000);
    await addPersonalTextNote("two");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(p.saveCheckpoint).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(p.controller.view.status).toBe("saved"));
    const saved = parseCheckpoint(p.saveCheckpoint.mock.calls[0][2]);
    expect(saved.notes.map(({ text }) => text)).toEqual(["one", "two"]);

    await p.publish({ ...saved, notes: [note("idle-sync"), ...saved.notes] });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(p.controller.view.status).toBe("ready"));
    expect((await loadPersonalNotes()).map(({ text }) => text)).toEqual(["idle-sync", "one", "two"]);
    expect(p.saveCheckpoint).toHaveBeenCalledOnce();
  });

  it.each([NOTES, EVENTS, AI_INDEX, AI_PREFIX + "indexed"])("refuses to restore or save if %s is unreadable", async (key) => {
    const p = await provider();
    const remote = { ...emptyCheckpoint(), notes: [note("remote")],
      events: [{ id: "e", title: "Schedule", startsAt: 5, createdAt: 1 }], ai: [chat("remote")] };
    await p.publish(remote);
    kv.set(AI_INDEX, utf8(JSON.stringify([summarizeAiConversation(chat("indexed"))])));
    kv.set(AI_PREFIX + "indexed", utf8(JSON.stringify(chat("indexed"))));
    unreadable.add(key);
    const previous = new Map(kv);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await p.controller.configure(setting);
      await vi.waitFor(() => expect(p.controller.view).toMatchObject({ status: "error", reason: "storage" }));
      expect(kv).toEqual(previous);
      expect(storage_kv_set).not.toHaveBeenCalled();
      expect(p.saveCheckpoint).not.toHaveBeenCalled();
    } finally { warning.mockRestore(); }
  });

  it("refuses to PUT when an indexed AI record goes missing after restore", async () => {
    const p = await provider();
    await p.controller.configure(setting);
    await vi.waitFor(() => expect(p.controller.view.status).toBe("ready"));
    kv.set(AI_INDEX, utf8(JSON.stringify([summarizeAiConversation(chat("missing"))])));
    await p.controller.saveNow();
    expect(p.saveCheckpoint).not.toHaveBeenCalled();
    expect(p.controller.view).toMatchObject({ status: "error", reason: "storage" });
  });

  it("rejects a malformed checkpoint without applying any records", async () => {
    const p = await provider();
    await p.publish({ ...emptyCheckpoint(), notes: [note("duplicate"), note("duplicate")] });
    await p.controller.configure(setting);
    await vi.waitFor(() => expect(p.controller.view).toMatchObject({ status: "error", reason: "checkpoint" }));
    expect(storage_kv_set).not.toHaveBeenCalled();
    expect(p.saveCheckpoint).not.toHaveBeenCalled();
  });

  it.each(["recorded-cid", "different-cid"])("checks the CID returned when restoring attachment bytes (%s)", async (returned) => {
    const p = await provider();
    const enc = generatePostEnc();
    const ciphertext = await encryptPostBytes(enc, utf8("contents"));
    const attachment: PersonalNote = { id: "attachment", kind: "file", cid: "recorded-cid", enc, createdAt: 1 };
    attachmentResult = returned;
    await p.publish({ ...emptyCheckpoint(), notes: [attachment],
      blobs: [{ cid: attachment.cid!, name: "personal.bin", bytes: bytesToBase64(ciphertext) }] });
    await p.controller.configure(setting);
    await vi.waitFor(() => expect(p.controller.view.status).toBe("ready"));
    expect(storage_add_pinned).toHaveBeenCalledWith("personal.bin", ciphertext);
    expect(await loadPersonalNotes()).toEqual([attachment]);
    expect(p.controller.view.omitted).toEqual(returned === attachment.cid ? [] : [{ cid: attachment.cid, reason: "cid-mismatch" }]);
    if (returned !== attachment.cid) {
      await p.controller.saveNow();
      expect(p.controller.view.status).toBe("saved-with-omissions");
      expect(parseCheckpoint(p.saveCheckpoint.mock.calls[0][2]).blobs[0].cid).toBe(attachment.cid);
    }
  });
});

it("omits over-limit and unpinned attachment blobs before fetching their CIDs", async () => {
  const enc = generatePostEnc();
  function attachment(cid: string, at: number, size: number): PersonalNote {
    return { id: cid, cid, enc, kind: "file", createdAt: at, fileSize: size - CIPHER_OVERHEAD };
  }
  const notes = [
    attachment("over-size", 1, MAX_ATTACHMENT + 1),
    attachment("over-budget", 2, MAX_ATTACHMENT),
    attachment("missing", 30, 512),
  ];
  const bytes = new Uint8Array(MAX_ATTACHMENT);
  for (let i = 0; i < MAX_ATTACHMENTS / MAX_ATTACHMENT; i++) {
    const cid = "fits-" + i;
    notes.push(attachment(cid, i + 10, MAX_ATTACHMENT));
    pinned.set(cid, bytes);
  }
  const checkpoint = await collectAttachments({ ...emptyCheckpoint(), notes: notes.sort((a, b) => a.createdAt - b.createdAt) }, [], () => true);
  expect(checkpoint.blobs).toHaveLength(10);
  expect(checkpoint.omitted).toEqual(expect.arrayContaining([
    { cid: "over-size", reason: "too-large" }, { cid: "over-budget", reason: "budget" }, { cid: "missing", reason: "unavailable" },
  ]));
  expect(storage_get).toHaveBeenCalledTimes(10);
  const fitted = await fitCheckpoint(checkpoint, DEFAULT_MAX_BLOB);
  expect(fitted.checkpoint.omitted).toEqual(checkpoint.omitted);
});
