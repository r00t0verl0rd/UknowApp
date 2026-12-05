import { createEffect, createSignal, Show } from "solid-js";
import { setPreviewRatio } from "../services/previewRatio.js";
import { originalDownloadUrl } from "../services/originalDownloadUrl.js";

// Keep one native media element for the entire viewing session.
// Orientation and native presentation-mode changes must not recreate it.
export default function MediaContent(options) {
  let player;
  const [failed, setFailed] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  const [poster, setPoster] = createSignal(options.poster || "");
  const measureVideo = event => {
    const video = event.currentTarget;
    setPreviewRatio(video, video.videoWidth, video.videoHeight);
  };
  const measurePoster = async (video, src, signal) => {
    if (!src || video.videoWidth) return;
    try {
      const image = new Image();
      image.src = src;
      await image.decode();
      if (!signal.aborted && !video.videoWidth) {
        setPreviewRatio(video, image.naturalWidth, image.naturalHeight);
      }
    } catch { /* The video metadata is authoritative when available. */ }
  };
  createEffect(() => [], () => {
    const element = player;
    const controller = new AbortController();
    let objectUrl;
    if (!options.audio && options.poster) {
      void measurePoster(element, options.poster, controller.signal);
    }
    if (!options.audio && !options.poster) {
      void (async () => {
        try {
          const response = await fetch(options.src + "?preview=true", {
            credentials: "include", signal: controller.signal,
          });
          if (!response.ok || !response.headers.get("content-type")?.startsWith("image/jpeg")) return;
          const blob = await response.blob();
          if (controller.signal.aborted) return;
          objectUrl = URL.createObjectURL(blob);
          setPoster(objectUrl);
          void measurePoster(element, objectUrl, controller.signal);
        } catch { /* Native metadata remains available. */ }
      })();
    }
    if (options.play) {
      // Only an explicit play action starts playback. A rejected request leaves
      // the native play control available, without replacing the player.
      const result = element?.play();
      if (result) void result.catch(() => {});
    }
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (!element) return;
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  });
  return <div class={"chat-media-viewer-body" + (options.audio ? " chat-audio-viewer" : " chat-video-viewer") + (playing() ? " is-playing" : "")}>
    <Show when={options.audio} fallback={
      <div class="chat-video-frame">
        <video ref={player} controls playsInline preload="metadata" src={options.src} poster={poster() || undefined}
          aria-label={options.fileName} onLoadedMetadata={event => {
            setFailed(false);
            measureVideo(event);
          }} onResize={measureVideo} onError={() => setFailed(true)} />
      </div>
    }>
      <a class="chat-audio-viewer-wave chat-native-file-link" href={originalDownloadUrl(options.src)}
        download={options.fileName} aria-label={"Оригинал: " + options.fileName}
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
