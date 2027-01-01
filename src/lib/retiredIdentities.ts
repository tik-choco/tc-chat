// Private keys of DIDs that this origin no longer uses.
//
// Earlier versions stored the shared identity record as mistlib blocks, which
// any peer that knows the CID can read. When an app replaced the shared
// pointer, the blocks of the previous DID stayed behind with nothing pointing
// at them. They are found here by content and moved to mistlib's local
// key-value store, one entry per record. Nothing is lost: storage_add with the
// same name and bytes gives the same CID again. A retired key is never adopted
// as the current DID.
import {
  exclusively, ownsDid, parseDidIdentity, sharedIdentityCidKey, sharedIdentityKvKey,
} from "../crypto/didIdentity";
import { BLOCK_DIR, findChunk, found, openDir, readBlock } from "./localBlocks";
import { storage_kv_get, storage_kv_set } from "./mistClient";

/** Followed by the SHA-256 of the record, so an entry never replaces another key. */
export const retiredIdentityKvPrefix = "tc-retired-did-identity-v1:";

/** The names under which the tc-* apps stored the record. */
const RECORD_NAMES = ["tc-shared", "did-identity.json"];
const RAW_CID = /^bafkrei[a-z2-7]{52}$/;
const MANIFEST_CID = /^bafyrei[a-z2-7]{52}$/;
const MAX_RECORD_BYTES = 1024;
/** mistlib writes the chunk, the manifest and the pin, and the app the pointer after that. */
const SETTLED_MS = 10_000;
const PARALLEL = 16;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const META_DIR = "mistlib-meta";
/** mistlib's file for the key-value entry "pins". */
const PINS_FILE = "m_70696e73";
/** mistseed's list of the CIDs whose blocks it still has to delete. It needs none of them. */
const OLD_CIDS_KEY = "tc-shared-did-identity-old-cids-v1";

const encoder = new TextEncoder();
const latin1 = new TextDecoder("latin1");
const utf8 = new TextDecoder();

const toHex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));

/** Copies the record to the key-value store. Throws unless the copy can be read back. */
export async function retireIdentity(json: string): Promise<void> {
  const bytes = encoder.encode(json);
  const key = retiredIdentityKvPrefix + toHex(await sha256(bytes));
  const kept = async () => {
    const copy = await storage_kv_get(key);
    return !!copy && utf8.decode(copy) === json;
  };
  if (await kept()) return;
  await storage_kv_set(key, bytes);
  if (!(await kept())) throw new Error("the copy of the retired identity cannot be read back");
}

async function forEachParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

async function fileNames(dir: FileSystemDirectoryHandle, pattern: RegExp): Promise<string[]> {
  const names: string[] = [];
  for await (const name of dir.keys()) if (pattern.test(name)) names.push(name);
  return names;
}

/** Undefined when the file was deleted meanwhile. */
async function openFile(dir: FileSystemDirectoryHandle, name: string): Promise<File | undefined> {
  const handle = await found(dir.getFileHandle(name));
  return handle && found(handle.getFile());
}

const isSettled = (file: File) => Date.now() - file.lastModified >= SETTLED_MS;

/** Chunks that are exactly what an app writes for an identity: chunk CID to record. */
async function findRecords(dir: FileSystemDirectoryHandle): Promise<Map<string, string>> {
  const records = new Map<string, string>();
  await forEachParallel(await fileNames(dir, RAW_CID), async (cid) => {
    const file = await openFile(dir, cid);
    if (!file || file.size > MAX_RECORD_BYTES || !isSettled(file)) return;
    const json = await file.text();
    const identity = parseDidIdentity(json);
    if (identity && JSON.stringify(identity) === json && (await ownsDid(identity))) records.set(cid, json);
  });
  return records;
}

/** The CID that mistlib gives to a block: CIDv1, SHA-256, base32. */
async function cidOf(codec: "raw" | "dag-cbor", bytes: Uint8Array): Promise<string> {
  let cid = "b";
  let buffer = 0;
  let bits = 0;
  for (const byte of [1, codec === "raw" ? 0x55 : 0x71, 0x12, 0x20, ...(await sha256(bytes))]) {
    buffer = ((buffer & 31) << 8) | byte;
    for (bits += 8; bits >= 5;) cid += BASE32[(buffer >> (bits -= 5)) & 31];
  }
  return cid + BASE32[(buffer << (5 - bits)) & 31]; // 36 bytes leave 3 bits
}

