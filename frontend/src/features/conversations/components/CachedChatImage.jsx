import { createEffect } from "solid-js";
import { setPreviewRatio } from "../services/previewRatio.js";

// Резервируем место до загрузки; фото сохраняет пропорции.
function frameSize(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) return [320, 240];
  const scale = Math.min(1, 420 / w, 420 / h);
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}

export default function CachedChatImage(options) {
  let frame, touchAt = 0, suppressUntil = 0;
  // Keep the reserved size stable across status-only updates.
  const size = frameSize(options.width, options.height);
  createEffect(
    () => [options.cache, options.chatKey, options.messageId, options.src, options.alt, options.width, options.height],
    ([cache, chatKey, messageId, src, alt, width, height]) => {
      const lease = cache.acquireImage(chatKey, messageId, src, Number(width), Number(height));
      const image = lease.image;
      image.className = "chat-media-image";
      image.alt = alt;
      image.decoding = "async";
      image.loading = "eager";
      frame.appendChild(image);
      const ready = () => {
        if (image.naturalWidth > 0) {
          setPreviewRatio(image);
          frame.dataset.ready = "true";
        }
      };
      frame.removeAttribute("data-ready");
      image.addEventListener("load", ready);
      ready();
      let observer;
      // Повторно используем загруженное изображение и не скачиваем всю историю заранее.
      if (!image.getAttribute("src")) {
        const load = () => { observer?.disconnect(); image.src = src; };
        if (typeof IntersectionObserver === "function") {
          observer = new IntersectionObserver(entries => {
            if (entries.some(entry => entry.isIntersecting)) load();
          }, { rootMargin: "600px" });
          observer.observe(frame);
        } else load();
      }
      return () => {
        observer?.disconnect();
        image.removeEventListener("load", ready);
        frame.removeAttribute("data-ready");
        image.remove();
        cache.releaseImage(lease);
      };
    },
  );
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
