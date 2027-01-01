import "../test/webLocks";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDidIdentity, ensureSharedDidIdentity, sharedIdentityCidKey, sharedIdentityKvKey, sharedIdentityKvPointer,
} from "../crypto/didIdentity";
import { createIdentityStorageBackend } from "./identityStorage";
import { retiredIdentityKvPrefix, retireIdentity } from "./retiredIdentities";

const mist = vi.hoisted(() => ({ storage_kv_get: vi.fn(), storage_kv_set: vi.fn() }));
vi.mock("./mistClient", () => mist);

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const mirrorKey = "tc-chat-did-identity-v1";
const old = Date.now() - 60_000;
type Files = Map<string, { bytes: Uint8Array; lastModified: number }>;
let blocks: Files;
let meta: Files;
let removable: (name: string) => boolean;

const cid = (codec: "raw" | "cbor", fill: string) => (codec === "raw" ? "bafkrei" : "bafyrei") + fill.repeat(52);
const metaName = (key: string) => "m_" + [...encoder.encode(key)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const put = (files: Files, name: string, content: string | Uint8Array, lastModified = old) =>
  files.set(name, { bytes: typeof content === "string" ? encoder.encode(content) : content, lastModified });

function directory(files: Files) {
  return {
    keys: async function* () { yield* [...files.keys()]; },
    getFileHandle: async (name: string) => {
      const file = files.get(name);
      if (!file) throw new DOMException("missing", "NotFoundError");
      return { getFile: async () => new File([file.bytes as BlobPart], name, { lastModified: file.lastModified }) };
    },
    removeEntry: async (name: string) => {
      if (!removable(name)) throw new DOMException("locked", "NoModificationAllowedError");
      files.delete(name);
    },
  };
}

/** The bytes that mistlib 0.8.0-beta.6 writes, for names of up to 23 bytes and content of 256 bytes to 64 KiB. */
function manifest(name: string, size: number, chunk: string): Uint8Array {
  const text = (value: string) => [0x60 + value.length, ...encoder.encode(value)];
  return new Uint8Array([
    0xa3, ...text("name"), ...text(name), ...text("size"), 0x19, size >> 8, size & 255,
    ...text("chunks"), 0x81, 0x78, chunk.length, ...encoder.encode(chunk),
  ]);
}

async function cidOf(codec: number, content: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", content as BufferSource));
  const bits = [1, codec, 0x12, 0x20, ...digest].map((byte) => byte.toString(2).padStart(8, "0")).join("").padEnd(290, "0");
  return "b" + bits.match(/.{5}/g)!.map((five) => "abcdefghijklmnopqrstuvwxyz234567"[parseInt(five, 2)]).join("");
}

function putRecord(json: string, name = "tc-shared", fill = "a", lastModified = old) {
  const chunk = cid("raw", fill);
  const root = cid("cbor", fill);
  put(blocks, chunk, json, lastModified);
  put(blocks, root, manifest(name, json.length, chunk), lastModified);
  return { chunk, root };
}

const newRecord = async () => JSON.stringify(await createDidIdentity());
const retired = () => [...meta].filter(([name]) => name.startsWith(metaName(retiredIdentityKvPrefix)))
  .map(([, file]) => decoder.decode(file.bytes));

/** As on a new page. */
async function sweep() {
  vi.resetModules();
  await (await import("./retiredIdentities")).sweepOrphanedIdentities();
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  blocks = new Map();
  meta = new Map();
  removable = () => true;
  mist.storage_kv_set.mockImplementation(async (key: string, bytes: Uint8Array) => { put(meta, metaName(key), bytes); });
  mist.storage_kv_get.mockImplementation(async (key: string) => meta.get(metaName(key))?.bytes);
  const root = { getDirectoryHandle: async (name: string) => directory(name === "mistlib-meta" ? meta : blocks) };
  Object.defineProperty(navigator, "storage", { configurable: true, value: { getDirectory: async () => root } });
  vi.stubGlobal("indexedDB", { databases: async () => [] });
});

