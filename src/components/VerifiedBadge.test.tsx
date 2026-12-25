import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/preact";
import type { PostNode } from "../lib/chatStore";
import { BoardNodeView } from "./BoardNodeView";
import { MessageBubble } from "./MessageBubble";

afterEach(cleanup);

const noop = () => {};

function post(roomUnverified: boolean): PostNode {
  return {
    id: "p", roomId: "r", surface: "chat", parentId: null, fromId: "did:key:zpeer", fromName: "Bob",
    timestamp: 1000, kind: "text", cid: "c", text: "hello", roomUnverified, reactions: [],
  };
}

function bubble(display: "list" | "bubble") {
  return (node: PostNode) => (
    <MessageBubble message={node} isOwn={false} localId="me" display={display} directory={{}} groupPos="single"
      onToggleReaction={noop} onReply={noop} onEditMessage={noop} onDeleteMessage={noop}
      onOpenProfile={noop} onMaximize={noop} />
  );
}

const views = {
  "chat list": bubble("list"),
  "chat bubble": bubble("bubble"),
  board: (node: PostNode) => (
    <BoardNodeView entry={{ node, children: [], replyCount: 0 }} depth={0} localId="me" directory={{}}
      onCreate={noop} onToggleReaction={noop} onEdit={noop} onDelete={noop} />
  ),
};

describe.each(Object.entries(views))("verified badge in the %s", (_name, view) => {
  const badge = (roomUnverified: boolean) => {
    const { container } = render(view(post(roomUnverified)));
    return container.querySelector<HTMLElement>(".bubble-verified")!;
  };

  it("tells a post with an unconfirmed room apart by icon and label", () => {
    const confirmed = badge(false);
    const unconfirmed = badge(true);
    expect(unconfirmed.title).toMatch(/部屋の確認なし|room not confirmed/);
    expect(confirmed.title).not.toMatch(/部屋の確認なし|room not confirmed/);
    expect(unconfirmed.getAttribute("aria-label")).toBe(unconfirmed.title);
    expect(unconfirmed.querySelector("svg")!.innerHTML).not.toBe(confirmed.querySelector("svg")!.innerHTML);
  });
});
