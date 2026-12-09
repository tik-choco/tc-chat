import { useEffect, useRef } from "preact/hooks";
import { resolveTarget, type AgentRoom } from "../agentTools/target";
import type { PostRequest } from "../hooks/useAgentTools";
import { useT } from "../lib/i18n";

/**
 * Asks before an AI agent posts as the user. Unlike ConfirmDialog it opens on
 * its own, possibly mid-typing, so focus starts on "deny" and a click outside
 * does nothing.
 */
export function AgentPostDialog({ request, room }: { request: PostRequest; room: AgentRoom | null }) {
  const t = useT();
  const denyRef = useRef<HTMLButtonElement | null>(null);
  const { args, answer } = request;

  useEffect(() => {
    denyRef.current?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        answer(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [answer]);

  let target: ReturnType<typeof resolveTarget> | null = null;
  try {
    target = resolveTarget(room, args);
  } catch {
    // Not the open room (any more): say so and offer only "deny".
  }

  return (
    <div class="modal-overlay">
      <div class="modal agent-post" role="alertdialog" aria-modal="true" aria-label={t("agentTools.confirmTitle")}>
        <h2 class="confirm-title">{t("agentTools.confirmTitle")}</h2>
        <p class="settings-desc settings-desc--room">
          {target
            ? `${target.roomName}${target.channelName ? ` # ${target.channelName}` : ""}`
            : t("agentTools.confirmUnavailable")}
        </p>
        <p class="agent-post-text">{String(args.text)}</p>
        <div class="modal-actions">
          <button ref={denyRef} type="button" class="btn-ghost" onClick={() => answer(false)}>
            {t("agentTools.deny")}
          </button>
          <button type="button" class="send-btn" disabled={!target} onClick={() => answer(true)}>
            {t("agentTools.allow")}
          </button>
        </div>
      </div>
    </div>
  );
}
