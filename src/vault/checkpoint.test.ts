import { describe, expect, it, vi } from "vitest";
import { didSignerFromCryptoKey, signStringWithDidIdentity as signStringWithSigner } from "@tik-choco/mistseed/identity/core";
import { base64ToBytes, bytesToBase64, toArrayBuffer } from "../crypto/cryptoEncoding";
import { createDidIdentity, signStringWithDidIdentity } from "../crypto/didIdentity";
import { sha256, utf8 } from "../escrow/crypto";
import type { AiConversation } from "../lib/aiChatTypes";
import type { PersonalEvent } from "../lib/personalCalendarStore";
import type { PersonalNote } from "../lib/personalNotesStore";
import { APP, emptyCheckpoint, encodeCheckpoint, MAX_ATTACHMENT, MAX_PLAINTEXT, mergeCheckpoints, parseCheckpoint } from "./checkpoint";
import { derivePersonalVaultSecret } from "./personalVault";
import { vault } from "../lib/i18n/catalog/vault";

vi.mock("../lib/mistClient", () => ({}));

const note = (id: string, text: string, editedAt = 10): PersonalNote => ({ id, text, kind: "text", createdAt: 1, editedAt });
const event = (id: string, title: string, updatedAt?: number): PersonalEvent => ({ id, title, startsAt: 1, createdAt: 5, updatedAt });
const chat = (id: string, updatedAt = 10): AiConversation => ({ id, title: id, messages: [], effort: "medium", createdAt: 1, updatedAt });
const file = (cid: string): PersonalNote => ({
  id: cid, cid, kind: "file", enc: { v: 1, alg: "A256GCM", key: bytesToBase64(new Uint8Array(32)) }, createdAt: 1,
});

