// Copied verbatim from tc-storage/src/crypto/didIdentity.ts (WebCrypto
// Ed25519 + did:key derivation + base58btc + localStorage persistence) so
// the two apps share one identity implementation until it is extracted
// into a common package. Do not modify the logic here independently of the
// tc-storage source.
//
// The only intentional deviation is `identityKey`: it is namespaced per app
// (tc-chat vs tc-storage) so the two apps never read or clobber each
// other's persisted private key when run against the same origin/profile.
// The stored JSON schema itself is unchanged.
//
// ensureSharedDidIdentity() additionally adopts the shared cross-app DID
// (see tc-vrm-viewer's src/profile/didIdentity.ts, the canonical shared
// implementation): a pointer to the identity record is kept in the
// non app-namespaced `tc-shared-did-identity-cid-v1` localStorage key, so
// every tc-* app deployed under the same origin converges on one DID. The
// record holds the private key, so it lives in mistlib's local key-value store
// (see lib/identityStorage.ts), never in a CID-addressed block. tc-chat
// prefers the shared identity when present; otherwise it promotes its local
// identity to the shared store. A record that cannot be read is not a missing
// record: a new DID is minted only when no copy of an earlier one exists and
// no pointer says that there was one.
import { base64ToBytes, bytesToBase64, concatBytes, toArrayBuffer } from './cryptoEncoding'

export type PublicDidIdentity = {
  did: string
  method: 'did:key'
  keyType: 'Ed25519'
  publicKeyMultibase: string
  createdAt: string
}

export type DidIdentity = PublicDidIdentity & {
  privateKeyPkcs8: string
}

type JsonStorage = Pick<Storage, 'getItem' | 'setItem'>

export type SharedStorageBackend = {
  store(bytes: Uint8Array): Promise<string>
  /** Undefined only when there is no such record; for the identity, a failed read must throw. */
  retrieve(cid: string): Promise<Uint8Array | undefined>
  /** Keeps a copy of an identity that is about to be replaced. Must throw unless the copy can be read back. */
  retire?(json: string): Promise<void>
}

/** The pointer says that the apps share a DID, but neither the record nor a mirror of it is left. Nothing was written. */
export class SharedIdentityMissingError extends Error {
  constructor() {
    super('The key of the shared identity is missing')
    this.name = 'SharedIdentityMissingError'
  }
}

const identityKey = 'tc-chat-did-identity-v1'
/** Shared (non app-namespaced) localStorage key: sharedIdentityKvPointer, or the CID that earlier versions stored. */
export const sharedIdentityCidKey = 'tc-shared-did-identity-cid-v1'
/** mistlib key-value entry with the shared record; the same names as mistseed's. */
export const sharedIdentityKvKey = 'tc-shared-did-identity-v1'
export const sharedIdentityKvPointer = `kv:${sharedIdentityKvKey}`
/** Mirrors of the other apps on this origin, in the order in which mistseed adopts them. */
const siblingIdentityKeys = ['tc-linkai', 'tc-storage', 'tc-vrm-viewer', 'tc-news', 'tc-vrsns2', 'tc-town', 'tc-lingo']
  .map((app) => `${app}-did-identity-v1`)
/** For records without a creation time. The current time would make an old key look like a new one. */
const unknownCreatedAt = new Date(0).toISOString()
const jsonEncoder = new TextEncoder()
const jsonDecoder = new TextDecoder()
const ed25519Algorithm = { name: 'Ed25519' }
const ed25519PublicKeyMulticodec = new Uint8Array([0xed, 0x01])
const base58Alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const encoder = new TextEncoder()

export function loadStoredDidIdentity(storage: JsonStorage = localStorage): DidIdentity | undefined {
  try {
    return parseDidIdentity(storage.getItem(identityKey))
  } catch {
    return undefined // storage access denied
  }
}

export function parseDidIdentity(json: string | null | undefined): DidIdentity | undefined {
  try {
    const parsed = JSON.parse(json ?? '') as Partial<DidIdentity>
    if (
      parsed.method === 'did:key' &&
      parsed.keyType === 'Ed25519' &&
      typeof parsed.did === 'string' &&
      typeof parsed.publicKeyMultibase === 'string' &&
      typeof parsed.privateKeyPkcs8 === 'string' &&
      parsed.did === didKeyFromPublicKeyMultibase(parsed.publicKeyMultibase)
    ) {
      return {
        did: parsed.did,
        method: parsed.method,
        keyType: parsed.keyType,
        publicKeyMultibase: parsed.publicKeyMultibase,
        privateKeyPkcs8: parsed.privateKeyPkcs8,
        createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : unknownCreatedAt,
      }
    }
  } catch {
    // Ignore invalid or older identity payloads and mint a fresh DID when needed.
  }
  return undefined
}

let resolveShared: (() => Promise<DidIdentity>) | undefined

/** From then on, ensureDidIdentity() asks `resolve` instead of minting a DID that the other apps do not know. */
export function setSharedIdentityResolver(resolve: (() => Promise<DidIdentity>) | undefined): void {
  resolveShared = resolve
}

