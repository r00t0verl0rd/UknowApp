import { createEffect } from "solid-js";

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const center = (a, b) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
const distance = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

// One compositor transform, no Solid state changes during a gesture.
// Single-finger touches at 1x bubble to the attachment gallery.
export default function ZoomablePhoto(options) {
  let surface, image;
  createEffect(() => [options.src], () => {
    let scale = 1, x = 0, y = 0, pinch = null, pan = null, frame = 0, claimed = false;
    let width = 0, height = 0, viewWidth = 0, viewHeight = 0, originX = 0, originY = 0;
    const measure = () => {
      const rect = surface.getBoundingClientRect();
      width = image.offsetWidth; height = image.offsetHeight;
      viewWidth = rect.width; viewHeight = rect.height;
      originX = rect.left + rect.width / 2; originY = rect.top + rect.height / 2;
    };
    const paint = () => {
      frame = 0;
      const maxX = Math.max(0, (width * scale - viewWidth) / 2);
      const maxY = Math.max(0, (height * scale - viewHeight) / 2);
      x = clamp(x, -maxX, maxX); y = clamp(y, -maxY, maxY);
      image.style.transform = scale === 1 ? "" : "translate3d(" + x + "px," + y + "px,0) scale(" + scale + ")";
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(paint); };
    const stop = event => { if (event.cancelable) event.preventDefault(); event.stopPropagation(); };
    const begin = event => {
      if (event.touches.length >= 2) {
        measure();
        const [a,b] = event.touches;
        const p = center(a,b);
        pinch = { distance: Math.max(1,distance(a,b)), scale, x, y, p };
        pan = null; claimed = true; stop(event);
      } else if (scale > 1) {
        measure();
        const p = event.touches[0];
        pan = { x, y, px:p.clientX, py:p.clientY };
        claimed = true; stop(event);
      }
    };
    const move = event => {
      if (pinch && event.touches.length >= 2) {
        const [a,b] = event.touches;
        const p = center(a,b);
        scale = clamp(pinch.scale * distance(a,b) / pinch.distance, 1, 5);
        const ratio = scale / pinch.scale;
        x = p.x - originX - (pinch.p.x - originX - pinch.x) * ratio;
        y = p.y - originY - (pinch.p.y - originY - pinch.y) * ratio;
        schedule(); stop(event);
      } else if (pan && event.touches.length === 1) {
        const p = event.touches[0];
        x = pan.x + p.clientX - pan.px; y = pan.y + p.clientY - pan.py;
        schedule(); stop(event);
      } else if (claimed) stop(event);
    };
    const end = event => {
      if (!claimed) return;
      stop(event);
      if (event.touches.length === 1 && scale > 1) {
        const p = event.touches[0];
        pan = {x,y,px:p.clientX,py:p.clientY};
      } else pan = null;
      pinch = null;
      if (!event.touches.length) {
        claimed = false;
        if (scale < 1.03) { scale = 1; x = y = 0; schedule(); }
      }
    };
    const cancel = event => { if (claimed) stop(event); claimed = false; pinch = pan = null; };
    const gesture = event => { if (event.cancelable) event.preventDefault(); };
    // Discard coordinates from the old orientation. The same image stays mounted.
    const reflow = () => {
      pinch = pan = null;
      claimed = false;
      measure();
      schedule();
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(reflow) : null;
    observer?.observe(surface);
    image.addEventListener("load", reflow);
    window.addEventListener("orientationchange", reflow);
    surface.addEventListener("touchstart", begin, {passive:false});
    surface.addEventListener("touchmove", move, {passive:false});
    surface.addEventListener("touchend", end, {passive:false});
    surface.addEventListener("touchcancel", cancel);
    surface.addEventListener("gesturestart", gesture, {passive:false});
    surface.addEventListener("gesturechange", gesture, {passive:false});
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();
      image.removeEventListener("load", reflow);
      window.removeEventListener("orientationchange", reflow);
      image.style.transform = "";
      surface.removeEventListener("touchstart",begin);
      surface.removeEventListener("touchmove",move);
      surface.removeEventListener("touchend",end);
      surface.removeEventListener("touchcancel",cancel);
      surface.removeEventListener("gesturestart",gesture);
      surface.removeEventListener("gesturechange",gesture);
    };
  });
  return <div ref={surface} class="chat-zoom-photo">
    <img ref={image} class="chat-image-full" src={options.src} alt={options.alt} decoding="async" draggable={false} />
  </div>;
}
