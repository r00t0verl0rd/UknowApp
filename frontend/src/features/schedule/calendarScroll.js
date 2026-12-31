// A vertical gesture consumes the remaining calendar hours first. Pass any
// excess to the nearest scrolling section (or the document in mobile Safari).
// Horizontal swipes follow the finger until release;
// mouse/trackpad scrolling and the existing slot drag remain independent.
const zoomSensitivity = 0.38;
function scrollChain(calendar) {
  const { ownerDocument: doc } = calendar;
  const chain = [calendar];
  const scrollable = element => /^(auto|scroll|overlay)$/.test(getComputedStyle(element).overflowY);
  for (let parent = calendar.parentElement; parent && parent !== doc.scrollingElement; parent = parent.parentElement) {
    if (parent !== doc.body && scrollable(parent)) chain.push(parent);
  }
  const root = doc.scrollingElement;
  if (root && !/^(hidden|clip)$/.test(getComputedStyle(root).overflowY)) chain.push(root);
  return chain;
}

function scrollVertical(chain, delta) {
  let remaining = delta;
  for (const element of chain) {
    const max = Math.max(0, element.scrollHeight - element.clientHeight);
    const top = Math.max(0, Math.min(max, element.scrollTop));
    const next = Math.max(0, Math.min(max, top + remaining));
    if (next !== element.scrollTop) element.scrollTop = next;
    remaining -= next - top;
    if (Math.abs(remaining) < 0.01) break;
  }
  return delta - remaining;
}

// A browser tab switches between document and workspace scrolling at the
// mobile breakpoint. Keep the calendar aligned with the visible content area.
function preserveCalendarPosition(calendar) {
  const panel = calendar.closest(".schedule-calendar-panel");
  const frame = calendar.closest(".schedule-calendar-frame");
  const doc = calendar.ownerDocument;
  const win = doc.defaultView;
  const workspace = panel.closest(".workspace-content");
  if (!workspace) return () => {};
  const sidebar = doc.querySelector(".workspace-shell > .sidebar");
  let width, outer, offset, top;
  function rememberScroll() {
    if (win.innerWidth === width) top = outer.scrollTop;
  }
  function measure() {
    const next = getComputedStyle(workspace).overflowY === "visible" ? doc.scrollingElement : workspace;
    const inset = next === workspace ? workspace.getBoundingClientRect().top
      : sidebar?.getBoundingClientRect().bottom ?? 0;
    const nextOffset = frame.getBoundingClientRect().top - inset + next.scrollTop;
    if (width !== undefined && width !== win.innerWidth && top > 0) {
      next.scrollTop = Math.max(0, top + nextOffset - offset);
    }
    width = win.innerWidth;
    offset = nextOffset;
    outer = next;
    top = outer.scrollTop;
  }
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(panel);
  observer.observe(workspace);
  win.addEventListener("resize", measure);
  doc.addEventListener("scroll", rememberScroll, { passive: true });
  workspace.addEventListener("scroll", rememberScroll, { passive: true });
  return () => {
    observer.disconnect();
    win.removeEventListener("resize", measure);
    doc.removeEventListener("scroll", rememberScroll);
    workspace.removeEventListener("scroll", rememberScroll);
  };
}

