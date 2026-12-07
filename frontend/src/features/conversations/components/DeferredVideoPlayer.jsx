import { createEffect, createSignal, Show } from "solid-js";
import { setPreviewRatio } from "../services/previewRatio.js";
import { observePreview } from "../services/previewQueue.js";

// Load only the poster near the viewport. The original-file link belongs
// to the message surface; a native player is created only on explicit play.
export default function DeferredVideoPlayer(options) {
  let host;
  const [poster, setPoster] = createSignal("");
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
      setPoster("");
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  });
  return <div ref={host} class="chat-video-preview">
    <div class={"chat-video-poster" + (options.circular ? " chat-video-poster-round" : "")} data-poster-ready={Boolean(poster())} aria-hidden="true">
      <Show when={poster()}><img src={poster()} alt="" decoding="async" draggable={false} /></Show>
    </div>
  </div>;
}
