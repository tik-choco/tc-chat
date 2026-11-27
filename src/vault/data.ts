import { base64ToBytes, bytesToBase64 } from "../crypto/cryptoEncoding";
import { decryptPostBytes } from "../crypto/postCipher";
import { gzip, supportsGzip } from "../escrow/crypto";
import { storage_add_pinned, storage_get, storage_is_pinned, storage_unpin } from "../lib/mistClient";
import { PERSONAL_ATTACHMENT_STORAGE_NAME, readPersonalNotes, restorePersonalNotes } from "../lib/personalNotesStore";
import { readPersonalEvents, restorePersonalEvents } from "../lib/personalCalendarStore";
import { readPersonalAiConversations, restorePersonalAiConversations } from "../lib/aiChatStore";
import {
  CIPHER_OVERHEAD, MAX_ATTACHMENT, MAX_ATTACHMENTS, MAX_PLAINTEXT, base64Size, emptyCheckpoint, encodeCheckpoint,
  mergeCheckpoints, parseCheckpoint, validatePersonalRecords, type AttachmentOmission, type PersonalBlob,
  type PersonalCheckpoint,
} from "./checkpoint";
import { notifyPersonalData, withPersonalDataLock } from "./personalDataEvents";
import { loadPersonalTombstones, persistPersonalTombstones, retainTombstones } from "./tombstones";

function attachmentNotes(notes: PersonalCheckpoint["notes"]) {
  return new Map(notes.flatMap((note) => note.cid && note.enc ? [[note.cid, note] as const] : []));
}

async function restoreAttachments(data: PersonalCheckpoint, active: () => boolean): Promise<AttachmentOmission[]> {
  const notes = attachmentNotes(data.notes);
  const omissions: AttachmentOmission[] = [];
  for (const blob of data.blobs) {
    if (!active()) break;
    const note = notes.get(blob.cid);
    if (!note?.enc) continue;
    try {
      if (await storage_is_pinned(blob.cid)) continue;
      const bytes = base64ToBytes(blob.bytes);
      // Only authenticated postCipher ciphertext enters the shared block store.
      await decryptPostBytes(note.enc, bytes);
      if (!active()) break;
      const cid = await storage_add_pinned(blob.name, bytes);
      if (cid !== blob.cid) {
        omissions.push({ cid: blob.cid, reason: "cid-mismatch" });
        if (!notes.has(cid)) await storage_unpin(cid).catch(() => {});
      } else if (active()) {
        notifyPersonalData("notes", "restore");
      }
    } catch {
      omissions.push({ cid: blob.cid, reason: "unavailable" });
    }
  }
  return omissions;
}

/** Preflight all stores before writing. User mutations and vault restores share this lock. */
export function reconcilePersonalData(remote: PersonalCheckpoint, active: () => boolean, restoreBlobs: boolean) {
  return withPersonalDataLock(async () => {
    if (!active()) return null;
    const local: PersonalCheckpoint = {
      ...emptyCheckpoint(),
      notes: await readPersonalNotes(),
      events: await readPersonalEvents(false),
      ai: await readPersonalAiConversations(),
      tombstones: loadPersonalTombstones(),
    };
    validatePersonalRecords(local);
    const merged = mergeCheckpoints(local, remote);
    validatePersonalRecords(merged);
    if (!active()) return null;
    const omissions = restoreBlobs ? await restoreAttachments(merged, active) : [];
    if (!active()) return null;
    persistPersonalTombstones(merged.tombstones);
    await restorePersonalNotes(local.notes, merged.notes);
    if (!active()) return null;
    await restorePersonalEvents(local.events, merged.events);
    if (!active()) return null;
    await restorePersonalAiConversations(local.ai, merged.ai);
    return { merged, omissions };
  });
}

