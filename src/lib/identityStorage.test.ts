import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDidIdentity, SharedIdentityMissingError, ensureSharedDidIdentity, sharedIdentityCidKey, sharedIdentityKvKey, sharedIdentityKvPointer,
} from "../crypto/didIdentity";
import { createIdentityStorageBackend } from "./identityStorage";

const mist = vi.hoisted(() => ({
  storage_add: vi.fn(), storage_get: vi.fn(), storage_kv_get: vi.fn(), storage_kv_set: vi.fn(),
}));
vi.mock("./mistClient", () => mist);

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const mirrorKey = "tc-chat-did-identity-v1";
const root = `bafyrei${"b".repeat(52)}`;
const chunk = `bafkrei${"a".repeat(52)}`;
const otherRoot = `bafyrei${"c".repeat(52)}`;
const kv = new Map<string, Uint8Array>();
let pins = "";

/** The manifest that mistlib 0.8.0-beta.6 writes, for content of 256 bytes to 64 KiB. */
function manifest(name: string, size: number, chunk: string) {
  const text = (value: string) => [0x60 + value.length, ...encoder.encode(value)];
  return new Uint8Array([
    0xa3, ...text("name"), ...text(name), ...text("size"), 0x19, size >> 8, size & 255,
    ...text("chunks"), 0x81, 0x78, chunk.length, ...encoder.encode(chunk),
  ]);
}

/** The blocks mistlib wrote for `bytes`, as files of the origin. */
function memoryBlocks(bytes: Uint8Array) {
  const files = new Map<string, Uint8Array>([[chunk, bytes], [root, manifest("tc-shared", bytes.length, chunk)]]);
  const dir = {
    getDirectoryHandle: async (name: string) => (name === "mistlib-meta" ? meta : dir),
    keys: async function* () { yield* [...files.keys()]; },
    getFileHandle: async (name: string) => {
      const content = files.get(name);
      if (!content) throw new DOMException("missing", "NotFoundError");
      return { getFile: async () => new File([content as BlobPart], name) };
    },
    removeEntry: async (name: string) => { files.delete(name); },
  };
  const meta = {
    keys: async function* () { if (pins) yield "m_70696e73"; },
    getFileHandle: async () => ({ getFile: async () => new File([pins], "pins") }),
  };
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => dir } });
  return files;
}

const resolve = () => ensureSharedDidIdentity({ backend: createIdentityStorageBackend() });

