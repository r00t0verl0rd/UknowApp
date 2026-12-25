import { createEffect } from "solid-js";
import { activeViewAccount } from "../services/viewPreferenceSync.js";
import { persistentViewValue, savePersistentViewValue } from "../services/viewSession.js";

const PREFIX = "uknowapp-panel-size:v1:";
const DESKTOP = "(min-width:1025px)";

// Invisible CSS hit zones provide the cursor. Only an active drag installs
// listeners or animates a guide; the layout is changed once, on release.
export default function PanelResizer(options) {
  let handle, target, media, drag = null, guide = null, frame = 0, pending = null;
  const key = () => PREFIX + options.name;
  const preference = () => "panel.size." + options.name;
  const axis = event => options.verticalSize ? event.clientY : event.clientX;
  const measuredPanel = () => options.measure ? target.querySelector(options.measure) : handle.parentElement;
  const bounds = () => {
    // Match the CSS clamp: viewport units for sidebar/topbar/composer,
    // the content-box percentage for the conversation list.
    let extent = options.verticalSize ? window.innerHeight : window.innerWidth;
    if (options.name === "chat-list") {
      const style = getComputedStyle(target);
      extent = target.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    }
    return [options.min, Math.max(options.min, Math.min(options.max, Math.floor(extent * options.fraction)))];
  };
  const measure = () => {
    const rect = measuredPanel()?.getBoundingClientRect();
    return Math.round((options.verticalSize ? rect?.height : rect?.width) || options.fallback);
  };
  const clamp = (value, [min, max]) => Math.round(Math.max(min, Math.min(max, value)));
  const syncAria = (range = bounds(), size = measure()) => {
    handle.setAttribute("aria-valuemin", String(range[0]));
    handle.setAttribute("aria-valuemax", String(range[1]));
    handle.setAttribute("aria-valuenow", String(clamp(size, range)));
  };
  const apply = value => {
    const cssValue = value + "px";
    if (target.style.getPropertyValue(options.property) !== cssValue) target.style.setProperty(options.property, cssValue);
    handle.setAttribute("aria-valuenow", String(value));
  };
  const save = value => {
    const account = activeViewAccount();
    if (account) savePersistentViewValue(account, preference(), value);
    else try { localStorage.setItem(key(), String(value)); } catch { /* Storage may be disabled. */ }
  };
  const sizeAt = event => {
    const point = axis(event);
    const delta = (point - drag.last) * (options.reverse ? -1 : 1);
    drag.last = point;
    // Discard overshoot at either limit. Reversing the pointer must move
    // the guide immediately instead of consuming an invisible dead zone.
    drag.value = Math.max(drag.range[0], Math.min(drag.range[1], drag.value + delta));
    return Math.round(drag.value);
  };
  const paint = () => {
    frame = 0;
    if (!guide || !drag || pending === null) return;
    const delta = (pending - drag.size) * (options.reverse ? -1 : 1);
    guide.style.transform = options.verticalSize
      ? "translate3d(0," + delta + "px,0)"
      : "translate3d(" + delta + "px,0,0)";
  };
  const move = event => {
    if (!drag || event.pointerId !== drag.id) return;
    if (event.pointerType === "mouse" && !(event.buttons & 1)) { cancel(); return; }
    const next = sizeAt(event);
    if (next === pending) return;
    pending = next;
    if (!frame) frame = requestAnimationFrame(paint);
  };
  const visibility = () => { if (document.hidden) cancel(); };
  const escape = event => { if (event.key === "Escape") cancel(); };
  const listen = enabled => {
    const method = enabled ? "addEventListener" : "removeEventListener";
    window[method]("pointermove", move, true);
    window[method]("pointerup", finish, true);
    window[method]("pointercancel", finish, true);
    window[method]("blur", cancel);
    window[method]("pagehide", cancel);
    window[method]("resize", cancel);
    window[method]("keydown", escape);
    document[method]("visibilitychange", visibility);
  };
  const stop = () => {
    if (!drag) return;
    const id = drag.id;
    drag = null;
    listen(false);
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    pending = null;
    guide?.remove();
    guide = null;
    handle.removeAttribute("data-dragging");
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
  };
  const cancel = () => stop();
  const finish = event => {
    if (!drag || event.pointerId !== drag.id) return;
    const next = event.type === "pointerup" ? sizeAt(event) : null;
    stop();
    if (next === null || !media.matches) return;
    apply(next);
    save(next);
  };
  createEffect(() => [], () => {
    target = handle.closest(options.container);
    if (!target) return;
    media = matchMedia(DESKTOP);
    try {
      const account = activeViewAccount();
      const stored = account ? persistentViewValue(account, preference(), null) : localStorage.getItem(key());
      if (stored !== null && Number.isFinite(Number(stored))) {
        target.style.setProperty(options.property, clamp(Number(stored), [options.min, options.max]) + "px");
      }
    } catch { /* Private browsing can deny storage. */ }
    const change = () => { cancel(); if (media.matches) syncAria(); };
    media.addEventListener("change", change);
    if (media.matches) syncAria();
    return () => {
      stop();
      media.removeEventListener("change", change);
      target.style.removeProperty(options.property);
    };
  });
  return <div ref={handle} class="panel-resizer" data-panel={options.name}
    role="separator" tabindex="0" aria-label={options.label}
    aria-orientation={options.verticalSize ? "horizontal" : "vertical"}
    aria-valuemin={options.min} aria-valuemax={options.max} aria-valuenow={options.fallback}
    onPointerDown={event => {
      if (!target || !media?.matches || drag || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      // No forced focus on mouse press, no tooltip and no persistent grip.
      const panel = measuredPanel()?.getBoundingClientRect();
      if (!panel) return;
      const rect = handle.getBoundingClientRect();
      const range = bounds();
      const size = Math.round(options.verticalSize ? panel.height : panel.width);
      drag = { id: event.pointerId, last: axis(event), size, value: clamp(size, range), range };
      pending = size;
      // Window listeners also cover engines that reject pointer capture.
      try { handle.setPointerCapture(event.pointerId); } catch { /* Continue with window listeners. */ }
      guide = document.createElement("div");
      guide.className = "panel-resize-guide";
      guide.setAttribute("aria-hidden", "true");
      Object.assign(guide.style, options.verticalSize
        ? { left: rect.left + "px", top: (rect.top + rect.height / 2 - 1) + "px", width: rect.width + "px", height: "2px" }
        : { left: (rect.left + rect.width / 2 - 1) + "px", top: rect.top + "px", width: "2px", height: rect.height + "px" });
      document.body.appendChild(guide);
      handle.dataset.dragging = "true";
      listen(true);
    }}
    onLostPointerCapture={finish}
    onFocus={() => { if (target) syncAria(); }}
    onDblClick={() => {
      if (!target) return;
      target.style.removeProperty(options.property);
      const account = activeViewAccount();
      if (account) savePersistentViewValue(account, preference(), null);
      else try { localStorage.removeItem(key()); } catch { /* Storage may be disabled. */ }
      syncAria();
    }}
    onKeyDown={event => {
      if (!target) return;
      const direction = options.verticalSize
        ? ({ ArrowUp: -1, ArrowDown: 1 })[event.key]
        : ({ ArrowLeft: -1, ArrowRight: 1 })[event.key];
      if (!direction && !["Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const range = bounds();
      const next = event.key === "Home" ? range[0] : event.key === "End" ? range[1] :
        clamp(measure() + direction * (options.reverse ? -1 : 1) * (event.shiftKey ? 40 : 10), range);
      apply(next);
      syncAria(range, next);
      save(next);
    }} />;
}
