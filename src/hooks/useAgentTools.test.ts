import { act, renderHook, waitFor } from "@testing-library/preact";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmRequest } from "@tik-choco/mistlib-mcp";
import { useAgentTools } from "./useAgentTools";

const provider = {
  status: { state: "unpaired" },
  onStatus: vi.fn(() => () => {}),
  pair: vi.fn(async (_code: string) => {}),
  unpair: vi.fn(async () => {}),
  dispose: vi.fn(async () => {}),
};
let confirm: (request: ConfirmRequest) => Promise<boolean>;
const startAgentTools = vi.fn((_actions: unknown, ask: typeof confirm) => {
  confirm = ask;
  return provider;
});
vi.mock("../agentTools/provider", () => ({
  startAgentTools: (actions: unknown, ask: typeof confirm) => startAgentTools(actions, ask),
}));

const actions = { room: () => null, post: async () => {} };
const ask = (signal = new AbortController().signal) =>
  confirm({ arguments: { text: "hi" }, signal } as unknown as ConfirmRequest);

async function enable() {
  const hook = renderHook(() => useAgentTools(true, actions));
  act(() => hook.result.current.setEnabled(true));
  await waitFor(() => expect(hook.result.current.available).toBe(true));
  return hook;
}

describe("useAgentTools", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  it("stays off until enabled, and remembers the choice", async () => {
    const first = renderHook(() => useAgentTools(true, actions));
    expect(first.result.current.enabled).toBe(false);
    expect(startAgentTools).not.toHaveBeenCalled();
    first.unmount();

    (await enable()).unmount();
    expect(provider.dispose).toHaveBeenCalledOnce();
    expect(renderHook(() => useAgentTools(false, actions)).result.current.enabled).toBe(true);
  });

  it("asks the user about one post at a time", async () => {
    const { result } = await enable();
    let allowed!: Promise<boolean>;
    act(() => { allowed = ask(); });
    expect(result.current.request?.args).toEqual({ text: "hi" });
    expect(await ask()).toBe(false);
    act(() => result.current.request!.answer(true));
    expect(await allowed).toBe(true);
    expect(result.current.request).toBeNull();
  });

  it("denies a pending post when it times out or the integration is turned off", async () => {
    const { result } = await enable();
    const controller = new AbortController();
    let answer!: Promise<boolean>;
    act(() => { answer = ask(controller.signal); });
    act(() => controller.abort());
    expect(await answer).toBe(false);
    expect(result.current.request).toBeNull();

    act(() => { answer = ask(); });
    act(() => result.current.setEnabled(false));
    expect(await answer).toBe(false);
    expect(result.current.request).toBeNull();
  });

  it("tells a bad pairing code from a connection failure", async () => {
    const { result } = await enable();
    provider.pair.mockRejectedValueOnce(new Error("invalid pairing code"));
    await act(async () => { expect(await result.current.pair("dummy")).toBe(false); });
    expect(result.current.error).toBe("code");
    provider.pair.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { await result.current.pair("dummy"); });
    expect(result.current.error).toBe("connection");
    await act(async () => { expect(await result.current.pair("dummy")).toBe(true); });
    expect(result.current.error).toBeNull();
  });
});
