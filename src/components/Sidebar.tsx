import { useState } from "preact/hooks";
import type { JSX } from "preact";
import { createPortal } from "preact/compat";
import {
  MessagesSquare,
  Settings,
  Moon,
  Sun,
  Globe,
  Hash,
  X,
  Copy,
  Check,
  Plus,
  User,
  UserPlus,
  CalendarPlus,
  RefreshCw,
  Search,
  NotebookPen,
  Sparkles,
  Pencil,
  Trash2,
  Volume2,
} from "lucide-preact";
import type { RoomMeta } from "../lib/chatStore";
import { isValidRoomId } from "../lib/chatStore";
import type { Peer } from "../hooks/usePresence";
import type { Profile } from "../lib/profileStore";
import type { Friend } from "../lib/friendsStore";
import { identityFor, type ProfileDirectory } from "../lib/profileDirectory";
import type { RoomMetaRecord } from "../lib/roomMetaStore";
import type { Theme } from "../hooks/useTheme";
import { AI_ROOM_ID, GLOBAL_ROOM_ID, PERSONAL_ROOM_ID, newId } from "../lib/util";
import { useT } from "../lib/i18n";
import { Avatar } from "./Avatar";
import { ConfirmDialog } from "./ConfirmDialog";
import { MAX_CHANNEL_NAME, MAX_ROOM_CHANNELS, type ChannelKind, type RoomChannel } from "../lib/roomChannelsStore";

