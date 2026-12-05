import { createEffect, createSignal, Show } from "solid-js";
import { IconPlay as Play } from "../../../shared/components/Icons.jsx";
import { originalDownloadUrl } from "../services/originalDownloadUrl.js";

// A clear poster is visible before playback; the browser's native controls
// are enabled on explicit play. The active viewer alone owns its media.
export default function MediaContent(options) {
  let player;
  const [failed, setFailed] = createSignal(false);
  const [started, setStarted] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  const [poster, setPoster] = createSignal(options.poster || "");
  const start = () => {
    setStarted(true);
    const result = player?.play();
    if (result) void result.catch(() => setStarted(false));
  };
  createEffect(() => [], () => {
    const element = player;
    const controller = new AbortController();
    let objectUrl;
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
        } catch { /* Native metadata remains available. */ }
      })();
    }
    if (options.play) start();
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
      <>
        <video ref={player} controls={started()} playsInline preload="metadata" src={options.src} poster={poster() || undefined}
          aria-label={options.fileName} onError={() => setFailed(true)} />
        <Show when={!started()}>
          <div class="chat-video-viewer-preview">
            <a class="chat-video-original chat-native-file-link" href={originalDownloadUrl(options.src)}
              download={options.fileName} aria-label={"Оригинал: " + options.fileName}
              onClick={event => { if (event.detail !== 0) event.preventDefault(); }}>
              <Show when={poster()}><img src={poster()} alt="" decoding="async" draggable={false} /></Show>
            </a>
            <a role="button" class="chat-viewer-play chat-native-file-link" href={originalDownloadUrl(options.src)}
              download={options.fileName} aria-label="Воспроизвести видео" aria-disabled={failed()}
              onClick={event => { event.preventDefault(); if (!failed()) start(); }}
              onKeyDown={event => { if (event.key === " ") { event.preventDefault(); if (!failed()) start(); } }}>
              <Play size={26} fill="currentColor" />
            </a>
          </div>
        </Show>
      </>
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
