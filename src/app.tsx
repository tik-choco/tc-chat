import { RoomEscrowPanel } from "./components/RoomEscrowPanel";
import { useRoomEscrow } from "./hooks/useRoomEscrow";
import { PersonalVaultPanel } from "./components/PersonalVaultPanel";
import { usePersonalVault } from "./hooks/usePersonalVault";
import { eligibleRoom } from "./escrow/config";
import { useEffect, useMemo, useState } from "preact/hooks";
import "./styles/layout.css";
import "./styles/sidebar.css";
import "./styles/channels.css";
import "./styles/chat.css";
import "./styles/voice.css";
import "./styles/video.css";
import "./styles/username-gate.css";
import "./styles/board.css";
import "./styles/modal.css";
import "./styles/motion.css";
import "./styles/icons.css";
import "./styles/responsive.css";
import "./styles/devConsole.css";
import "./styles/onboarding.css";
import "./styles/calendar.css";
import "./styles/gif.css";
import "./styles/gallery.css";
import "./styles/markdown.css";
import "./styles/search.css";
import "./styles/archive.css";
import "./styles/personal.css";

import { UsernameGate } from "./components/UsernameGate";
import { Sidebar } from "./components/Sidebar";
import { RoomContent, type RoomTab } from "./components/RoomContent";
import { ProfilePanel } from "./components/ProfilePanel";
import { PeerProfileModal } from "./components/PeerProfileModal";
import { SettingsPanel } from "./components/SettingsPanel";
import { DevConsole } from "./components/DevConsole";
import { Onboarding } from "./components/Onboarding";
import { PersonalCalendarPanel } from "./components/PersonalCalendarPanel";
import { RoomNamePanel } from "./components/RoomNamePanel";
import { RoomIdentityPanel } from "./components/RoomIdentityPanel";
import { RoomInvitePanel } from "./components/RoomInvitePanel";
import { JoinRoomBanner } from "./components/JoinRoomBanner";
import { SearchPanel } from "./components/SearchPanel";
import { HistoryArchivePanel } from "./components/HistoryArchivePanel";
import { PersonalChat } from "./components/PersonalChat";
import { AiChat } from "./components/AiChat";
import { AgentPostDialog } from "./components/AgentPostDialog";
import type { AgentRoom } from "./agentTools/target";
import { useAgentTools } from "./hooks/useAgentTools";
import { useRooms } from "./hooks/useRooms";
import { useFriends } from "./hooks/useFriends";
import { useChatRoom } from "./hooks/useChatRoom";
import { useVoiceChat } from "./hooks/useVoiceChat";
import { useScreenShare } from "./hooks/useScreenShare";
import { useVideoCall } from "./hooks/useVideoCall";
import { usePostStream } from "./hooks/usePostStream";
import { useCalendarEvents } from "./hooks/useCalendarEvents";
import { useMediaGallery } from "./hooks/useMediaGallery";
import { usePersonalEvents } from "./hooks/usePersonalEvents";
import { usePersonalNotes } from "./hooks/usePersonalNotes";
import { useHistorySync } from "./hooks/useHistorySync";
import { roomHistoryState } from "./lib/roomHistory";
import { useMessageAlerts } from "./hooks/useMessageAlerts";
import { useProfile } from "./hooks/useProfile";
import { useProfileDirectory } from "./hooks/useProfileDirectory";
import { useRoomDisplayName } from "./hooks/useRoomDisplayName";
import { useRoomMeta } from "./hooks/useRoomMeta";
import { useRoomChannels } from "./hooks/useRoomChannels";
import { channelFallbackName } from "./lib/roomChannelsStore";
import {
  loadChannelReadTimes, loadChannelSelection, saveChannelReadTimes, saveChannelSelection,
  type ChannelReadTimes,
} from "./lib/channelViewStore";
import { useTheme } from "./hooks/useTheme";
import { useMutes } from "./hooks/useMutes";
import { useRoomNotify } from "./hooks/useRoomNotify";
import { DEFAULT_ROOM_ALERTS } from "./lib/roomNotifyStore";
import {
  loadUsername,
  saveUsername,
  loadChatDisplay,
  saveChatDisplay,
  loadDevMode,
  saveDevMode,
  loadMediaCaution,
  saveMediaCaution,
  loadLastView,
  saveLastView,
  loadPosts,
  purgeStaleGlobalRoomStorage,
  type ChatDisplay,
} from "./lib/chatStore";
import { resolveSharedIdentity } from "./lib/identityStorage";
import { sweepOrphanedIdentities } from "./lib/retiredIdentities";
import { identityFor } from "./lib/profileDirectory";
import { loadStoredDidIdentity, SharedIdentityMissingError, setSharedIdentityResolver } from "./crypto/didIdentity";
import {
  DEFAULT_TEXT_CHANNEL_ID,
  DEFAULT_VOICE_CHANNEL_ID,
  GLOBAL_ROOM_ID,
  LANDING_ROOM_ID,
  visibleLocation,
  roomSupportsChannels,
  isPersonalRoom,
  isAiRoom,
  hashForLocation,
  locationFromHash,
  type AppLocation,
} from "./lib/util";
import type { PostSurface } from "./lib/chatStore";
import type { SearchScopeRoom } from "./lib/postSearch";
import { MAX_INVITE_NAME } from "./lib/roomInvite";
import {
  shouldShowOnboarding,
  markOnboardingDone,
  subscribeOnboardingRequests,
  requestOnboarding,
} from "./lib/onboarding";
import { useT } from "./lib/i18n";

