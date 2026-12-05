import { createEffect, createSignal, Show } from "solid-js";
import { setPreviewRatio } from "../services/previewRatio.js";
import { observePreview } from "../services/previewQueue.js";

// Observe a stable, visible preview box, including when the mobile video
// element is hidden. Decode the poster once and keep its dimensions on the box.
export default function DeferredVideoPlayer(options) {
  let host, video;
  const [poster, setPoster] = createSignal("");
  createEffect(() => [options.previewOnly], ([previewOnly]) => {
    if (previewOnly) video?.pause();
  });
  createEffect(() => [options.src], ([src]) => {
    const controller = new AbortController();
    let timer, objectUrl;
    let attempts = 0;
    const load = async () => {
      if (controller.signal.aborted) return;
      attempts++;
      try {
        const response = await fetch(src + "?preview=true", {
          credentials: "include", cache: "no-cache", signal: controller.signal,
        });
        if (response.status === 503 && attempts < 5) {
          timer = setTimeout(load, 2000 + Math.random() * 500);
          return;
        }
        if (!response.ok || !response.headers.get("content-type")?.startsWith("image/jpeg")) return;
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        const image = new Image();
        image.src = objectUrl;
        await image.decode();
        if (controller.signal.aborted) return;
        setPreviewRatio(host, image.naturalWidth, image.naturalHeight);
        video.poster = objectUrl;
        setPoster(objectUrl);
      } catch {
        // A missing or invalid poster must never prevent native playback.
      }
    };
    const unobserve = observePreview(host, load);
    return () => {
      unobserve();
      controller.abort();
      clearTimeout(timer);
      host.style.removeProperty("--preview-ratio");
      video.removeAttribute("poster");
      video.style.removeProperty("--preview-ratio");
      setPoster("");
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  });
  return <div ref={host} class="chat-video-preview">
    <video ref={video}
      class={"chat-media-video" + (options.circular ? " chat-media-video-note" : "")}
      hidden={options.previewOnly} loading="lazy" controls={!options.previewOnly} playsInline preload="none"
      aria-label={options.label} src={options.src}
      onLoadedMetadata={event => setPreviewRatio(event.currentTarget, event.currentTarget.videoWidth, event.currentTarget.videoHeight)} />
    <Show when={options.previewOnly}>
      <div class={"chat-video-poster" + (options.circular ? " chat-video-poster-round" : "")} data-poster-ready={Boolean(poster())} aria-hidden="true">
        <Show when={poster()}><img src={poster()} alt="" decoding="async" draggable={false} /></Show>
      </div>
    </Show>
  </div>;
}
