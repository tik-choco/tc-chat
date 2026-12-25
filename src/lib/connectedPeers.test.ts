import { expect, it, vi } from "vitest";
import { EVENT_PEER_CONNECTED, EVENT_PEER_DISCONNECTED } from "@tik-choco/mistlib-web";
import { getNode, hasConnectedPeer } from "./mistClient";

const mock = vi.hoisted(() => ({ emit: (_event: number, _from: string, _payload: unknown, _room: string) => {} }));
vi.mock("@tik-choco/mistlib-web", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tik-choco/mistlib-web")>(),
  MistNode: class {
    async init() {}
    onEvent(handler: typeof mock.emit) { mock.emit = handler; }
    onMediaEvent() {}
  },
}));
vi.mock("./mistBuildInfo", () => ({ captureMistBuildInfo() {}, markMistLoadError() {} }));

it("tracks connected peers per room without a mounted subscriber", async () => {
  await getNode();
  expect(hasConnectedPeer("r1")).toBe(false);
  mock.emit(EVENT_PEER_CONNECTED, "a", null, "r1");
  mock.emit(EVENT_PEER_CONNECTED, "b", null, "r1");
  mock.emit(EVENT_PEER_DISCONNECTED, "a", null, "r1");
  expect(hasConnectedPeer("r1")).toBe(true);
  expect(hasConnectedPeer("r2")).toBe(false);
  mock.emit(EVENT_PEER_DISCONNECTED, "b", null, "r1");
  expect(hasConnectedPeer("r1")).toBe(false);
});
