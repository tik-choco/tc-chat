import { BadgeCheck, BadgeQuestionMark } from "lucide-preact";
import type { PostNode } from "../lib/chatStore";
import { useT } from "../lib/i18n";
import { shortDid } from "../lib/util";

/**
 * Badge on a post whose signature checked out. The author is verified either
 * way; older posts just don't say which room they were signed for.
 */
export function VerifiedBadge(props: { post: Pick<PostNode, "fromId" | "roomUnverified">; size: number }) {
  const { post, size } = props;
  const t = useT();
  const label = t(post.roomUnverified ? "chat.verifiedRoomUnknown" : "chat.verifiedAs", { did: shortDid(post.fromId) });
  const Icon = post.roomUnverified ? BadgeQuestionMark : BadgeCheck;
  return (
    <span
      class={`bubble-verified${post.roomUnverified ? " bubble-verified--room-unknown" : ""}`}
      role="img"
      aria-label={label}
      title={label}
    >
      <Icon size={size} />
    </span>
  );
}
