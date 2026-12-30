import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { Paperclip, Archive, Send, ImagePlay } from "lucide-preact";
import { loadTcStorageFiles, type TcStorageFileEntry } from "../interop/tcStorageFiles";
import { StoragePicker } from "./StoragePicker";
import { VoiceRecorder } from "./VoiceRecorder";
import { GifPicker } from "./GifPicker";
import { useT } from "../lib/i18n";
import { clearDraft, loadDraft, saveDraft } from "../lib/draftStore";

// Auto-grow cap: roughly 6 lines of text at the input's font/line-height,
// plus its vertical padding. Kept in sync with the max-height set on
// .text-input in chat.css — that CSS cap is the real backstop if this drifts.
const MAX_TEXTAREA_HEIGHT = 140;

// Draft writes land on localStorage (synchronous, on the typing path), so
// they're throttled rather than fired on every keystroke — same tradeoff as
// the rest of this app's best-effort persistence.
const DRAFT_SAVE_DEBOUNCE_MS = 400;

export function MessageInput(props: {
  roomId: string;
  disabled: boolean;
  placeholder?: string;
  onTyping?: () => void;
  /** A rejection means the text was not sent: it is put back into the field. */
  onSendText: (text: string) => void | Promise<void>;
  /** A rejection means the file was not sent: a voice recording stays for another try. */
  onSendFile: (file: File) => void | Promise<void>;
  onSendStoredFile: (entry: TcStorageFileEntry) => void;
}) {
  const t = useT();
  const [text, setText] = useState(() => loadDraft(props.roomId));
  // The latest text for a send that fails later, when `text` of that render is stale.
  const textRef = useRef(text);
  // The room whose text the field holds; null once unmounted.
  const openRoomRef = useRef<string | null>(null);
  // What failed sends put at the start of the field, so that a further one goes after it.
  const restoredRef = useRef("");
  const [sendFailed, setSendFailed] = useState(false);
  const [showStoragePicker, setShowStoragePicker] = useState(false);
  // While the voice recorder is recording/previewing/erroring, it replaces
  // the rest of the input row (attach/text/send) instead of sitting beside it.
  const [voiceActive, setVoiceActive] = useState(false);
  const [showGifPicker, setShowGifPicker] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // Mutable so the debounce callback and the unmount/room-switch flush always
  // see the latest pending value without re-subscribing on every keystroke.
  const draftSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraftRef = useRef<{ roomId: string; text: string } | null>(null);

  function changeText(value: string) {
    textRef.current = value;
    setText(value);
  }

  function flushPendingDraft() {
    if (draftSaveTimer.current !== null) {
      clearTimeout(draftSaveTimer.current);
      draftSaveTimer.current = null;
    }
    if (pendingDraftRef.current) {
      saveDraft(pendingDraftRef.current.roomId, pendingDraftRef.current.text);
      pendingDraftRef.current = null;
    }
  }

  function cancelPendingDraft() {
    pendingDraftRef.current = null;
    flushPendingDraft(); // only stops the timer now
  }

  // Re-seed the composer whenever the room changes: load the incoming room's
  // saved draft, and — via the cleanup, which fires for the OLD roomId before
  // the new one is applied — flush (don't drop) whatever was still pending
  // for the room being left. The same cleanup covers the final unmount (e.g.
  // the whole chat window closing), so the last debounced-but-unsaved
  // characters aren't lost there either.
  useEffect(() => {
    openRoomRef.current = props.roomId;
    changeText(loadDraft(props.roomId));
    setSendFailed(false);
    return () => {
      openRoomRef.current = null;
      flushPendingDraft();
    };
  }, [props.roomId]);

  function scheduleDraftSave(roomId: string, value: string) {
    pendingDraftRef.current = { roomId, text: value };
    if (draftSaveTimer.current !== null) clearTimeout(draftSaveTimer.current);
    draftSaveTimer.current = setTimeout(flushPendingDraft, DRAFT_SAVE_DEBOUNCE_MS);
  }

  function resizeTextarea() {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT) + "px";
  }

  // Also covers text that was not typed: a loaded draft, a failed send, the empty field after a send.
  useLayoutEffect(resizeTextarea, [text]);

  /** Puts unsent text back in front of whatever was typed meanwhile, or into the draft of a room that was left. */
  function restoreUnsent(roomId: string, unsent: string) {
    const isOpen = openRoomRef.current === roomId;
    const current = isOpen ? textRef.current : loadDraft(roomId);
    const earlier = current.startsWith(restoredRef.current) ? restoredRef.current : "";
    const typed = current.slice(earlier.length).replace(/^\n/, "");
    restoredRef.current = earlier ? `${earlier}\n${unsent}` : unsent;
    const restored = typed.trim() ? `${restoredRef.current}\n${typed}` : restoredRef.current;
    if (isOpen) {
      cancelPendingDraft();
      changeText(restored);
      setSendFailed(true);
    }
    saveDraft(roomId, restored);
  }

  async function sendText() {
    const trimmed = text.trim();
    if (!trimmed) return;
    const { roomId, onSendText } = props;
    // The field is emptied right away, so that the next message can be typed during the send.
    changeText("");
    setSendFailed(false);
    // A pending debounced save for this room would otherwise fire after send
    // and resurrect the just-sent text as a "draft".
    cancelPendingDraft();
    clearDraft(roomId);
    try {
      await onSendText(trimmed);
    } catch (error) {
      console.error("tc-chat: failed to send the message", error);
      restoreUnsent(roomId, text);
    }
  }

  function submit(e: JSX.TargetedEvent<HTMLFormElement>) {
    e.preventDefault();
    void sendText();
  }

  function handleFilePick(e: JSX.TargetedEvent<HTMLInputElement>) {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (file) props.onSendFile(file);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function handleStoredFileSelect(entry: TcStorageFileEntry) {
    props.onSendStoredFile(entry);
    setShowStoragePicker(false);
  }

  function handleGifSelect(file: File) {
    props.onSendFile(file);
    setShowGifPicker(false);
  }

  // Read fresh each render so a file saved in tc-storage in another tab
  // shows up next time the picker is opened, without a background poll.
  const storageEntries = loadTcStorageFiles();

  return (
    <div class="message-input-container">
      {showStoragePicker && (
        <StoragePicker
          entries={storageEntries}
          onSelect={handleStoredFileSelect}
          onCancel={() => setShowStoragePicker(false)}
        />
      )}
      {showGifPicker && (
        <GifPicker onSelect={handleGifSelect} onCancel={() => setShowGifPicker(false)} />
      )}
      {sendFailed && <p class="form-error" role="alert">{t("common.sendFailed")}</p>}
      <form class="message-input" onSubmit={submit}>
        {!voiceActive && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              class="file-input"
              onChange={handleFilePick}
              disabled={props.disabled}
            />
            <button
              type="button"
              class="icon-btn"
              title={t("chat.attachFile")}
              aria-label={t("chat.attachFile")}
              disabled={props.disabled}
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip size={20} />
            </button>
            {storageEntries.length > 0 && (
              <button
                type="button"
                class="icon-btn"
                title={t("chat.pickFromStorage")}
                aria-label={t("chat.pickFromStorage")}
                disabled={props.disabled}
                onClick={() => setShowStoragePicker((v) => !v)}
              >
                <Archive size={20} />
              </button>
            )}
          </>
        )}
        <VoiceRecorder
          key={props.roomId}
          roomId={props.roomId}
          disabled={props.disabled}
          onSend={props.onSendFile}
          onActiveChange={setVoiceActive}
        />
        {!voiceActive && (
          <>
            <button
              type="button"
              class="icon-btn"
              title={t("chat.pickGif")}
              aria-label={t("chat.pickGif")}
              disabled={props.disabled}
              onClick={() => setShowGifPicker((v) => !v)}
            >
              <ImagePlay size={20} />
            </button>
            <textarea
              ref={textareaRef}
              class="text-input"
              rows={1}
              placeholder={props.placeholder ?? (props.disabled ? t("chat.joinRoomPlaceholder") : t("chat.messagePlaceholder"))}
              value={text}
              disabled={props.disabled}
              onInput={(e) => {
                const value = (e.target as HTMLTextAreaElement).value;
                changeText(value);
                setSendFailed(false);
                scheduleDraftSave(props.roomId, value);
                if (value.trim()) props.onTyping?.();
              }}
              onKeyDown={(e) => {
                // IME composition (e.g. Japanese kana→kanji) commits via
                // Enter — that keystroke must not also send the message.
                if (e.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void sendText();
                }
              }}
            />
            <button type="submit" class="send-btn" aria-label={t("common.send")} disabled={props.disabled || !text.trim()}>
              <Send size={16} /> <span class="btn-label">{t("common.send")}</span>
            </button>
          </>
        )}
      </form>
    </div>
  );
}
