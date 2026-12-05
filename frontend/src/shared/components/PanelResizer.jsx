import { createEffect } from "solid-js";

const PREFIX = "uknowapp-panel-size:v1:";

// A compositor-only guide follows the pointer; commit one CSS size on release.
// Pointer capture keeps dragging local to this element, even outside the pane.
export default function PanelResizer(options) {
  let handle, target, frame = 0, drag = null, pending = null, guide = null;
  const key = () => PREFIX + options.name;
  const axis = event => options.verticalSize ? event.clientY : event.clientX;
  const bounds = () => {
    const rect = target.getBoundingClientRect();
    const extent = options.verticalSize ? rect.height : rect.width;
    return [options.min, Math.max(options.min, Math.min(options.max, Math.floor(extent * options.fraction)))];
  };
  const measure = () => {
    const panel = options.measure ? target.querySelector(options.measure) : handle.parentElement;
    const rect = panel?.getBoundingClientRect();
    return Math.round((options.verticalSize ? rect?.height : rect?.width) || options.fallback);
  };
  const clamp = (value, [min, max] = bounds()) => {
    return Math.round(Math.max(min, Math.min(max, value)));
  };
  const syncAria = () => {
    const [min, max] = bounds();
    handle.setAttribute("aria-valuemin", String(min));
    handle.setAttribute("aria-valuemax", String(max));
    handle.setAttribute("aria-valuenow", String(clamp(measure())));
  };
  const apply = value => {
    const cssValue = value + "px";
    if (target.style.getPropertyValue(options.property) !== cssValue) target.style.setProperty(options.property, cssValue);
    if (handle.getAttribute("aria-valuenow") !== String(value)) handle.setAttribute("aria-valuenow", String(value));
  };
  const save = value => {
    try { localStorage.setItem(key(), String(value)); } catch { /* Storage may be disabled. */ }
  };
  const flush = () => {
    frame = 0;
    if (!guide || !drag || pending === null) return;
    const delta = (pending - drag.size) * (options.reverse ? -1 : 1);
    guide.style.transform = options.verticalSize
      ? "translate3d(0," + delta + "px,0)"
      : "translate3d(" + delta + "px,0,0)";
  };
  const removeGuide = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    guide?.remove();
    guide = null;
    pending = null;
  };
  const finish = event => {
    if (!drag || event.pointerId !== drag.id) return;
    if (event.type === "pointerup") {
      pending = clamp(drag.size + (axis(event) - drag.start) * (options.reverse ? -1 : 1), drag.bounds);
    }
    const next = event.type === "pointerup" ? pending : null;
    removeGuide();
    drag = null;
    if (next !== null) apply(next);
    handle.removeAttribute("data-dragging");
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    if (matchMedia("(min-width:1025px)").matches) {
      syncAria();
      if (next !== null) save(clamp(measure()));
    }
  };
  const cancelDrag = () => {
    if (drag) finish({ pointerId: drag.id, type: "pointercancel" });
  };
  const releaseOutside = event => finish(event);
  const visibility = () => { if (document.hidden) cancelDrag(); };
  const escape = event => { if (event.key === "Escape") cancelDrag(); };
  createEffect(() => [], () => {
    target = handle.closest(options.container);
    if (!target) return;
    try {
      const stored = localStorage.getItem(key());
      if (stored !== null && Number.isFinite(Number(stored))) {
        target.style.setProperty(options.property, Math.max(options.min, Math.min(options.max, Number(stored))) + "px");
      }
    } catch { /* Private browsing can deny storage. */ }
    const media = matchMedia("(min-width:1025px)");
    const change = () => {
      if (media.matches) syncAria();
      else if (drag) {
        finish({ pointerId: drag.id, type: "pointercancel" });
      }
    };
    media.addEventListener("change", change);
    window.addEventListener("resize", change);
    window.addEventListener("blur", cancelDrag);
    window.addEventListener("pagehide", cancelDrag);
    window.addEventListener("pointerup", releaseOutside, true);
    window.addEventListener("pointercancel", releaseOutside, true);
    window.addEventListener("keydown", escape);
    document.addEventListener("visibilitychange", visibility);
    change();
    return () => {
      removeGuide();
      const id = drag?.id;
      drag = null;
      if (id != null && handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
      pending = null;
      media.removeEventListener("change", change);
      window.removeEventListener("resize", change);
      window.removeEventListener("blur", cancelDrag);
      window.removeEventListener("pagehide", cancelDrag);
      window.removeEventListener("pointerup", releaseOutside, true);
      window.removeEventListener("pointercancel", releaseOutside, true);
      window.removeEventListener("keydown", escape);
      document.removeEventListener("visibilitychange", visibility);
      handle.removeAttribute("data-dragging");
      target.style.removeProperty(options.property);
    };
  });
  return <div ref={handle} class="panel-resizer" data-panel={options.name}
    role="separator" tabindex="0" aria-label={options.label}
    aria-orientation={options.verticalSize ? "horizontal" : "vertical"}
    aria-valuemin={options.min} aria-valuemax={options.max} aria-valuenow={options.fallback}
    title={options.label + " · двойное нажатие: сброс"}
    onPointerDown={event => {
      if (!target || drag || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      handle.focus({ preventScroll: true });
      syncAria();
      drag = { id: event.pointerId, start: axis(event), size: measure(), bounds: bounds() };
      const rect = handle.getBoundingClientRect();
      guide = document.createElement("div");
      guide.className = "panel-resize-guide";
      guide.setAttribute("aria-hidden", "true");
      Object.assign(guide.style, options.verticalSize
        ? { left: rect.left + "px", top: (rect.top + rect.height / 2) + "px", width: rect.width + "px", height: "2px" }
        : { left: (rect.left + rect.width / 2) + "px", top: rect.top + "px", width: "2px", height: rect.height + "px" });
      document.body.appendChild(guide);
      try { handle.setPointerCapture(event.pointerId); } catch { cancelDrag(); return; }
      handle.dataset.dragging = "true";
    }}
    onPointerMove={event => {
      if (!drag || event.pointerId !== drag.id) return;
      if (event.pointerType === "mouse" && !(event.buttons & 1)) { cancelDrag(); return; }
      pending = clamp(drag.size + (axis(event) - drag.start) * (options.reverse ? -1 : 1), drag.bounds);
      if (!frame) frame = requestAnimationFrame(flush);
    }}
    onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    onFocus={() => { if (target) syncAria(); }}
    onDblClick={() => {
      if (!target) return;
      target.style.removeProperty(options.property);
      try { localStorage.removeItem(key()); } catch { /* Storage may be disabled. */ }
      syncAria();
    }}
    onKeyDown={event => {
      if (!target) return;
      const direction = options.verticalSize
        ? ({ ArrowUp: -1, ArrowDown: 1 })[event.key]
        : ({ ArrowLeft: -1, ArrowRight: 1 })[event.key];
      if (!direction && !["Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const [min, max] = bounds();
      const next = event.key === "Home" ? min : event.key === "End" ? max :
        clamp(measure() + direction * (options.reverse ? -1 : 1) * (event.shiftKey ? 40 : 10));
      apply(next);
      save(next);
    }} />;
}
