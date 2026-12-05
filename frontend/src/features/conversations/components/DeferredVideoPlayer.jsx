import { createEffect } from "solid-js";

// Only request a small poster near the viewport. The original video still has
// preload="none"; failure to generate a poster never prevents playback.
export default function DeferredVideoPlayer(options) {
  let video;
  createEffect(() => [options.previewOnly], ([previewOnly]) => {
    if (previewOnly) video?.pause();
  });
  createEffect(() => [options.src], ([src]) => {
    const controller = new AbortController();
    let observer, timer, objectUrl;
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
      } catch {
        // Native playback is available even when a poster could not be obtained.
      }
    };
    if (typeof IntersectionObserver === "function") {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) void load();
      }, { rootMargin: "200px" });
      observer.observe(video);
    } else void load();
    return () => {
      observer?.disconnect();
      controller.abort();
      clearTimeout(timer);
      video.removeAttribute("poster");
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  });
  return <video ref={video}
    class={"chat-media-video" + (options.circular ? " chat-media-video-note" : "")}
    loading="lazy" controls={!options.previewOnly} inert={options.previewOnly} playsInline preload="none"
    aria-label={options.label} src={options.src} />;
}
