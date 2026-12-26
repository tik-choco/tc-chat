import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDidIdentity, ensureSharedDidIdentity, sharedIdentityCidKey, sharedIdentityKvKey, sharedIdentityKvPointer,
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
const kv = new Map<string, Uint8Array>();

/** The blocks mistlib wrote for `bytes`, as files of the origin. */
function memoryBlocks(bytes: Uint8Array) {
  const chunk = `bafkrei${"a".repeat(52)}`;
  const files = new Map([[chunk, bytes], [root, encoder.encode(`£dnameitc-sharedfchunks\u0081x;${chunk}`)]]);
  const dir = {
    getDirectoryHandle: async () => dir,
    getFileHandle: async (name: string) => {
      const content = files.get(name);
      if (!content) throw new DOMException("missing", "NotFoundError");
      return { getFile: async () => ({ arrayBuffer: async () => content.slice().buffer }) };
    },
    removeEntry: async (name: string) => { files.delete(name); },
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

  it("does not overwrite the shared key when it cannot be read", async () => {
    const shared = await resolve();
    const local = await createDidIdentity();
    localStorage.setItem(mirrorKey, JSON.stringify(local));
    mist.storage_kv_get.mockRejectedValueOnce(new Error("busy"));
    expect(await resolve()).toEqual(local);
    expect(JSON.parse(decoder.decode(kv.get(sharedIdentityKvKey)))).toEqual(shared);
    expect(await resolve()).toEqual(shared);
  });

  it("neither stores other data nor returns the key for another CID", async () => {
    await resolve();
    const backend = createIdentityStorageBackend();
    memoryBlocks(encoder.encode('{"name":"a profile"}'));
    await expect(backend.store(encoder.encode('{"name":"a profile"}'))).rejects.toThrow(TypeError);
    expect(await backend.retrieve(root)).toBeUndefined();
  });
});