/** The manifest that mistlib writes for a file of one chunk (CBOR). */
function manifestOf(name: string, size: number, chunk: string): Uint8Array<ArrayBuffer> {
  const text = (value: string) =>
    (value.length < 24 ? String.fromCharCode(0x60 + value.length) : `\x78${String.fromCharCode(value.length)}`) + value;
  const length = size < 256 ? `\x18${String.fromCharCode(size)}` : `\x19${String.fromCharCode(size >> 8, size & 255)}`;
  const cbor = `\xa3${text("name")}${text(name)}${text("size")}${length}${text("chunks")}\x81${text(chunk)}`;
  return Uint8Array.from(cbor, (char) => char.charCodeAt(0));
}

/**
 * The manifests of the record; undefined when anything else uses the chunk, or a manifest is still being
 * published (except `shared`, to which the pointer already refers). Empty when none is left: nothing then tells
 * whether an app or the user stored the chunk.
 */
async function recordManifests(dir: FileSystemDirectoryHandle, chunk: string, size: number, shared?: string): Promise<string[] | undefined> {
  const expected = new Set(RECORD_NAMES.map((name) => latin1.decode(manifestOf(name, size, chunk))));
  const manifests: string[] = [];
  let foreign = false;
  await forEachParallel(await fileNames(dir, MANIFEST_CID), async (cid) => {
    const file = await openFile(dir, cid);
    if (!file || foreign) return;
    const content = latin1.decode(await file.arrayBuffer());
    if (!content.includes(chunk)) return;
    if (expected.has(content) && (cid === shared || isSettled(file))) manifests.push(cid);
    else foreign = true;
  });
  return foreign ? undefined : manifests.sort();
}

/** Records that were already copied to the key-value store. */
async function retiredRecords(): Promise<string[]> {
  const dir = await openDir(META_DIR);
  if (!dir) return [];
  const records: string[] = [];
  const prefix = `m_${toHex(encoder.encode(retiredIdentityKvPrefix))}`;
  await forEachParallel(await fileNames(dir, new RegExp(`^${prefix}`)), async (name) => {
    const bytes = await readBlock(dir, name);
    if (bytes && name === prefix + toHex(encoder.encode(toHex(await sha256(bytes))))) records.push(utf8.decode(bytes));
  });
  return records;
}

/**
 * The manifests that an interrupted deletion of a copied record left behind.
 * Their CIDs follow from the copy, so nothing has to be guessed.
 */
async function leftoverManifests(dir: FileSystemDirectoryHandle, json: string): Promise<string[]> {
  const record = encoder.encode(json);
  const chunk = await cidOf("raw", record);
  if (await openFile(dir, chunk)) return []; // not deleted, or stored again
  const manifests: string[] = [];
  for (const name of RECORD_NAMES) {
    const expected = manifestOf(name, record.length, chunk);
    const cid = await cidOf("dag-cbor", expected);
    const file = await openFile(dir, cid);
    if (file && isSettled(file) && latin1.decode(await file.arrayBuffer()) === latin1.decode(expected)) manifests.push(cid);
  }
  return manifests;
}

const mentions = (text: string, cids: string[]) => cids.some((cid) => text.includes(cid));

/**
 * Pins, pointers and everything else that the apps keep in localStorage or the key-value store, except mistseed's
 * list of blocks to delete. For the manifest `shared`, the shared pointer and a pin of its own do not count:
 * tc-storage pins every record that it shares.
 */
async function isReferenced(cids: string[], shared?: string): Promise<boolean> {
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index) ?? "";
    if (key === OLD_CIDS_KEY) continue;
    if (shared && key === sharedIdentityCidKey) continue;
    if (mentions(localStorage.getItem(key) ?? "", cids)) return true;
  }
  const dir = await openDir(META_DIR);
  if (!dir) return false;
  let referenced = false;
  // Read directly: storage_kv_get reports an entry that it cannot open as absent.
  await forEachParallel(await fileNames(dir, /^m_/), async (name) => {
    const bytes = referenced ? undefined : await readBlock(dir, name);
    if (!bytes) return;
    let text = latin1.decode(bytes);
    if (name === PINS_FILE) {
      const pins = JSON.parse(utf8.decode(bytes));
      if (pins?.v !== 1 || typeof pins.roots !== "object") throw new Error("the pins cannot be read");
      if (shared) delete pins.roots[shared];
      text = JSON.stringify(pins);
    }
    if (mentions(text, cids)) referenced = true;
  });
  return referenced;
}

