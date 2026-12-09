// Publishes tc-chat's MCP tools to a paired mistl (see agentTools/). Lives in
// App rather than the settings panel so the connection and its confirmation
// prompt outlast the panel. Off until the user turns it on.
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { Provider, ProviderStatus } from "@tik-choco/mistlib-mcp";
import type { ChatToolActions } from "../agentTools/tools";

const ENABLED_KEY = "tc-chat:agent-tools-enabled";

export type AgentToolsError = "startup" | "code" | "connection" | "unpair";

export interface PostRequest {
  args: Record<string, unknown>;
  answer: (allow: boolean) => void;
}

// How the SDK words a rejected, expired or unanswered pairing code.
const CODE_FAILURES = ["invalid pairing code", "Provider ticket expired", "Provider operation cancelled"];

export function useAgentTools(ready: boolean, actions: ChatToolActions) {
  const [enabled, setEnabledState] = useState(() => localStorage.getItem(ENABLED_KEY) === "true");
  const [provider, setProvider] = useState<Provider | null>(null);
  const [status, setStatus] = useState<ProviderStatus>({ state: "unpaired" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AgentToolsError | null>(null);
  const [request, setRequest] = useState<PostRequest | null>(null);
  const latest = useRef(actions);
  latest.current = actions;

  useEffect(() => {
    if (!enabled || !ready) return;
    let disposed = false;
    let instance: Provider | undefined;
    let unsubscribe: (() => void) | undefined;
    let pending: ((allow: boolean) => void) | undefined;
    // Loaded on demand: the SDK brings a schema compiler and a Noise WASM
    // module that most sessions never need.
    import("../agentTools/provider").then(({ startAgentTools }) => {
      if (disposed) return;
      instance = startAgentTools({
        room: () => latest.current.room(),
        post: (...args) => latest.current.post(...args),
      }, ({ arguments: args, signal }) => new Promise<boolean>((resolve) => {
        if (disposed || pending || signal.aborted) return resolve(false);
        const onAbort = () => answer(false);
        const answer = (allow: boolean) => {
          if (pending !== answer) return;
          pending = undefined;
          signal.removeEventListener("abort", onAbort);
          setRequest(null);
          resolve(allow && !signal.aborted);
        };
        pending = answer;
        signal.addEventListener("abort", onAbort, { once: true });
        setRequest({ args, answer });
      }));
      setProvider(instance);
      setStatus(instance.status);
      unsubscribe = instance.onStatus(setStatus);
    }).catch((cause) => {
      console.error("failed to start agent tools", cause);
      if (!disposed) setError("startup");
    });
    return () => {
      disposed = true;
      pending?.(false);
      unsubscribe?.();
      setProvider(null);
      setStatus({ state: "unpaired" });
      void instance?.dispose().catch(console.warn);
    };
  }, [enabled, ready]);

  const setEnabled = useCallback((next: boolean) => {
    localStorage.setItem(ENABLED_KEY, String(next));
    setError(null);
    setEnabledState(next);
  }, []);

  async function run(operation: () => Promise<void>, failure: (message: string) => AgentToolsError) {
    setBusy(true);
    setError(null);
    try {
      await operation();
      return true;
    } catch (cause) {
      setError(failure(cause instanceof Error ? cause.message : ""));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return {
    enabled,
    setEnabled,
    available: provider !== null,
    status,
    busy,
    error,
    request,
    /** Resolves to whether the pairing was saved. */
    pair: async (code: string) => provider !== null &&
      run(() => provider.pair(code), (message) => CODE_FAILURES.includes(message) ? "code" : "connection"),
    unpair: async () => provider !== null && run(() => provider.unpair(), () => "unpair"),
  };
}

export type AgentTools = ReturnType<typeof useAgentTools>;
