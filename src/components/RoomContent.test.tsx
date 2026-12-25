import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/preact";
import type { ComponentProps } from "preact";
import { RoomContent, type RoomTab } from "./RoomContent";
import type { RoomHistoryState } from "../lib/roomHistory";

vi.mock("../lib/mistClient", () => ({}));
vi.mock("./ChatWindow", () => ({ ChatWindow: ({ history }: { history: string }) => <p>chat:{history}</p> }));

afterEach(cleanup);

const common = { roomName: "r", localNodeId: "me", ready: true, directory: new Map() };
const props = {
  onChangeTab() {}, onOpenSidebar() {}, chatWindowProps: {},
  boardProps: { ...common, nodes: [] }, calendarProps: { ...common, events: [] }, galleryProps: { ...common, items: [] },
} as unknown as ComponentProps<typeof RoomContent>;
const show = (tab: RoomTab, history: RoomHistoryState) => render(<RoomContent {...props} tab={tab} history={history} />).container;

describe("RoomContent past-post status", () => {
  it.each(["board", "calendar", "gallery"] as const)("does not call an unconfirmed %s empty", (tab) => {
    const empty = show(tab, "ready").querySelector(".board-empty p")!.textContent;
    cleanup();
    const loading = show(tab, "loading");
    expect(loading.querySelector(".board-empty p")!.textContent).toBe("過去の投稿を読み込み中…");
    expect(loading.querySelector('[role="status"]')!.textContent).toBe("過去の投稿を読み込み中…");
    cleanup();
    expect(show(tab, "unavailable").querySelector(".board-empty p")!.textContent).toBe("過去の投稿を取得できません");
    expect(empty).not.toContain("過去の投稿");
  });

  it("passes the state to the chat and shows nothing once ready", () => {
    expect(show("chat", "loading").textContent).toContain("chat:loading");
    cleanup();
    expect(show("chat", "ready").querySelector('[role="status"]')!.textContent).toBe("");
  });
});
