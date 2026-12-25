// Storage for the shared identity record only. The record contains the private
// key, so it must never reach storage_add/storage_get: mistlib hands a block to
// anyone who knows its CID, and looking up a missing block tells every
// connected peer that CID. mistlib's key-value store is local to this origin.
// Same keys and migration as mistseed's nodeStorageBackend, so every tc-* app
// on the origin resolves the same record.
import {
  parseDidIdentity,
  sharedIdentityCidKey,
  sharedIdentityKvKey,
  sharedIdentityKvPointer,
  type SharedStorageBackend,
} from "../crypto/didIdentity";
import { deleteLocalFile, readLocalFile } from "./localBlocks";
import { storage_kv_get, storage_kv_set } from "./mistClient";

const decoder = new TextDecoder();
const parse = (bytes: Uint8Array | undefined) => (bytes ? parseDidIdentity(decoder.decode(bytes)) : undefined);

/**
 * Must only be used after getNode() has resolved.
 *
 * Earlier versions stored the record with storage_add and kept its CID as the
 * pointer. `retrieve` reads such a record from this device only, moves it to
 * the key-value store and deletes the blocks. A failed read of the key-value
 * store throws rather than looking like an empty store, because the caller
 * would answer an empty store by overwriting the shared key.
 */
export function createIdentityStorageBackend(): SharedStorageBackend {
  const saved = async () => (await storage_kv_get(sharedIdentityKvKey)) ?? undefined;
  const store = async (bytes: Uint8Array) => {
    // There is one entry, so anything else would overwrite the key.
    if (!parse(bytes)) throw new TypeError("only the shared identity record can be stored here");
    await storage_kv_set(sharedIdentityKvKey, bytes);
    return sharedIdentityKvPointer;
  };
  return {
    store,
    retrieve: async (pointer) => {
      if (pointer === sharedIdentityKvPointer) return saved();
      const isCurrent = () => localStorage.getItem(sharedIdentityCidKey)?.trim() === pointer;
      const bytes = await readLocalFile(pointer);
      // Never answer with the key for some other CID.
      if (!bytes || !parse(bytes)) return isCurrent() ? saved() : undefined;
      if (!isCurrent()) return bytes;
      let record = bytes;
      try {
        // A record that was already moved wins: an app that cannot read it yet
        // may have minted another DID and put its CID back as the pointer.
        if (!parse(await saved())) await store(bytes);
        // Delete the blocks only when the copy can be read back and the pointer leads to it.
        const copy = await saved();
        if (copy && parse(copy) && isCurrent()) {
          localStorage.setItem(sharedIdentityCidKey, sharedIdentityKvPointer);
          record = copy;
          await deleteLocalFile(pointer);
        }
      } catch (error) {
        // The record itself was read; the move is retried on the next start.
        console.warn("tc-chat: failed to move the shared identity record", error);
      }
      return record;
    },
  };
}
