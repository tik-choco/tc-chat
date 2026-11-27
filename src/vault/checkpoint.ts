import { stableStringify } from "../escrow/head";
import { isAiEffort, type AiConversation, type AiMessage, type ModelRefV1 } from "../lib/aiChatTypes";
import { PERSONAL_ATTACHMENT_STORAGE_NAME, type PersonalNote } from "../lib/personalNotesStore";
import type { PersonalEvent } from "../lib/personalCalendarStore";
import {
  compareStrings, emptyTombstones, isModificationTime, isObject, isPersonalId, isTombstones, mergeTombstones,
  type PersonalTombstones,
} from "./tombstones";

export const APP = "tc-chat-personal";
export const SCHEMA = "tc-chat/personal-checkpoint/1";
export const MAX_PLAINTEXT = 30 * 1024 * 1024;
export const MAX_ATTACHMENT = 2 * 1024 * 1024;
export const MAX_ATTACHMENTS = 20 * 1024 * 1024;
export const CIPHER_OVERHEAD = 28;
const MAX_RECORDS = 10_000;
const MAX_CONVERSATIONS = 5_000;
const MAX_MESSAGES = 20_000;
const MAX_TOTAL_MESSAGES = 100_000;

export const omissionReasons = ["too-large", "budget", "unavailable", "cid-mismatch"] as const;
export type OmissionReason = typeof omissionReasons[number];
export interface AttachmentOmission { cid: string; reason: OmissionReason }
export interface PersonalBlob { cid: string; name: string; bytes: string }
export interface PersonalCheckpoint {
  v: 1;
  app: typeof APP;
  notes: PersonalNote[];
  events: PersonalEvent[];
  ai: AiConversation[];
  tombstones: PersonalTombstones;
  blobs: PersonalBlob[];
  omitted: AttachmentOmission[];
}

export function emptyCheckpoint(): PersonalCheckpoint {
  return { v: 1, app: APP, notes: [], events: [], ai: [], tombstones: emptyTombstones(), blobs: [], omitted: [] };
}

function only(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return isObject(value) && Object.keys(value).every((key) => fields.includes(key));
}

function text(value: unknown, max = MAX_PLAINTEXT): value is string {
  return typeof value === "string" && value.length <= max;
}

function optional<T>(value: unknown, valid: (v: unknown) => v is T): boolean {
  return value === undefined || valid(value);
}

function cid(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,1024}$/.test(value);
}