export function Sidebar(props: {
  /** Mobile only: whether the off-canvas drawer is slid in. Ignored on desktop. */
  open: boolean;
  profile: Profile | null;
  displayName: string;
  theme: Theme;
  onToggleTheme: () => void;
  onOpenProfile: () => void;
  onOpenSettings: () => void;
  onOpenPersonalCalendar: () => void;
  /** Opens the cross-room message search (see SearchPanel). */
  onOpenSearch: () => void;
  rooms: RoomMeta[];
  /** The room's SHARED name/icon (set by any peer, synced to everyone) — falls
   * back to `room.name` (this peer's own local label) when absent. */
  roomMetaFor: (roomId: string) => RoomMetaRecord | undefined;
  activeRoomId: string;
  channelList?: ChannelListProps;
  linkRoomName?: string;
  onSelectRoom: (id: string) => void;
  onJoinRoom: (id: string, name: string) => void;
  onLeaveRoom: (id: string) => void;
  /** Opens the invite share sheet for a room (see RoomInvitePanel). */
  onInviteToRoom: (id: string) => void;
  peers: Peer[];
  /** Open a peer's read-only profile card (needs their DID, from presence). */
  onOpenPeerProfile: (did: string, fallbackName: string) => void;
  /** All statuses — filter by status in the sections below. */
  friends: Friend[];
  directoryFor: (roomId: string) => ProfileDirectory;
  onRemoveFriend: (did: string) => void;
  onAcceptRequest: (did: string) => void;
  onDeclineRequest: (did: string) => void;
  onCancelRequest: (did: string) => void;
  /** roomId -> count of messages received while the room wasn't on screen. */
  unread: Record<string, number>;
}) {
  const {
    open,
    profile,
    displayName,
    theme,
    onToggleTheme,
    onOpenProfile,
    onOpenSettings,
    onOpenPersonalCalendar,
    onOpenSearch,
    rooms,
    roomMetaFor,
    activeRoomId,
    onSelectRoom,
    onJoinRoom,
    onLeaveRoom,
    onInviteToRoom,
    peers,
    onOpenPeerProfile,
    friends,
    directoryFor,
    onRemoveFriend,
    onAcceptRequest,
    onDeclineRequest,
    onCancelRequest,
    unread,
  } = props;
  const t = useT();
  // The friends list carries every relationship status; each section below
  // only cares about a slice of it.
  const acceptedFriends = friends.filter((f) => f.status === "accepted");
  const incomingRequests = friends.filter((f) => f.status === "pending-in");
  const outgoingRequests = friends.filter((f) => f.status === "pending-out");
  const hasPendingRequests = incomingRequests.length > 0 || outgoingRequests.length > 0;
  // Presence only tells us a peer is online once we know their DID; used to
  // show an online dot on the merged friends/DM row below.
  const onlineDids = new Set(peers.filter((p) => p.did).map((p) => p.did));
  const [newRoomId, setNewRoomId] = useState("");
  const [newRoomName, setNewRoomName] = useState("");
  const [error, setError] = useState("");
  const [copiedRoomId, setCopiedRoomId] = useState<string | null>(null);
  // Collapsed by default — the join-a-room form only needs to appear when
  // someone actually wants it, not permanently under every room list.
  const [joinOpen, setJoinOpen] = useState(false);

  async function copyRoomId(id: string, e: MouseEvent) {
    // The id is shown inside the room-select button's own row; stop the click
    // from also switching rooms.
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(id);
      setCopiedRoomId(id);
      setTimeout(() => setCopiedRoomId((cur) => (cur === id ? null : cur)), 1500);
    } catch {
      // Clipboard unavailable; ignore.
    }
  }

  function handleJoin(e: JSX.TargetedEvent<HTMLFormElement>) {
    e.preventDefault();
    const id = newRoomId.trim();
    if (!isValidRoomId(id)) {
      setError(t("account.roomIdInvalid"));
      return;
    }
    // The display name is a local, free-form label; roomId is the shared join
    // key (it's used verbatim as the swarm topic). Fall back to the id when no
    // name is given.
    const name = newRoomName.trim() || id;
    onJoinRoom(id, name);
    onSelectRoom(id);
    setNewRoomId("");
    setNewRoomName("");
    setError("");
    setJoinOpen(false);
  }

  function toggleJoinOpen() {
    setJoinOpen((v) => {
      const next = !v;
      // Prefill a fresh GUID on open so creating a new room needs zero typing;
      // someone joining an existing room can still select-all and paste over it.
      if (next) setNewRoomId((cur) => cur || newId());
      return next;
    });
  }

  function regenerateRoomId() {
    setNewRoomId(newId());
    setError("");
  }

  return (
    <aside class={`sidebar ${open ? "sidebar--open" : ""}`}>
      <div class="sidebar-brand">
        <span class="sidebar-brand-mark">
          <MessagesSquare size={18} />
        </span>
        <div class="sidebar-brand-actions">
          <button
            type="button"
            class="theme-toggle"
            title={t("search.openPanel")}
            aria-label={t("search.openPanel")}
            onClick={onOpenSearch}
          >
            <Search size={18} />
          </button>
          <button
            type="button"
            class="theme-toggle"
            title={t("account.settings")}
            aria-label={t("account.openSettings")}
            onClick={onOpenSettings}
          >
            <Settings size={18} />
          </button>
          <button
            type="button"
            class="theme-toggle"
            title={t("calendar.personalCalendarTitle")}
            aria-label={t("calendar.personalCalendarTitle")}
            onClick={onOpenPersonalCalendar}
          >
            <CalendarPlus size={18} />
          </button>
          <button
            type="button"
            class="theme-toggle"
            title={theme === "light" ? t("account.switchToDark") : t("account.switchToLight")}
            aria-label={t("account.toggleTheme")}
            onClick={onToggleTheme}
          >
            {theme === "light" ? <Moon size={18} /> : <Sun size={18} />}
          </button>
        </div>
      </div>

      <button
        type="button"
        class="sidebar-user"
        onClick={onOpenProfile}
        title={t("account.editProfile")}
      >
        <Avatar
          id={profile?.did ?? displayName}
          name={displayName}
          avatarCid={profile?.avatar || undefined}
          size={40}
        />
        <span class="sidebar-user-meta">
          <span class="sidebar-user-name">{displayName || t("account.guest")}</span>
          <span class="sidebar-user-sub">{t("account.editProfile")}</span>
        </span>
      </button>

      <div class="sidebar-section">
        <div class="sidebar-section-head">
          <h3>{t("account.rooms")}</h3>
          <button
            type="button"
            class={`sidebar-add-btn ${joinOpen ? "sidebar-add-btn--active" : ""}`}
            title={t("account.joinRoom")}
            aria-label={t("account.joinRoom")}
            aria-expanded={joinOpen}
            onClick={toggleJoinOpen}
          >
            {joinOpen ? <X size={14} /> : <Plus size={14} />}
          </button>
        </div>
        <ul class="room-list">
          {/* Pinned above the real rooms, and never part of `rooms` — it's a
              local-only space (see PERSONAL_ROOM_ID), so it has no swarm
              topic, no invite, no id to copy and nothing to leave. */}
          <li class="room-row">
            <div class="room-row-main">
              <button
                type="button"
                class={`room-item room-item--personal ${
                  activeRoomId === PERSONAL_ROOM_ID ? "room-item--active" : ""
                }`}
                onClick={() => onSelectRoom(PERSONAL_ROOM_ID)}
              >
                <NotebookPen size={16} class="room-icon" />
                <span class="room-item-text">
                  <span class="room-name">{t("personal.title")}</span>
                  <span class="room-id">{t("personal.subtitle")}</span>
                </span>
              </button>
            </div>
          </li>
          {/* The AI chat space: same pinned, never-joined shape as the notes
              space above (see AI_ROOM_ID). */}
          <li class="room-row">
            <div class="room-row-main">
              <button
                type="button"
                class={`room-item room-item--personal room-item--ai ${
                  activeRoomId === AI_ROOM_ID ? "room-item--active" : ""
                }`}
                onClick={() => onSelectRoom(AI_ROOM_ID)}
              >
                <Sparkles size={16} class="room-icon" />
                <span class="room-item-text">
                  <span class="room-name">{t("ai.title")}</span>
                  <span class="room-id">{t("ai.subtitle")}</span>
                </span>
              </button>
            </div>
          </li>
          {props.channelList && props.linkRoomName && (
            <li class="room-row">
              <div class="room-item room-item--active">
                <Hash size={16} class="room-icon" />
                <span class="room-name">{props.linkRoomName}</span>
              </div>
              <ChannelList key={activeRoomId} {...props.channelList} />
            </li>
          )}
          {rooms.map((room) => {
            // The shared name/icon (set by any peer, synced via useRoomMeta)
            // wins over this peer's own local label when present.
            const shared = roomMetaFor(room.id);
            const label = shared?.name || room.name;
            return (
            <li key={room.id} class="room-row">
              <div class="room-row-main">
                <button
                  type="button"
                  class={`room-item ${room.id === activeRoomId ? "room-item--active" : ""}`}
                  onClick={() => onSelectRoom(room.id)}
                >
                  {room.id === GLOBAL_ROOM_ID ? (
                    <Globe size={16} class="room-icon" />
                  ) : shared?.iconCid ? (
                    <Avatar id={room.id} name={label} avatarCid={shared.iconCid} size={32} />
                  ) : (
                    <Hash size={16} class="room-icon" />
                  )}
                  <span class="room-item-text">
                    <span class="room-name">{label}</span>
                    {room.id !== GLOBAL_ROOM_ID && room.id !== label && (
                      <span class="room-id" title={t("account.roomIdTooltip", { id: room.id })}>
                        {room.id}
                      </span>
                    )}
                  </span>
                  {(unread[room.id] ?? 0) > 0 && (
                    <span class="unread-badge">{unread[room.id]}</span>
                  )}
                </button>
                {room.id !== GLOBAL_ROOM_ID && (
                  <button
                    type="button"
                    class="room-invite"
                    title={t("invite.inviteAction")}
                    aria-label={t("invite.inviteAction")}
                    onClick={(e) => {
                      e.stopPropagation();
                      onInviteToRoom(room.id);
                    }}
                  >
                    <UserPlus size={14} />
                  </button>
                )}
                {room.id !== GLOBAL_ROOM_ID && (
                  <button
                    type="button"
                    class={`room-copy ${copiedRoomId === room.id ? "room-copy--copied" : ""}`}
                    title={copiedRoomId === room.id ? t("common.copied") : t("account.copyRoomId")}
                    aria-label={
                      copiedRoomId === room.id ? t("common.copied") : t("account.copyRoomId")
                    }
                    onClick={(e) => copyRoomId(room.id, e)}
                  >
                    {copiedRoomId === room.id ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                )}
                {room.id !== GLOBAL_ROOM_ID && (
                  <button
                    type="button"
                    class="room-leave"
                    title={t("account.leaveRoom")}
                    aria-label={t("account.leaveRoom")}
                    onClick={() => onLeaveRoom(room.id)}
                  >
                    <X size={16} />
                  </button>
                )}
              </div>
              {room.id === activeRoomId && props.channelList && (
                <ChannelList key={room.id} {...props.channelList} />
              )}
              {/* Presence is only ever known for the currently joined room, so
                  "who's here" only makes sense pinned to that one row. */}
              {room.id === activeRoomId && peers.length > 0 && (
                <div class="member-facepile room-row-facepile">
                  {peers.map((peer) =>
                    peer.did ? (
                      <button
                        key={peer.id}
                        type="button"
                        class="facepile-avatar"
                        title={peer.name}
                        aria-label={t("account.viewPeerProfile", { name: peer.name })}
                        onClick={() => onOpenPeerProfile(peer.did!, peer.name)}
                      >
                        <Avatar id={peer.id} name={peer.name} size={22} />
                      </button>
                    ) : (
                      <span
                        key={peer.id}
                        class="facepile-avatar facepile-avatar--static"
                        title={peer.name}
                      >
                        <Avatar id={peer.id} name={peer.name} size={22} />
                      </span>
                    ),
                  )}
                </div>
              )}
            </li>
            );
          })}
        </ul>

        {joinOpen && (
          <form class="room-join-form" onSubmit={handleJoin}>
            <input
              autoFocus
              placeholder={t("account.roomNamePlaceholder")}
              value={newRoomName}
              maxLength={40}
              onInput={(e) => setNewRoomName((e.target as HTMLInputElement).value)}
            />
            <div class="room-id-row">
              <input
                placeholder={t("account.roomIdPlaceholder")}
                value={newRoomId}
                onInput={(e) => setNewRoomId((e.target as HTMLInputElement).value)}
              />
              <button
                type="button"
                class="room-id-regenerate"
                title={t("account.generateRoomId")}
                aria-label={t("account.generateRoomId")}
                onClick={regenerateRoomId}
              >
                <RefreshCw size={14} />
              </button>
            </div>
            <button type="submit">{t("account.join")}</button>
          </form>
        )}
        {error && <p class="form-error">{error}</p>}
      </div>

      {hasPendingRequests && (
        <div class="sidebar-section">
          <div class="sidebar-section-head">
            <h3>{t("friends.requestsTitle")}</h3>
            {incomingRequests.length > 0 && (
              <span class="request-badge">{incomingRequests.length}</span>
            )}
          </div>
          <ul class="friend-list">
            {incomingRequests.map((friend) => {
              const { name, avatarCid } = identityFor(
                directoryFor(friend.roomId),
                friend.did,
                friend.name,
              );
              return (
                <li key={friend.did}>
                  <button
                    type="button"
                    class="room-item"
                    onClick={() => onOpenPeerProfile(friend.did, name)}
                  >
                    <Avatar id={friend.did} name={name} avatarCid={avatarCid} size={32} />
                    <span class="room-item-text">
                      <span class="room-name">{name}</span>
                      <span class="request-tag">{t("friends.incomingLabel")}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    class="room-leave"
                    title={t("friends.accept")}
                    aria-label={t("friends.accept")}
                    onClick={() => onAcceptRequest(friend.did)}
                  >
                    <Check size={16} />
                  </button>
                  <button
                    type="button"
                    class="room-leave"
                    title={t("friends.decline")}
                    aria-label={t("friends.decline")}
                    onClick={() => onDeclineRequest(friend.did)}
                  >
                    <X size={16} />
                  </button>
                </li>
              );
            })}
            {outgoingRequests.map((friend) => {
              const { name, avatarCid } = identityFor(
                directoryFor(friend.roomId),
                friend.did,
                friend.name,
              );
              return (
                <li key={friend.did}>
                  <button
                    type="button"
                    class="room-item"
                    onClick={() => onOpenPeerProfile(friend.did, name)}
                  >
                    <Avatar id={friend.did} name={name} avatarCid={avatarCid} size={32} />
                    <span class="room-item-text">
                      <span class="room-name">{name}</span>
                      <span class="request-tag">{t("friends.outgoingLabel")}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    class="room-leave"
                    title={t("friends.cancelRequest")}
                    aria-label={t("friends.cancelRequest")}
                    onClick={() => onCancelRequest(friend.did)}
                  >
                    <X size={16} />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div class="sidebar-section sidebar-section--grow">
        <h3>{t("friends.title")}</h3>
        <ul class="friend-list">
          {acceptedFriends.length === 0 && <li class="friend-empty">{t("friends.empty")}</li>}
          {acceptedFriends.map((friend) => {
            const { name, avatarCid } = identityFor(
              directoryFor(friend.roomId),
              friend.did,
              friend.name,
            );
            const online = onlineDids.has(friend.did);
            return (
              <li key={friend.did}>
                <button
                  type="button"
                  class={`room-item ${friend.roomId === activeRoomId ? "room-item--active" : ""}`}
                  onClick={() => onSelectRoom(friend.roomId)}
                >
                  <span class="friend-avatar-wrap">
                    <Avatar id={friend.did} name={name} avatarCid={avatarCid} size={32} />
                    {online && <span class="online-dot" title={t("friends.online")} />}
                  </span>
                  <span class="room-item-text">
                    <span class="room-name">{name}</span>
                  </span>
                  {(unread[friend.roomId] ?? 0) > 0 && (
                    <span class="unread-badge">{unread[friend.roomId]}</span>
                  )}
                </button>
                <button
                  type="button"
                  class="room-copy"
                  title={t("account.viewPeerProfile", { name })}
                  aria-label={t("account.viewPeerProfile", { name })}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenPeerProfile(friend.did, name);
                  }}
                >
                  <User size={14} />
                </button>
                <button
                  type="button"
                  class="room-leave"
                  title={t("friends.remove")}
                  aria-label={t("friends.remove")}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveFriend(friend.did);
                  }}
                >
                  <X size={16} />
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </aside>
  );
}

interface ChannelListProps {
  channels: RoomChannel[];
  ready: boolean;
  activeText: string | null;
  activeVoice: string | null;
  voiceError: boolean;
  unread: ReadonlyMap<string, number>;
  participants: ReadonlyMap<string, Peer[]>;
  directory: ProfileDirectory;
  onSelectText: (id: string) => void;
  onSelectVoice: (id: string) => void;
  onCreate: (name: string, kind: ChannelKind) => Promise<boolean>;
  onRename: (id: string, name: string) => Promise<boolean>;
  onRemove: (id: string) => Promise<boolean>;
}

function ChannelList(props: ChannelListProps) {
  const t = useT();
  const [edit, setEdit] = useState<{ kind: ChannelKind; id?: string; name: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<RoomChannel | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<"limit" | "updateFailed" | null>(null);

  async function submit(event: JSX.TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!edit || !edit.name.trim() || saving) return;
    setError(null);
    setSaving(true);
    const ok = edit.id
      ? await props.onRename(edit.id, edit.name)
      : await props.onCreate(edit.name, edit.kind);
    setSaving(false);
    if (ok) setEdit(null);
    else setError("updateFailed");
  }

  function toggleCreate(kind: ChannelKind) {
    setError(null);
    if (edit?.kind === kind && !edit.id) {
      setEdit(null);
    } else if (props.channels.length >= MAX_ROOM_CHANNELS) {
      setError("limit");
    } else {
      setEdit({ kind, name: "" });
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    setPendingDelete(null);
    setError(null);
    if (!await props.onRemove(pendingDelete.id)) setError("updateFailed");
  }

  return (
    <div class="room-channels">
      {(["text", "voice"] as const).map((kind) => {
        const text = kind === "text";
        const label = t(text ? "channels.textGroup" : "channels.voiceGroup");
        const addLabel = t(text ? "channels.addText" : "channels.addVoice");
        const creating = edit?.kind === kind && !edit.id;
        const Icon = text ? Hash : Volume2;
        const renderForm = (draft: NonNullable<typeof edit>) => (
          <form class="channel-form" onSubmit={submit}>
            <input
              autoFocus
              aria-label={t("channels.name")}
              placeholder={t("channels.name")}
              maxLength={MAX_CHANNEL_NAME}
              value={draft.name}
              disabled={saving}
              onInput={(e) => setEdit({ ...draft, name: e.currentTarget.value })}
              required
            />
            <button type="submit" class="sidebar-add-btn" disabled={saving || !draft.name.trim()}
              aria-label={draft.id ? t("common.save") : addLabel}>
              <Check size={14} />
            </button>
            <button type="button" class="sidebar-add-btn" disabled={saving}
              aria-label={t("common.cancel")} onClick={() => setEdit(null)}>
              <X size={14} />
            </button>
          </form>
        );
        return (
          <section key={kind} aria-label={label}>
            <div class="sidebar-section-head channel-group-head">
              <h3><Icon size={13} aria-hidden="true" /> {label}</h3>
              <button type="button" class="sidebar-add-btn" disabled={!props.ready || saving}
                aria-label={addLabel} title={addLabel} aria-expanded={creating}
                onClick={() => toggleCreate(kind)}>
                {creating ? <X size={14} /> : <Plus size={14} />}
              </button>
            </div>
            {creating && edit && renderForm(edit)}
            <ul class="channel-list">
              {props.channels.filter((channel) => channel.kind === kind).map((channel) => {
                const { id, name } = channel;
                const selected = id === (text ? props.activeText : props.activeVoice);
                const unread = text ? props.unread.get(id) ?? 0 : 0;
                const renameLabel = t("channels.rename", { name });
                const deleteLabel = t("channels.remove", { name });
                const participants = props.participants.get(id) ?? [];
                return (
                  <li key={id}>
                    {edit?.id === id ? renderForm(edit) : (
                      <div class="channel-row">
                        <button type="button" class={`room-item channel-item ${selected ? "room-item--active" : ""}`}
                          title={name} aria-current={text && selected ? "true" : undefined}
                          aria-pressed={text ? undefined : selected} disabled={!text && !props.ready}
                          onClick={() => text ? props.onSelectText(id) : props.onSelectVoice(id)}>
                          <Icon size={14} aria-hidden="true" />
                          <span class="channel-label">{name}</span>
                          {unread > 0 && (
                            <span class="unread-badge" aria-label={t("channels.unread", { count: unread })}>
                              {unread}
                            </span>
                          )}
                        </button>
                        <button type="button" class="channel-action sidebar-add-btn"
                          title={renameLabel} aria-label={renameLabel} disabled={!props.ready || saving}
                          onClick={() => { setError(null); setEdit({ id, kind, name }); }}>
                          <Pencil size={12} />
                        </button>
                        {!channel.builtin && (
                          <button type="button" class="channel-action sidebar-add-btn"
                            title={deleteLabel} aria-label={deleteLabel} disabled={!props.ready || saving}
                            onClick={() => setPendingDelete(channel)}>
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    )}
                    {!text && participants.length > 0 && (
                      <ul class="channel-participants">
                        {participants.map((peer) => {
                          const fallback = peer.name || t("channels.unknownParticipant");
                          const identity = peer.did ? identityFor(props.directory, peer.did, fallback) : null;
                          const display = identity?.name ?? fallback;
                          return (
                            <li key={peer.id}>
                              <Avatar id={peer.id} name={display} avatarCid={identity?.avatarCid} size={18} />
                              <span>{display}</span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      {props.voiceError && <p class="channel-error" role="alert">{t("channels.joinFailed")}</p>}
      {error && <p class="channel-error" role="alert">{t(`channels.${error}`)}</p>}
      {pendingDelete && createPortal(
        <ConfirmDialog
          title={t("channels.remove", { name: pendingDelete.name })}
          message={t("channels.removeMessage", { name: pendingDelete.name })}
          onConfirm={confirmDelete}
          onCancel={() => setPendingDelete(null)}
        />, document.body,
      )}
    </div>
  );
}
