// Storage for the shared identity record only. The record contains the private
// key, so it must never reach storage_add/storage_get: mistlib hands a block to
// anyone who knows its CID, and looking up a missing block tells every
// connected peer that CID. mistlib's key-value store is local to this origin.
// Same keys and migration as mistseed's nodeStorageBackend, so every tc-* app
// on the origin resolves the same record.
import {
  ensureSharedDidIdentity,
  parseDidIdentity,
  SharedIdentityMissingError,
  sharedIdentityCidKey,
  sharedIdentityKvKey,
  sharedIdentityKvPointer,
  type DidIdentity,
  type SharedStorageBackend,
} from "../crypto/didIdentity";
import { readLocalFile } from "./localBlocks";
import { getNode, storage_kv_get, storage_kv_set } from "./mistClient";
import { deleteSharedRecord, retireIdentity } from "./retiredIdentities";

const decoder = new TextDecoder();
const parse = (bytes: Uint8Array | undefined) => (bytes ? parseDidIdentity(decoder.decode(bytes)) : undefined);

/**
 * Must only be used after getNode() has resolved.
 *
 * Earlier versions stored the record with storage_add and kept its CID as the
 * pointer. `retrieve` reads such a record from this device only, moves it to
 * the key-value store and deletes the blocks, unless a file of the user needs
 * them too. A failed read, of the store or of
 * the blocks, throws rather than looking like an absent record, because the
 * caller would answer that by overwriting the shared key.
 */
export function createIdentityStorageBackend(): SharedStorageBackend {
  const saved = async () => {
    const bytes = (await storage_kv_get(sharedIdentityKvKey)) ?? undefined;
    if (bytes && !parse(bytes)) throw new Error("the shared identity record is damaged");
    return bytes;
  };
  const store = async (bytes: Uint8Array) => {
    // There is one entry, so anything else would overwrite the key.
    if (!parse(bytes)) throw new TypeError("only the shared identity record can be stored here");
    await storage_kv_set(sharedIdentityKvKey, bytes);
    return sharedIdentityKvPointer;
  };
  return {
    store,
    retire: retireIdentity,
    retrieve: async (pointer) => {
      if (pointer === sharedIdentityKvPointer) return saved();
      const isCurrent = () => localStorage.getItem(sharedIdentityCidKey)?.trim() === pointer;
      const pointToStore = () => localStorage.setItem(sharedIdentityCidKey, sharedIdentityKvPointer);
      const bytes = await readLocalFile(pointer);
      // Never answer with the key for some other CID.
      if (!isCurrent()) return parse(bytes) ? bytes : undefined;
      // A record that was already moved wins: an app that cannot read it yet
      // may have minted another DID and put its CID back as the pointer.
      const moved = await saved();
      if (!bytes) {
        if (moved && isCurrent()) pointToStore();
        return moved;
      }
      if (!parse(bytes)) {
        if (moved) return moved;
        throw new Error("the shared identity record is damaged");
      }
      try {
        if (!moved) await store(bytes);
        const copy = await saved();
        if (copy && (moved || decoder.decode(copy) === decoder.decode(bytes)) && isCurrent()) {
          // Another DID's record may be the only copy of its key.
          if (parse(copy)?.privateKeyPkcs8 !== parse(bytes)?.privateKeyPkcs8) await retireIdentity(decoder.decode(bytes));
          // The pointer changes last: an interrupted or failed deletion is then repeated on the next start.
          await deleteSharedRecord(pointer, bytes.length);
          if (isCurrent()) pointToStore();
        }
      } catch (error) {
        // The record itself was read; the move is retried on the next start.
        console.warn("tc-chat: failed to move the shared identity record", error);
      }
      return moved ?? bytes;
    },
  };
}

let missing = false;
const missingListeners = new Set<() => void>();

function setMissing(value: boolean) {
  if (missing === value) return;
  missing = value;
  if (value) console.warn("tc-chat: the key of the shared identity is missing; no new identity was created");
  for (const listener of missingListeners) listener();
}

/** Whether the shared key was found to be lost. Stays true until a later attempt finds it again. */
export const isSharedIdentityMissing = () => missing;

export function subscribeSharedIdentityMissing(listener: () => void): () => void {
  missingListeners.add(listener);
  return () => { missingListeners.delete(listener); };
}

let resolving: Promise<DidIdentity> | undefined;

/** The DID that every tc-* app on this origin shares. Rejects when it cannot be read and no mirror stands in. */
export function resolveSharedIdentity(): Promise<DidIdentity> {
  return (resolving ??= getNode()
    .then(() => ensureSharedDidIdentity({ backend: createIdentityStorageBackend() }))
    .then((identity) => {
      setMissing(false);
      return identity;
    }, (error) => {
      // Any other failure says nothing about the key, so it changes nothing here.
      if (error instanceof SharedIdentityMissingError) setMissing(true);
      throw error;
    })
    .finally(() => { resolving = undefined; }));
}
