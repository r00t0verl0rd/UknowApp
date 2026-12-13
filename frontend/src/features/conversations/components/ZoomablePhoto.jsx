import { createEffect } from "solid-js";

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const center = (a, b) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
const distance = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

// Resize the decoded original at the requested zoom; only pan uses a transform.
// This avoids magnifying a cached, low-resolution compositor surface on WebKit.
const NORMAL_LIMIT = 14;
const PIXEL_LIMIT = 48;
// Single-finger touches at 1x bubble to the attachment gallery.
export default function ZoomablePhoto(options) {
  let surface, image;
  createEffect(() => [options.src], () => {
    let scale = 1, x = 0, y = 0, pinch = null, pan = null, frame = 0, claimed = false;
    let effect, loading = false, disposed = false, unavailable = false;
    const pixelSize = () => width * scale / image.naturalWidth;
    const limit = () => width ? Math.max(NORMAL_LIMIT, PIXEL_LIMIT * image.naturalWidth / width) : NORMAL_LIMIT;
    const updatePixels = () => {
      const size = pixelSize();
      if (scale <= NORMAL_LIMIT || !(size > NORMAL_LIMIT) || !viewWidth || !viewHeight) {
        effect?.dispose();
        effect = null;
        return;
      }
      if (effect) {
        effect.update({ w:viewWidth, h:viewHeight, x, y, size });
      } else if (!loading && !unavailable) {
        loading = true;
        import("../services/pixelLogo.js").then(({ createPixelLogo }) => {
          if (disposed || scale <= NORMAL_LIMIT || !(pixelSize() > NORMAL_LIMIT)) return;
          effect = createPixelLogo(surface, image);
          unavailable = !effect;
          schedule();
        }).catch(() => { unavailable = true; }).finally(() => { loading = false; });
      }
    };
    let width = 0, height = 0, viewWidth = 0, viewHeight = 0, originX = 0, originY = 0;
    // Convert viewport touches to the unrotated axes of the image.
    const local = point => {
      const dx = point.clientX - originX, dy = point.clientY - originY;
      switch (options.turns) {
        case 1: return { clientX: dy, clientY: -dx };
        case 2: return { clientX: -dx, clientY: -dy };
        case 3: return { clientX: -dy, clientY: dx };
        default: return { clientX: dx, clientY: dy };
      }
    };
    const measure = () => {
      const rect = surface.getBoundingClientRect();
      viewWidth = surface.clientWidth; viewHeight = surface.clientHeight;
      // Measure the fitted base independently of the current zoomed layout.
      const fit = image.naturalWidth && image.naturalHeight
        ? Math.min(1, viewWidth / image.naturalWidth, viewHeight / image.naturalHeight) : 0;
      width = image.naturalWidth * fit; height = image.naturalHeight * fit;
      originX = rect.left + rect.width / 2; originY = rect.top + rect.height / 2;
    };
    const paint = () => {
      frame = 0;
      if (width) scale = Math.min(scale, limit());
      const maxX = Math.max(0, (width * scale - viewWidth) / 2);
      const maxY = Math.max(0, (height * scale - viewHeight) / 2);
      x = clamp(x, -maxX, maxX); y = clamp(y, -maxY, maxY);
      // Keep the real image at its zoomed layout size so the browser paints
      // from the original pixels rather than enlarging the fitted bitmap.
      if (scale === 1 || !width || !height) {
        image.style.removeProperty("width");
        image.style.removeProperty("height");
        image.style.removeProperty("max-width");
        image.style.removeProperty("max-height");
        image.style.removeProperty("transform");
      } else {
        image.style.maxWidth = "none";
        image.style.maxHeight = "none";
        // Bound native layout dimensions even for very large originals.
        const layoutScale = Math.min(NORMAL_LIMIT, scale);
        const extra = scale > layoutScale ? " scale(" + scale / layoutScale + ")" : "";
        image.style.width = (width * layoutScale) + "px";
        image.style.height = (height * layoutScale) + "px";
        image.style.transform = "translate3d(" + x + "px," + y + "px,0)" + extra;
      }
      updatePixels();
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(paint); };
    const stop = event => { if (event.cancelable) event.preventDefault(); event.stopPropagation(); };
    const begin = event => {
      if (event.touches.length >= 2) {
        measure();
        const [a,b] = event.touches;
        const p = center(local(a), local(b));
        // A fresh pinch past the normal zoom stop unlocks pixel inspection.
        pinch = { limit: scale >= NORMAL_LIMIT ? limit() : NORMAL_LIMIT, distance: Math.max(1,distance(a,b)), scale, x, y, p };
        pan = null; claimed = true; stop(event);
      } else if (scale > 1) {
        measure();
        const p = local(event.touches[0]);
        pan = { x, y, px:p.clientX, py:p.clientY, tap:true, at:performance.now() };
        claimed = true; stop(event);
      }
    };
    const move = event => {
      if (pinch && event.touches.length >= 2) {
        const [a,b] = event.touches;
        const p = center(local(a), local(b));
        scale = clamp(pinch.scale * distance(a,b) / pinch.distance, 1, pinch.limit);
        const ratio = scale / pinch.scale;
        x = p.x - (pinch.p.x - pinch.x) * ratio;
        y = p.y - (pinch.p.y - pinch.y) * ratio;
        schedule(); stop(event);
      } else if (pan && event.touches.length === 1) {
        const p = local(event.touches[0]);
        if (Math.hypot(p.clientX - pan.px, p.clientY - pan.py) > 8) pan.tap = false;
        x = pan.x + p.clientX - pan.px; y = pan.y + p.clientY - pan.py;
        schedule(); stop(event);
      } else if (claimed) stop(event);
    };
    const end = event => {
      if (!claimed) return;
      stop(event);
      const point = event.changedTouches[0] && local(event.changedTouches[0]);
      const tapped = !pinch && pan?.tap && !event.touches.length && point &&
        Math.hypot(point.clientX - pan.px, point.clientY - pan.py) <= 8 && performance.now() - pan.at < 350;
      if (event.touches.length === 1 && scale > 1) {
        const p = local(event.touches[0]);
        pan = {x,y,px:p.clientX,py:p.clientY};
      } else pan = null;
      pinch = null;
      if (!event.touches.length) {
        claimed = false;
        if (scale < 1.03) { scale = 1; x = y = 0; schedule(); }
        if (tapped) options.onTap?.();
      }
    };
    const wheel = event => {
      if (event.ctrlKey || event.metaKey || !event.deltaY) return;
      measure();
      if (!width) return;
      event.preventDefault();
      const p = local(event);
      const next = clamp(scale * Math.exp(-event.deltaY * (event.deltaMode ? 0.06 : 0.002)), 1, limit());
      x = p.clientX - (p.clientX - x) * next / scale;
      y = p.clientY - (p.clientY - y) * next / scale;
      scale = next;
      schedule();
    };
    let drag, ignoreClickUntil = 0;
    const mouseDown = event => {
      if (event.pointerType !== "mouse" || event.button !== 0 || scale <= 1) return;
      measure();
      ignoreClickUntil = 0;
      drag = { start:local(event), x, y };
      surface.setPointerCapture(event.pointerId);
    };
    const mouseMove = event => {
      if (!drag || !surface.hasPointerCapture(event.pointerId)) return;
      const p = local(event);
      const dx = p.clientX - drag.start.clientX, dy = p.clientY - drag.start.clientY;
      if (Math.hypot(dx, dy) > 3) drag.moved = true;
      if (drag.moved) {
        x = drag.x + dx;
        y = drag.y + dy;
        schedule();
      }
    };
    const release = () => {
      if (drag?.moved) ignoreClickUntil = performance.now() + 250;
      drag = null;
    };
    const suppressDragClick = event => {
      if (event.detail && performance.now() < ignoreClickUntil) event.stopPropagation();
    };
    const cancel = event => { if (claimed) stop(event); claimed = false; pinch = pan = null; };
    const gesture = event => { if (event.cancelable) event.preventDefault(); };
    // Discard coordinates from the old orientation. The same image stays mounted.
    const reflow = () => {
      release();
      pinch = pan = null;
      claimed = false;
      measure();
      schedule();
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(reflow) : null;
    observer?.observe(surface);
    image.addEventListener("load", reflow);
    window.addEventListener("orientationchange", reflow);
    surface.addEventListener("pointerdown", mouseDown);
    surface.addEventListener("pointermove", mouseMove);
    surface.addEventListener("lostpointercapture", release);
    surface.addEventListener("click", suppressDragClick, true);
    surface.addEventListener("wheel", wheel, {passive:false});
    surface.addEventListener("touchstart", begin, {passive:false});
    surface.addEventListener("touchmove", move, {passive:false});
    surface.addEventListener("touchend", end, {passive:false});
    surface.addEventListener("touchcancel", cancel);
    surface.addEventListener("gesturestart", gesture, {passive:false});
    surface.addEventListener("gesturechange", gesture, {passive:false});
    return () => {
      disposed = true;
      effect?.dispose();
      surface.removeEventListener("pointerdown", mouseDown);
      surface.removeEventListener("pointermove", mouseMove);
      surface.removeEventListener("lostpointercapture", release);
      surface.removeEventListener("click", suppressDragClick, true);
      surface.removeEventListener("wheel", wheel);
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();
      image.removeEventListener("load", reflow);
      window.removeEventListener("orientationchange", reflow);
      for (const property of ["width", "height", "max-width", "max-height", "transform"]) {
        image.style.removeProperty(property);
      }
      surface.removeEventListener("touchstart",begin);
      surface.removeEventListener("touchmove",move);
      surface.removeEventListener("touchend",end);
      surface.removeEventListener("touchcancel",cancel);
      surface.removeEventListener("gesturestart",gesture);
      surface.removeEventListener("gesturechange",gesture);
    };
  });
  return <div ref={surface} class="chat-zoom-photo chat-image-viewer-track" aria-label="Галерея изображений">
    <img ref={image} class="chat-image-full" src={options.src} alt={options.alt} decoding="async" draggable={false} />
  </div>;
}
