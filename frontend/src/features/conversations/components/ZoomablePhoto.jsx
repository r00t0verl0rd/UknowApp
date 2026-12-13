import { createEffect } from "solid-js";
import { zoomCurve, smoothZoom } from "../services/photoZoom.js";
import { createPixelLogo } from "../services/pixelLogo.js";
import { createNearestPhoto } from "../services/photoPixels.js";

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const center = (a, b) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
const distance = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

// Single-finger touches at 1x bubble to the attachment gallery.
export default function ZoomablePhoto(options) {
  let surface, image;
  createEffect(() => [options.src], () => {
    let scale = 1, x = 0, y = 0, pinch = null, pan = null, frame = 0, claimed = false;
    let nearest, settleFrame = 0, settling = false;
    // Warm the shared GPU while the photo is open, well before deep zoom.
    // The fallback is only attached while the GPU surface is not active.
    const effect = createPixelLogo(surface, image, () => schedule());
    let rendered = { scale: 1, x: 0, y: 0 }, lastFrame = 0;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const pixelSize = () => width * rendered.scale / image.naturalWidth;
    // A single source pixel can grow beyond both viewport dimensions.
    const limit = () => width ? 1.5 * Math.max(viewWidth, viewHeight) * image.naturalWidth / width : 1;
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
    const paint = now => {
      frame = 0;
      if (width) scale = Math.min(scale, limit());
      const maxX = Math.max(0, (width * scale - viewWidth) / 2);
      const maxY = Math.max(0, (height * scale - viewHeight) / 2);
      x = clamp(x, -maxX, maxX); y = clamp(y, -maxY, maxY);
      const target = { scale, x, y };
      if (rendered.scale > limit()) rendered = target;
      const next = reducedMotion.matches ? { ...target, settled: true }
        : smoothZoom(rendered, target, lastFrame ? now - lastFrame : 16.7);
      const boundX = Math.max(0, (width * next.scale - viewWidth) / 2);
      const boundY = Math.max(0, (height * next.scale - viewHeight) / 2);
      rendered = { scale: next.scale, x: clamp(next.x, -boundX, boundX), y: clamp(next.y, -boundY, boundY) };
      lastFrame = next.settled ? 0 : now;
      // Keep the real image at its zoomed layout size so the browser paints
      // from the original pixels rather than enlarging the fitted bitmap.
      if (rendered.scale === 1 || !width || !height) {
        image.style.removeProperty("width");
        image.style.removeProperty("height");
        image.style.removeProperty("max-width");
        image.style.removeProperty("max-height");
        image.style.removeProperty("transform");
      } else {
        image.style.maxWidth = "none";
        image.style.maxHeight = "none";
        // Bound native layout dimensions even for very large originals.
        const layoutScale = Math.min(rendered.scale, 8192 / Math.max(width, height));
        const extra = rendered.scale > layoutScale ? " scale(" + rendered.scale / layoutScale + ")" : "";
        image.style.width = (width * layoutScale) + "px";
        image.style.height = (height * layoutScale) + "px";
        image.style.transform = "translate3d(" + rendered.x + "px," + rendered.y + "px,0)" + extra;
      }
      const layoutScale = Math.min(rendered.scale, 8192 / Math.max(width, height));
      const view = { w:viewWidth, h:viewHeight, x:rendered.x, y:rendered.y,
        size:pixelSize(), borderScale:Math.max(1, rendered.scale / layoutScale) };
      // At fitted size the original image is sufficient. Never composite
      // two copies of a photo during a viewport/axis change.
      if (rendered.scale <= 1 || !width || !height) {
        effect.suspend();
        nearest?.dispose();
        nearest = null;
      } else if (effect.update(view)) {
        nearest?.dispose();
        nearest = null;
      } else {
        nearest ??= createNearestPhoto(surface, image);
        nearest.update(view);
      }
      if (!next.settled) schedule();
    };
    const schedule = () => { if (!frame && !settling) frame = requestAnimationFrame(paint); };
    const stop = event => { if (event.cancelable) event.preventDefault(); event.stopPropagation(); };
    const begin = event => {
      if (event.touches.length >= 2) {
        measure();
        // Re-grip starts from what is actually on screen, not an unfinished target.
        ({ scale, x, y } = rendered);
        const [a,b] = event.touches;
        const p = center(local(a), local(b));
        const curve = zoomCurve(limit());
        pinch = { curve, position:curve.position(scale), distance:Math.max(1, distance(a,b)), scale, x, y, p };
        pan = null; claimed = true; stop(event);
      } else if (rendered.scale > 1 || scale > 1) {
        measure();
        ({ scale, x, y } = rendered);
        const p = local(event.touches[0]);
        pan = { x, y, px:p.clientX, py:p.clientY, tap:true, at:performance.now() };
        claimed = true; stop(event);
      }
    };
    const move = event => {
      if (pinch && event.touches.length >= 2) {
        const [a,b] = event.touches;
        const p = center(local(a), local(b));
        const spread = Math.max(1, distance(a,b)) / pinch.distance;
        scale = pinch.curve.scale(pinch.position + Math.log(spread));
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
        ({ scale, x, y } = rendered);
        const p = local(event.touches[0]);
        pan = {x,y,px:p.clientX,py:p.clientY};
      } else pan = null;
      pinch = null;
      if (!event.touches.length) {
        claimed = false;
        if (scale < 1.0005) { scale = 1; x = y = 0; schedule(); }
        if (tapped) options.onTap?.();
      }
    };
    const wheel = event => {
      if (event.ctrlKey || event.metaKey || !event.deltaY) return;
      measure();
      if (!width) return;
      event.preventDefault();
      const p = local(event);
      const curve = zoomCurve(limit());
      const next = curve.scale(curve.position(scale) - event.deltaY * (event.deltaMode ? 0.06 : 0.002));
      x = p.clientX - (p.clientX - x) * next / scale;
      y = p.clientY - (p.clientY - y) * next / scale;
      scale = next;
      schedule();
    };
    let drag, ignoreClickUntil = 0;
    const mouseDown = event => {
      if (event.pointerType !== "mouse" || event.button !== 0 || rendered.scale <= 1) return;
      measure();
      ({ scale, x, y } = rendered);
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
    // Release the old canvas before WebKit snapshots the rotated page.
    // Wait two paint frames after the final resize; keep native img mounted.
    const reflow = () => {
      release();
      pinch = pan = null;
      claimed = false;
      settling = true;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (settleFrame) cancelAnimationFrame(settleFrame);
      effect.suspend();
      nearest?.dispose();
      nearest = null;
      settleFrame = requestAnimationFrame(() => {
        settleFrame = requestAnimationFrame(() => {
          settleFrame = 0;
          settling = false;
          measure();
          rendered = { scale, x, y };
          lastFrame = 0;
          schedule();
        });
      });
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(reflow) : null;
    observer?.observe(surface);
    image.addEventListener("load", reflow);
    window.addEventListener("orientationchange", reflow);
    window.addEventListener("resize", reflow);
    window.visualViewport?.addEventListener("resize", reflow);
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
      effect.dispose();
      nearest?.dispose();
      surface.removeEventListener("pointerdown", mouseDown);
      surface.removeEventListener("pointermove", mouseMove);
      surface.removeEventListener("lostpointercapture", release);
      surface.removeEventListener("click", suppressDragClick, true);
      surface.removeEventListener("wheel", wheel);
      if (frame) cancelAnimationFrame(frame);
      if (settleFrame) cancelAnimationFrame(settleFrame);
      observer?.disconnect();
      image.removeEventListener("load", reflow);
      window.removeEventListener("orientationchange", reflow);
      window.removeEventListener("resize", reflow);
      window.visualViewport?.removeEventListener("resize", reflow);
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
    <img ref={image} class="chat-image-full" src={options.src} alt={options.alt} decoding="async" draggable={false} style={{ "image-rendering": "pixelated" }} />
  </div>;
}
