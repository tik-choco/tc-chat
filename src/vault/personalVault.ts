import { loadStoredDidIdentity, signStringWithDidIdentity, type DidIdentity } from "../crypto/didIdentity";
import { EscrowClient } from "../escrow/client";
import { deriveAutoRoom, deriveEscrowKeys, sha256, utf8 } from "../escrow/crypto";
import { DEFAULT_MAX_BLOB, HASH_RE, headHash, stableStringify, type EscrowHead } from "../escrow/head";
import { createMistEscrowTransport } from "../escrow/mistTransport";
import { APP, MAX_PLAINTEXT, SCHEMA, emptyCheckpoint, mergeCheckpoints, parseCheckpoint, type PersonalCheckpoint } from "./checkpoint";
import { collectAttachments, fitCheckpoint, PersonalVaultCapacityError, reconcilePersonalData } from "./data";
import { subscribePersonalData, withPersonalDataLock } from "./personalDataEvents";
import { DEFAULT_SETTING, persistPersonalVaultSetting, validCustomRoom, type PersonalVaultSetting } from "./settings";

const TRAILING = 5_000;
const MAX_WAIT = 30_000;
const POLL = 60_000;
const SIGNING_CONTEXT = "tc-chat/personal-vault/v1";
type Timer = ReturnType<typeof setTimeout>;
type Status = "off" | "searching" | "restoring" | "ready" | "saving" | "saved" | "saved-with-omissions" | "error";
type Reason = "identity" | "storage" | "checkpoint" | "connection" | "conflict" | "capacity";

export interface PersonalVaultView extends PersonalVaultSetting {
  room: string;
  status: Status;
  savedAt: number;
  reason: Reason | "";
  omitted: PersonalCheckpoint["omitted"];
}

export function initialPersonalVaultView(setting = DEFAULT_SETTING): PersonalVaultView {
  return { ...setting, room: "", status: setting.mode === "off" ? "off" : "searching", reason: "", savedAt: 0, omitted: [] };
}

export async function derivePersonalVaultSecret(identity: DidIdentity): Promise<string> {
  return sha256(utf8(await signStringWithDidIdentity(identity, SIGNING_CONTEXT)));
}

export type PersonalVaultClient = Pick<EscrowClient, "providers" | "join" | "onProvider" | "fetchLatest" | "saveCheckpoint" | "dispose">
  & Partial<Pick<EscrowClient, "getHead">>;

interface Endpoint {
  client: PersonalVaultClient | null;
  unsubscribe?: () => void;
  room: string;
  secret: string;
  joined: boolean;
  initialized: boolean;
  head: EscrowHead | null;
  hash: string | null;
  remote: PersonalCheckpoint;
  restoreOmissions: PersonalCheckpoint["omitted"];
  dirty: number;
  acknowledged: number;
  failures: number;
  working?: Promise<void>;
  trailing?: Timer;
  maximum?: Timer;
  retry?: Timer;
  poll?: Timer;
}

class VaultFailure extends Error {
  readonly reason: Reason;
  constructor(reason: Reason) {
    super(reason);
    this.reason = reason;
  }
}

interface Watermark { lastSeq: number; lastHash: string; savedAt: number }

/** One controller owns one DID and its current provider-room lease. */
export class PersonalVaultController {
  private endpoint: Endpoint | null = null;
  private closed = false;
  private viewState = initialPersonalVaultView();
  private readonly watermarks = new Map<string, Watermark>();
  private readonly unsubscribeData = subscribePersonalData(({ source }) => {
    if (source === "local") this.markDirty();
  });
  private readonly did: string;
  private readonly changed: (view: PersonalVaultView) => void;
  private readonly makeClient: (room: string) => PersonalVaultClient;

  constructor(
    did: string,
    changed: (view: PersonalVaultView) => void,
    makeClient: (room: string) => PersonalVaultClient = (room) =>
      new EscrowClient(createMistEscrowTransport(), room, { maxPlaintext: MAX_PLAINTEXT }),
  ) {
    this.did = did;
    this.changed = changed;
    this.makeClient = makeClient;
  }

  get view(): PersonalVaultView {
    return { ...this.viewState, omitted: [...this.viewState.omitted] };
  }