/** Prefer newer notes when attachments compete for the same checkpoint budget. */
export async function collectAttachments(
  data: PersonalCheckpoint, restoreOmissions: AttachmentOmission[], active: () => boolean,
): Promise<PersonalCheckpoint> {
  const result: PersonalCheckpoint = { ...data, tombstones: retainTombstones(data.tombstones), blobs: [], omitted: [] };
  const diagnostics = new Map(restoreOmissions.map(({ cid, reason }) => [cid, reason]));
  const remote = new Map(data.blobs.map((blob) => [blob.cid, blob]));
  let total = 0;
  for (const [cid, note] of attachmentNotes([...data.notes].reverse())) {
    if (!active()) break;
    const expectedSize = note.fileSize === undefined ? undefined : note.fileSize + CIPHER_OVERHEAD;
    if (expectedSize !== undefined && expectedSize > MAX_ATTACHMENT) {
      result.omitted.push({ cid, reason: "too-large" });
      continue;
    }
    if (expectedSize !== undefined && total + expectedSize > MAX_ATTACHMENTS) {
      result.omitted.push({ cid, reason: "budget" });
      continue;
    }
    let bytes: Uint8Array | undefined;
    try {
      // storage_get can ask peers on a miss. Only attempt reads of attachments
      // recorded as pinned locally, never a remote reference without a local pin.
      if (await storage_is_pinned(cid) && active()) bytes = await storage_get(cid);
    } catch { /* The checkpoint may already contain a usable copy. */ }
    if (!active()) break;
    let blob = remote.get(cid);
    let size = bytes?.length ?? -1;
    if (bytes && size >= CIPHER_OVERHEAD && (expectedSize === undefined || expectedSize === size)) {
      if (size <= MAX_ATTACHMENT && total + size <= MAX_ATTACHMENTS) {
        blob = { cid, name: PERSONAL_ATTACHMENT_STORAGE_NAME, bytes: bytesToBase64(bytes) };
      }
    } else if (blob && note.enc) {
      // A device that cannot recreate a CID must not erase the provider's only copy.
      size = base64Size(blob.bytes, MAX_ATTACHMENT);
      try {
        await decryptPostBytes(note.enc, base64ToBytes(blob.bytes));
      } catch { blob = undefined; }
    }
    if (size > MAX_ATTACHMENT) result.omitted.push({ cid, reason: "too-large" });
    else if (total + size > MAX_ATTACHMENTS) result.omitted.push({ cid, reason: "budget" });
    else if (!blob || size < CIPHER_OVERHEAD || (expectedSize !== undefined && expectedSize !== size)) {
      result.omitted.push({ cid, reason: diagnostics.get(cid) ?? "unavailable" });
    } else {
      total += size;
      result.blobs.push(blob);
    }
  }
  return result;
}

export class PersonalVaultCapacityError extends Error {}

/** Fit the serialized checkpoint and the provider's encrypted blob limit, dropping only attachments. */
export async function fitCheckpoint(
  data: PersonalCheckpoint, providerMax: number,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; comp: "gzip" | "none"; checkpoint: PersonalCheckpoint }> {
  const blobs: PersonalBlob[] = [];
  const budgetOmissions: AttachmentOmission[] = data.blobs.map(({ cid }) => ({ cid, reason: "budget" }));
  const payload = { ...data, blobs, omitted: [...data.omitted, ...budgetOmissions] };
  const encoder = new TextEncoder();
  let size = encodeCheckpoint(payload).byteLength;
  if (size > MAX_PLAINTEXT) throw new PersonalVaultCapacityError();
  for (const blob of data.blobs) {
    // Both forms already account for their enclosing arrays and delimiters in baseSize.
    const added = encoder.encode(JSON.stringify(blob)).byteLength
      - encoder.encode(JSON.stringify({ cid: blob.cid, reason: "budget" })).byteLength;
    if (size + added > MAX_PLAINTEXT) continue;
    blobs.push(blob);
    size += added;
  }
  for (;;) {
    const kept = new Set(blobs.map(({ cid }) => cid));
    payload.omitted = [...data.omitted, ...budgetOmissions.filter(({ cid }) => !kept.has(cid))];
    const bytes = encodeCheckpoint(payload);
    const canGzip = supportsGzip();
    if (canGzip && (providerMax >= MAX_PLAINTEXT + 64 * 1024 ||
        (await gzip(bytes)).byteLength + CIPHER_OVERHEAD <= providerMax)) {
      parseCheckpoint(bytes);
      return { bytes, comp: "gzip", checkpoint: payload };
    }
    if (bytes.byteLength + CIPHER_OVERHEAD <= providerMax) {
      parseCheckpoint(bytes);
      return { bytes, comp: "none", checkpoint: payload };
    }
    if (!blobs.length) throw new PersonalVaultCapacityError();
    // Reduce the payload geometrically so thousands of small attachments
    // cannot force thousands of compression passes against a small provider.
    blobs.length = Math.floor(blobs.length / 2);
  }
}
