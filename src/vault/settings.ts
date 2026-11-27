export type PersonalVaultMode = "auto" | "custom" | "off";
export interface PersonalVaultSetting { mode: PersonalVaultMode; customRoom: string }

const KEY = "tc-chat:personal-vault:v1";
export const DEFAULT_SETTING: PersonalVaultSetting = { mode: "auto", customRoom: "" };

export function validCustomRoom(room: string): boolean {
  return /^[A-Za-z0-9_./:-]{1,96}$/.test(room);
}

export function loadPersonalVaultSetting(): PersonalVaultSetting {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<PersonalVaultSetting> | null;
    if (value?.mode === "custom" && typeof value.customRoom === "string" && validCustomRoom(value.customRoom)) {
      return { mode: "custom", customRoom: value.customRoom };
    }
    if (value?.mode === "off") return { mode: "off", customRoom: "" };
  } catch { /* The default works without localStorage. */ }
  return { ...DEFAULT_SETTING };
}

export function persistPersonalVaultSetting(setting: PersonalVaultSetting): void {
  try { localStorage.setItem(KEY, JSON.stringify(setting)); }
  catch { /* The applied setting remains in memory for this page. */ }
}
