import type { PersonalDataKind } from "./personalDataEvents";

export type PersonalTombstones = Record<PersonalDataKind, Record<string, number>>;
export const MAX_TOMBSTONES = 5000;
const MAX_AGE = 365 * 24 * 60 * 60 * 1000;
const KEY = "tc-chat:personal-vault:tombstones:v1";
export const personalDataKinds = ["notes", "events", "ai"] as const;

export function emptyTombstones(): PersonalTombstones {
  return { notes: {}, events: {}, ai: {} };
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPersonalId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

export function isModificationTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isTombstones(value: unknown): value is PersonalTombstones {
  if (!isObject(value) || Object.keys(value).length !== personalDataKinds.length) return false;
  let count = 0;
  return personalDataKinds.every((kind) => {
    const group = value[kind];
    if (!isObject(group)) return false;
    const entries = Object.entries(group);
    count += entries.length;
    return count <= MAX_TOMBSTONES && entries.every(([id, at]) => isPersonalId(id) && isModificationTime(at));
  });
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function mergeTombstones(a: PersonalTombstones, b: PersonalTombstones): PersonalTombstones {
  const merged = emptyTombstones();
  for (const kind of personalDataKinds) {
    const entries = new Map(Object.entries(a[kind]));
    for (const [id, at] of Object.entries(b[kind])) entries.set(id, Math.max(entries.get(id) ?? 0, at));
    merged[kind] = Object.fromEntries([...entries].sort(([a], [b]) => compareStrings(a, b)));
  }
  return merged;
}

export function retainTombstones(all: PersonalTombstones, now = Date.now()): PersonalTombstones {
  const entries = personalDataKinds.flatMap((kind) =>
    Object.entries(all[kind]).flatMap(([id, at]) => at >= now - MAX_AGE ? [{ kind, id, at }] : []),
  );
  entries.sort((a, b) => b.at - a.at || compareStrings(a.kind, b.kind) || compareStrings(a.id, b.id));
  const kept = entries.slice(0, MAX_TOMBSTONES);
  return {
    notes: Object.fromEntries(kept.filter((x) => x.kind === "notes").map((x) => [x.id, x.at])),
    events: Object.fromEntries(kept.filter((x) => x.kind === "events").map((x) => [x.id, x.at])),
    ai: Object.fromEntries(kept.filter((x) => x.kind === "ai").map((x) => [x.id, x.at])),
  };
}

// Keep failed writes available for retry in this page. A failed read aborts
// vault cycles rather than treating possibly durable deletions as absent.
let pending = emptyTombstones();

function readStored(): PersonalTombstones {
  const raw = localStorage.getItem(KEY);
  if (raw === null) return emptyTombstones();
  const parsed: unknown = JSON.parse(raw);
  if (!isTombstones(parsed)) throw new Error("Invalid personal tombstones");
  return parsed;
}

/** Call inside the personal data lock. */
export function loadPersonalTombstones(): PersonalTombstones {
  return retainTombstones(mergeTombstones(readStored(), pending));
}

/** Call inside the personal data lock. Keep local mutations usable if persistence fails. */
export function persistPersonalTombstones(tombstones: PersonalTombstones): void {
  pending = retainTombstones(mergeTombstones(pending, tombstones));
  try {
    const stored = readStored();
    const next = retainTombstones(mergeTombstones(stored, pending));
    if (JSON.stringify(stored) !== JSON.stringify(next)) localStorage.setItem(KEY, JSON.stringify(next));
    pending = emptyTombstones();
  } catch {
    // The memory copy still participates in this page's next vault cycle.
  }
}

export function recordPersonalDeletion(kind: PersonalDataKind, id: string, modifiedAt: number): void {
  const data = emptyTombstones();
  data[kind] = { [id]: Math.max(Date.now(), modifiedAt) };
  persistPersonalTombstones(data);
}