// Sticky dates must follow the outer workspace as well as the inner scrollport.
function pinCalendarDates(calendar) {
  const doc = calendar.ownerDocument;
  const win = doc.defaultView;
  const workspace = calendar.closest(".workspace-content");
  const sidebar = doc.querySelector(".workspace-shell > .sidebar");
  let frame = 0;
  let previous = -1;
  function update() {
    frame = 0;
    const rect = calendar.getBoundingClientRect();
    const workspaceTop = workspace && getComputedStyle(workspace).overflowY !== "visible"
      ? workspace.getBoundingClientRect().top : 0;
    const sidebarRect = sidebar?.getBoundingClientRect();
    const headerBottom = sidebarRect && sidebarRect.bottom > 0 && sidebarRect.bottom < win.innerHeight
      && sidebarRect.right > rect.left && sidebarRect.left < rect.right ? sidebarRect.bottom : 0;
    const inset = Math.max(0, workspaceTop, headerBottom);
    const height = calendar.querySelector(".schedule-calendar-day")?.offsetHeight ?? 0;
    const offset = Math.max(0, Math.min(inset - rect.top - calendar.clientTop, calendar.clientHeight - height));
    if (offset !== previous) {
      previous = offset;
      calendar.style.setProperty("--schedule-date-sticky-top", offset + "px");
    }
  }
  function queue(event) { if (event?.target !== calendar && !frame) frame = win.requestAnimationFrame(update); }
  doc.addEventListener("scroll", queue, { capture: true, passive: true });
  win.addEventListener("resize", queue);
  const observer = new ResizeObserver(queue);
  observer.observe(calendar);
  if (workspace) observer.observe(workspace);
  if (sidebar) observer.observe(sidebar);
  queue();
  return () => {
    win.cancelAnimationFrame(frame);
    observer.disconnect();
    doc.removeEventListener("scroll", queue, true);
    win.removeEventListener("resize", queue);
    calendar.style.removeProperty("--schedule-date-sticky-top");
  };
}