describe("keys of retired DIDs", () => {
  it.each(["tc-shared", "did-identity.json"])("moves an orphaned %s record and leaves everything else", async (name) => {
    const json = await newRecord();
    putRecord("{\"name\":\"profile\"}".padEnd(300), "tc-shared", "b");
    putRecord("my own notes".padEnd(300), "did-identity.json", "c");
    localStorage.setItem("other", "value");
    const before = [...blocks];
    putRecord(json, name);
    await sweep();
    expect([...blocks]).toEqual(before);
    expect(retired()).toEqual([json]);
    expect({ ...localStorage }).toEqual({ other: "value" });
  });

  it("moves a record that is stored under both names", async () => {
    const json = await newRecord();
    const { chunk } = putRecord(json);
    put(blocks, cid("cbor", "b"), manifest("did-identity.json", json.length, chunk));
    await sweep();
    expect(blocks.size).toBe(0);
  });

  it.each<[string, (json: string, ids: { chunk: string; root: string }) => void]>([
    ["is pinned", (_, { chunk, root }) => put(meta, metaName("pins"), JSON.stringify({ v: 1, roots: { [root]: [root, chunk] } }))],
    ["cannot be checked against the pins", () => put(meta, metaName("pins"), "{")],
    ["is the shared pointer", (_, { root }) => localStorage.setItem(sharedIdentityCidKey, root)],
    ["is named in an app's data", (_, { root }) => put(meta, metaName("notes"), `see ${root}`)],
    ["is named in another block", (_, { root }) => put(blocks, cid("raw", "d"), `see ${root}`.padEnd(2000))],
    ["is also a file of the user", (json, { chunk }) => put(blocks, cid("cbor", "d"), manifest("backup.json", json.length, chunk))],
    ["is part of a larger file", (_, { chunk }) => put(blocks, cid("cbor", "d"), `chunks ${cid("raw", "e")} ${chunk}`)],
    ["was only just stored", (json) => putRecord(json, "tc-shared", "a", Date.now())],
    ["has the key of another DID", (json) => putRecord(json.replace(/"privateKeyPkcs8":"[^"]+"/, `"privateKeyPkcs8":"${"A".repeat(64)}"`))],
    ["is formatted differently", (json) => putRecord(JSON.stringify(JSON.parse(json), null, 2))],
    ["cannot be copied", () => mist.storage_kv_set.mockRejectedValue(new Error("quota"))],
    ["cannot be read back", () => mist.storage_kv_get.mockResolvedValue(undefined)],
    ["cannot be checked against IndexedDB", () => vi.stubGlobal("indexedDB", { databases: async () => { throw new Error("denied"); } })],
  ])("keeps the blocks when the record %s", async (_, prepare) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const json = await newRecord();
    prepare(json, putRecord(json));
    const before = [...blocks];
    await sweep();
    expect([...blocks]).toEqual(before);
  });

  it("keeps a chunk without a manifest, even when its key was already copied", async () => {
    const json = await newRecord();
    const { chunk, root } = putRecord(json);
    blocks.delete(root);
    await sweep();
    expect([...blocks.keys()]).toEqual([chunk]);
    expect(retired()).toEqual([]);
    await retireIdentity(json);
    await sweep();
    expect([...blocks.keys()]).toEqual([chunk]);
  });

  describe("after an interruption", () => {
    let json: string;
    let chunk: string;
    let root: string;
    beforeEach(async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      json = await newRecord();
      // Real CIDs: the leftovers are found by them.
      chunk = await cidOf(0x55, encoder.encode(json));
      const content = manifest("tc-shared", json.length, chunk);
      root = await cidOf(0x71, content);
      put(blocks, chunk, json);
      put(blocks, root, content);
    });

    it.each(["bafkrei", "bafyrei"])("resumes when the deletion stopped at %s", async (stuck) => {
      removable = (name) => !name.startsWith(stuck);
      await sweep();
      expect(blocks.has(root)).toBe(true);
      expect(blocks.has(chunk)).toBe(stuck === "bafkrei");
      expect(retired()).toEqual([json]);
      removable = () => true;
      await sweep();
      expect(blocks.size).toBe(0);
      expect(retired()).toEqual([json]);
    });

    it.each<[string, () => unknown]>([
      ["no copy of the record", () => meta.clear()],
      ["a damaged copy", () => { for (const [name] of meta) put(meta, name, "{}"); }],
      ["a pin", () => put(meta, metaName("pins"), JSON.stringify({ v: 1, roots: { [root]: [root, chunk] } }))],
      ["a reference in localStorage", () => localStorage.setItem("files", root)],
      ["a recent write", () => { blocks.get(root)!.lastModified = Date.now(); }],
    ])("keeps the manifest when there is %s", async (_, prepare) => {
      removable = (name) => name !== root;
      await sweep();
      removable = () => true;
      prepare();
      await sweep();
      expect([...blocks.keys()]).toEqual([root]);
    });

    it("also deletes the manifest that an interrupted move of the current DID left behind", async () => {
      mist.storage_kv_set.getMockImplementation()!(sharedIdentityKvKey, encoder.encode(json));
      blocks.delete(chunk);
      await sweep();
      expect(blocks.size).toBe(0);
      expect(retired()).toEqual([]);
    });

    it("keeps a manifest of another name", async () => {
      removable = (name) => name !== root;
      await sweep();
      removable = () => true;
      const content = manifest("backup.json", json.length, chunk);
      const other = await cidOf(0x71, content);
      put(blocks, other, content);
      await sweep();
      expect([...blocks.keys()]).toEqual([other]);
    });
  });
});

