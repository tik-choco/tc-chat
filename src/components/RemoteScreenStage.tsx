import { useEffect, useRef, useState } from "preact/hooks";
import { Maximize2, Volume2, VolumeX } from "lucide-preact";
import type { RemoteScreenTrack } from "../hooks/useScreenShare";
import type { Peer } from "../hooks/usePresence";
import { shortDid } from "../lib/util";
import { Lightbox } from "./Lightbox";
import { useT } from "../lib/i18n";

function RemoteScreenVideo(props: { track: RemoteScreenTrack; name: string }) {
  const t = useT();
  const ref = useRef<HTMLVideoElement | null>(null);
  // Blow the live share up into the shared Lightbox (which re-binds the same
  // MediaStream to its own <video> via a ref).
  const [maximized, setMaximized] = useState(false);
  const [muted, setMuted] = useState(false);
  const { stream } = props.track;
  const hasAudio = stream.getAudioTracks().length > 0;
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    video.srcObject = stream;
    // Browsers refuse to autoplay sound before the first click on the page,
    // which would freeze the picture too. Play silently; the button unmutes.
    if (hasAudio) {
      video.play().catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "NotAllowedError") setMuted(true);
      });
    }
  }, [stream, hasAudio]);
  return (
    <figure class="screen-tile">
      <div class="screen-tile-frame">
        {/* The maximized view plays the same sound, so silence the tile under it. */}
        <video ref={ref} class="screen-share-video" autoPlay playsInline muted={muted || maximized} />
        {hasAudio && (
          <button
            type="button"
            class={`media-maximize-btn media-sound-btn ${muted ? "media-sound-btn--off" : ""}`}
            aria-label={t(muted ? "media.shareSoundOn" : "media.shareSoundOff")}
            title={t(muted ? "media.shareSoundOn" : "media.shareSoundOff")}
            onClick={() => setMuted(!muted)}
          >
            {muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
          </button>
        )}
        <button
          type="button"
          class="media-maximize-btn"
          aria-label={t("media.maximizeShare")}
          title={t("media.fullscreen")}
          onClick={() => setMaximized(true)}
        >
          <Maximize2 size={15} />
        </button>
      </div>
      <figcaption class="screen-tile-cap">🖥️ {props.name}</figcaption>
      {maximized && (
        // A screen share is a lone live stream — one item, so no nav/flow shows.
        <Lightbox
          items={[
            {
              key: props.track.trackId,
              kind: "video",
              stream,
              fileName: t("media.screenShareFile", { name: props.name }),
            },
          ]}
          index={0}
          onIndexChange={() => {}}
          onClose={() => setMaximized(false)}
        />
      )}
    </figure>
  );
}

/** The "stage": remote screen shares shown above the message stream. Renders
 * nothing when no one is sharing, so it never takes space unnecessarily. */
export function RemoteScreenStage(props: { tracks: RemoteScreenTrack[]; peers: Peer[] }) {
  if (props.tracks.length === 0) return null;
  return (
    <div class="screen-stage">
      {props.tracks.map((t) => (
        <RemoteScreenVideo
          key={t.trackId}
          track={t}
          name={props.peers.find((p) => p.id === t.fromId)?.name || shortDid(t.fromId)}
        />
      ))}
    </div>
  );
}
