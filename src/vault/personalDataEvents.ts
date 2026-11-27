export type PersonalDataKind = "notes" | "events" | "ai";
type Change = { kind: PersonalDataKind; source: "local" | "restore" };
const listeners = new Set<(change: Change) => void>();

export function subscribePersonalData(listener: (change: Change) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyPersonalData(kind: PersonalDataKind, source: Change["source"]): void {
  for (const listener of listeners) listener({ kind, source });
}

let queue = Promise.resolve();

/** Serialize snapshots, restores and store mutations, including across tabs where supported. */
export function withPersonalDataLock<T>(operation: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request("tc-chat:personal-data:v1", operation);
  }
  const result = queue.then(operation);
  queue = result.then(() => undefined, () => undefined);
  return result;
}
