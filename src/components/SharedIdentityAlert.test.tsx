import { render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createDidIdentity, ensureDidIdentity, setSharedIdentityResolver, SharedIdentityMissingError,
  sharedIdentityCidKey, sharedIdentityKvKey, sharedIdentityKvPointer,
} from "../crypto/didIdentity";
import { translate } from "../lib/i18n";
import { LOCALES } from "../lib/i18n/types";
import { resolveSharedIdentity } from "../lib/identityStorage";
import { signWireFields } from "../lib/wireSign";
import { SharedIdentityAlert } from "./SharedIdentityAlert";

const kv = vi.hoisted(() => new Map<string, Uint8Array>());
const mist = vi.hoisted(() => ({
  getNode: vi.fn(async () => ({})),
  storage_kv_get: vi.fn(async (key: string) => kv.get(key)),
  storage_kv_set: vi.fn(async (key: string, bytes: Uint8Array) => { kv.set(key, bytes); }),
}));
vi.mock("../lib/mistClient", () => mist);

beforeEach(() => {
  localStorage.clear();
  kv.clear();
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  setSharedIdentityResolver(resolveSharedIdentity);
});
afterEach(() => {
  setSharedIdentityResolver(undefined);
  vi.restoreAllMocks();
});

it("shows one alert while the key is lost, also when a post asks for the DID, and removes it once the record is back", async () => {
  localStorage.setItem(sharedIdentityCidKey, sharedIdentityKvPointer);
  render(<SharedIdentityAlert />);
  expect(screen.queryByRole("alert")).toBeNull();

  await expect(ensureDidIdentity()).rejects.toThrow(SharedIdentityMissingError);
  await expect(signWireFields({ fromId: "did:key:dummy" })).rejects.toThrow(SharedIdentityMissingError);
  await expect(resolveSharedIdentity()).rejects.toThrow(SharedIdentityMissingError);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("共有 ID の鍵が見つかりません");
  expect(alert.textContent).toContain("新しい ID は作っていません");
  expect(console.warn).toHaveBeenCalledTimes(1);
  expect({ ...localStorage }).toEqual({ [sharedIdentityCidKey]: sharedIdentityKvPointer });
  expect(mist.storage_kv_set).not.toHaveBeenCalled();

  // A failed read does not say that the key is back.
  mist.storage_kv_get.mockRejectedValueOnce(new Error("busy"));
  await expect(resolveSharedIdentity()).rejects.toThrow("busy");
  expect(screen.queryByRole("alert")).not.toBeNull();

  const identity = await createDidIdentity();
  kv.set(sharedIdentityKvKey, new TextEncoder().encode(JSON.stringify(identity)));
  expect(await resolveSharedIdentity()).toEqual(identity);
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("shows nothing on the first start, which creates the DID", async () => {
  render(<SharedIdentityAlert />);
  const identity = await ensureDidIdentity();
  expect(JSON.parse(new TextDecoder().decode(kv.get(sharedIdentityKvKey)))).toEqual(identity);
  expect(localStorage.getItem(sharedIdentityCidKey)).toBe(sharedIdentityKvPointer);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("has its own text in every language", () => {
  const texts = LOCALES.map((locale) => translate(locale, "account.identityMissingBody"));
  expect(new Set(texts).size).toBe(LOCALES.length);
});
