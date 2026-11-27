import { useEffect, useState } from "preact/hooks";
import { getNode } from "../lib/mistClient";
import {
  addPersonalEvent,
  loadPersonalEvents,
  removePersonalEvent,
  updatePersonalEvent,
  type PersonalEvent,
} from "../lib/personalCalendarStore";
import { subscribePersonalData } from "../vault/personalDataEvents";

export function usePersonalEvents() {
  const [events, setEvents] = useState<PersonalEvent[]>([]);

  // Personal events live in mistlib's OPFS KV store, which needs the wasm
  // runtime initialized first (see getNode()) — so, unlike the old
  // localStorage-backed version, the initial load is async.
  useEffect(() => {
    let cancelled = false;
    async function reload() {
      try {
        await getNode();
      } catch {
        // Fall through and try the KV read anyway; it'll just fail below.
      }
      const loaded = await loadPersonalEvents();
      if (!cancelled) setEvents(loaded);
    }
    const unsubscribe = subscribePersonalData(({ kind, source }) => {
      if (kind === "events" && source === "restore") void reload();
    });
    void reload();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  async function mutate(operation: () => Promise<PersonalEvent[]>) {
    try {
      setEvents(await operation());
    } catch (error) {
      console.warn("tc-chat: personal event operation failed", error);
    }
  }

  return {
    events,
    addEvent: (input: Parameters<typeof addPersonalEvent>[0]) => mutate(() => addPersonalEvent(input)),
    editEvent: (id: string, patch: Parameters<typeof updatePersonalEvent>[1]) => mutate(() => updatePersonalEvent(id, patch)),
    removeEvent: (id: string) => mutate(() => removePersonalEvent(id)),
  };
}
