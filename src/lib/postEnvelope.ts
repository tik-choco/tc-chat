// Signed Envelope v2 form of the post stream wires (post / reaction / edit /
// delete). Each one is an immutable `record`: they are stored and replayed by
// peers other than the author, so the freshness-checked `peer` kind can't be
// used. A record has no room field, so the room is carried by `collection` and
// must be compared with the room the record actually arrived in.
//
// The signed original is what gets logged, replayed and escrowed. The rest of
// the app reads the flat "view" built here, which has the v1 field names.
// The mapping is documented in docs/wire-formats.md.
import { RECORD_FUTURE_SKEW_MS, signEnvelope, verifyEnvelope, type RecordEnvelopeV2 } from "@tik-choco/mistseed/envelope";
import type { DidIdentity } from "../crypto/didIdentity";

type Wire = Record<string, unknown>;

const POST_TYPES: ReadonlySet<unknown> = new Set([
  "tc-chat:post", "tc-chat:reaction", "tc-chat:post-edit", "tc-chat:post-delete",
]);
const COLLECTION_PREFIX = "tc-chat:room:";
/** View fields taken from the envelope itself; a body must not restate them. */
const ENVELOPE_FIELDS = ["type", "id", "roomId", "fromId", "timestamp", "signature"];

/**
 * Whether newly created posts are signed as v2. Off by default: a mistl chat
 * relay without v2 support drops them, and older tc-chat tabs neither show
 * them nor accept an escrow checkpoint containing them. Receiving v2 is
 * always on, so this can be flipped once those are updated.
 */
export function issuesEnvelopeV2(): boolean {
  return import.meta.env.VITE_POST_ENVELOPE_V2 === "1";
}

/** Anything claiming v2. Such a wire is never retried under the v1 rules. */
export function isEnvelopeV2(wire: Wire): boolean {
  return wire.v === 2;
}

/**
 * Flat view of a stored or received wire, without checking the signature or
 * the room. v1 wires are returned as they are; null means a malformed v2 one.
 */
export function wireView(wire: Wire): Wire | null {
  if (!isEnvelopeV2(wire)) return wire;
  const { body, collection } = wire;
  if (wire.kind !== "record" || !POST_TYPES.has(wire.type) || wire.op !== "put" || wire.rev !== 1 ||
      typeof collection !== "string" || !collection.startsWith(COLLECTION_PREFIX) ||
      !body || typeof body !== "object" || Array.isArray(body) ||
      ENVELOPE_FIELDS.some((key) => Object.hasOwn(body, key))) return null;
  return {
    ...body,
    type: wire.type,
    id: wire.recordId,
    roomId: collection.slice(COLLECTION_PREFIX.length),
    fromId: wire.fromId,
    timestamp: wire.ts,
    signature: wire.signature,
  };
}

/**
 * View of a wire that arrived in `roomId`, or null when it is malformed or was
 * signed for another room (or, for v2, dated in the future). v1 wires from before `roomId` was signed can't be
 * checked: they stay readable, marked by {@link isRoomUnverified}.
 */
export function wireViewInRoom(wire: unknown, roomId: string): Wire | null {
  if (!wire || typeof wire !== "object" || Array.isArray(wire)) return null;
  const view = wireView(wire as Wire);
  if (isEnvelopeV2(wire as Wire) && !((view?.timestamp as number) <= Date.now() + RECORD_FUTURE_SKEW_MS)) return null;
  return view && (view.roomId === undefined || view.roomId === roomId) ? view : null;
}

/** True when the author's signature doesn't say which room the wire is for. */
export function isRoomUnverified(view: Wire): boolean {
  return view.roomId === undefined;
}

/** Signs flat v1-named fields as a v2 record. */
export async function signEnvelopeV2(identity: DidIdentity, fields: Wire): Promise<RecordEnvelopeV2> {
  const body = Object.fromEntries(Object.entries(fields)
    .filter(([key, value]) => value !== undefined && !ENVELOPE_FIELDS.includes(key)));
  return signEnvelope(identity, {
    kind: "record",
    type: fields.type as string,
    collection: COLLECTION_PREFIX + (fields.roomId as string),
    recordId: fields.id as string,
    rev: 1,
    op: "put",
    ts: fields.timestamp as number,
    body: body as RecordEnvelopeV2["body"],
  });
}

/**
 * Verifies the v2 signature (and any delegation). Like v1 verification this is
 * about authenticity only, so the clock check is anchored to the record's own
 * time: stored history must not become invalid when the device clock is wrong.
 */
export async function verifyEnvelopeV2(wire: Wire): Promise<boolean> {
  if (!wireView(wire)) return false;
  const now = typeof wire.ts === "number" ? wire.ts : undefined;
  return (await verifyEnvelope(JSON.stringify(wire), { channel: "record", now })).ok;
}
