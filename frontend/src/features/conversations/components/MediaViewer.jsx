import { createEffect, createSignal, Show } from "solid-js";
import { setPreviewRatio } from "../services/previewRatio.js";
import { originalDownloadUrl, nativeDownloadTarget } from "../services/originalDownloadUrl.js";

// Keep one native media element for the entire viewing session.
// Orientation and native presentation-mode changes must not recreate it.
export default function MediaContent(options) {
  let player;
  const [failed, setFailed] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  // Let the browser resolve the poster URL directly; the already decoded
  // chat poster and its ratio are reused when available.
  const poster = options.audio ? undefined : options.poster || options.src + "?preview=true";
  const measureVideo = event => {
    const video = event.currentTarget;
    setPreviewRatio(video, video.videoWidth, video.videoHeight);
  };
  createEffect(() => [], () => {
    const element = player;
    if (!element) return;
    if (!options.audio && options.ratio > 0 && !element.videoWidth) setPreviewRatio(element, options.ratio, 1);
    if (options.play) {
      // Only an explicit play action starts playback. A rejected request leaves
      // the native play control available, without replacing the player.
      const result = element?.play();
      if (result) void result.catch(() => {});
    }
    return () => {
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  });
  return <div class={"chat-media-viewer-body" + (options.audio ? " chat-audio-viewer" : " chat-video-viewer") + (playing() ? " is-playing" : "")}>
    <Show when={options.audio} fallback={
      <div class="chat-video-frame">
        <video ref={player} controls playsInline preload="metadata" src={options.src} poster={poster}
          aria-label={options.fileName} onLoadedMetadata={event => {
            setFailed(false);
            measureVideo(event);
          }} onResize={measureVideo} onError={() => setFailed(true)} />
      </div>
    }>
      <a class="chat-audio-viewer-wave chat-native-file-link" href={originalDownloadUrl(options.src)}
        download={options.fileName} target={nativeDownloadTarget()} rel="noopener" aria-label={"Оригинал: " + options.fileName}
        onClick={event => { if (event.detail !== 0) event.preventDefault(); }}>
        {[12, 19, 31, 16, 43, 26, 54, 37, 21, 48, 65, 33, 17, 47, 28, 57, 34, 20, 42, 25, 50, 34, 15, 29, 19].map((height, index) =>
          <span style={{ height: height + "%", "--bar-index": index }} />)}
      </a>
      <audio ref={player} controls preload="metadata" src={options.src} aria-label={options.fileName}
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
        onError={() => setFailed(true)} />
    </Show>
    <Show when={failed()}><small>Этот формат не воспроизводится в браузере. Скачайте оригинал.</small></Show>
  </div>;
}
