// Writing while the key of the shared DID is lost: nothing is sent or created, and no text is lost.
import { cleanup, fireEvent, render, waitFor } from "@testing-library/preact";
import type { ComponentProps } from "preact";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createDidIdentity, setSharedIdentityResolver, sharedIdentityCidKey, sharedIdentityKvKey, sharedIdentityKvPointer,
  type DidIdentity,
} from "../crypto/didIdentity";
import { useCalendarEvents } from "../hooks/useCalendarEvents";
import { usePostStream } from "../hooks/usePostStream";
import { appendPost, loadPosts, type PostSurface } from "../lib/chatStore";
import { resolveSharedIdentity } from "../lib/identityStorage";
import { CalendarView } from "./CalendarView";
import { ChatWindow } from "./ChatWindow";
import { ProjectBoard } from "./ProjectBoard";

const kv = vi.hoisted(() => new Map<string, Uint8Array>());
const mist = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  storage_add: vi.fn(async () => "cid-dummy"),
  storage_kv_set: vi.fn(async (key: string, bytes: Uint8Array) => { kv.set(key, bytes); }),
}));
vi.mock("../lib/mistClient", () => ({
  ...mist,
  DELIVERY_RELIABLE: 0,
  getNode: async () => ({ sendMessage: mist.sendMessage }),
  subscribeEvent: () => () => {},
  storage_get: async () => new Uint8Array(),
  storage_kv_get: async (key: string) => kv.get(key),
}));

const ROOM = "room-1";
let owner: DidIdentity;

beforeEach(async () => {
  localStorage.clear();
  kv.clear();
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  setSharedIdentityResolver(resolveSharedIdentity);
  owner = await createDidIdentity();
  localStorage.setItem(sharedIdentityCidKey, sharedIdentityKvPointer);
});
afterEach(() => {
  cleanup();
  setSharedIdentityResolver(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Chat() {
  const { nodes, createPost, createMedia, editPost } = usePostStream(ROOM, "chat", "Dummy");
  const call = { joined: false, participantsByChannel: new Map(), remoteTracks: [] };
  const props = {
    roomId: ROOM, roomName: "r", localNodeId: owner.did, messages: nodes, ready: true, chatDisplay: "list",
    directory: {}, peers: [], typingNames: [], voice: call, screenShare: call, videoCall: call, onTyping() {},
    onSendText: (text: string, parentId: string | null) => createPost({ parentId, kind: "text", text }),
    onSendFile: (file: File) => createMedia(file),
    onEditMessage: (id: string, text: string) => editPost(id, { text }),
  } as unknown as ComponentProps<typeof ChatWindow>;
  return <ChatWindow {...props} />;
}

function Board() {
  const { nodes, createPost, editPost } = usePostStream(ROOM, "board", "Dummy");
  return (
    <ProjectBoard
      roomName="r" localNodeId={owner.did} nodes={nodes} ready directory={{}}
      onCreate={createPost} onEdit={editPost} onToggleReaction={() => {}} onDelete={() => {}}
    />
  );
}

function Calendar() {
  const { events, createEvent, editEvent } = useCalendarEvents(ROOM, "Dummy");
  return (
    <CalendarView
      roomName="r" localNodeId={owner.did} events={events} ready directory={{}}
      onCreate={createEvent} onEdit={editEvent} onDelete={() => {}}
    />
  );
}

const field = (root: Element, selector: string) => root.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
const type = (root: Element, selector: string, value: string) =>
  fireEvent.input(field(root, selector), { target: { value } });

function ownPost(surface: PostSurface, over = {}) {
  appendPost({
    id: "own", roomId: ROOM, surface, parentId: null, fromId: owner.did, fromName: "Dummy",
    timestamp: Date.now(), kind: "text", text: "before", cid: "cid-old", reactions: [], ...over,
  });
}

/** The key is lost, `submit` fails without a trace; the key comes back, `submit` works. */
async function failThenSend(root: Element, submit: () => void, kept: () => void) {
  const identityKeys = () => Object.keys(localStorage).filter((key) => key.includes("did-identity"));
  submit();
  await waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain("送信できませんでした"));
  kept();
  expect(identityKeys()).toEqual([sharedIdentityCidKey]);
  expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
  // Not every write: the history journal of an earlier test may still be saved late.
  expect([...kv.keys()].filter((key) => key.includes("did-identity"))).toEqual([]);
  expect(mist.storage_add).not.toHaveBeenCalled();
  expect(mist.sendMessage).not.toHaveBeenCalled();

  kv.set(sharedIdentityKvKey, new TextEncoder().encode(JSON.stringify(owner)));
  submit();
  await waitFor(() => expect(mist.sendMessage).toHaveBeenCalledTimes(1));
  expect(mist.sendMessage.mock.calls[0][1]).toMatchObject({ fromId: owner.did });
  await waitFor(() => expect(root.querySelector('[role="alert"]')).toBeNull());
}

it("keeps a chat message and its reply target", async () => {
  ownPost("chat");
  const { container, getByLabelText } = render(<Chat />);
  fireEvent.click(getByLabelText("返信"));
  type(container, ".text-input", "  hello\nworld");
  await failThenSend(container, () => fireEvent.submit(field(container, ".message-input")), () => {
    expect(field(container, ".text-input").value).toBe("  hello\nworld");
    expect(container.querySelector(".reply-bar")).not.toBeNull();
  });
  expect(field(container, ".text-input").value).toBe("");
  expect(container.querySelector(".reply-bar")).toBeNull();
  await waitFor(() => expect(loadPosts("chat", ROOM)).toHaveLength(2));
  expect(loadPosts("chat", ROOM).find((post) => post.id !== "own")).toMatchObject({ text: "hello\nworld", parentId: "own" });
});

it("keeps a voice recording", async () => {
  class FakeMediaRecorder {
    static isTypeSupported = () => true;
    state = "inactive";
    ondataavailable?: (e: { data: Blob }) => void;
    onstop?: () => void;
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["dummy"]) });
      this.onstop?.();
    }
  }
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia: async () => ({ getTracks: () => [] }) }, configurable: true,
  });
  const { container, getByLabelText, findByLabelText } = render(<Chat />);
  fireEvent.click(getByLabelText("音声メッセージを録音"));
  fireEvent.click(await findByLabelText("録音を停止"));
  await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
  await failThenSend(container, () => fireEvent.click(field(container, ".voice-recorder .send-btn")), () =>
    expect(container.querySelector(".voice-recorder audio")).not.toBeNull());
  await waitFor(() => expect(container.querySelector(".voice-recorder")).toBeNull());
  expect(loadPosts("chat", ROOM)).toMatchObject([{ kind: "media", mimeType: "audio/webm;codecs=opus", fileSize: 5 }]);
});

