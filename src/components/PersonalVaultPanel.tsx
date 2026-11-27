import "../styles/escrow.css";
import "../styles/vault.css";
import { useEffect, useId, useState } from "preact/hooks";
import { X, Copy, Check } from "lucide-preact";
import { useLocale, useT } from "../lib/i18n";
import type { usePersonalVault } from "../hooks/usePersonalVault";
import { omissionReasons } from "../vault/checkpoint";
import { validCustomRoom, type PersonalVaultMode } from "../vault/settings";

const modes = ["auto", "custom", "off"] as const;

export function PersonalVaultPanel({ vault, onClose }: {
  vault: ReturnType<typeof usePersonalVault>;
  onClose: () => void;
}) {
  const t = useT();
  const { locale } = useLocale();
  const titleId = useId();
  const { view, configure, saveNow } = vault;
  const [mode, setMode] = useState(view.mode);
  const [customRoom, setCustomRoom] = useState(view.customRoom);
  const [error, setError] = useState<"invalidRoom" | "applyError" | "copyError" | null>(null);
  const [copiedRoom, setCopiedRoom] = useState("");
  const [applying, setApplying] = useState(false);
  useEffect(() => {
    setMode(view.mode);
    setCustomRoom(view.customRoom);
  }, [view.mode, view.customRoom]);

  async function apply() {
    if (mode === "custom" && !validCustomRoom(customRoom)) {
      setError("invalidRoom");
      return;
    }
    setApplying(true);
    setError(null);
    setCopiedRoom("");
    try { await configure(mode, customRoom); }
    catch { setError("applyError"); }
    finally { setApplying(false); }
  }

  async function copy() {
    setError(null);
    try {
      await navigator.clipboard.writeText(view.room);
      setCopiedRoom(view.room);
    } catch { setError("copyError"); }
  }

  const lastSaved = view.savedAt ? new Date(view.savedAt).toLocaleString(locale) : t("vault.never");
  const counts = new Map<string, number>();
  for (const { reason } of view.omitted) counts.set(reason, (counts.get(reason) ?? 0) + 1);

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal profile-panel escrow-panel personal-vault-panel" role="dialog" aria-modal="true"
        aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <header class="modal-header">
          <h2 id={titleId}>{t("vault.title")}</h2>
          <button type="button" class="modal-close" aria-label={t("common.close")} onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <p class="escrow-intro">{t("vault.summary")} {t("vault.sync")}</p>
        <label class="field">
          <span class="field-label">{t("vault.modeLabel")}</span>
          <select value={mode} onChange={(e) => setMode(e.currentTarget.value as PersonalVaultMode)}>
            {modes.map((item) => <option key={item} value={item}>{t(`vault.mode.${item}`)}</option>)}
          </select>
        </label>
        {mode === "custom" && (
          <label class="field">
            <span class="field-label">{t("vault.customRoom")}</span>
            <input value={customRoom} maxLength={96} spellcheck={false} onInput={(e) => setCustomRoom(e.currentTarget.value)} />
          </label>
        )}
        {(mode !== view.mode || (mode === "custom" && customRoom !== view.customRoom)) && (
          <button type="button" class="send-btn" disabled={applying} onClick={() => void apply()}>{t("vault.apply")}</button>
        )}
        <div class="escrow-status" role="status">
          <span class={`vault-dot vault-dot--${view.status}`} aria-hidden="true" />
          <span>{t(`vault.status.${view.status}`)}</span>
        </div>
        {view.reason && <p class="form-error">{t(`vault.error.${view.reason}`)}</p>}
        <p class="escrow-meta">{t("vault.lastSaved", { time: lastSaved })}</p>
        {view.omitted.length > 0 && (
          <div class="personal-vault-omissions escrow-meta">
            <p>{t("vault.omitted", { count: view.omitted.length })}</p>
            <ul>
              {omissionReasons.map((reason) => counts.has(reason) && (
                <li key={reason}>{t(`vault.omission.${reason}`, { count: counts.get(reason) ?? 0 })}</li>
              ))}
            </ul>
          </div>
        )}
        {view.mode !== "off" && (
          <>
            <label class="field">
              <span class="field-label">{t("vault.room")}</span>
              <div class="escrow-copy-row">
                <input readOnly value={view.room} onFocus={(e) => e.currentTarget.select()} />
                <button type="button" class="pill-btn" disabled={!view.room} onClick={() => void copy()}>
                  {view.room && copiedRoom === view.room ? <Check size={14} /> : <Copy size={14} />}{" "}
                  {t(view.room && copiedRoom === view.room ? "vault.copied" : "common.copy")}
                </button>
              </div>
            </label>
            <p class="profile-hint">{t("vault.setup")}</p>
          </>
        )}
        {error && <p class="form-error" role="alert">{t(`vault.${error}`)}</p>}
        <div class="modal-actions">
          <button type="button" class="pill-btn"
            disabled={applying || view.mode === "off" || view.status === "saving" || view.status === "restoring"}
            onClick={() => void saveNow()}>
            {t(view.status === "error" || view.status === "saved-with-omissions" ? "vault.retry" : "vault.saveNow")}
          </button>
        </div>
      </div>
    </div>
  );
}
