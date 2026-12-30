import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  createDidIdentity,
  didKeyFromEd25519PublicKey,
  ed25519PublicKeyFromDidKey,
  ensureDidIdentity,
  ensureSharedDidIdentity,
  isEd25519DidKey,
  loadStoredDidIdentity,
  parseDidIdentity,
  setSharedIdentityResolver,
  SharedIdentityMissingError,
  sharedIdentityKvPointer,
  signStringWithDidIdentity,
  verifyStringWithDid,
  type DidIdentity,
  type SharedStorageBackend,
} from "./didIdentity";

const pointerKey = "tc-shared-did-identity-cid-v1";

function fakeBackend(): SharedStorageBackend & { records: Map<string, Uint8Array> } {
  const records = new Map<string, Uint8Array>();
  let nextId = 0;
  return {
    records,
    store: async (bytes) => {
      const cid = `cid-${nextId++}`;
      records.set(cid, bytes);
      return cid;
    },
    retrieve: async (cid) => records.get(cid),
  };
}

describe("didIdentity (ported from tc-storage)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("derives a did:key from raw ed25519 public key bytes and back (compatible with tc-storage's fixed vector)", () => {
    const publicKey = new Uint8Array(32);
    publicKey[0] = 1;
    publicKey[31] = 255;

    const did = didKeyFromEd25519PublicKey(publicKey);

    expect(did).toBe("did:key:z6MkeXATEjyXENzBXBxgC5EHk2JE5aqd7qMGGtDpLUH1e2X8");
    expect(isEd25519DidKey(did)).toBe(true);
    expect(ed25519PublicKeyFromDidKey(did)).toEqual(publicKey);
  });

  it("rejects malformed or non-Ed25519 DIDs", () => {
    expect(ed25519PublicKeyFromDidKey("not-a-did")).toBeUndefined();
    expect(isEd25519DidKey("did:key:not-ed25519")).toBe(false);
  });

  it("signs and verifies payloads, and rejects tampered ones", async () => {
    const identity = await createDidIdentity();
    const signature = await signStringWithDidIdentity(identity, "tc-chat payload");

    expect(await verifyStringWithDid(identity.did, "tc-chat payload", signature)).toBe(true);
    expect(await verifyStringWithDid(identity.did, "tampered payload", signature)).toBe(false);
  });

  it("rejects a signature checked against a different DID", async () => {
    const identity = await createDidIdentity();
    const other = await createDidIdentity();
    const signature = await signStringWithDidIdentity(identity, "payload");

    expect(other.did).not.toBe(identity.did);
    expect(await verifyStringWithDid(other.did, "payload", signature)).toBe(false);
  });

  it("ensureDidIdentity persists the private key in localStorage and reuses it", async () => {
    const first = await ensureDidIdentity();
    const second = await ensureDidIdentity();
    expect(second.did).toBe(first.did);

    const stored = loadStoredDidIdentity();
    expect(stored?.did).toBe(first.did);
  });

  it("namespaces its localStorage key separately from tc-storage's identity", async () => {
    // tc-chat and tc-storage must not clobber each other's identity when run
    // against the same browser profile/origin.
    await ensureDidIdentity();
    expect(localStorage.getItem("tc-chat-did-identity-v1")).not.toBeNull();
    expect(localStorage.getItem("tc-storage-did-identity-v1")).toBeNull();
  });

  describe("ensureSharedDidIdentity", () => {
    it("adopts the shared identity when the shared store already has one, mirroring it locally", async () => {
      const backend = fakeBackend();
      const shared = await createDidIdentity();
      const cid = await backend.store(new TextEncoder().encode(JSON.stringify(shared)));
      localStorage.setItem("tc-shared-did-identity-cid-v1", cid);

      // A different local identity must be overridden by the shared one.
      const localOnly = await createDidIdentity();
      localStorage.setItem("tc-chat-did-identity-v1", JSON.stringify(localOnly));

      const resolved = await ensureSharedDidIdentity({ backend });

      expect(resolved.did).toBe(shared.did);
      expect(resolved.did).not.toBe(localOnly.did);
      const mirrored = loadStoredDidIdentity();
      expect(mirrored?.did).toBe(shared.did);
    });

    it("promotes the local mirror to the shared store when the shared store is empty", async () => {
      const backend = fakeBackend();
      const local = await ensureDidIdentity();

      const resolved = await ensureSharedDidIdentity({ backend });

      expect(resolved.did).toBe(local.did);
      const cid = localStorage.getItem("tc-shared-did-identity-cid-v1");
      expect(cid).not.toBeNull();
      const stored = await backend.retrieve(cid!);
      const parsed = JSON.parse(new TextDecoder().decode(stored)) as DidIdentity;
      expect(parsed.did).toBe(local.did);
    });

    it("mints and shares a new identity when neither the shared store nor the local mirror has one", async () => {
      const backend = fakeBackend();

      const resolved = await ensureSharedDidIdentity({ backend });

      expect(loadStoredDidIdentity()?.did).toBe(resolved.did);
      const cid = localStorage.getItem("tc-shared-did-identity-cid-v1");
      expect(cid).not.toBeNull();
      const stored = await backend.retrieve(cid!);
      const parsed = JSON.parse(new TextDecoder().decode(stored)) as DidIdentity;
      expect(parsed.did).toBe(resolved.did);
    });

    const failingBackend: SharedStorageBackend = {
      store: async () => { throw new Error("shared store unavailable"); },
      retrieve: async () => { throw new Error("shared store unavailable"); },
    };

    it("keeps the local identity when the shared backend throws", async () => {
      const local = await ensureDidIdentity();
      localStorage.setItem(pointerKey, "cid-0");
      expect(await ensureSharedDidIdentity({ backend: failingBackend })).toEqual(local);
      expect(localStorage.getItem(pointerKey)).toBe("cid-0");
    });

    it("mints nothing when the shared record cannot be read and there is no mirror", async () => {
      localStorage.setItem(pointerKey, "cid-0");
      await expect(ensureSharedDidIdentity({ backend: failingBackend })).rejects.toThrow();
      const damaged: SharedStorageBackend = { ...failingBackend, retrieve: async () => new Uint8Array([1]) };
      await expect(ensureSharedDidIdentity({ backend: damaged })).rejects.toThrow();
      expect(loadStoredDidIdentity()).toBeUndefined();
      expect(localStorage.getItem(pointerKey)).toBe("cid-0");
    });

    it.each([sharedIdentityKvPointer, "bafy-dummy", ` ${sharedIdentityKvPointer} `])(
      "neither mints nor writes when the pointer %j is left without a record or a mirror", async pointer => {
        const backend = { ...fakeBackend(), store: vi.fn(async () => "cid-new"), retire: vi.fn(async () => {}) };
        localStorage.setItem(pointerKey, pointer);
        const generateKey = vi.spyOn(crypto.subtle, "generateKey");
        try {
          for (let start = 0; start < 2; start++) {
            await expect(ensureSharedDidIdentity({ backend })).rejects.toThrow(SharedIdentityMissingError);
          }
          expect(generateKey).not.toHaveBeenCalled();
        } finally {
          generateKey.mockRestore();
        }
        expect(backend.store).not.toHaveBeenCalled();
        expect(backend.retire).not.toHaveBeenCalled();
        expect({ ...localStorage }).toEqual({ [pointerKey]: pointer });
      });

    it.each(["tc-chat", "tc-storage"])("publishes the mirror of %s again when the record is lost", async app => {
      const mirror = await createDidIdentity();
      localStorage.setItem(`${app}-did-identity-v1`, JSON.stringify(mirror));
      localStorage.setItem(pointerKey, sharedIdentityKvPointer);
      const backend = fakeBackend();
      expect(await ensureSharedDidIdentity({ backend })).toEqual(mirror);
      expect(loadStoredDidIdentity()).toEqual(mirror);
      expect(parseDidIdentity(new TextDecoder().decode(await backend.retrieve(localStorage.getItem(pointerKey)!)))).toEqual(mirror);
    });

    it.each(["", " "])("still mints when the pointer is %j", async pointer => {
      localStorage.setItem(pointerKey, pointer);
      expect(await ensureSharedDidIdentity({ backend: fakeBackend() })).toEqual(loadStoredDidIdentity());
    });

    it("adopts another app's mirror before minting a DID", async () => {
      const sibling = await createDidIdentity();
      localStorage.setItem("tc-storage-did-identity-v1", JSON.stringify(sibling));
      expect(await ensureSharedDidIdentity({ backend: fakeBackend() })).toEqual(sibling);
      expect(loadStoredDidIdentity()).toEqual(sibling);
    });

    it("finds a stored record although the pointer is missing", async () => {
      const shared = await createDidIdentity();
      await ensureDidIdentity();
      const backend = fakeBackend();
      backend.records.set(sharedIdentityKvPointer, new TextEncoder().encode(JSON.stringify(shared)));
      expect(await ensureSharedDidIdentity({ backend })).toEqual(shared);
      expect(localStorage.getItem(pointerKey)).toBe(sharedIdentityKvPointer);
    });

    it("follows the mirror when a replacement of the DID stopped before it was published", async () => {
      const backend = fakeBackend();
      backend.records.set(sharedIdentityKvPointer, new TextEncoder().encode(JSON.stringify(await createDidIdentity())));
      const replaced = await ensureDidIdentity();
      localStorage.setItem(pointerKey, "");
      expect(await ensureSharedDidIdentity({ backend })).toEqual(replaced);
      expect(parseDidIdentity(new TextDecoder().decode(await backend.retrieve(localStorage.getItem(pointerKey)!)))).toEqual(replaced);
    });

    it("gives parallel starts one DID", async () => {
      const backend = fakeBackend();
      const [a, b] = await Promise.all([ensureSharedDidIdentity({ backend }), ensureSharedDidIdentity({ backend })]);
      expect(a).toEqual(b);
      expect(backend.records.size).toBe(1);
    });
  });

  it("asks the resolver instead of minting a DID while there is no mirror", async () => {
    const shared = await createDidIdentity();
    setSharedIdentityResolver(async () => shared);
    try {
      expect(await ensureDidIdentity()).toEqual(shared);
      setSharedIdentityResolver(async () => { throw new Error("busy"); });
      await expect(ensureDidIdentity()).rejects.toThrow("busy");
      expect(loadStoredDidIdentity()).toBeUndefined();
    } finally {
      setSharedIdentityResolver(undefined);
    }
  });

  it.each(["the mirror", "the shared record"])("does not date %s without a creation time to today when saving it again", async source => {
    const { createdAt, ...undated } = await createDidIdentity();
    const backend = fakeBackend();
    if (source === "the mirror") localStorage.setItem("tc-chat-did-identity-v1", JSON.stringify(undated));
    else localStorage.setItem(pointerKey, await backend.store(new TextEncoder().encode(JSON.stringify(undated))));
    await ensureSharedDidIdentity({ backend });
    const expected = { ...undated, createdAt: "1970-01-01T00:00:00.000Z" };
    expect(JSON.parse(localStorage.getItem("tc-chat-did-identity-v1")!)).toEqual(expected);
    const shared = new TextDecoder().decode(await backend.retrieve(localStorage.getItem(pointerKey)!));
    expect(parseDidIdentity(shared)).toEqual(expected);
    expect(await ensureSharedDidIdentity({ backend })).toEqual(expected);
    // A recorded time stays as it is.
    expect(parseDidIdentity(JSON.stringify({ ...undated, createdAt }))).toEqual({ ...undated, createdAt });
  });
});