setSharedIdentityResolver(resolveSharedIdentity);

export function App() {
  const [username, setUsername] = useState(() => loadUsername());
  // Where to land: an explicit deep link in the hash wins; with no hash,
  // reopen whatever room/tab/thread was on screen last session (saved by the
  // hash-mirroring effect below); a first-ever visit gets LANDING_ROOM_ID.
  const [initialView] = useState<AppLocation>(
    () => {
      const fromHash = locationFromHash(window.location.hash);
      const hash = fromHash && visibleLocation(fromHash);
      if (hash) return hash.tab === "chat" ? hash : {
        ...hash, channelId: loadChannelSelection(hash.roomId).text ?? null,
      };
      const last = loadLastView();
      return last ? visibleLocation(last) : { roomId: LANDING_ROOM_ID, tab: "chat", threadId: null, channelId: null };
    },
  );
  const [activeRoomId, setActiveRoomId] = useState(initialView.roomId);
  const [roomTab, setRoomTab] = useState<RoomTab>(initialView.tab);
  const [selectedChannelId, setSelectedChannelId] = useState(initialView.channelId);
  const [pageVisible, setPageVisible] = useState(!document.hidden);
  const [readState, setReadState] = useState<{ roomId: string; times: ChannelReadTimes } | null>(null);
  // The board's open thread lives up here (not in ProjectBoard) so it can be
  // part of the URL — deep links straight into a thread — and of the
  // restored last view.
  const [boardThreadId, setBoardThreadId] = useState<string | null>(initialView.threadId);
  const [nodeId, setNodeId] = useState<string | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  // Which peer's read-only profile card is open (their DID + a fallback name).
  const [peerProfile, setPeerProfile] = useState<{ did: string; name: string } | null>(null);
  // On phones the sidebar is an off-canvas drawer (see responsive.css); this
  // toggles it. On desktop the sidebar is always docked and the flag is inert.
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [chatDisplay, setChatDisplay] = useState<ChatDisplay>(() => loadChatDisplay());
  const [devMode, setDevMode] = useState<boolean>(() => loadDevMode());
  const [mediaCaution, setMediaCaution] = useState<boolean>(() => loadMediaCaution());
  const [onboardingOpen, setOnboardingOpen] = useState(() => shouldShowOnboarding());
  const [personalCalendarOpen, setPersonalCalendarOpen] = useState(false);
  const [roomNameOpen, setRoomNameOpen] = useState(false);
  const [roomEscrowOpen, setRoomEscrowOpen] = useState(false);
  const [personalVaultOpen, setPersonalVaultOpen] = useState(false);
  // The room vault dialog belongs to the room it was opened for; switching
  // rooms (sidebar, hash navigation, search) must not carry it along.
  useEffect(() => setRoomEscrowOpen(false), [activeRoomId]);
  const [roomIdentityOpen, setRoomIdentityOpen] = useState(false);
  // Which room's invite share sheet is open (any room in the list, not just the
  // active one — the sidebar can invite to a room without switching to it).
  const [inviteRoomId, setInviteRoomId] = useState<string | null>(null);
  // The label an invite link carried for a room we haven't added yet (see the
  // "?name=" effect below) — used by the join banner and, until the room is
  // added, as its on-screen name.
  const [pendingInvite, setPendingInvite] = useState<{ roomId: string; name: string } | null>(null);
  // Rooms whose join banner was dismissed this session; deliberately not
  // persisted, so the offer comes back next time the room is opened.
  const [joinDismissed, setJoinDismissed] = useState<string[]>([]);

  // The global room became ephemeral (see chatStore's isEphemeralRoom) —
  // one-time sweep of whatever it persisted to this browser back when it
  // wasn't. No-ops once already clean.
  useEffect(() => {
    purgeStaleGlobalRoomStorage();
  }, []);

  const t = useT();
  const theme = useTheme();
  // Local mute list, shared by the peer profile card (mute/unmute) and the
  // settings panel (review/undo). The receive-side drop and the render-side
  // filter both live deeper, in usePostStream/useMessageAlerts.
  const { mutes, mutedDids, mute, unmute } = useMutes();
  // Per-room alerting prefs — orthogonal to muting a person: silencing a room
  // stops only the badge and the desktop notification, never delivery.
  const { alertsFor: roomAlertsFor, silencedRoomIds, setAlerts: setRoomAlerts } = useRoomNotify();
  const { profile, saveProfile } = useProfile(nodeId);
  const displayName = profile?.displayName || username;
  const { override: roomNameOverride, setOverride: setRoomNameOverride } =
    useRoomDisplayName(activeRoomId);
  const roomDisplayName = roomNameOverride || displayName;

  const { rooms, joinRoom, leaveRoom } = useRooms();
  // The personal notes space occupies a room slot but is NOT a swarm topic
  // (see PERSONAL_ROOM_ID). Every hook below that could reach the network is
  // handed `null` while it's on screen, so nothing is joined, sent or
  // received under this id. useChatRoom is the load-bearing one — it owns the
  // only joinRoomAsync call in the app, so cutting it here is what makes the
  // "never broadcast" promise structural rather than a matter of care.
  //
  // The AI chat space (AI_ROOM_ID) follows the same rule: its prompts go only to
  // the model provider the user picked, never onto a tc-chat swarm topic, so it
  // is gated here exactly like the notes space. `isLocalOnly` is the gate;
  // `isPersonal`/`isAi` only pick which surface renders.
  const isPersonal = isPersonalRoom(activeRoomId);
  const isAi = isAiRoom(activeRoomId);
  const isLocalOnly = isPersonal || isAi;
  const {
    friends,
    sendFriendRequest,
    acceptFriendRequest,
    declineFriendRequest,
    cancelFriendRequest,
    removeFriend,
  } = useFriends(isLocalOnly ? null : activeRoomId, nodeId, roomDisplayName);
  // DM room ids are derived from the accepted friend's DID pair.
  const activeFriend = friends.find((f) => f.roomId === activeRoomId && f.status === "accepted");
  const isDm = activeFriend !== undefined;
  const hasChannels = !isDm && roomSupportsChannels(activeRoomId);
  const personalEvents = usePersonalEvents();
  const personalNotes = usePersonalNotes();
  const {
    status,
    peers,
    messages,
    sendText,
    sendFile,
    sendStoredFile,
    toggleReaction: toggleChatReaction,
    editMessage,
    deleteMessage,
    typingNames,
    notifyTyping,
  } = useChatRoom(username && !isLocalOnly ? activeRoomId : null, roomDisplayName);
  const roomChannels = useRoomChannels(
    hasChannels ? activeRoomId : null, status === "joined", messages,
    t("channels.defaultText"), t("channels.defaultVoice"),
  );
  const selectedRecord = selectedChannelId && Object.hasOwn(roomChannels.records, selectedChannelId)
    ? roomChannels.records[selectedChannelId] : undefined;
  const activeTextChannel = hasChannels && selectedChannelId !== DEFAULT_VOICE_CHANNEL_ID && selectedRecord?.kind !== "voice"
    ? selectedChannelId ?? DEFAULT_TEXT_CHANNEL_ID : DEFAULT_TEXT_CHANNEL_ID;
  const textChannelName = (Object.hasOwn(roomChannels.records, activeTextChannel)
    ? roomChannels.records[activeTextChannel].name : undefined) ??
    (activeTextChannel === DEFAULT_TEXT_CHANNEL_ID ? t("channels.defaultText") : channelFallbackName(activeTextChannel).slice(1));

  useEffect(() => {
    const onVisibility = () => setPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  const lastRead = useMemo(() => readState?.roomId === activeRoomId
    ? readState.times : loadChannelReadTimes(activeRoomId), [activeRoomId, readState]);
  const viewingChannel = hasChannels && roomTab === "chat" && pageVisible;
  const { unreadByChannel, latestViewed } = useMemo(() => {
    const unreadByChannel = new Map<string, number>();
    let latestViewed = 0;
    if (hasChannels) {
      for (const message of messages) {
        if (message.roomId !== activeRoomId || message.deleted || !Number.isFinite(message.timestamp)) continue;
        const id = message.channel ?? DEFAULT_TEXT_CHANNEL_ID;
        if (viewingChannel && id === activeTextChannel) {
          latestViewed = Math.max(latestViewed, message.timestamp);
        } else if (message.fromId !== nodeId && message.timestamp > (Object.hasOwn(lastRead, id) ? lastRead[id] : 0)) {
          unreadByChannel.set(id, (unreadByChannel.get(id) ?? 0) + 1);
        }
      }
    }
    return { unreadByChannel, latestViewed };
  }, [messages, activeRoomId, activeTextChannel, hasChannels, viewingChannel, nodeId, lastRead]);

  useEffect(() => {
    if (!viewingChannel || status !== "joined") return;
    setReadState((previous) => {
      const times = previous?.roomId === activeRoomId ? previous.times : loadChannelReadTimes(activeRoomId);
      const old = Object.hasOwn(times, activeTextChannel) ? times[activeTextChannel] : 0;
      const time = Math.max(Date.now(), latestViewed);
      if (old >= time) return previous;
      const next = { ...times, [activeTextChannel]: time };
      saveChannelReadTimes(activeRoomId, next);
      return { roomId: activeRoomId, times: next };
    });
  }, [viewingChannel, status, activeRoomId, activeTextChannel, latestViewed]);
  // The board is the "board" surface of the same post engine — recursive
  // (parentId), so a comment is just a post whose parentId points at another.
  const {
    nodes,
    createPost: createNode,
    toggleReaction: toggleBoardReaction,
    editPost: editNode,
    deletePost: deleteNode,
  } = usePostStream(status === "joined" ? activeRoomId : null, "board", roomDisplayName);
  // The room calendar is the "calendar" surface of the same post engine.
  const { events, createEvent, editEvent, deleteEvent } = useCalendarEvents(
    status === "joined" ? activeRoomId : null,
    roomDisplayName,
  );
  // The shared media gallery is the "gallery" surface of the same post engine.
  const gallery = useMediaGallery(status === "joined" ? activeRoomId : null, roomDisplayName);
  // The global room is joinable by anyone, so voice/screen share/video call
  // (which would otherwise broadcast to whoever happens to be present) are
  // disabled there.
  const inCallableRoom = status === "joined" && activeRoomId !== GLOBAL_ROOM_ID;
  const voice = useVoiceChat(inCallableRoom ? activeRoomId : null, peers, roomDisplayName);
  const { channelId: joinedVoiceChannel, leave: leaveVoice } = voice;
  useEffect(() => {
    if (!hasChannels || !joinedVoiceChannel) return;
    if (roomChannels.records[joinedVoiceChannel]?.deleted) {
      leaveVoice();
    } else {
      saveChannelSelection(activeRoomId, { voice: joinedVoiceChannel });
    }
  }, [activeRoomId, hasChannels, roomChannels.records, joinedVoiceChannel, leaveVoice]);

  const preferredVoiceChannel = hasChannels ? loadChannelSelection(activeRoomId).voice : undefined;
  const joinVoiceChannel = preferredVoiceChannel && roomChannels.channels.some(({ id, kind }) =>
    id === preferredVoiceChannel && kind === "voice") ? preferredVoiceChannel : DEFAULT_VOICE_CHANNEL_ID;
  const voiceChannelName = roomChannels.channels.find(({ id }) => id === joinedVoiceChannel)?.name;
  const remoteVoiceCount = Math.max(0,
    (voice.participantsByChannel.get(joinedVoiceChannel ?? joinVoiceChannel)?.length ?? 0) - Number(voice.joined));
  const screenShare = useScreenShare(inCallableRoom ? activeRoomId : null);
  const videoCall = useVideoCall(inCallableRoom ? activeRoomId : null);
  // Late joiners request prior chat + board history once they're in the room.
  const peerHistory = useHistorySync(status === "joined" ? activeRoomId : null);
  // Unread badges + desktop notifications for chat arriving in rooms we're
  // not looking at (incl. every accepted friend's DM, joined in background).
  const { unread, notifPermission, requestNotifications } = useMessageAlerts(
    activeRoomId,
    nodeId,
    friends,
  );
  // Share our profile with peers and collect theirs (names + avatars).
  const { directory, directoryFor } = useProfileDirectory(
    status === "joined" ? activeRoomId : null,
    profile,
    roomDisplayName,
  );
  // The room's SHARED name/icon (set by any peer, synced to everyone) —
  // distinct from `rooms`' per-peer local labels above.
  const {
    meta: sharedRoomMeta,
    metaFor: sharedRoomMetaFor,
    setRoomMeta,
  } = useRoomMeta(status === "joined" ? activeRoomId : null);

  // The PERSONAL distributed vault (notes, personal calendar, AI chats) is a
  // separate, identity-keyed backup that runs for the whole page lifetime,
  // independent of which room is on screen.
  const personalVault = usePersonalVault(nodeId);

  const roomEscrow = useRoomEscrow(status === "joined" && eligibleRoom(activeRoomId) ? activeRoomId : null,
    nodeId ? friends.filter(f => f.status === "accepted").map(f => f.roomId) : []);

  useEffect(() => {
    if (!username) return;
    // posts identify their sender by DID (see PostWire in usePostStream), so
    // "is this mine" comparisons need the local DID, not mistlib's own
    // transport-level node id.
    //
    // The local mirror is used right away. Once mistlib is initialized, it is
    // reconciled with the shared cross-app DID (see didIdentity.ts), which
    // rewrites the mirror in place, so later ensureDidIdentity() calls pick it
    // up. Without a mirror there is no DID until the shared one was looked up:
    // minting one early would split this app from the others.
    const stored = loadStoredDidIdentity();
    if (stored) setNodeId(stored.did);
    let retry: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const resolve = () => {
      resolveSharedIdentity().then(
        (identity) => {
          if (!cancelled) setNodeId(identity.did);
          void sweepOrphanedIdentities();
        },
        (error) => {
          if (cancelled || stored) return; // keep using the local identity
          // A lost key is shown by SharedIdentityAlert until an attempt finds it.
          if (!(error instanceof SharedIdentityMissingError)) {
            console.warn("tc-chat: the shared identity cannot be read yet", error);
          }
          retry = setTimeout(resolve, 5_000);
        },
      );
    };
    resolve();
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [username]);

  // Reflect the on-screen location into the URL hash (see hashForLocation)
  // and remember it as the view to restore next launch. replaceState (not
  // push) keeps channel-hopping out of the back stack, and — since it fires
  // no hashchange — won't loop with the listener below.
  useEffect(() => {
    const view: AppLocation = {
      roomId: activeRoomId, tab: roomTab, threadId: boardThreadId,
      channelId: activeTextChannel === DEFAULT_TEXT_CHANNEL_ID ? null : activeTextChannel,
    };
    const target = hashForLocation(view);
    if (window.location.hash !== target) {
      window.history.replaceState(null, "", target);
    }
    saveLastView(view);
    if (hasChannels) saveChannelSelection(activeRoomId, { text: view.channelId });
  }, [activeRoomId, roomTab, boardThreadId, activeTextChannel, hasChannels]);

  // The reverse direction: browser back/forward, a pasted deep link, or a hand
  // edit of the hash navigates. This only fires for real external navigation
  // (the mirroring effect above uses replaceState, which emits no hashchange),
  // so applying the URL verbatim — room, tab and thread — is correct. The
  // voice/screen-share hooks self-tear down when their roomId changes, so
  // plain setState calls are enough here.
  useEffect(() => {
    function onHashChange() {
      const raw = locationFromHash(window.location.hash);
      if (!raw) return;
      const loc = visibleLocation(raw);
      setActiveRoomId((cur) => (cur === loc.roomId ? cur : loc.roomId));
      setRoomTab(loc.tab);
      setBoardThreadId(loc.threadId);
      setSelectedChannelId(loc.tab === "chat" ? loc.channelId : loadChannelSelection(loc.roomId).text ?? null);
    }
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // A "?name=<label>" query param — carried by invite links (see roomInvite.ts)
  // and by cross-app hand-off links (e.g. a sibling app's "open our party's chat
  // room" button) — is the inviter's label for the room in the hash. Consumed
  // once and stripped from the URL. It does NOT add the room to the room list
  // on its own: the JoinRoomBanner below asks first, so following a link never
  // silently grows someone's sidebar. An already-known room (named by the user,
  // or visited before) keeps its own label, and the global room is never
  // relabelled this way.
  useEffect(() => {
    if (!username) return;
    const params = new URLSearchParams(window.location.search);
    const name = params.get("name");
    if (!name) return;
    window.history.replaceState(null, "", window.location.pathname + window.location.hash);
    if (activeRoomId !== GLOBAL_ROOM_ID && !rooms.some((r) => r.id === activeRoomId)) {
      setPendingInvite({ roomId: activeRoomId, name: name.trim().slice(0, MAX_INVITE_NAME) });
    }
    // Deliberately keyed on `username` alone, not on activeRoomId/rooms: the
    // "?name=" param is consumed exactly once, for the room the URL landed on,
    // and is stripped from the URL above. Re-running on a later room switch
    // would either find no param (harmless but pointless) or, if it somehow
    // did, relabel the wrong room.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [username]);

  // Escape closes the mobile drawer (a common, expected gesture).
  useEffect(() => {
    if (!sidebarOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setSidebarOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sidebarOpen]);

  // Lets Settings ("View guide") re-open the onboarding guide on demand.
  useEffect(() => subscribeOnboardingRequests(() => setOnboardingOpen(true)), []);

  function closeOnboarding() {
    markOnboardingDone();
    setOnboardingOpen(false);
  }

  function handleUsernameSubmit(name: string) {
    saveUsername(name);
    setUsername(name);
  }

  function handleChangeChatDisplay(display: ChatDisplay) {
    setChatDisplay(display);
    saveChatDisplay(display);
  }

  function handleChangeDevMode(enabled: boolean) {
    setDevMode(enabled);
    saveDevMode(enabled);
  }

  function handleChangeMediaCaution(enabled: boolean) {
    setMediaCaution(enabled);
    saveMediaCaution(enabled);
  }

  function handleSelectRoom(id: string) {
    if (id !== activeRoomId) {
      voice.leave();
      screenShare.stop();
      videoCall.stop();
      setActiveRoomId(id);
      setSelectedChannelId(loadChannelSelection(id).text ?? null);
    }
    setRoomTab("chat");
    setBoardThreadId(null);
    setSidebarOpen(false); // dismiss the drawer once a room is picked (mobile)
  }

  function handleSelectText(id: string) {
    setSelectedChannelId(id === DEFAULT_TEXT_CHANNEL_ID ? null : id);
    setRoomTab("chat");
    setBoardThreadId(null);
    setSidebarOpen(false);
  }

  async function handleRemoveChannel(id: string) {
    const ok = await roomChannels.remove(id);
    if (ok) setSelectedChannelId((current) => current === id ? null : current);
    return ok;
  }

  function handleLeaveRoom(id: string) {
    leaveRoom(id);
    if (activeRoomId === id) handleSelectRoom(LANDING_ROOM_ID);
  }

  function handleSendFriendRequest(name: string) {
    if (!peerProfile) return;
    sendFriendRequest(peerProfile.did, name);
  }

  /**
   * Walks a board post up its `parentId` chain to the root of its thread, since
   * ProjectBoard's `openThreadId` only ever matches a root (a nested reply id
   * would open nothing). Reads the target room's stored board stream directly:
   * a search hit is usually in a room we haven't switched to yet, so the
   * board's own live `nodes` don't cover it. The `seen` set guards against a
   * cycle in peer-supplied parent links.
   */
  function boardThreadRootFor(roomId: string, postId: string): string {
    const posts = loadPosts("board", roomId);
    const seen = new Set<string>();
    let current = posts.find((p) => p.id === postId);
    while (current?.parentId && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = posts.find((p) => p.id === current!.parentId);
      if (!parent) break;
      current = parent;
    }
    return current?.id ?? postId;
  }

  /**
   * Navigates to a search hit. The room + tab always land correctly; on the
   * board we additionally open the containing thread. There's no
   * scroll-to-post mechanism in any surface yet, so within a long stream the
   * user still has to spot the message themselves.
   */
  function handleSearchJump(roomId: string, surface: PostSurface, postId: string, channelId?: string) {
    if (roomId !== activeRoomId) {
      voice.leave();
      screenShare.stop();
      videoCall.stop();
      setActiveRoomId(roomId);
    }
    if (surface === "chat" || roomId !== activeRoomId) {
      setSelectedChannelId(surface === "chat" ? channelId ?? null : loadChannelSelection(roomId).text ?? null);
    }
    setRoomTab(surface);
    setBoardThreadId(surface === "board" ? boardThreadRootFor(roomId, postId) : null);
    setSidebarOpen(false);
  }

  function handleRemoveFriend(did: string) {
    const friend = friends.find((f) => f.did === did && f.status === "accepted");
    removeFriend(did);
    if (friend && activeRoomId === friend.roomId) handleSelectRoom(LANDING_ROOM_ID);
  }

  const activeRoom = rooms.find((r) => r.id === activeRoomId);
  // The label an invite link supplied for this room, until it's added to the
  // room list (at which point the list's own label takes over).
  const invitedName = pendingInvite?.roomId === activeRoomId ? pendingInvite.name : null;
  // The shared name (set by any peer, synced via useRoomMeta) wins over this
  // peer's own local room label; DMs and the global room never have one.
  const roomName = isPersonal
    ? t("personal.title")
    : isAi
    ? t("ai.title")
    : (!isDm && sharedRoomMeta?.name) ||
      activeRoom?.name ||
      invitedName ||
      (activeFriend
        ? identityFor(directory, activeFriend.did, activeFriend.name).name
        : undefined) ||
      activeRoomId;
  // What a paired AI agent may see and post to: only the room on screen.
  const agentRoom: AgentRoom | null = isLocalOnly ? null : {
    id: activeRoomId,
    name: roomName,
    canPost: status === "joined",
    peers: peers.length,
    channels: hasChannels
      ? roomChannels.channels.filter(({ kind }) => kind === "text").map(({ id, name }) => ({ id, name }))
      : [],
  };
  const agentTools = useAgentTools(!!username, {
    room: () => agentRoom,
    post: (text, channelId) => sendText(text, null, channelId),
  });

  if (!username) {
    return <UsernameGate onSubmit={handleUsernameSubmit} />;
  }

  // Everything worth searching: the room list, every accepted friend's DM (a
  // DM's id is derived, never in `rooms` — see friendsStore), and the room on
  // screen even when it's a link-only room that was never added to the list.
  const searchRooms: SearchScopeRoom[] = [
    ...rooms.map((r) => ({ id: r.id, name: sharedRoomMetaFor(r.id)?.name || r.name })),
    ...friends
      .filter((f) => f.status === "accepted")
      .map((f) => ({ id: f.roomId, name: identityFor(directoryFor(f.roomId), f.did, f.name).name })),
  ];
  // The personal space is deliberately out of scope: postSearch reads
  // chatStore's localStorage post lists, and notes live in the OPFS KV store
  // instead — including it would only ever add a room that never matches.
  if (!isLocalOnly && !searchRooms.some((r) => r.id === activeRoomId)) {
    searchRooms.push({ id: activeRoomId, name: roomName });
  }

  // Silenced rooms, resolved to display names so Settings can list them. A room
  // whose preference outlived the room itself (left, or a removed friend's DM)
  // still gets a row — under its raw id — so the setting is never unreachable.
  const silencedRooms = silencedRoomIds.map((id) => ({
    id,
    name: searchRooms.find((r) => r.id === id)?.name ?? id,
  }));

  const canEditRoomIdentity = status === "joined" && activeRoomId !== GLOBAL_ROOM_ID && !isDm;
  // There is nobody to invite to a space only this device can see.
  const canInvite = activeRoomId !== GLOBAL_ROOM_ID && !isDm && !isLocalOnly;
  // A room reached by link (invite or plain deep link) is fully usable without
  // being in the room list — the swarm join follows the URL — so the only thing
  // missing is a way back to it later. Offer to add it rather than doing it
  // silently; DMs and the global room are always reachable, so they never ask.
  // The personal space is never in `rooms` either, but it's built in rather
  // than link-reached — there is nothing to join.
  const showJoinBanner =
    activeRoomId !== GLOBAL_ROOM_ID &&
    !isDm &&
    !isLocalOnly &&
    !activeRoom &&
    !joinDismissed.includes(activeRoomId);

  function handleJoinActiveRoom() {
    joinRoom(activeRoomId, roomName);
    setPendingInvite((cur) => (cur?.roomId === activeRoomId ? null : cur));
  }

  const inviteRoomMeta = inviteRoomId ? sharedRoomMetaFor(inviteRoomId) : undefined;

  return (
    <div class="app-shell">
      <Sidebar
        open={sidebarOpen}
        profile={profile}
        displayName={displayName}
        theme={theme.theme}
        onToggleTheme={theme.toggle}
        onOpenProfile={() => {
          setProfileOpen(true);
          setSidebarOpen(false);
        }}
        onOpenSettings={() => {
          setSettingsOpen(true);
          setSidebarOpen(false);
        }}
        onOpenPersonalCalendar={() => {
          setPersonalCalendarOpen(true);
          setSidebarOpen(false);
        }}
        onOpenSearch={() => {
          setSearchOpen(true);
          setSidebarOpen(false);
        }}
        rooms={rooms}
        roomMetaFor={sharedRoomMetaFor}
        activeRoomId={activeRoomId}
        linkRoomName={!activeRoom && hasChannels ? roomName : undefined}
        channelList={hasChannels ? {
          channels: roomChannels.channels,
          ready: status === "joined",
          activeText: roomTab === "chat" ? activeTextChannel : null,
          activeVoice: voice.channelId,
          voiceError: voice.error && (sidebarOpen || roomTab !== "chat"),
          unread: roomAlertsFor(activeRoomId).badge ? unreadByChannel : new Map(),
          participants: voice.participantsByChannel,
          directory,
          onSelectText: handleSelectText,
          onSelectVoice: (id) => void voice.join(id),
          onCreate: roomChannels.create,
          onRename: roomChannels.rename,
          onRemove: handleRemoveChannel,
        } : undefined}
        onSelectRoom={handleSelectRoom}
        onJoinRoom={(id, name) => joinRoom(id, name)}
        onLeaveRoom={handleLeaveRoom}
        onInviteToRoom={(id) => {
          setInviteRoomId(id);
          setSidebarOpen(false);
        }}
        peers={peers}
        onOpenPeerProfile={(did, name) => setPeerProfile({ did, name })}
        friends={friends}
        directoryFor={directoryFor}
        onRemoveFriend={handleRemoveFriend}
        onAcceptRequest={acceptFriendRequest}
        onDeclineRequest={declineFriendRequest}
        onCancelRequest={cancelFriendRequest}
        unread={unread}
      />
      {sidebarOpen && (
        <button
          type="button"
          class="sidebar-backdrop"
          aria-label={t("common.closeMenu")}
          onClick={() => setSidebarOpen(false)}
        />
      )}
      {isAi ? (
        // Like the notes space: one surface, no room shell, nothing joined.
        <AiChat onOpenSidebar={() => setSidebarOpen(true)} />
      ) : isPersonal ? (
        // A single surface, not the four-tab room shell: the board/calendar/
        // gallery tabs are all backed by the swarm-fed post engine, which this
        // space deliberately isn't wired to.
        <PersonalChat
          notes={personalNotes.notes}
          ready={personalNotes.ready}
          error={personalNotes.error}
          onDismissError={personalNotes.dismissError}
          onOpenSidebar={() => setSidebarOpen(true)}
          onOpenVault={() => setPersonalVaultOpen(true)}
          vaultStatus={personalVault.view.status}
          onAddText={personalNotes.addText}
          onAddAttachment={personalNotes.addAttachment}
          onEditNote={personalNotes.editNote}
          onRemoveNote={personalNotes.removeNote}
        />
      ) : (
        <RoomContent
          onOpenEscrow={eligibleRoom(activeRoomId) ? () => setRoomEscrowOpen(true) : undefined}
          escrowStatus={roomEscrow.view.status}
          history={roomHistoryState(activeRoomId, status, peerHistory, roomEscrow.view)}
          tab={roomTab}
          onChangeTab={setRoomTab}
          onOpenSidebar={() => setSidebarOpen(true)}
          banner={
            showJoinBanner ? (
              <JoinRoomBanner
                roomName={roomName}
                invited={invitedName !== null}
                onJoin={handleJoinActiveRoom}
                onDismiss={() => setJoinDismissed((ids) => [...ids, activeRoomId])}
              />
            ) : null
          }
          chatWindowProps={{
            roomId: activeRoomId,
            roomName,
            channelId: activeTextChannel,
            channelName: hasChannels ? textChannelName : undefined,
            channelReadOnly: selectedRecord?.deleted && selectedRecord.kind === "text",
            roomIconCid: isDm ? undefined : sharedRoomMeta?.iconCid,
            isDm,
            localNodeId: nodeId,
            messages,
            ready: status === "joined",
            chatDisplay,
            directory,
            peers,
            selfName: roomDisplayName,
            typingNames,
            onTyping: notifyTyping,
            onSendText: (text, reply) => sendText(text, reply, activeTextChannel),
            onSendFile: (file) => sendFile(file, activeTextChannel),
            onSendStoredFile: (entry) => sendStoredFile(entry, activeTextChannel),
            onToggleReaction: toggleChatReaction,
            onEditMessage: editMessage,
            onDeleteMessage: deleteMessage,
            onOpenProfile: (did, name) => setPeerProfile({ did, name }),
            onEditSelfRoomName: () => setRoomNameOpen(true),
            onEditRoomIdentity: canEditRoomIdentity ? () => setRoomIdentityOpen(true) : undefined,
            onInvite: canInvite ? () => setInviteRoomId(activeRoomId) : undefined,
            voice,
            voiceChannelName,
            joinVoiceChannel,
            remoteVoiceCount,
            screenShare,
            videoCall,
          }}
          boardProps={{
            roomName,
            localNodeId: nodeId,
            nodes,
            ready: status === "joined",
            directory,
            onCreate: createNode,
            onToggleReaction: toggleBoardReaction,
            onEdit: editNode,
            onDelete: deleteNode,
            openThreadId: boardThreadId,
            onOpenThread: setBoardThreadId,
          }}
          calendarProps={{
            roomName,
            localNodeId: nodeId,
            events,
            ready: status === "joined",
            directory,
            onCreate: createEvent,
            onEdit: editEvent,
            onDelete: deleteEvent,
          }}
          galleryProps={{
            roomName,
            localNodeId: nodeId,
            items: gallery.items,
            ready: status === "joined",
            directory,
            onAddFiles: gallery.addFiles,
            onAddStoredFile: gallery.addStoredFile,
            onToggleReaction: gallery.toggleReaction,
            onDelete: gallery.deleteItem,
          }}
        />
      )}

      {roomTab !== "chat" && voice.remoteTracks.map(({ trackId, fromId, stream }) => (
        <audio key={`${fromId}:${trackId}`} autoPlay ref={(element) => {
          if (element && element.srcObject !== stream) element.srcObject = stream;
        }} />
      ))}

      {profileOpen && profile && (
        <ProfilePanel
          profile={profile}
          onSave={saveProfile}
          onClose={() => setProfileOpen(false)}
        />
      )}

      {settingsOpen && (
        <SettingsPanel
          chatDisplay={chatDisplay}
          onChangeChatDisplay={handleChangeChatDisplay}
          devMode={devMode}
          onChangeDevMode={handleChangeDevMode}
          notifPermission={notifPermission}
          onRequestNotifications={requestNotifications}
          mediaCaution={mediaCaution}
          onChangeMediaCaution={handleChangeMediaCaution}
          mutes={mutes}
          onUnmute={unmute}
          activeRoomName={roomName}
          activeRoomAlerts={roomAlertsFor(activeRoomId)}
          onChangeActiveRoomAlerts={(prefs) => setRoomAlerts(activeRoomId, prefs)}
          silencedRooms={silencedRooms}
          onResetRoomAlerts={(id) => setRoomAlerts(id, DEFAULT_ROOM_ALERTS)}
          agentTools={agentTools}
          onOpenPersonalVault={() => {
            setSettingsOpen(false);
            setPersonalVaultOpen(true);
          }}
          onOpenArchive={() => {
            setSettingsOpen(false);
            setArchiveOpen(true);
          }}
          onClose={() => setSettingsOpen(false)}
          onOpenGuide={() => {
            setSettingsOpen(false);
            requestOnboarding();
          }}
        />
      )}

      {devMode && <DevConsole onClose={() => handleChangeDevMode(false)} />}

      {onboardingOpen && <Onboarding onClose={closeOnboarding} />}

      {personalCalendarOpen && (
        <PersonalCalendarPanel
          events={personalEvents.events}
          onAdd={personalEvents.addEvent}
          onEdit={personalEvents.editEvent}
          onRemove={personalEvents.removeEvent}
          onClose={() => setPersonalCalendarOpen(false)}
        />
      )}

      {personalVaultOpen && (
        <PersonalVaultPanel vault={personalVault} onClose={() => setPersonalVaultOpen(false)} />
      )}

      {roomEscrowOpen && eligibleRoom(activeRoomId) && <RoomEscrowPanel key={activeRoomId} roomId={activeRoomId} escrow={roomEscrow} onClose={() => setRoomEscrowOpen(false)} />}

      {roomNameOpen && (
        <RoomNamePanel
          roomName={roomName}
          globalName={displayName}
          value={roomNameOverride}
          onSave={setRoomNameOverride}
          onClose={() => setRoomNameOpen(false)}
        />
      )}

      {roomIdentityOpen && canEditRoomIdentity && (
        <RoomIdentityPanel
          roomId={activeRoomId}
          currentName={roomName}
          currentIconCid={sharedRoomMeta?.iconCid}
          onSave={setRoomMeta}
          onClose={() => setRoomIdentityOpen(false)}
        />
      )}

      {inviteRoomId && (
        <RoomInvitePanel
          roomId={inviteRoomId}
          roomName={
            inviteRoomMeta?.name ||
            rooms.find((r) => r.id === inviteRoomId)?.name ||
            inviteRoomId
          }
          roomIconCid={inviteRoomMeta?.iconCid}
          selfName={displayName}
          friends={friends}
          directoryFor={directoryFor}
          onClose={() => setInviteRoomId(null)}
        />
      )}

      {peerProfile && (
        <PeerProfileModal
          did={peerProfile.did}
          fallbackName={peerProfile.name}
          directory={directory}
          selfDid={nodeId}
          friendStatus={friends.find((f) => f.did === peerProfile.did)?.status ?? null}
          onSendRequest={handleSendFriendRequest}
          onAcceptRequest={() => peerProfile && acceptFriendRequest(peerProfile.did)}
          onDeclineRequest={() => peerProfile && declineFriendRequest(peerProfile.did)}
          onCancelRequest={() => peerProfile && cancelFriendRequest(peerProfile.did)}
          muted={mutedDids.has(peerProfile.did)}
          onMute={(name) => mute(peerProfile.did, name)}
          onUnmute={() => unmute(peerProfile.did)}
          onClose={() => setPeerProfile(null)}
        />
      )}

      {searchOpen && (
        <SearchPanel
          rooms={searchRooms}
          onJump={handleSearchJump}
          onClose={() => setSearchOpen(false)}
        />
      )}

      {archiveOpen && (
        <HistoryArchivePanel rooms={searchRooms} onClose={() => setArchiveOpen(false)} />
      )}

      {agentTools.request && <AgentPostDialog request={agentTools.request} room={agentRoom} />}
    </div>
  );
}
