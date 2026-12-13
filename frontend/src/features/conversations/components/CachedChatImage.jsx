import { createEffect } from "solid-js";
import { setPreviewRatio } from "../services/previewRatio.js";
import { observePreview } from "../services/previewQueue.js";

// Резервируем место до загрузки; фото сохраняет пропорции.
function frameSize(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) return [320, 240];
  const scale = Math.min(1, 420 / w, 420 / h);
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}

export default function CachedChatImage(options) {
  let frame, currentImage, touchAt = 0, suppressUntil = 0;
  // Keep the reserved size stable across status-only updates.
  const size = frameSize(options.width, options.height);
  createEffect(
    () => [options.cache, options.chatKey, options.messageId, options.src],
    ([cache, chatKey, messageId, src]) => {
      const lease = cache.acquireImage(chatKey, messageId, src, Number(options.width), Number(options.height));
      const image = lease.image;
      currentImage = image;
      image.className = "chat-media-image";
      image.alt = options.alt;
      image.decoding = "async";
      image.loading = "eager";
      frame.appendChild(image);
      const ready = () => {
        if (image.naturalWidth > 0) {
          setPreviewRatio(image);
          // Converted RAW/HEIF previews may have no source dimensions or
          // an orientation different from the original metadata. Publish
          // the decoded ratio once, before marking the preview ready.
          if (options.useDecodedLayout) {
            const ratio = String(image.naturalWidth / image.naturalHeight);
            if (frame.dataset.decodedLayoutRatio !== ratio) frame.dataset.decodedLayoutRatio = ratio;
          }
          frame.dataset.ready = "true";
        }
      };
      frame.removeAttribute("data-ready");
      image.addEventListener("load", ready);
      ready();
      // Share the existing thumbnail observer rather than allocate one
      // IntersectionObserver for each photo in the history.
      const stopObserving = !image.getAttribute("src")
        ? observePreview(frame, () => { image.src = src; }) : undefined;
      return () => {
        stopObserving?.();
        image.removeEventListener("load", ready);
        frame.removeAttribute("data-ready");
        frame.removeAttribute("data-decoded-layout-ratio");
        image.remove();
        currentImage = undefined;
        cache.releaseImage(lease);
      };
    },
  );
  // Metadata enrichment changes neither the leased node nor its source.
  createEffect(() => [options.alt], ([alt]) => {
    if (currentImage) currentImage.alt = alt;
  });
  return <div ref={frame} class="chat-media-frame"
    role="button" tabindex="0" aria-label="Увеличить изображение"
    onTouchStart={() => { touchAt = performance.now(); suppressUntil = 0; }}
    onTouchEnd={() => {
      if (touchAt && performance.now() - touchAt >= 500) suppressUntil = performance.now() + 700;
      touchAt = 0;
    }}
    onTouchCancel={() => { touchAt = 0; }}
    onContextMenu={() => { suppressUntil = performance.now() + 700; }}
    onClick={event => {
      if (event.button !== 0 || performance.now() < suppressUntil) return;
      options.onOpen?.();
    }}
    onKeyDown={event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      options.onOpen?.();
    }}
    style={{ width: options.tile ? "100%" : size[0] + "px", "--thumbnail-ratio": size.join(" / ") }} />;
}