export async function ensureDidIdentity(storage: JsonStorage = localStorage): Promise<DidIdentity> {
  const stored = loadStoredDidIdentity(storage)
  if (stored) return stored
  if (resolveShared) return resolveShared()
  const identity = await createDidIdentity()
  storage.setItem(identityKey, JSON.stringify(identity))
  return identity
}

/**
 * Resolves the shared cross-app DID identity: the shared record first, then
 * this app's local mirror, then another app's mirror, then a freshly minted
 * identity. A new one is minted only without a pointer; with one, the shared
 * key was lost, and this throws SharedIdentityMissingError instead of giving
 * every app another DID. Mirrors the result locally and publishes it when nothing was shared.
 *
 * A local mirror of another identity may be the only copy of its key, so the
 * backend keeps a copy before the mirror is overwritten.
 *
 * When the shared record cannot be read, or that copy cannot be made, the
 * local mirror is used and nothing is written. Without a mirror it throws; try again later.
 */
export async function ensureSharedDidIdentity(options: {
  backend: SharedStorageBackend
  storage?: JsonStorage
}): Promise<DidIdentity> {
  const { backend, storage = localStorage } = options
  return exclusively(async () => {
    const local = loadStoredDidIdentity(storage)
    let shared: DidIdentity | undefined
    try {
      shared = await readSharedIdentity(backend, storage)
    } catch (error) {
      if (local) return local
      throw error
    }
    const identity = shared ?? local ?? siblingIdentity(storage) ?? (await mintSharedIdentity(storage))
    if (local && local.privateKeyPkcs8 !== identity.privateKeyPkcs8) {
      try {
        await backend.retire?.(JSON.stringify(local))
      } catch (error) {
        console.warn('tc-chat: failed to keep a copy of the replaced identity', error)
        return local
      }
    }
    storage.setItem(identityKey, JSON.stringify(identity))
    if (!shared) {
      try {
        storage.setItem(sharedIdentityCidKey, await backend.store(jsonEncoder.encode(JSON.stringify(identity))))
      } catch {
        // The mirror remains; publishing is retried on the next start.
      }
    }
    return identity
  })
}

async function mintSharedIdentity(storage: JsonStorage): Promise<DidIdentity> {
  if (storage.getItem(sharedIdentityCidKey)?.trim()) throw new SharedIdentityMissingError()
  return createDidIdentity()
}

/** One tab or app at a time, under the lock names that the sibling apps use, always in this order. */
export function exclusively<T>(work: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks
  if (!locks) return work()
  return locks.request(sharedIdentityKvKey, () => locks.request(sharedIdentityCidKey, work)) as Promise<T>
}

function siblingIdentity(storage: JsonStorage): DidIdentity | undefined {
  for (const key of siblingIdentityKeys) {
    const identity = parseDidIdentity(storage.getItem(key))
    if (identity) return identity
  }
  return undefined
}

async function readSharedIdentity(backend: SharedStorageBackend, storage: JsonStorage): Promise<DidIdentity | undefined> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const pointer = storage.getItem(sharedIdentityCidKey)
    // mistseed empties the pointer while it replaces the DID: the mirrors are then newer than the record.
    if (pointer === '' && (loadStoredDidIdentity(storage) ?? siblingIdentity(storage))) return undefined
    const bytes = await backend.retrieve(pointer?.trim() || sharedIdentityKvPointer)
    if (bytes) {
      const identity = parseDidIdentity(jsonDecoder.decode(bytes))
      if (!identity) throw new Error('The shared identity record is damaged')
      if (!pointer?.trim()) storage.setItem(sharedIdentityCidKey, sharedIdentityKvPointer)
      return identity
    }
    if (storage.getItem(sharedIdentityCidKey) === pointer) return undefined
    // Another app moved the record meanwhile.
  }
  throw new Error('The shared identity record keeps changing')
}

export async function createDidIdentity(): Promise<DidIdentity> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Web Crypto Ed25519 is not available')

  const keyPair = (await subtle.generateKey(ed25519Algorithm, true, ['sign', 'verify'])) as CryptoKeyPair
  const publicKeyRaw = new Uint8Array(await subtle.exportKey('raw', keyPair.publicKey))
  const privateKeyPkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', keyPair.privateKey))
  const publicKeyMultibase = publicKeyMultibaseFromEd25519(publicKeyRaw)
  return {
    did: didKeyFromPublicKeyMultibase(publicKeyMultibase),
    method: 'did:key',
    keyType: 'Ed25519',
    publicKeyMultibase,
    privateKeyPkcs8: bytesToBase64(privateKeyPkcs8),
    createdAt: new Date().toISOString(),
  }
}

export function publicDidIdentity(identity: DidIdentity): PublicDidIdentity {
  return {
    did: identity.did,
    method: identity.method,
    keyType: identity.keyType,
    publicKeyMultibase: identity.publicKeyMultibase,
    createdAt: identity.createdAt,
  }
}

