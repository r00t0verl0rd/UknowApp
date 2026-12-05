import { createEffect, createSignal, Show } from "solid-js";
import { setPreviewRatio } from "../services/previewRatio.js";

// Only request a small poster near the viewport. The original video still has
// preload="none"; failure to generate a poster never prevents playback.
export default function DeferredVideoPlayer(options) {
  let video;
  const [poster, setPoster] = createSignal("");
  createEffect(() => [options.previewOnly], ([previewOnly]) => {
    if (previewOnly) video?.pause();
  });
  createEffect(() => [options.src], ([src]) => {
    const controller = new AbortController();
    let observer, timer, objectUrl, posterImage;
    let attempts = 0;
    const load = async () => {
      observer?.disconnect();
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
        video.poster = objectUrl;
        setPoster(objectUrl);
        // Desktop native video uses the actual poster contour before metadata.
        // The blob is already local; no additional HTTP request.
        if (!options.previewOnly) {
          posterImage = new Image();
          posterImage.onload = () => {
            if (!controller.signal.aborted && !video.videoWidth) setPreviewRatio(video, posterImage.naturalWidth, posterImage.naturalHeight);
          };
          posterImage.src = objectUrl;
        }
      } catch {
        // Native playback is available even when a poster could not be obtained.
      }
    };
    if (typeof IntersectionObserver === "function") {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) void load();
      }, { rootMargin: "200px" });
      observer.observe(video.parentElement);
    } else void load();
    return () => {
      observer?.disconnect();
      controller.abort();
      clearTimeout(timer);
      video.removeAttribute("poster");
      video.style.removeProperty("--preview-ratio");
      if (posterImage) posterImage.onload = null;
      setPoster("");
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  });
  return <>
    <video ref={video}
      class={"chat-media-video" + (options.circular ? " chat-media-video-note" : "")}
      hidden={options.previewOnly} loading="lazy" controls={!options.previewOnly} playsInline preload="none"
      aria-label={options.label} src={options.src}
      onLoadedMetadata={event => setPreviewRatio(event.currentTarget, event.currentTarget.videoWidth, event.currentTarget.videoHeight)} />
    <Show when={options.previewOnly}>
      <div class={"chat-video-poster" + (options.circular ? " chat-video-poster-round" : "")} data-poster-ready={Boolean(poster())} aria-hidden="true">
        <Show when={poster()}><img src={poster()} alt="" decoding="async" draggable={false} onLoad={event => {
          const image = event.currentTarget;
          setPreviewRatio(image);
          if (!video.videoWidth) setPreviewRatio(video, image.naturalWidth, image.naturalHeight);
        }} /></Show>
      </div>
    </Show>
  </>;
}