describe("personal vault identity", () => {
  it("derives the specified secret deterministically across devices using the same private identity", async () => {
    const did = await createDidIdentity();
    const copy = JSON.parse(JSON.stringify(did)) as typeof did;
    const [a, b, c, expected] = await Promise.all([
      derivePersonalVaultSecret(did),
      derivePersonalVaultSecret(copy),
      createDidIdentity().then(derivePersonalVaultSecret),
      signStringWithDidIdentity(did, "tc-chat/personal-vault/v1").then((signature) => sha256(utf8(signature))),
    ]);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(expected);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("derives the same secret once the same key is re-imported as non-extractable", async () => {
    const did = await createDidIdentity();
    const key = await crypto.subtle.importKey("pkcs8", toArrayBuffer(base64ToBytes(did.privateKeyPkcs8)), { name: "Ed25519" }, false, ["sign"]);
    await expect(crypto.subtle.exportKey("pkcs8", key)).rejects.toThrow();
    const signature = await signStringWithSigner(didSignerFromCryptoKey(did.did, key), "tc-chat/personal-vault/v1");
    expect(await sha256(utf8(signature))).toBe(await derivePersonalVaultSecret(did));
  });
});

describe("personal checkpoint validation", () => {
  it("accepts all three stores, legacy calendar events, and attachment references", () => {
    const checkpoint = { ...emptyCheckpoint(), notes: [note("n", "text"), file("file")], events: [event("e", "legacy")],
      ai: [chat("c")], blobs: [{ cid: "file", name: "personal.bin", bytes: bytesToBase64(new Uint8Array(28)) }] };
    expect(parseCheckpoint(encodeCheckpoint(checkpoint))).toEqual(JSON.parse(JSON.stringify(checkpoint)));
  });

  it.each([
    { v: 2 }, { app: "tc-chat" }, { room: "room" }, { notes: null },
    { notes: [note("duplicate", "a"), note("duplicate", "b")] },
    { notes: [{ ...note("n", "a"), createdAt: -1 }] },
    { notes: [{ ...file("file"), enc: { v: 1, alg: "A256GCM", key: "AAAA" } }] },
    { notes: [file("missing")] },
    { events: [{ ...event("e", "event"), endsAt: "1" }] },
    { ai: [{ ...chat("c"), temporary: true }] },
    { ai: [{ ...chat("c"), messages: [{ id: "m", role: "tool", createdAt: 10, content: "bad" }] }] },
    { ai: [{ ...chat("c"), model: { model: "example" } }] },
    { tombstones: { notes: { gone: "1" }, events: {}, ai: {} } },
    { tombstones: { notes: Object.fromEntries(Array.from({ length: 5_001 }, (_, i) => [i, i])), events: {}, ai: {} } },
    { omitted: [{ cid: "unknown", reason: "unavailable" }] },
    { notes: [file("cid")], omitted: [{ cid: "cid", reason: "unknown" }] },
    { notes: [file("cid")], blobs: [{ cid: "cid", name: "wrong.bin", bytes: "AAAA" }] },
    { notes: [file("cid")], blobs: [{ cid: "cid", name: "personal.bin", bytes: "A".repeat(37) + "B==" }] },
  ])("rejects an invalid field anywhere in the checkpoint", (patch) => {
    expect(() => parseCheckpoint(utf8(JSON.stringify({ ...emptyCheckpoint(), ...patch })))).toThrow();
  });

  it("rejects oversized attachments and oversized plaintext before accepting records", () => {
    expect(() => parseCheckpoint(new Uint8Array(MAX_PLAINTEXT + 1))).toThrow(/limit/);
    const bytes = bytesToBase64(new Uint8Array(MAX_ATTACHMENT + 1));
    expect(() => parseCheckpoint(encodeCheckpoint({
      ...emptyCheckpoint(), notes: [file("cid")], blobs: [{ cid: "cid", name: "personal.bin", bytes }],
    }))).toThrow(/size/);
  });

  it("rejects bad JSON and malformed UTF-8", () => {
    expect(() => parseCheckpoint(utf8("{"))).toThrow();
    expect(() => parseCheckpoint(new Uint8Array([0xc0, 0xaf]))).toThrow();
    expect(parseCheckpoint(encodeCheckpoint(emptyCheckpoint())).app).toBe(APP);
  });
});

describe("personal checkpoint merge", () => {
  it("is commutative, associative and idempotent through edits and deletions", () => {
    const a = {
      ...emptyCheckpoint(),
      notes: [note("equal", "a"), note("removed", "a"), note("__proto__", "safe")],
      events: [event("legacy", "old"), event("revived", "new", 11)],
      ai: [chat("deleted")],
      tombstones: { notes: {}, events: { revived: 10 }, ai: {} },
    };
    const b = {
      ...emptyCheckpoint(),
      notes: [note("equal", "z"), note("removed", "before", 9)],
      events: [event("legacy", "new", 6)],
      ai: [chat("deleted", 9)],
      tombstones: { notes: { removed: 10 }, events: {}, ai: { deleted: 10 } },
    };
    const c = { ...emptyCheckpoint(), notes: [note("removed", "later", 11)],
      tombstones: { notes: {}, events: { legacy: 5 }, ai: { deleted: 4 } } };

    const merged = mergeCheckpoints(a, b);
    expect(mergeCheckpoints(b, a)).toEqual(merged);
    expect(mergeCheckpoints(merged, merged)).toEqual(merged);
    expect(mergeCheckpoints(merged, a)).toEqual(merged);
    expect(mergeCheckpoints(merged, c)).toEqual(mergeCheckpoints(a, mergeCheckpoints(b, c)));
    expect(merged.notes).toEqual([note("__proto__", "safe"), note("equal", "z")]);
    expect(merged.events).toEqual([event("legacy", "new", 6), event("revived", "new", 11)]);
    expect(merged.ai).toEqual([]);
    expect(merged.tombstones.ai).toEqual({ deleted: 10 });
  });
});

it("has identical message keys in all six vault locales", () => {
  function keys(value: object): string[] {
    return Object.entries(value).flatMap(([key, value]) =>
      typeof value === "string" ? [key] : keys(value).map((path) => key + "." + path)).sort();
  }
  for (const messages of Object.values(vault)) expect(keys(messages)).toEqual(keys(vault.ja));
});