/** Whether the private key belongs to the DID. */
export async function ownsDid(identity: DidIdentity): Promise<boolean> {
  try {
    return await verifyStringWithDid(identity.did, identity.did, await signStringWithDidIdentity(identity, identity.did))
  } catch {
    return false
  }
}

export async function signStringWithDidIdentity(identity: DidIdentity, payload: string): Promise<string> {
  const privateKey = await globalThis.crypto.subtle.importKey(
    'pkcs8',
    toArrayBuffer(base64ToBytes(identity.privateKeyPkcs8)),
    ed25519Algorithm,
    false,
    ['sign'],
  )
  const signature = new Uint8Array(await globalThis.crypto.subtle.sign(ed25519Algorithm, privateKey, encoder.encode(payload)))
  return toBase64Url(bytesToBase64(signature))
}

export async function verifyStringWithDid(did: string, payload: string, signature: string): Promise<boolean> {
  const publicKeyRaw = ed25519PublicKeyFromDidKey(did)
  if (!publicKeyRaw) return false
  const publicKey = await globalThis.crypto.subtle.importKey('raw', toArrayBuffer(publicKeyRaw), ed25519Algorithm, false, ['verify'])
  return globalThis.crypto.subtle.verify(ed25519Algorithm, publicKey, toArrayBuffer(base64ToBytes(fromBase64Url(signature))), encoder.encode(payload))
}

export function publicKeyMultibaseFromEd25519(publicKeyRaw: Uint8Array): string {
  if (publicKeyRaw.length !== 32) throw new Error('Ed25519 public key must be 32 bytes')
  return `z${encodeBase58(concatBytes(ed25519PublicKeyMulticodec, publicKeyRaw))}`
}

export function didKeyFromEd25519PublicKey(publicKeyRaw: Uint8Array): string {
  return didKeyFromPublicKeyMultibase(publicKeyMultibaseFromEd25519(publicKeyRaw))
}

export function didKeyFromPublicKeyMultibase(publicKeyMultibase: string): string {
  ed25519PublicKeyFromMultibase(publicKeyMultibase)
  return `did:key:${publicKeyMultibase}`
}

export function ed25519PublicKeyFromDidKey(did: string): Uint8Array | undefined {
  if (!did.startsWith('did:key:')) return undefined
  try {
    return ed25519PublicKeyFromMultibase(did.slice('did:key:'.length))
  } catch {
    return undefined
  }
}

export function isEd25519DidKey(did: string): boolean {
  return ed25519PublicKeyFromDidKey(did) !== undefined
}

function ed25519PublicKeyFromMultibase(publicKeyMultibase: string): Uint8Array {
  if (!publicKeyMultibase.startsWith('z')) throw new Error('DID key must use base58btc multibase')
  const bytes = decodeBase58(publicKeyMultibase.slice(1))
  if (bytes.length !== 34 || bytes[0] !== ed25519PublicKeyMulticodec[0] || bytes[1] !== ed25519PublicKeyMulticodec[1]) {
    throw new Error('DID key is not an Ed25519 public key')
  }
  return bytes.slice(2)
}

function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  let leadingZeroCount = 0
  while (leadingZeroCount < bytes.length && bytes[leadingZeroCount] === 0) leadingZeroCount += 1
  if (leadingZeroCount === bytes.length) return base58Alphabet[0].repeat(leadingZeroCount)

  const digits = [0]
  for (let byteIndex = leadingZeroCount; byteIndex < bytes.length; byteIndex += 1) {
    const byte = bytes[byteIndex]
    let carry = byte
    for (let index = 0; index < digits.length; index += 1) {
      const value = digits[index] * 256 + carry
      digits[index] = value % 58
      carry = Math.floor(value / 58)
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = Math.floor(carry / 58)
    }
  }
  return base58Alphabet[0].repeat(leadingZeroCount) + digits.reverse().map((digit) => base58Alphabet[digit]).join('')
}

function decodeBase58(value: string): Uint8Array {
  if (!value) return new Uint8Array()
  let leadingZeroCount = 0
  while (leadingZeroCount < value.length && value[leadingZeroCount] === base58Alphabet[0]) leadingZeroCount += 1
  if (leadingZeroCount === value.length) return new Uint8Array(leadingZeroCount)

  const bytes = [0]
  for (let charIndex = leadingZeroCount; charIndex < value.length; charIndex += 1) {
    const char = value[charIndex]
    const digit = base58Alphabet.indexOf(char)
    if (digit < 0) throw new Error('Invalid base58btc character')
    let carry = digit
    for (let index = 0; index < bytes.length; index += 1) {
      const next = bytes[index] * 58 + carry
      bytes[index] = next & 0xff
      carry = next >> 8
    }
    while (carry > 0) {
      bytes.push(carry & 0xff)
      carry >>= 8
    }
  }
  return new Uint8Array([...new Uint8Array(leadingZeroCount), ...bytes.reverse()])
}

function toBase64Url(value: string): string {
  return value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(value: string): string {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  return base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
}
