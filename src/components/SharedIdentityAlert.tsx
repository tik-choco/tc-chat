import { KeyRound } from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import { useT } from "../lib/i18n";
import { isSharedIdentityMissing, subscribeSharedIdentityMissing } from "../lib/identityStorage";
import "../styles/shared-identity-alert.css";

/** Shown above every screen while the key of the shared DID is lost. It cannot be dismissed: nothing works without it. */
export function SharedIdentityAlert() {
  const t = useT();
  const [missing, setMissing] = useState(isSharedIdentityMissing);
  useEffect(() => {
    const update = () => setMissing(isSharedIdentityMissing());
    update();
    return subscribeSharedIdentityMissing(update);
  }, []);
  if (!missing) return null;
  return (
    <div class="shared-identity-alert" role="alert">
      <KeyRound size={18} class="shared-identity-alert-icon" />
      <span>
        <strong>{t("account.identityMissingTitle")}</strong> {t("account.identityMissingBody")}
      </span>
    </div>
  );
}
