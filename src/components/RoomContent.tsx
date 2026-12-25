import "../styles/escrow.css";
import type { ComponentChildren, ComponentProps } from "preact";
import { Menu, MessageCircle, LayoutList, CalendarDays, Images, DatabaseBackup, LoaderCircle, CloudOff } from "lucide-preact";
import { ChatWindow } from "./ChatWindow";
import { ProjectBoard } from "./ProjectBoard";
import { CalendarView } from "./CalendarView";
import { MediaGalleryView } from "./MediaGalleryView";
import { useT } from "../lib/i18n";
import type { RoomTab } from "../lib/util";
import { historyMessageKey, type RoomHistoryState } from "../lib/roomHistory";
import type { EscrowStatus } from "../escrow/controller";

// Re-exported so tab consumers don't need to know the type lives in util
// (where the hash codec needs it) rather than here (where the tab bar is).
export type { RoomTab };

export function RoomContent(props: {
  tab: RoomTab;
  onOpenEscrow?: () => void;
  /** Current distributed-vault status, shown as a dot on the vault button. */
  escrowStatus?: EscrowStatus;
  /** Whether past posts have been obtained from peers or the vault. */
  history?: RoomHistoryState;
  onChangeTab: (tab: RoomTab) => void;
  /** Mobile only: opens the off-canvas sidebar drawer. */
  onOpenSidebar: () => void;
  /** Room-level notice shown under the tab bar on every tab (see JoinRoomBanner). */
  banner?: ComponentChildren;
  chatWindowProps: ComponentProps<typeof ChatWindow>;
  boardProps: ComponentProps<typeof ProjectBoard>;
  calendarProps: ComponentProps<typeof CalendarView>;
  galleryProps: ComponentProps<typeof MediaGalleryView>;
}) {
  const {
    tab,
    history = "ready",
    onChangeTab,
    onOpenSidebar,
    banner,
    chatWindowProps,
    boardProps,
    calendarProps,
    galleryProps,
  } = props;
  const t = useT();
  const historyKey = historyMessageKey(history);
  return (
    <div class="room-content">
      <div class="room-tabs">
        <button
          type="button"
          class="room-tabs-menu"
          aria-label={t("chat.openMenu")}
          onClick={onOpenSidebar}
        >
          <Menu size={22} />
        </button>
        <button
          type="button"
          class={`room-tab ${tab === "chat" ? "room-tab--active" : ""}`}
          title={t("chat.chatTab")}
          onClick={() => onChangeTab("chat")}
        >
          <MessageCircle size={16} />
          <span class="tab-label">{t("chat.chatTab")}</span>
        </button>
        <button
          type="button"
          class={`room-tab ${tab === "board" ? "room-tab--active" : ""}`}
          title={t("chat.boardTab")}
          onClick={() => onChangeTab("board")}
        >
          <LayoutList size={16} />
          <span class="tab-label">{t("chat.boardTab")}</span>
        </button>
        <button
          type="button"
          class={`room-tab ${tab === "calendar" ? "room-tab--active" : ""}`}
          title={t("chat.calendarTab")}
          onClick={() => onChangeTab("calendar")}
        >
          <CalendarDays size={16} />
          <span class="tab-label">{t("chat.calendarTab")}</span>
        </button>
        <button
          type="button"
          class={`room-tab ${tab === "gallery" ? "room-tab--active" : ""}`}
          title={t("chat.galleryTab")}
          onClick={() => onChangeTab("gallery")}
        >
          <Images size={16} />
          <span class="tab-label">{t("chat.galleryTab")}</span>
        </button>
        <span class="room-history-status" role="status">
          {historyKey && (
            <span class="room-history-chip" title={t(historyKey)}>
              {history === "loading" ? <LoaderCircle size={14} class="room-history-spinner" /> : <CloudOff size={14} />}
              <span class="room-history-label">{t(historyKey)}</span>
            </span>
          )}
        </span>
        {props.onOpenEscrow && (
          // Not a tab (it opens a dialog), so it sits apart at the far end of
          // the bar as an icon button; the dot mirrors the vault's status.
          <button
            type="button"
            class="room-vault-btn"
            title={`${t("escrow.open")} — ${t(("escrow." + (props.escrowStatus ?? "searching")) as "escrow.ready")}`}
            aria-label={t("escrow.open")}
            onClick={props.onOpenEscrow}
          >
            <DatabaseBackup size={16} />
            <span class="btn-label">{t("escrow.title")}</span>
            <span class={`vault-dot vault-dot--${props.escrowStatus ?? "searching"}`} aria-hidden="true" />
          </button>
        )}
      </div>
      {banner}
      <div class="room-content-body">
        {tab === "chat" ? (
          <ChatWindow {...chatWindowProps} history={history} />
        ) : tab === "board" ? (
          <ProjectBoard {...boardProps} history={history} />
        ) : tab === "calendar" ? (
          <CalendarView {...calendarProps} history={history} />
        ) : (
          <MediaGalleryView {...galleryProps} history={history} />
        )}
      </div>
    </div>
  );
}