describe("replacing an identity", () => {
  const resolve = () => ensureSharedDidIdentity({ backend: createIdentityStorageBackend() });

  it("keeps the key of the mirror before another DID overwrites it", async () => {
    const mirror = await newRecord();
    const shared = await newRecord();
    localStorage.setItem(mirrorKey, mirror);
    localStorage.setItem(sharedIdentityCidKey, putRecord(shared, "did-identity.json").root);
    expect(JSON.stringify(await resolve())).toBe(shared);
    expect(localStorage.getItem(mirrorKey)).toBe(shared);
    expect(retired()).toEqual([mirror]);
  });

  it("keeps using the mirror when its key cannot be copied", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mirror = await newRecord();
    await resolve(); // shares another DID
    localStorage.setItem(mirrorKey, mirror);
    mist.storage_kv_set.mockRejectedValue(new Error("quota"));
    expect(JSON.stringify(await resolve())).toBe(mirror);
    expect(localStorage.getItem(mirrorKey)).toBe(mirror);
  });

  it("keeps the key of another DID that an older app shared, before deleting its blocks", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const shared = await resolve();
    const other = await newRecord();
    const { root } = putRecord(other);
    localStorage.setItem(sharedIdentityCidKey, root);
    const set = mist.storage_kv_set.getMockImplementation()!;
    mist.storage_kv_set.mockRejectedValue(new Error("quota"));
    expect(await resolve()).toEqual(shared);
    expect(blocks.size).toBe(2);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(root);
    mist.storage_kv_set.mockImplementation(set);
    expect(await resolve()).toEqual(shared);
    expect(blocks.size).toBe(0);
    expect(retired()).toEqual([other]);
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
  });
});