  async configure(setting: PersonalVaultSetting): Promise<void> {
    if (this.closed) return;
    if (setting.mode === "custom" && !validCustomRoom(setting.customRoom)) throw new Error("Invalid personal vault room");
    const applied = { mode: setting.mode, customRoom: setting.mode === "custom" ? setting.customRoom : "" };
    this.releaseEndpoint();
    persistPersonalVaultSetting(applied);
    this.viewState = initialPersonalVaultView(applied);
    this.changed(this.view);
    if (setting.mode === "off") return;
    const endpoint: Endpoint = {
      client: null, room: "", secret: "", joined: false, initialized: false, head: null, hash: null,
      remote: emptyCheckpoint(), restoreOmissions: [], dirty: 0, acknowledged: 0, failures: 0,
    };
    this.endpoint = endpoint;
    await this.run(endpoint, () => this.connect(endpoint));
    if (this.active(endpoint)) this.providerAvailable(endpoint);
  }

  private active(endpoint: Endpoint): boolean {
    return this.endpoint === endpoint && !this.closed;
  }

  private update(status: Status, reason: Reason | "" = ""): void {
    this.viewState = { ...this.viewState, status, reason };
    this.changed(this.view);
  }

  private watermarkKey(room: string): string {
    return "tc-chat:personal-vault:ack:v1:" + JSON.stringify([this.did, room]);
  }

  private savedAt(room: string): number {
    const key = this.watermarkKey(room);
    try {
      const saved = (this.watermarks.get(key) ?? JSON.parse(localStorage.getItem(key) ?? "null")) as Watermark | null;
      if (saved && Number.isSafeInteger(saved.lastSeq) && saved.lastSeq > 0 &&
          typeof saved.lastHash === "string" && HASH_RE.test(saved.lastHash) &&
          Number.isSafeInteger(saved.savedAt) && saved.savedAt > 0) return saved.savedAt;
    } catch { /* Optional status metadata. */ }
    return 0;
  }

  private recordAck(room: string, watermark: Watermark): void {
    const key = this.watermarkKey(room);
    this.watermarks.set(key, watermark);
    try { localStorage.setItem(key, JSON.stringify(watermark)); }
    catch { /* Optional status metadata. */ }
  }

  private async connect(endpoint: Endpoint): Promise<void> {
    this.update("searching");
    if (!endpoint.secret) {
      try {
        const identity = loadStoredDidIdentity();
        if (identity?.did !== this.did) throw new VaultFailure("identity");
        const secret = await derivePersonalVaultSecret(identity);
        if (!this.active(endpoint)) return;
        endpoint.secret = secret;
      } catch { throw new VaultFailure("identity"); }
    }
    if (!this.active(endpoint)) return;
    if (!endpoint.client) {
      const room = this.viewState.mode === "auto" ? await deriveAutoRoom(APP, endpoint.secret) : this.viewState.customRoom;
      if (!this.active(endpoint)) return;
      endpoint.room = room;
      this.viewState = { ...this.viewState, room, savedAt: this.savedAt(room) };
      this.update("searching");
      const client = this.makeClient(room);
      endpoint.client = client;
      endpoint.unsubscribe = client.onProvider(() => this.providerAvailable(endpoint));
    }
    await endpoint.client.join();
    if (this.active(endpoint)) endpoint.joined = true;
  }

  private providerAvailable(endpoint: Endpoint): void {
    if (!this.active(endpoint) || !endpoint.joined || endpoint.working || endpoint.retry ||
        !endpoint.client?.providers.size) return;
    if (!endpoint.initialized || this.viewState.status === "searching") {
      void this.run(endpoint, () => this.refresh(endpoint)).then(() => this.schedulePoll(endpoint));
    } else if (endpoint.dirty !== endpoint.acknowledged) {
      this.scheduleSave(endpoint);
    }
  }

  private run(endpoint: Endpoint, task: () => Promise<void>): Promise<void> {
    if (endpoint.working) return endpoint.working;
    endpoint.working = Promise.resolve().then(() => this.active(endpoint) ? task() : undefined).catch((error: unknown) => {
      if (this.active(endpoint)) this.fail(endpoint, error instanceof VaultFailure ? error.reason : "connection");
    }).finally(() => {
      endpoint.working = undefined;
      if (this.active(endpoint) && endpoint.initialized && !endpoint.retry &&
          endpoint.dirty !== endpoint.acknowledged && endpoint.client?.providers.size) {
        this.scheduleSave(endpoint);
      }
    });
    return endpoint.working;
  }

  private async reconcile(endpoint: Endpoint, checkpoint: PersonalCheckpoint, restoreBlobs: boolean) {
    try {
      return await reconcilePersonalData(checkpoint, () => this.active(endpoint), restoreBlobs);
    } catch { throw new VaultFailure("storage"); }
  }