it("keeps the editor of a chat message open", async () => {
  ownPost("chat");
  const { container, getByLabelText, getByText } = render(<Chat />);
  fireEvent.click(getByLabelText("編集"));
  type(container, ".msg-edit-input", "after");
  await failThenSend(container, () => fireEvent.click(getByText("保存")), () =>
    expect(field(container, ".msg-edit-input").value).toBe("after"));
  await waitFor(() => expect(container.querySelector(".msg-edit")).toBeNull());
  expect(loadPosts("chat", ROOM)[0].text).toBe("after");
});

it("keeps a board post", async () => {
  const { container, getByText } = render(<Board />);
  fireEvent.click(getByText("最初の投稿をする", { exact: false }));
  type(container, ".composer-title", "title");
  type(container, ".composer-text", "body");
  await failThenSend(container, () => fireEvent.submit(field(container, ".node-composer")), () => {
    expect(field(container, ".composer-title").value).toBe("title");
    expect(field(container, ".composer-text").value).toBe("body");
  });
  await waitFor(() => expect(container.querySelector(".node-composer")).toBeNull());
  expect(loadPosts("board", ROOM)).toMatchObject([{ title: "title", text: "body" }]);
});

it("keeps a board comment and the editor of a board post", async () => {
  ownPost("board");
  const { container, getByText } = render(<Board />);
  fireEvent.click(container.querySelector(".project-card")!);
  const action = (label: string) => [...container.querySelectorAll<HTMLButtonElement>(".board-node-action")]
    .find((button) => button.textContent!.includes(label))!;
  fireEvent.click(action("返信"));
  type(container, ".node-composer--reply .composer-text", "comment");
  await failThenSend(container, () => fireEvent.submit(field(container, ".node-composer--reply")), () =>
    expect(field(container, ".composer-text").value).toBe("comment"));
  await waitFor(() => expect(container.querySelector(".node-composer")).toBeNull());

  localStorage.removeItem("tc-chat-did-identity-v1");
  kv.clear();
  vi.clearAllMocks();
  fireEvent.click(action("編集"));
  type(container, ".board-node-edit textarea", "after");
  await failThenSend(container, () => fireEvent.click(getByText("保存")), () =>
    expect(field(container, ".board-node-edit textarea").value).toBe("after"));
  await waitFor(() => expect(container.querySelector(".board-node-edit")).toBeNull());
  expect(loadPosts("board", ROOM).find((post) => post.id === "own")?.text).toBe("after");
});

it("keeps a new calendar event", async () => {
  const { container } = render(<Calendar />);
  fireEvent.click(container.querySelector(".board-header .send-btn")!);
  type(container, ".composer-title", "event");
  type(container, 'input[type="datetime-local"]', "2099-01-02T03:04");
  type(container, ".composer-text", "notes");
  await failThenSend(container, () => fireEvent.submit(field(container, ".event-composer")), () => {
    expect(field(container, ".composer-title").value).toBe("event");
    expect(field(container, ".composer-text").value).toBe("notes");
  });
  await waitFor(() => expect(container.querySelector(".event-composer")).toBeNull());
  expect(loadPosts("calendar", ROOM)).toMatchObject([{ title: "event", text: "notes" }]);
});

it("keeps the editor of a calendar event open", async () => {
  ownPost("calendar", { kind: "event", title: "event", startsAt: Date.now() + 86_400_000 });
  const { container, getByText } = render(<Calendar />);
  fireEvent.click(getByText("編集", { exact: false }));
  type(container, ".composer-title", "renamed");
  await failThenSend(container, () => fireEvent.submit(field(container, ".event-composer")), () =>
    expect(field(container, ".composer-title").value).toBe("renamed"));
  await waitFor(() => expect(container.querySelector(".event-composer")).toBeNull());
  expect(loadPosts("calendar", ROOM)[0].title).toBe("renamed");
});
