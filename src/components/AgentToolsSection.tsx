import { useState } from "preact/hooks";
import type { AgentTools } from "../hooks/useAgentTools";
import { useT } from "../lib/i18n";

const PAIR_COMMAND = "mistl mcp pair --write";

/** Settings section: turns mistl (MCP) integration on and pairs it. */
export function AgentToolsSection({ tools }: { tools: AgentTools }) {
  const t = useT();
  const [code, setCode] = useState("");
  const { enabled, available, status, busy } = tools;
  const error = tools.error ?? (!busy && status.state === "error" ? "connection" : null);

  async function handlePair(event: Event) {
    event.preventDefault();
    if (available && !busy && code.trim() && await tools.pair(code.trim())) setCode("");
  }

  return (
    <section class="settings-section">
      <h3 class="settings-title">{t("agentTools.title")}</h3>
      <div class="settings-options">
        <button
          type="button"
          class={`settings-option ${enabled ? "settings-option--active" : ""}`}
          aria-pressed={enabled}
          disabled={busy}
          onClick={() => tools.setEnabled(!enabled)}
        >
          <span class="settings-option-radio" aria-hidden="true" />
          <span class="settings-option-body">
            <span class="settings-option-label">{t("agentTools.enable")}</span>
            <span class="settings-option-desc">{t("agentTools.desc")}</span>
          </span>
        </button>
      </div>
      {enabled && (
        <div class="agent-tools">
          <p class="settings-desc settings-desc--room" role="status">
            {t(`agentTools.status.${status.state}`)}
          </p>
          {status.state === "connected" ? (
            <p class="settings-desc">{t("agentTools.connectedHint")}</p>
          ) : (
            <>
              <p class="settings-desc">{t("agentTools.pairHint")} <code>{PAIR_COMMAND}</code></p>
              <form class="settings-giphy-row" onSubmit={handlePair}>
                <input
                  type="password"
                  class="settings-giphy-input"
                  autocomplete="off"
                  aria-label={t("agentTools.code")}
                  placeholder={t("agentTools.code")}
                  value={code}
                  disabled={busy || !available}
                  onInput={(e) => setCode(e.currentTarget.value)}
                />
                <button type="submit" class="send-btn" disabled={busy || !available || !code.trim()}>
                  {t("agentTools.pair")}
                </button>
              </form>
            </>
          )}
          {available && status.state !== "unpaired" && (
            <>
              <button type="button" class="btn-ghost" disabled={busy} onClick={() => void tools.unpair()}>
                {t("agentTools.unpair")}
              </button>
              <p class="settings-desc">{t("agentTools.unpairHint")}</p>
            </>
          )}
          {error && <p class="channel-error" role="alert">{t(`agentTools.error.${error}`)}</p>}
        </div>
      )}
    </section>
  );
}