  private async refresh(endpoint: Endpoint, conflict = false): Promise<void> {
    if (!this.active(endpoint) || !endpoint.client) return;
    if (!conflict && !endpoint.initialized) this.update("restoring");
    const latest = await endpoint.client.fetchLatest(APP, endpoint.secret);
    if (!this.active(endpoint)) return;
    const hash = latest ? await headHash(latest.head) : null;
    if (!this.active(endpoint)) return;
    if (!conflict && endpoint.initialized && hash === endpoint.hash) {
      if (this.viewState.status === "searching") this.update("ready");
      return;
    }
    if (!conflict && this.viewState.status !== "restoring") this.update("restoring");
    let remote = emptyCheckpoint();
    if (latest) {
      try {
        if (latest.head.schema !== SCHEMA) throw new VaultFailure("checkpoint");
        remote = parseCheckpoint(latest.plaintext);
      } catch { throw new VaultFailure("checkpoint"); }
    }
    const source = conflict ? mergeCheckpoints(endpoint.remote, remote) : remote;
    const restored = await this.reconcile(endpoint, source, true);
    if (!restored || !this.active(endpoint)) return;
    endpoint.remote = source;
    endpoint.head = latest?.head ?? null;
    endpoint.hash = hash;
    endpoint.initialized = true;
    endpoint.restoreOmissions = restored.omissions;
    const liveCids = new Set(restored.merged.notes.map((note) => note.cid));
    const omissions = new Map(remote.omitted.filter((entry) => liveCids.has(entry.cid)).map((entry) => [entry.cid, entry]));
    for (const entry of restored.omissions) omissions.set(entry.cid, entry);
    this.viewState.omitted = [...omissions.values()];
    const { notes, events, ai, tombstones } = restored.merged;
    if (!conflict && stableStringify([notes, events, ai, tombstones]) !==
        stableStringify([remote.notes, remote.events, remote.ai, remote.tombstones])) this.markDirty();
    if (!conflict) {
      if (endpoint.dirty === endpoint.acknowledged) endpoint.failures = 0;
      this.update("ready");
    }
  }

  markDirty(): void {
    const endpoint = this.endpoint;
    if (!endpoint) return;
    endpoint.dirty++;
    if (!endpoint.retry && endpoint.initialized && endpoint.client?.providers.size) {
      clearTimeout(endpoint.trailing);
      endpoint.trailing = undefined;
      this.scheduleSave(endpoint);
    }
  }

  private scheduleSave(endpoint: Endpoint): void {
    endpoint.trailing ??= setTimeout(() => { void this.flush(); }, TRAILING);
    endpoint.maximum ??= setTimeout(() => { void this.flush(); }, MAX_WAIT);
  }

  private clearSaveTimers(endpoint: Endpoint): void {
    clearTimeout(endpoint.trailing);
    clearTimeout(endpoint.maximum);
    endpoint.trailing = endpoint.maximum = undefined;
  }

  flush(): Promise<void> {
    const endpoint = this.endpoint;
    if (!endpoint) return Promise.resolve();
    this.clearSaveTimers(endpoint);
    if (endpoint.working) return endpoint.working.then(() => {
      if (this.active(endpoint)) return this.flush();
    });
    if (!endpoint.initialized || !endpoint.client?.providers.size || endpoint.retry ||
        endpoint.dirty === endpoint.acknowledged) return Promise.resolve();
    return this.run(endpoint, () => this.save(endpoint));
  }

  async saveNow(): Promise<void> {
    const endpoint = this.endpoint;
    if (!endpoint) return;
    clearTimeout(endpoint.retry);
    endpoint.retry = undefined;
    this.clearSaveTimers(endpoint);
    endpoint.dirty++;
    if (endpoint.working) await endpoint.working;
    if (this.active(endpoint) && !endpoint.retry) await this.resume(endpoint);
  }

  private async resume(endpoint: Endpoint): Promise<void> {
    await this.run(endpoint, async () => {
      if (!endpoint.joined) await this.connect(endpoint);
      if (!this.active(endpoint)) return;
      if (!endpoint.client?.providers.size) {
        this.update("searching");
        return;
      }
      if (!endpoint.initialized) await this.refresh(endpoint);
      if (this.active(endpoint) && endpoint.initialized && endpoint.dirty !== endpoint.acknowledged) {
        await this.save(endpoint);
      }
    });
    this.providerAvailable(endpoint);
    this.schedulePoll(endpoint);
  }

