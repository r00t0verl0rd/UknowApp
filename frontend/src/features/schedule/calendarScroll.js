// A vertical gesture consumes the remaining calendar hours first. Pass any
// excess to the nearest scrolling section (or the document in mobile Safari).
// Horizontal touch swipes use controlled travel on phones and tablets;
// mouse/trackpad scrolling and the existing slot drag remain independent.
const zoomSensitivity = 0.6;
const horizontalTouchScale = width => width > 1366 ? 1 : Math.max(0.78, Math.min(1.15, width / 950));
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
  let frame = 0;
  let touchFrame = 0;
  let pendingDelta = 0;
  let zoomFrame = 0;
  let wheelZoom;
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
  function zoomAt(anchor, point, factor) {
    const next = Math.max(0.65, Math.min(2, anchor.scale * Math.pow(factor, zoomSensitivity)));
    const width = setCalendarScale(next);
    calendar.scrollLeft = (anchor.day - dayRangeStart()) * width - (point.x - anchor.left);
    calendar.scrollTop = anchor.baseY * next - (point.y - anchor.top);
  }
  function flushTouch() {
    win.cancelAnimationFrame(touchFrame);
    touchFrame = 0;
    if (gesture?.direction === "pinch") {
      zoomAt(gesture, gesture.point, gesture.point.distance / gesture.start.distance);
    } else if (pendingDelta && gesture) travel(gesture, pendingDelta);
    pendingDelta = 0;
  }
  function flushWheelZoom() {
    win.cancelAnimationFrame(zoomFrame);
    zoomFrame = 0;
    if (!wheelZoom) return;
    const { anchor, point, factor } = wheelZoom;
    wheelZoom = null;
    zoomAt(anchor, point, factor);
  }
  function queueZoom(anchor, point, factor) {
    wheelZoom = { anchor, point, factor };
    if (!zoomFrame) zoomFrame = win.requestAnimationFrame(flushWheelZoom);
  }
  function stopMomentum() {
    win.cancelAnimationFrame(frame);
    frame = 0;
  }
  function stop() {
    stopMomentum();
    win.cancelAnimationFrame(zoomFrame);
    zoomFrame = 0;
    wheelZoom = null;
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
      queueZoom(wheelZoom?.anchor ?? zoomAnchor(point), point, (wheelZoom?.factor ?? 1) * Math.exp(-delta * 0.002));
      return;
    }
    flushWheelZoom();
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
      flushWheelZoom();
      trackpad = zoomAnchor(point);
    } else if (trackpad) queueZoom(trackpad, point, event.scale);
  }
  function touchStart(event) {
    if (event.touches.length !== 1) {
      cancelDrag();
      suppressClick();
      if (event.touches.length !== 2 || !calendar.contains(event.touches[0].target)) return;
      const start = pinchPoint(event.touches);
      gesture = { direction:"pinch", start, point:start, ...zoomAnchor(start) };
      return;
    }
    if (activeDrag()) return;
    resetClickGuard();
    const touch = event.touches[0];
    gesture = { x: touch.clientX, y: touch.clientY,
      lastX: touch.clientX, horizontalScale: horizontalTouchScale(win.innerWidth),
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
      gesture.point = pinchPoint(event.touches);
      if (!touchFrame) touchFrame = win.requestAnimationFrame(flushTouch);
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
      ? (gesture.lastX - touch.clientX) * gesture.horizontalScale
      : gesture.lastY - touch.clientY;
    gesture.lastX = touch.clientX;
    const sample = Math.max(-2.5, Math.min(2.5, delta / Math.max(8, now - gesture.lastTime)));
    gesture.velocity = gesture.velocity * 0.35 + sample * 0.65;
    gesture.lastTime = now;
    gesture.lastY = touch.clientY;
    pendingDelta += delta;
    if (!touchFrame) touchFrame = win.requestAnimationFrame(flushTouch);
  }
  function touchEnd() {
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
  function touchCancel() {
    if (gesture) suppressClick();
    stop();
  }
  // Cancel ongoing momentum on any new touch, including outside this calendar.
  doc.addEventListener("touchstart", stop, { capture: true, passive: true });
  calendar.addEventListener("gesturestart", trackpadZoom, { passive: false });
  calendar.addEventListener("gesturechange", trackpadZoom, { passive: false });
  calendar.addEventListener("pointermove", pan, { passive: true });
  calendar.addEventListener("wheel", wheel, { passive: false });
  calendar.addEventListener("touchstart", touchStart, { passive: true });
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
    calendar.removeEventListener("touchstart", touchStart);
    calendar.removeEventListener("touchmove", touchMove);
    calendar.removeEventListener("touchend", touchEnd);
    calendar.removeEventListener("touchcancel", touchCancel);
  };
}