/** Validates standard, canonical base64 and returns its raw byte length. */
export function base64Size(value: unknown, max: number): number {
  if (typeof value !== "string" || value.length % 4 || value.length > Math.ceil(max / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return -1;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (padding === 2 && !"AQgw".includes(value[value.length - 3])) return -1;
  if (padding === 1 && !"AEIMQUYcgkosw048".includes(value[value.length - 2])) return -1;
  const size = value.length / 4 * 3 - padding;
  return size <= max ? size : -1;
}

const noteFields = ["id", "kind", "text", "cid", "enc", "mimeType", "fileName", "fileSize", "createdAt", "editedAt"];
function isNote(value: unknown): value is PersonalNote {
  if (!only(value, noteFields) || !isPersonalId(value.id) || !isModificationTime(value.createdAt) ||
      !optional(value.editedAt, isModificationTime) || !optional(value.text, text)) return false;
  if (value.kind === "text") {
    return typeof value.text === "string" && value.text.length > 0 && value.cid === undefined &&
      value.enc === undefined && value.mimeType === undefined && value.fileName === undefined && value.fileSize === undefined;
  }
  return (value.kind === "media" || value.kind === "file") && cid(value.cid) &&
    only(value.enc, ["v", "alg", "key"]) && value.enc.v === 1 && value.enc.alg === "A256GCM" &&
    base64Size(value.enc.key, 32) === 32 && optional(value.mimeType, (x): x is string => text(x, 1024)) &&
    optional(value.fileName, (x): x is string => text(x, 8192)) && optional(value.fileSize, isModificationTime);
}

function calendarTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15;
}

function isEvent(value: unknown): value is PersonalEvent {
  return only(value, ["id", "title", "startsAt", "endsAt", "notes", "createdAt", "updatedAt"]) &&
    isPersonalId(value.id) && text(value.title) && calendarTime(value.startsAt) &&
    optional(value.endsAt, calendarTime) && optional(value.notes, text) &&
    isModificationTime(value.createdAt) && optional(value.updatedAt, isModificationTime);
}

function isModel(value: unknown): value is ModelRefV1 {
  return only(value, ["providerId", "model"]) && text(value.providerId, 8192) && text(value.model, 8192);
}

function isMessage(value: unknown): value is AiMessage {
  return only(value, ["id", "role", "content", "createdAt", "editedAt", "model", "effort", "error", "stopped"]) &&
    isPersonalId(value.id) && (value.role === "user" || value.role === "assistant") && text(value.content) &&
    isModificationTime(value.createdAt) && optional(value.editedAt, isModificationTime) &&
    optional(value.model, isModel) && optional(value.effort, isAiEffort) && optional(value.error, text) &&
    (value.stopped === undefined || typeof value.stopped === "boolean");
}

function records<T extends { id: string }>(value: unknown, max: number, valid: (v: unknown) => v is T): value is T[] {
  if (!Array.isArray(value) || value.length > max) return false;
  const ids = new Set<string>();
  for (const item of value) {
    if (!valid(item) || ids.has(item.id)) return false;
    ids.add(item.id);
  }
  return true;
}

export function isVaultConversation(value: unknown): value is AiConversation {
  return only(value, ["id", "title", "createdAt", "updatedAt", "effort", "model", "temporary", "messages"]) &&
    isPersonalId(value.id) && text(value.title) && isModificationTime(value.createdAt) &&
    isModificationTime(value.updatedAt) && isAiEffort(value.effort) && optional(value.model, isModel) &&
    (value.temporary === undefined || value.temporary === false) && records(value.messages, MAX_MESSAGES, isMessage);
}

export function validatePersonalRecords(data: Pick<PersonalCheckpoint, "notes" | "events" | "ai">): void {
  if (!records(data.notes, MAX_RECORDS, isNote)) throw new Error("Invalid personal notes");
  if (!records(data.events, MAX_RECORDS, isEvent)) throw new Error("Invalid personal events");
  if (!records(data.ai, MAX_CONVERSATIONS, isVaultConversation) ||
      data.ai.reduce((total, conv) => total + conv.messages.length, 0) > MAX_TOTAL_MESSAGES) {
    throw new Error("Invalid AI conversations");
  }
}

export function parseCheckpoint(bytes: Uint8Array): PersonalCheckpoint {
  if (bytes.byteLength > MAX_PLAINTEXT) throw new Error("Personal checkpoint exceeds plaintext limit");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!only(value, ["v", "app", "notes", "events", "ai", "tombstones", "blobs", "omitted"]) ||
      value.v !== 1 || value.app !== APP || !Array.isArray(value.notes) || !Array.isArray(value.events) ||
      !Array.isArray(value.ai) || !isTombstones(value.tombstones) || !Array.isArray(value.blobs) ||
      !Array.isArray(value.omitted) || value.blobs.length + value.omitted.length > MAX_RECORDS) {
    throw new Error("Invalid personal checkpoint");
  }
  validatePersonalRecords({ notes: value.notes, events: value.events, ai: value.ai });
  const referenced = new Set<string>();
  const sizes = new Map<string, number>();
  for (const { cid, fileSize } of value.notes as PersonalNote[]) {
    if (!cid) continue;
    referenced.add(cid);
    if (fileSize === undefined) continue;
    const size = fileSize + CIPHER_OVERHEAD;
    if (sizes.has(cid) && sizes.get(cid) !== size) throw new Error("Conflicting personal attachment sizes");
    sizes.set(cid, size);
  }
  let total = 0;
  for (const blob of value.blobs) {
    if (!only(blob, ["cid", "name", "bytes"]) || !cid(blob.cid) || !referenced.delete(blob.cid) ||
        blob.name !== PERSONAL_ATTACHMENT_STORAGE_NAME) throw new Error("Invalid personal attachment");
    const size = base64Size(blob.bytes, MAX_ATTACHMENT);
    total += size;
    if (size < CIPHER_OVERHEAD || total > MAX_ATTACHMENTS || (sizes.has(blob.cid) && sizes.get(blob.cid) !== size)) {
      throw new Error("Invalid personal attachment size");
    }
  }
  for (const omitted of value.omitted) {
    if (!only(omitted, ["cid", "reason"]) || !cid(omitted.cid) || !referenced.delete(omitted.cid) ||
        !omissionReasons.some((reason) => reason === omitted.reason)) throw new Error("Invalid personal omission");
  }
  if (referenced.size) throw new Error("Missing personal attachment metadata");
  return value as unknown as PersonalCheckpoint;
}

export function encodeCheckpoint(checkpoint: PersonalCheckpoint): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(checkpoint));
}

function mergeRecords<T extends { id: string }>(
  a: T[], b: T[], tombstones: Record<string, number> | undefined, modifiedAt: (record: T) => number,
  order: (a: T, b: T) => number = () => 0,
): T[] {
  const records = new Map<string, T>();
  for (const record of [...a, ...b]) {
    const at = modifiedAt(record);
    if (tombstones && Object.hasOwn(tombstones, record.id) && tombstones[record.id] >= at) continue;
    const previous = records.get(record.id);
    if (!previous || at > modifiedAt(previous) ||
        (record !== previous && at === modifiedAt(previous) && stableStringify(record) > stableStringify(previous))) {
      records.set(record.id, record);
    }
  }
  return [...records.values()].sort((a, b) => order(a, b) || compareStrings(a.id, b.id));
}

/** Equal timestamps use canonical record order so every device chooses the same winner. */
export function mergeCheckpoints(a: PersonalCheckpoint, b: PersonalCheckpoint): PersonalCheckpoint {
  const tombstones = mergeTombstones(a.tombstones, b.tombstones);
  return {
    v: 1, app: APP, tombstones,
    notes: mergeRecords(a.notes, b.notes, tombstones.notes, (note) => note.editedAt ?? note.createdAt,
      (a, b) => a.createdAt - b.createdAt),
    events: mergeRecords(a.events, b.events, tombstones.events, (event) => event.updatedAt ?? event.createdAt,
      (a, b) => a.createdAt - b.createdAt),
    ai: mergeRecords(a.ai, b.ai, tombstones.ai, (conv) => conv.updatedAt, (a, b) => b.updatedAt - a.updatedAt),
    blobs: mergeByCid(a.blobs, b.blobs),
    omitted: mergeByCid(a.omitted, b.omitted),
  };
}

function mergeByCid<T extends { cid: string }>(a: T[], b: T[]): T[] {
  const records = new Map<string, T>();
  for (const record of [...a, ...b]) {
    const previous = records.get(record.cid);
    if (!previous || (record !== previous && stableStringify(record) > stableStringify(previous))) records.set(record.cid, record);
  }
  return [...records.values()].sort((a, b) => compareStrings(a.cid, b.cid));
}