describe("identity storage backend", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    kv.clear();
    pins = "";
    vi.stubGlobal("indexedDB", { databases: async () => [] });
    mist.storage_kv_set.mockImplementation(async (key: string, bytes: Uint8Array) => { kv.set(key, bytes); });
    mist.storage_kv_get.mockImplementation(async (key: string) => kv.get(key));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    // Nothing here may ever reach the storage that peers can read or be asked for.
    expect(mist.storage_add).not.toHaveBeenCalled();
    expect(mist.storage_get).not.toHaveBeenCalled();
  });

  it("keeps the record out of the storage that peers can read", async () => {
    const identity = await resolve();
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
    expect(JSON.parse(decoder.decode(kv.get(sharedIdentityKvKey)))).toEqual(identity);
    localStorage.removeItem(mirrorKey);
    expect(await resolve()).toEqual(identity);
  });

  it("moves a record that an earlier version stored as blocks, and deletes them", async () => {
    const old = await createDidIdentity();
    const files = memoryBlocks(encoder.encode(JSON.stringify(old)));
    localStorage.setItem(sharedIdentityCidKey, root);
    localStorage.setItem(mirrorKey, JSON.stringify(await createDidIdentity()));
    expect(await resolve()).toEqual(old);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
    expect(files.size).toBe(0);
    expect(await resolve()).toEqual(old);
  });

  it.each(["cannot be read back", "cannot be written"])("keeps the blocks and the DID when the copy %s", async reason => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const old = await createDidIdentity();
    const files = memoryBlocks(encoder.encode(JSON.stringify(old)));
    localStorage.setItem(sharedIdentityCidKey, root);
    if (reason === "cannot be written") mist.storage_kv_set.mockRejectedValue(new Error("quota"));
    else mist.storage_kv_get.mockResolvedValue(undefined);
    expect(await resolve()).toEqual(old);
    expect(files.size).toBe(2);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(root);
  });

  it("keeps the DID of the mirror when the blocks are gone, without asking peers", async () => {
    const old = await createDidIdentity();
    memoryBlocks(new Uint8Array()).clear();
    localStorage.setItem(sharedIdentityCidKey, root);
    localStorage.setItem(mirrorKey, JSON.stringify(old));
    expect(await resolve()).toEqual(old);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
  });

  it("finds the moved record after an older app put the CID back", async () => {
    const identity = await resolve();
    memoryBlocks(new Uint8Array()).clear();
    localStorage.setItem(sharedIdentityCidKey, root);
    localStorage.removeItem(mirrorKey);
    expect(await resolve()).toEqual(identity);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
  });

  it("keeps the moved key when an older app minted another DID and shared it as blocks", async () => {
    const shared = await resolve();
    const files = memoryBlocks(encoder.encode(JSON.stringify(await createDidIdentity())));
    localStorage.setItem(sharedIdentityCidKey, root);
    expect(await resolve()).toEqual(shared);
    expect(JSON.parse(decoder.decode(kv.get(sharedIdentityKvKey)))).toEqual(shared);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
    expect(files.size).toBe(0);
  });

  it.each(["interrupted", "failing"])("repeats an %s deletion of the blocks on the next start", async reason => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const old = await createDidIdentity();
    const files = memoryBlocks(encoder.encode(JSON.stringify(old)));
    localStorage.setItem(sharedIdentityCidKey, root);
    if (reason === "interrupted") kv.set(sharedIdentityKvKey, encoder.encode(JSON.stringify(old)));
    else {
      const dir = await navigator.storage.getDirectory();
      vi.spyOn(dir, "removeEntry").mockRejectedValueOnce(new DOMException("in use", "NoModificationAllowedError"));
      expect(await resolve()).toEqual(old);
      expect(localStorage.getItem(sharedIdentityCidKey)).toBe(root);
      expect(files.size).toBe(2);
    }
    expect(await resolve()).toEqual(old);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
    expect(files.size).toBe(0);
  });

  it.each(["blocks", "store", "damaged entry"])("changes nothing when the %s cannot be read and there is no mirror", async reason => {
    const files = memoryBlocks(encoder.encode(JSON.stringify(await createDidIdentity())));
    localStorage.setItem(sharedIdentityCidKey, root);
    if (reason === "blocks") {
      const dir = await navigator.storage.getDirectory();
      vi.spyOn(dir, "getFileHandle").mockRejectedValue(new DOMException("busy", "NoModificationAllowedError"));
    } else if (reason === "store") mist.storage_kv_get.mockRejectedValue(new Error("busy"));
    else kv.set(sharedIdentityKvKey, encoder.encode("{"));
    await expect(resolve()).rejects.toThrow();
    expect(localStorage.getItem(mirrorKey)).toBeNull();
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(root);
    expect(files.size).toBe(2);
    expect(mist.storage_kv_set).not.toHaveBeenCalled();
  });

  it.each([sharedIdentityKvPointer, root])("changes nothing when the record of the pointer %s is lost and there is no mirror", async pointer => {
    const files = memoryBlocks(new Uint8Array());
    files.clear();
    localStorage.setItem(sharedIdentityCidKey, pointer);
    await expect(resolve()).rejects.toThrow(SharedIdentityMissingError);
    expect({ ...localStorage }).toEqual({ [sharedIdentityCidKey]: pointer });
    expect(mist.storage_kv_set).not.toHaveBeenCalled();
    expect(files.size).toBe(0);
  });

  it("does not overwrite the shared key when it cannot be read", async () => {
    const shared = await resolve();
    const local = await createDidIdentity();
    localStorage.setItem(mirrorKey, JSON.stringify(local));
    mist.storage_kv_get.mockRejectedValueOnce(new Error("busy"));
    expect(await resolve()).toEqual(local);
    expect(JSON.parse(decoder.decode(kv.get(sharedIdentityKvKey)))).toEqual(shared);
    expect(await resolve()).toEqual(shared);
  });

  it("also deletes the blocks of a record that tc-storage pinned", async () => {
    const old = await createDidIdentity();
    const json = encoder.encode(JSON.stringify(old));
    const files = memoryBlocks(json);
    files.set(root, manifest("did-identity.json", json.length, chunk));
    files.set(otherRoot, manifest("photo.jpg", 300, `bafkrei${"d".repeat(52)}`));
    pins = JSON.stringify({ v: 1, roots: { [root]: [root, chunk], [otherRoot]: [otherRoot] } });
    localStorage.setItem(sharedIdentityCidKey, root);
    expect(await resolve()).toEqual(old);
    expect([...files.keys()]).toEqual([otherRoot]);
  });

  it.each<[string, (files: Map<string, Uint8Array>, size: number) => void]>([
    ["a file of another name", (files, size) => files.set(otherRoot, manifest("backup.json", size, chunk))],
    ["a larger file", (files) => files.set(otherRoot, encoder.encode(`chunks bafkrei${"d".repeat(52)} ${chunk}`))],
    ["a pinned file of the same content", (files, size) => {
      files.set(otherRoot, manifest("did-identity.json", size, chunk));
      pins = JSON.stringify({ v: 1, roots: { [otherRoot]: [otherRoot, chunk] } });
    }],
    ["an app's list of files", () => localStorage.setItem("files", JSON.stringify([root]))],
    ["the content of another block", (files) => files.set(`bafkrei${"d".repeat(52)}`, encoder.encode(`see ${root}`))],
  ])("moves the DID but keeps the blocks that %s needs", async (_, prepare) => {
    const old = await createDidIdentity();
    const json = encoder.encode(JSON.stringify(old));
    const files = memoryBlocks(json);
    prepare(files, json.length);
    const before = [...files];
    localStorage.setItem(sharedIdentityCidKey, root);
    expect(await resolve()).toEqual(old);
    expect([...files]).toEqual(before);
    expect(JSON.parse(decoder.decode(kv.get(sharedIdentityKvKey)))).toEqual(old);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
    expect(await resolve()).toEqual(old);
    expect([...files]).toEqual(before);
  });

  it.each(["pins", "IndexedDB"])("keeps the blocks and tries again when the %s cannot be checked", async reason => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const old = await createDidIdentity();
    const files = memoryBlocks(encoder.encode(JSON.stringify(old)));
    localStorage.setItem(sharedIdentityCidKey, root);
    if (reason === "pins") pins = "{";
    else vi.stubGlobal("indexedDB", { databases: async () => { throw new Error("denied"); } });
    expect(await resolve()).toEqual(old);
    expect(files.size).toBe(2);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(root);
    pins = "";
    vi.stubGlobal("indexedDB", { databases: async () => [] });
    expect(await resolve()).toEqual(old);
    expect(files.size).toBe(0);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
  });

  it("neither stores other data nor returns the key for another CID", async () => {
    await resolve();
    const backend = createIdentityStorageBackend();
    memoryBlocks(encoder.encode('{"name":"a profile"}'));
    await expect(backend.store(encoder.encode('{"name":"a profile"}'))).rejects.toThrow(TypeError);
    expect(await backend.retrieve(root)).toBeUndefined();
  });
});
