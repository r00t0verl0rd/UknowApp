import { createEffect, createSignal, Show } from "solid-js";

// Only one active original is mounted. Leaving a file disposes its player,
// so neither playback nor network requests continue behind another attachment.
export default function MediaContent(options) {
  let player;
  const [failed, setFailed] = createSignal(false);
  createEffect(() => [], () => {
    const element = player;
    // Explicit thumbnail Play is the only path that attempts automatic play.
    if (options.play) void element?.play()?.catch(() => {});
    return () => {
      if (!element) return;
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  });
  return <div class="chat-media-viewer-body">
    <Show when={options.audio} fallback={
      <video ref={player} controls playsInline preload="metadata" src={options.src} poster={options.poster || undefined}
        aria-label={options.fileName} onError={() => setFailed(true)} />
    }>
      <audio ref={player} controls preload="metadata" src={options.src} aria-label={options.fileName}
        onError={() => setFailed(true)} />
    </Show>
    <Show when={failed()}><small>Этот формат не воспроизводится в браузере. Скачайте оригинал.</small></Show>
  </div>;
}