// mistseed keeps the CIDs of old records there until their blocks are deleted.
describe("records on mistseed's list of blocks to delete", () => {
  const listKey = "tc-shared-did-identity-old-cids-v1";
  const reference = JSON.stringify([{ cid: cid("cbor", "a") }]);
  const pins = (root: string, chunk: string) => put(meta, metaName("pins"), JSON.stringify({ v: 1, roots: { [root]: [root, chunk] } }));
  const database = (value: unknown, name = "fake-app") => databases([{ name }], value);
  const databases = (list: { name?: string }[], value: unknown) => vi.stubGlobal("indexedDB", {
    databases: async () => list,
    open: (name: string) => {
      if (!list.some((entry) => entry.name === name)) throw new Error("not a listed database");
      const request: Record<string, unknown> = {};
      const store = {
        openCursor: () => {
          const cursor: Record<string, unknown> = {};
          queueMicrotask(() => { cursor.result = { key: 1, value, continue: () => { cursor.result = null; (cursor.onsuccess as () => void)(); } }; (cursor.onsuccess as () => void)(); });
          return cursor;
        },
      };
      request.result = { objectStoreNames: ["files"], transaction: () => ({ objectStore: () => store }), close: () => {} };
      queueMicrotask(() => (request.onsuccess as () => void)());
      return request;
    },
  });
  const paths: [string, (root: string) => Promise<unknown>][] = [
    ["of the current DID", (root) => {
      localStorage.setItem(sharedIdentityCidKey, root);
      return ensureSharedDidIdentity({ backend: createIdentityStorageBackend() });
    }],
    ["that the pointer no longer names", () => sweep()],
  ];

  describe.each(paths)("%s", (_, start) => {
    it("deletes the blocks when nothing else names them", async () => {
      const json = await newRecord();
      const { chunk, root } = putRecord(json);
      const list = `${cid("cbor", "z")} ${root} ${chunk}`;
      localStorage.setItem(listKey, list);
      database({ cid: cid("cbor", "b") });
      await start(root);
      expect(blocks.size).toBe(0);
      expect([...meta.values()].map((file) => decoder.decode(file.bytes))).toEqual([json]);
      // mistseed removes the entry itself on its next start.
      expect(localStorage.getItem(listKey)).toBe(list);
    });

    it.each<[string, (chunk: string, json: string) => void]>([
      ["the pin of another file", (chunk) => pins(cid("cbor", "d"), chunk)],
      ["localStorage", () => localStorage.setItem("fake-app-files", reference)],
      ["a localStorage key that only starts like the list's", () => localStorage.setItem(`${listKey}-copy`, reference)],
      ["a key-value entry", () => put(meta, metaName("fake-app-files"), reference)],
      ["IndexedDB", () => database(JSON.parse(reference))],
      ["an IndexedDB database with an empty name", () => database(JSON.parse(reference), "")],
      ["the content of a file", () => put(blocks, cid("raw", "d"), reference.padEnd(2000))],
      ["a file with the same content", (chunk, json) => put(blocks, cid("cbor", "d"), manifest("my-backup.json", json.length, chunk))],
    ])("keeps the blocks for %s", async (_, prepare) => {
      const json = await newRecord();
      const { chunk, root } = putRecord(json);
      localStorage.setItem(listKey, root);
      prepare(chunk, json);
      const before = [...blocks];
      await start(root);
      expect([...blocks]).toEqual(before);
    });

    it("deletes the blocks when a database with an empty name does not name them", async () => {
      const { root } = putRecord(await newRecord());
      database({ cid: cid("cbor", "b") }, "");
      await start(root);
      expect(blocks.size).toBe(0);
    });

    it("keeps the blocks while the name of a database is missing", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { root } = putRecord(await newRecord());
      databases([{ name: undefined }], {});
      const before = [...blocks];
      await start(root);
      expect([...blocks]).toEqual(before);
      expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: expect.stringContaining("IndexedDB") }));
      databases([], {}); // checked again on the next start
      await start(root);
      expect(blocks.size).toBe(0);
    });
  });

  it("keeps the pointer of the current DID while the name of a database is missing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { root } = putRecord(await newRecord());
    localStorage.setItem(sharedIdentityCidKey, root);
    databases([{ name: undefined }], {});
    await ensureSharedDidIdentity({ backend: createIdentityStorageBackend() });
    expect(localStorage.getItem(sharedIdentityCidKey)).toBe(root);
    expect(blocks.size).toBe(2);
  });

  it("keeps a retired record that is pinned itself", async () => {
    const { chunk, root } = putRecord(await newRecord());
    localStorage.setItem(listKey, root);
    pins(root, chunk);
    await sweep();
    expect(blocks.size).toBe(2);
  });
});
