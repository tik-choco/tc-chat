// Local-only persistence for the personal calendar — unlike the room
// calendar (see chatStore.ts's "calendar" surface), these events are never
// broadcast to any room's swarm; they exist purely on this device and are
// invisible to anyone else.
//
// This is unbounded, ever-growing user content (free-text notes, no natural
// cap to enforce), so it's backed by mistlib's OPFS KV (storage_kv_set/
// storage_kv_get) rather than localStorage — see mistClient.ts. Earlier
// versions of the app kept this same data at the same key in localStorage;
// migrateLegacy() moves it into the KV store once, on first load after
// upgrading, and only clears the old copy once the move has actually landed.
import { newId } from "./util";
import { stableStringify } from "../escrow/head";
import { storage_kv_set, storage_kv_get } from "./mistClient";
import { notifyPersonalData, withPersonalDataLock } from "../vault/personalDataEvents";
import { recordPersonalDeletion } from "../vault/tombstones";

export interface PersonalEvent {
  id: string;
  title: string;
  startsAt: number;
  endsAt?: number;
  notes?: string;
  createdAt: number;
  updatedAt?: number;
}

const KEY = "tc-chat:personal-events";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export class PersonalEventsUnavailable extends Error {
  constructor() {
    super("personalCalendarStore: storage unavailable");
    this.name = "PersonalEventsUnavailable";
  }
}

function parseEvents(raw: string): PersonalEvent[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new PersonalEventsUnavailable();
  return parsed as PersonalEvent[];
}

/**
 * One-time migration: if the KV store has nothing yet but a legacy
 * localStorage copy exists, move it over. The old key is only removed after
 * the KV write succeeds, so a failed migration (e.g. mistlib not ready yet)
 * leaves the legacy data intact for the next attempt instead of losing it.
 */
async function migrateLegacy(legacy: PersonalEvent[]): Promise<void> {
  try {
    await storage_kv_set(KEY, encoder.encode(JSON.stringify(legacy)));
    localStorage.removeItem(KEY);
  } catch (error) {
    console.warn("tc-chat: failed to migrate personal events to OPFS storage", error);
  }
}

/** A failed KV read must never fall back to a stale legacy copy. Caller holds the data lock. */
export async function readPersonalEvents(migrate = true): Promise<PersonalEvent[]> {
  try {
    const bytes = await storage_kv_get(KEY);
    if (bytes) return parseEvents(decoder.decode(bytes));
    const raw = localStorage.getItem(KEY);
    if (raw === null) return [];
    const legacy = parseEvents(raw);
    if (migrate) await migrateLegacy(legacy);
    return legacy;
  } catch {
    throw new PersonalEventsUnavailable();
  }
}

export async function loadPersonalEvents(): Promise<PersonalEvent[]> {
  try {
    return await withPersonalDataLock(readPersonalEvents);
  } catch (error) {
    console.warn("tc-chat: failed to load personal events", error);
    return [];
  }
}

async function writeEvents(events: PersonalEvent[]): Promise<void> {
  await storage_kv_set(KEY, encoder.encode(JSON.stringify(events)));
}

/** The vault calls this with a fresh snapshot while holding the personal data lock. */
export async function restorePersonalEvents(previous: PersonalEvent[], next: PersonalEvent[]): Promise<void> {
  if (stableStringify(previous) === stableStringify(next)) return;
  await writeEvents(next);
  notifyPersonalData("events", "restore");
}

export async function addPersonalEvent(
  input: Omit<PersonalEvent, "id" | "createdAt" | "updatedAt">,
): Promise<PersonalEvent[]> {
  return withPersonalDataLock(async () => {
    const events = await readPersonalEvents();
    const now = Date.now();
    const next = [...events, { ...input, id: newId(), createdAt: now, updatedAt: now }];
    await writeEvents(next);
    notifyPersonalData("events", "local");
    return next;
  });
}

export async function updatePersonalEvent(
  id: string,
  patch: Partial<Omit<PersonalEvent, "id" | "createdAt" | "updatedAt">>,
): Promise<PersonalEvent[]> {
  return withPersonalDataLock(async () => {
    const events = await readPersonalEvents();
    if (!events.some((event) => event.id === id)) return events;
    const next = events.map((event) => event.id === id
      ? { ...event, ...patch, updatedAt: Math.max(Date.now(), (event.updatedAt ?? event.createdAt) + 1) }
      : event);
    await writeEvents(next);
    notifyPersonalData("events", "local");
    return next;
  });
}

export async function removePersonalEvent(id: string): Promise<PersonalEvent[]> {
  return withPersonalDataLock(async () => {
    const events = await readPersonalEvents();
    const target = events.find((event) => event.id === id);
    if (!target) return events;
    const next = events.filter((event) => event.id !== id);
    await writeEvents(next);
    recordPersonalDeletion("events", id, target.updatedAt ?? target.createdAt);
    notifyPersonalData("events", "local");
    return next;
  });
}