/** Whether a block with content or an IndexedDB entry of any app names one of the CIDs. Slow, but normally runs once per record. */
async function isMentionedInContent(dir: FileSystemDirectoryHandle, cids: string[]): Promise<boolean> {
  let mentioned = false;
  await forEachParallel(await fileNames(dir, RAW_CID), async (name) => {
    const bytes = mentioned ? undefined : await readBlock(dir, name);
    if (bytes && mentions(latin1.decode(bytes), cids)) mentioned = true;
  });
  if (mentioned) return true;
  for (const { name } of await indexedDB.databases()) {
    // The empty string is a valid name. Without a name the database cannot be checked.
    if (typeof name !== "string") throw new Error("the name of an IndexedDB database is missing");
    if (await databaseMentions(name, cids)) return true;
  }
  return false;
}

async function databaseMentions(name: string, cids: string[]): Promise<boolean> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    // Deleted since it was listed: do not create it again.
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.onversionchange = () => db.close();
  const blobs: Blob[] = [];
  const seen = new Set<object>();
  const search = (value: unknown): boolean => {
    if (typeof value === "string") return mentions(value, cids);
    if (typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    if (value instanceof Blob) return blobs.push(value) < 0;
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return mentions(latin1.decode(value), cids);
    if (value instanceof Map) return [...value].some(search);
    if (value instanceof Set) return [...value].some(search);
    return Object.entries(value).some(([key, entry]) => mentions(key, cids) || search(entry));
  };
  try {
    for (const store of db.objectStoreNames) {
      const hit = await new Promise<boolean>((resolve, reject) => {
        const request = db.transaction(store).objectStore(store).openCursor();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return resolve(false);
          seen.clear();
          try {
            if (search(cursor.key) || search(cursor.value)) return resolve(true);
            cursor.continue();
          } catch (error) {
            reject(error);
          }
        };
      });
      if (hit) return true;
    }
    for (const blob of blobs) if (mentions(latin1.decode(await blob.arrayBuffer()), cids)) return true;
    return false;
  } finally {
    db.close();
  }
}

/**
 * Deletes the blocks of the shared record, which must have been copied, while the pointer still refers to its
 * manifest `root`. Keeps all of them when anything else needs one. Throws when that cannot be checked.
 */
export async function deleteSharedRecord(root: string, size: number): Promise<void> {
  const dir = await openDir(BLOCK_DIR);
  const chunk = dir && (await findChunk(dir, root));
  if (!dir || !chunk) return;
  const unused = async () => {
    if (localStorage.getItem(sharedIdentityCidKey)?.trim() !== root) return [];
    const manifests = await recordManifests(dir, chunk, size, root);
    if (!manifests?.includes(root)) return [];
    const cids = [chunk, ...manifests];
    return (await isReferenced(cids, root)) ? [] : cids;
  };
  const cids = await unused();
  if (!cids.length || (await isMentionedInContent(dir, cids))) return;
  // The caller holds the lock, but older apps and tabs do not know it.
  if ((await unused()).join() !== cids.join()) return;
  for (const cid of cids) await found(dir.removeEntry(cid));
}

/** Deletes, in this order, the blocks that `find` gives, unless anything refers to them. `json` is copied first. */
async function move(dir: FileSystemDirectoryHandle, json: string | undefined, find: () => Promise<string[]>): Promise<void> {
  const unused = async () => {
    const cids = await find();
    return cids.length && !(await isReferenced(cids)) ? cids : [];
  };
  try {
    const cids = await unused();
    if (!cids.length || (await isMentionedInContent(dir, cids))) return;
    await exclusively(async () => {
      // Another tab may have stored, pinned or shared it since.
      if ((await unused()).join() !== cids.join()) return;
      if (json) await retireIdentity(json);
      for (const cid of cids) await found(dir.removeEntry(cid));
    });
  } catch (error) {
    // Whatever cannot be checked is kept, and tried again on the next start.
    console.warn("tc-chat: failed to move the key of a retired DID", error);
  }
}

async function sweep(): Promise<void> {
  const dir = await openDir(BLOCK_DIR);
  if (!dir) return;
  for (const [chunk, json] of await findRecords(dir)) {
    await move(dir, json, async () => {
      const manifests = await recordManifests(dir, chunk, encoder.encode(json).length);
      // The chunk first: without it the manifests give nothing away, and they can be found again.
      return manifests?.length ? [chunk, ...manifests] : [];
    });
  }
  const copies = await retiredRecords();
  const current = await storage_kv_get(sharedIdentityKvKey);
  if (current) copies.push(utf8.decode(current));
  for (const json of copies) await move(dir, undefined, () => leftoverManifests(dir, json));
}

let sweeping: Promise<void> | undefined;

/** Once per page. Must only be used after the shared identity was resolved. Never rejects. */
export function sweepOrphanedIdentities(): Promise<void> {
  return (sweeping ??= sweep().catch((error) => {
    console.warn("tc-chat: failed to look for keys of retired DIDs", error);
  }));
}
