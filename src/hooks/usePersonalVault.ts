import { useEffect, useRef, useState } from "preact/hooks";
import { initialPersonalVaultView, PersonalVaultController } from "../vault/personalVault";
import { loadPersonalVaultSetting, persistPersonalVaultSetting, validCustomRoom, type PersonalVaultMode } from "../vault/settings";

export function usePersonalVault(did: string | null) {
  const [view, setView] = useState(() => initialPersonalVaultView(loadPersonalVaultSetting()));
  const settingRef = useRef({ mode: view.mode, customRoom: view.customRoom });
  const controller = useRef<PersonalVaultController | null>(null);

  useEffect(() => {
    if (!did) {
      setView(initialPersonalVaultView(settingRef.current));
      return;
    }
    const vault = new PersonalVaultController(did, setView);
    controller.current = vault;
    void vault.configure(settingRef.current);
    const pagehide = () => { void vault.flush(); };
    window.addEventListener("pagehide", pagehide);
    return () => {
      window.removeEventListener("pagehide", pagehide);
      vault.dispose();
      controller.current = null;
    };
  }, [did]);

  async function configure(mode: PersonalVaultMode, customRoom = ""): Promise<void> {
    if (mode === "custom" && !validCustomRoom(customRoom)) throw new Error("Invalid personal vault room");
    const next = { mode, customRoom: mode === "custom" ? customRoom : "" };
    settingRef.current = next;
    if (controller.current) await controller.current.configure(next);
    else {
      persistPersonalVaultSetting(next);
      setView(initialPersonalVaultView(next));
    }
  }

  return { view, configure, saveNow: () => controller.current?.saveNow() ?? Promise.resolve() };
}