  private async save(endpoint: Endpoint): Promise<void> {
    const client = endpoint.client;
    if (!client || !this.active(endpoint)) return;
    this.clearSaveTimers(endpoint);
    this.update("saving");
    try {
      for (let attempt = 0; attempt < 3 && this.active(endpoint); attempt++) {
        const revision = endpoint.dirty;
        const retryAttachments = endpoint.restoreOmissions.length > 0;
        const snapshot = await this.reconcile(endpoint, endpoint.remote, retryAttachments);
        if (!snapshot || !this.active(endpoint)) return;
        if (retryAttachments) endpoint.restoreOmissions = snapshot.omissions;
        const data = await withPersonalDataLock(() =>
          collectAttachments(snapshot.merged, endpoint.restoreOmissions, () => this.active(endpoint)));
        if (!this.active(endpoint)) return;
        const providerMax = Math.min(DEFAULT_MAX_BLOB, Math.max(...[...client.providers.values()].map((x) => x.maxBlob)));
        if (!Number.isFinite(providerMax)) throw new VaultFailure("connection");
        const fitted = await fitCheckpoint(data, providerMax);
        if (!this.active(endpoint)) return;
        const result = await client.saveCheckpoint(APP, endpoint.secret, fitted.bytes, {
          schema: SCHEMA, seq: (endpoint.head?.seq ?? 0) + 1, parent: endpoint.hash, comp: fitted.comp,
        });
        if (!this.active(endpoint)) return;
        if (result.type === "ack") {
          endpoint.head = result.head;
          endpoint.hash = result.hash;
          endpoint.remote = fitted.checkpoint;
          endpoint.acknowledged = revision;
          endpoint.failures = 0;
          const savedAt = Date.now();
          this.recordAck(endpoint.room, { lastSeq: result.seq, lastHash: result.hash, savedAt });
          const omitted = new Map(fitted.checkpoint.omitted.map((entry) => [entry.cid, entry]));
          for (const entry of endpoint.restoreOmissions) omitted.set(entry.cid, entry);
          this.viewState = { ...this.viewState, savedAt, omitted: [...omitted.values()] };
          this.update(this.viewState.omitted.length ? "saved-with-omissions" : "saved");
          return;
        }
        if (result.type === "error") throw new VaultFailure(result.code === "too_large" ? "capacity" : "connection");
        if (attempt < 2) await this.refresh(endpoint, true);
      }
      if (this.active(endpoint)) throw new VaultFailure("conflict");
    } catch (error) {
      if (error instanceof PersonalVaultCapacityError) throw new VaultFailure("capacity");
      throw error;
    }
  }

  private fail(endpoint: Endpoint, reason: Reason): void {
    // Refetch before another write because a failed request may have committed.
    endpoint.initialized = false;
    this.update("error", reason);
    this.clearSaveTimers(endpoint);
    clearTimeout(endpoint.poll);
    endpoint.poll = undefined;
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(endpoint.failures++, 6));
    endpoint.retry = setTimeout(() => {
      endpoint.retry = undefined;
      if (this.active(endpoint)) void this.resume(endpoint);
    }, delay);
  }

  private schedulePoll(endpoint: Endpoint): void {
    if (!this.active(endpoint) || endpoint.retry || endpoint.poll) return;
    endpoint.poll = setTimeout(() => {
      endpoint.poll = undefined;
      if (!this.active(endpoint) || !endpoint.client) return;
      const client = endpoint.client;
      if (!endpoint.working && !client.providers.size) {
        if (this.viewState.status !== "searching") this.update("searching");
        this.schedulePoll(endpoint);
        return;
      }
      const work = endpoint.working ?? this.run(endpoint, async () => {
        if (endpoint.initialized && client.getHead) {
          // Most polls only read the signed head, without downloading the checkpoint.
          const { slot } = await deriveEscrowKeys(APP, endpoint.secret);
          if (!this.active(endpoint)) return;
          const head = await client.getHead(slot);
          if ((head ? await headHash(head) : null) === endpoint.hash) return;
        }
        await this.refresh(endpoint);
      });
      void work.then(() => this.schedulePoll(endpoint));
    }, POLL);
  }

  private releaseEndpoint(): void {
    const endpoint = this.endpoint;
    this.endpoint = null;
    if (!endpoint) return;
    this.clearSaveTimers(endpoint);
    clearTimeout(endpoint.retry);
    clearTimeout(endpoint.poll);
    endpoint.unsubscribe?.();
    endpoint.client?.dispose();
    endpoint.secret = "";
  }

  dispose(): void {
    this.closed = true;
    this.releaseEndpoint();
    this.unsubscribeData();
  }
}
