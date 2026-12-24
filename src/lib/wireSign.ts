// Shared signing helpers for P2P wire messages (chat messages, project
// posts, ...), built on the ported tc-storage DID identity (see
// src/crypto/didIdentity.ts). A wire's `fromId` *is* the sender's did:key,
// and `signature` covers every other field, so a receiver can reject
// impersonated or tampered wires before they ever reach UI state or
// localStorage.
import {
  ensureDidIdentity,
  isEd25519DidKey,
  signStringWithDidIdentity,
  verifyStringWithDid,
} from "../crypto/didIdentity";
import { isEnvelopeV2, issuesEnvelopeV2, signEnvelopeV2, verifyEnvelopeV2 } from "./postEnvelope";

// Deterministic, key-sorted JSON with undefined fields dropped. Keys are
// compared by UTF-16 code unit, never with localeCompare: that follows the
// user's locale (Czech sorts "ch" after "h"), so peers would sign and verify
// different strings for the same wire.
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

function signingPayload(wire: Record<string, unknown>): string {
  const unsigned = { ...wire };
  delete unsigned.signature;
  return stableStringify(unsigned);
}

/** Signs every field of `fields` (except `signature`) with the local DID identity. */
export async function signWireFields(
  fields: Record<string, unknown> & { fromId: string },
): Promise<string> {
  const identity = await ensureDidIdentity();
  if (identity.did !== fields.fromId) {
    throw new Error("wire fromId does not match the local DID identity");
  }
  return signStringWithDidIdentity(identity, signingPayload(fields));
}

/**
 * Signs a post stream wire (post / reaction / edit / delete) and returns the
 * signed original to send and log: flat v1, or v2 when that is switched on.
 */
export async function signPostWire(
  fields: Record<string, unknown> & { type: string; id: string; roomId: string; fromId: string; timestamp: number },
): Promise<Record<string, unknown>> {
  if (!issuesEnvelopeV2()) return { ...fields, signature: await signWireFields(fields) };
  const identity = await ensureDidIdentity();
  if (identity.did !== fields.fromId) {
    throw new Error("wire fromId does not match the local DID identity");
  }
  return signEnvelopeV2(identity, fields);
}

/**
 * Verifies `wire.signature` against every other field, keyed by `wire.fromId`.
 * Takes the signed original (v1 or v2), not a view of a v2 envelope.
 */
export async function verifyWire(
  wire: Record<string, unknown> & { fromId?: unknown; signature?: unknown },
): Promise<boolean> {
  if (isEnvelopeV2(wire)) return verifyEnvelopeV2(wire);
  if (typeof wire.fromId !== "string" || typeof wire.signature !== "string") return false;
  if (!isEd25519DidKey(wire.fromId)) return false;
  try {
    return await verifyStringWithDid(wire.fromId, signingPayload(wire), wire.signature);
  } catch {
    return false;
  }
}