export function installCalendarScroll(calendar, activeDrag, { resetClickGuard, suppressClick, cancelDrag, setCalendarScale, dayRangeStart }) {
  const doc = calendar.ownerDocument;
  const win = doc.defaultView;
  const releasePosition = preserveCalendarPosition(calendar);
  const releaseDates = pinCalendarDates(calendar);
  let gesture = null;
  let touchingCalendar = false;
  let frame = 0;
  let touchFrame = 0;
  let pendingDelta = 0;
  let zoomFrame = 0;
  let zoom;
  const reducedMotion = win.matchMedia("(prefers-reduced-motion: reduce)");
  let remainder = 0;
  function travel(state, delta) {
    // Carry fractional pixels across frames, including the slow end of a fling.
    const distance = delta + remainder;
    const pixels = Math.round(distance);
    remainder = distance - pixels;
    if (!pixels) return true;
    if (state.direction === "vertical") return scrollVertical(state.chain, pixels) !== 0;
    const before = calendar.scrollLeft;
    calendar.scrollLeft += pixels;
    return calendar.scrollLeft !== before;
  }
  function pinchPoint([a, b]) {
    return {
      x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2,
      distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
    };
  }
  function zoomAnchor(start) {
    const rect = calendar.getBoundingClientRect();
    const left = calendar.querySelector(".schedule-calendar-time-track").getBoundingClientRect().right;
    const top = rect.top + calendar.clientTop;
    const width = calendar.querySelector("[data-calendar-date]").getBoundingClientRect().width;
    const scale = Number(calendar.style.getPropertyValue("--schedule-scale")) || 1;
    return { scale, left, top,
      day: dayRangeStart() + (calendar.scrollLeft + start.x - left) / width,
      baseY: (calendar.scrollTop + start.y - top) / scale };
  }
  function flushTouch() {
    win.cancelAnimationFrame(touchFrame);
    touchFrame = 0;
    if (pendingDelta && gesture) travel(gesture, pendingDelta);
    pendingDelta = 0;
  }
  function cancelZoom() {
    win.cancelAnimationFrame(zoomFrame);
    zoomFrame = 0;
    zoom = null;
  }
  function animateZoom(now) {
    zoomFrame = 0;
    const { anchor, point, from, target, start } = zoom;
    // Ease toward the latest input without overshooting or queuing old frames.
    const elapsed = Math.max(0, now - start);
    const duration = 110;
    // A delayed first frame should still show an intermediate scale.
    const progress = reducedMotion.matches ? 1 : Math.min(zoom.first ? 0.3 : 1, elapsed / duration);
    zoom.first = false;
    const next = target + (from - target) * (1 - progress) ** 3;
    zoom.lastFrame = now;
    const width = setCalendarScale(next);
    calendar.scrollLeft = (anchor.day - dayRangeStart()) * width - (point.x - anchor.left);
    calendar.scrollTop = anchor.baseY * next - (point.y - anchor.top);
    if (progress === 1 || Math.abs(next - target) < 0.00001) zoom = null;
    else zoomFrame = win.requestAnimationFrame(animateZoom);
  }
  function queueZoom(anchor, point, scale) {
    const target = Math.max(0.65, Math.min(2, scale));
    const from = Number(calendar.style.getPropertyValue("--schedule-scale")) || 1;
    const start = zoom?.lastFrame ?? performance.now();
    zoom = { anchor, point, from, target, start, first: true, lastFrame: start };
    if (!zoomFrame) zoomFrame = win.requestAnimationFrame(animateZoom);
  }
  function stopMomentum() {
    win.cancelAnimationFrame(frame);
    frame = 0;
  }
  function stop() {
    stopMomentum();
    cancelZoom();
    win.cancelAnimationFrame(touchFrame);
    touchFrame = 0;
    pendingDelta = 0;
    remainder = 0;
    gesture = null;
  }
  function wheel(event) {
    stopMomentum();
    if (touchFrame) flushTouch();
    if (activeDrag() || !event.cancelable || event.shiftKey) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? calendar.clientHeight : 1;
    const delta = event.deltaY * unit;
    if ((event.ctrlKey || event.metaKey) && delta) {
      event.preventDefault();
      const point = { x: event.clientX, y: event.clientY };
      const anchor = zoom?.anchor ?? zoomAnchor(point);
      queueZoom(anchor, point, (zoom?.target ?? anchor.scale) * Math.exp(-delta * 0.002 * zoomSensitivity));
      return;
    }
    cancelZoom();
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    scrollVertical(scrollChain(calendar), delta);
  }
  // Safari sends trackpad pinches as gesture events instead of Ctrl+wheel.
  let trackpad;
  function trackpadZoom(event) {
    if (activeDrag()) return;
    event.preventDefault();
    if (gesture) return;
    const point = { x: event.clientX, y: event.clientY };
    if (event.type === "gesturestart") {
      stopMomentum();
      cancelZoom();
      trackpad = zoomAnchor(point);
    } else if (trackpad) queueZoom(trackpad, point, trackpad.scale * event.scale ** zoomSensitivity);
  }
  // iOS may select the nearest text outside a non-selectable grid and show
  // its loupe even when the calendar's own long-press gesture has succeeded.
  function preventTouchSelection(event) {
    if (touchingCalendar) event.preventDefault();
  }
  function clearTouchSelection() {
    if (!touchingCalendar) return;
    const selection = doc.getSelection();
    if (selection && !selection.isCollapsed) selection.removeAllRanges();
  }
  function touchContextMenu(event) {
    if (touchingCalendar || activeDrag()?.touch || event.pointerType === "touch") event.preventDefault();
  }
  function rememberTouches(event) {
    touchingCalendar = Array.from(event.touches).some(touch => calendar.contains(touch.target));
  }
  function touchStart(event) {
    touchingCalendar = true;
    clearTouchSelection();
    // Blank days are driven exclusively by pointer gestures. Cancel the native
    // touch default before Safari starts its hold recognizer. Keep button
    // touch defaults intact so short taps still perform their normal actions.
    if (event.cancelable && !event.target.closest?.(".schedule-free-time-block")) event.preventDefault();
    if (event.touches.length !== 1) {
      cancelDrag();
      suppressClick();
      if (event.touches.length !== 2 || !calendar.contains(event.touches[0].target)) return;
      const start = pinchPoint(event.touches);
      gesture = { direction:"pinch", start, ...zoomAnchor(start) };
      return;
    }
    if (activeDrag()) return;
    resetClickGuard();
    const touch = event.touches[0];
    gesture = { x: touch.clientX, y: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY, lastTime: performance.now(), velocity: 0, direction: null };
  }
  function touchMove(event) {
    if (activeDrag()) {
      if (event.touches.length === 1 && event.cancelable) event.preventDefault();
      stop();
      return;
    }
    if (gesture?.direction === "pinch" && event.touches.length === 2) {
      if (event.cancelable) event.preventDefault();
      const point = pinchPoint(event.touches);
      queueZoom(gesture, point, gesture.scale * (point.distance / gesture.start.distance) ** zoomSensitivity);
      return;
    }
  }
  // Pointer events arrive before the browser's touchmove threshold on phones.
  function pan(touch) {
    if (touch.pointerType !== "touch" || !touch.isPrimary || !gesture ||
        gesture.direction === "pinch" || activeDrag()) return;
    if (!gesture.direction) {
      const dx = Math.abs(touch.clientX - gesture.x);
      const dy = Math.abs(touch.clientY - gesture.y);
      if (Math.max(dx, dy) < 6) return;
      gesture.direction = dy > dx ? "vertical" : "horizontal";
      if (gesture.direction === "vertical") gesture.chain = scrollChain(calendar);
    }
    const now = performance.now();
    const delta = gesture.direction === "horizontal"
      ? gesture.lastX - touch.clientX
      : gesture.lastY - touch.clientY;
    gesture.lastX = touch.clientX;
    const sample = Math.max(-2.5, Math.min(2.5, delta / Math.max(8, now - gesture.lastTime)));
    gesture.velocity = gesture.velocity * 0.35 + sample * 0.65;
    gesture.lastTime = now;
    gesture.lastY = touch.clientY;
    pendingDelta += delta;
    if (!touchFrame) touchFrame = win.requestAnimationFrame(flushTouch);
  }
  function touchEnd(event) {
    rememberTouches(event);
    if (touchFrame) flushTouch();
    const ended = gesture;
    gesture = null;
    if (ended?.direction) suppressClick();
    if (!ended?.direction || ended.direction === "pinch" || performance.now() - ended.lastTime > 90 ||
        win.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let velocity = ended.velocity;
    let last = performance.now();
    function glide(now) {
      const dt = Math.max(0, Math.min(48, now - last));
      last = now;
      velocity *= Math.pow(ended.direction === "horizontal" ? 0.88 : 0.94, dt / 16);
      if (Math.abs(velocity) < 0.04 || activeDrag()) { frame = 0; return; }
      frame = travel(ended, velocity * dt) ? win.requestAnimationFrame(glide) : 0;
    }
    frame = win.requestAnimationFrame(glide);
  }
  function touchCancel(event) {
    rememberTouches(event);
    if (gesture) suppressClick();
    stop();
  }
  // Cancel ongoing momentum on any new touch, including outside this calendar.
  doc.addEventListener("touchstart", stop, { capture: true, passive: true });
  calendar.addEventListener("gesturestart", trackpadZoom, { passive: false });
  calendar.addEventListener("gesturechange", trackpadZoom, { passive: false });
  calendar.addEventListener("pointermove", pan, { passive: true });
  calendar.addEventListener("wheel", wheel, { passive: false });
  doc.addEventListener("selectstart", preventTouchSelection, true);
  doc.addEventListener("selectionchange", clearTouchSelection);
  calendar.addEventListener("contextmenu", touchContextMenu);
  calendar.addEventListener("touchstart", touchStart, { passive: false });
  calendar.addEventListener("touchmove", touchMove, { passive: false });
  calendar.addEventListener("touchend", touchEnd, { passive: true });
  calendar.addEventListener("touchcancel", touchCancel, { passive: true });
  return () => {
    releasePosition();
    releaseDates();
    stop();
    doc.removeEventListener("touchstart", stop, true);
    calendar.removeEventListener("gesturestart", trackpadZoom);
    calendar.removeEventListener("gesturechange", trackpadZoom);
    calendar.removeEventListener("pointermove", pan);
    calendar.removeEventListener("wheel", wheel);
    touchingCalendar = false;
    doc.removeEventListener("selectstart", preventTouchSelection, true);
    doc.removeEventListener("selectionchange", clearTouchSelection);
    calendar.removeEventListener("contextmenu", touchContextMenu);
    calendar.removeEventListener("touchstart", touchStart);
    calendar.removeEventListener("touchmove", touchMove);
    calendar.removeEventListener("touchend", touchEnd);
    calendar.removeEventListener("touchcancel", touchCancel);
  };
}
