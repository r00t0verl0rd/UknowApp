import { createEffect, createSignal, Show } from "solid-js";
import { setPreviewRatio } from "../services/previewRatio.js";
import { createSharedPreview, observePreview } from "../services/previewQueue.js";

const acquirePoster = createSharedPreview({ dispose: value => URL.revokeObjectURL(value.objectUrl) });

async function readPoster(src, signal) {
  for (let attempts = 1; ; attempts++) {
    const response = await fetch(src + "?preview=true", { credentials: "include", signal });
    if (response.status === 503 && attempts < 5) {
      await response.body?.cancel();
      await new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        }, 2000 + Math.random() * 500);
        signal.addEventListener("abort", abort, { once: true });
      });
      continue;
    }
    if (!response.ok || !response.headers.get("content-type")?.startsWith("image/jpeg")) throw new Error("Poster unavailable");
    const objectUrl = URL.createObjectURL(await response.blob());
    try {
      const image = new Image();
      image.src = objectUrl;
      await image.decode();
      return { objectUrl, width: image.naturalWidth, height: image.naturalHeight };
    } catch (error) {
      URL.revokeObjectURL(objectUrl);
      throw error;
    }
  }
}

// Load only small posters near the viewport. Original video loading starts
// when the user explicitly opens or plays the native player.
export default function DeferredVideoPlayer(options) {
  let host;
  const [poster, setPoster] = createSignal("");
  createEffect(() => [options.src], ([src]) => {
    let lease, live = true;
    const load = async () => {
      lease = acquirePoster(src, signal => readPoster(src, signal));
      try {
        const { objectUrl, width, height } = await lease.promise;
        if (!live) return;
        setPreviewRatio(host, width, height);
        setPoster(objectUrl);
      } catch {
        // A missing or invalid poster must never prevent native playback.
      }
    };
    const unobserve = observePreview(host, load);
    return () => {
      unobserve();
      live = false;
      lease?.release();
      host.style.removeProperty("--preview-ratio");
      setPoster("");
    };
  });
  return <div ref={host} class="chat-video-preview">
    <div class={"chat-video-poster" + (options.circular ? " chat-video-poster-round" : "")} data-poster-ready={Boolean(poster())} aria-hidden="true">
      <Show when={poster()}><img src={poster()} alt="" decoding="async" draggable={false} /></Show>
    </div>
  </div>;
}
