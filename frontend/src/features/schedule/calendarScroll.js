// A vertical gesture consumes the remaining calendar hours first. Pass any
// excess to the nearest scrolling section (or the document in mobile Safari).
// Horizontal touch swipes use controlled travel on phones and tablets;
// mouse/trackpad scrolling and the existing slot drag remain independent.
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
      && sidebarRect.width >= rect.width * 0.8 ? sidebarRect.bottom : 0;
    const inset = Math.max(0, workspaceTop, headerBottom);
    const height = calendar.querySelector(".schedule-calendar-day")?.offsetHeight ?? 36;
    const offset = Math.max(0, Math.min(inset - rect.top, calendar.clientHeight - height));
    if (offset !== previous) {
      previous = offset;
      calendar.style.setProperty("--schedule-date-sticky-top", offset + "px");
    }
  }
  function queue() { if (!frame) frame = win.requestAnimationFrame(update); }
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

export function installCalendarScroll(calendar, activeDrag, { resetClickGuard, suppressClick }) {
  const doc = calendar.ownerDocument;
  const win = doc.defaultView;
  const releasePosition = preserveCalendarPosition(calendar);
  const releaseDates = pinCalendarDates(calendar);
  // Sticky dates must follow the visible outer viewport as well as the inner scrollport.
  let headerFrame = 0;
  function updateDateInset() {
    headerFrame = 0;
    const rect = calendar.getBoundingClientRect();
    const workspace = calendar.closest(".workspace-content");
    const sidebar = doc.querySelector(".workspace-shell > .sidebar");
    const outerTop = workspace && getComputedStyle(workspace).overflowY !== "visible"
      ? workspace.getBoundingClientRect().top
      : Math.max(0, sidebar?.getBoundingClientRect().bottom ?? 0);
    const inset = Math.max(0, Math.min(calendar.clientHeight - 36, outerTop - rect.top));
    calendar.style.setProperty("--schedule-date-inset", inset + "px");
  }
  function queueDateInset() {
    if (!headerFrame) headerFrame = win.requestAnimationFrame(updateDateInset);
  }
  doc.addEventListener("scroll", queueDateInset, { capture: true, passive: true });
  win.addEventListener("resize", queueDateInset);
  const headerObserver = new ResizeObserver(queueDateInset);
  headerObserver.observe(calendar);
  updateDateInset();
  let gesture = null;
  let frame = 0;
  let touchFrame = 0;
  let pendingDelta = 0;
  function flushTouch() {
    win.cancelAnimationFrame(touchFrame);
    touchFrame = 0;
    if (pendingDelta && gesture?.direction === "horizontal") {
      calendar.scrollLeft += pendingDelta;
    } else if (gesture?.chain && pendingDelta) {
      scrollVertical(gesture.chain, pendingDelta);
    }
    pendingDelta = 0;
  }
  function stopMomentum() {
    win.cancelAnimationFrame(frame);
    frame = 0;
  }
  function stop() {
    stopMomentum();
    win.cancelAnimationFrame(touchFrame);
    touchFrame = 0;
    pendingDelta = 0;
    gesture = null;
  }
  function wheel(event) {
    stopMomentum();
    flushTouch();
    // Keep horizontal/diagonal date swipes and browser zoom native.
    if (activeDrag() || event.ctrlKey || event.shiftKey || !event.cancelable ||
        Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? calendar.clientHeight : 1;
    scrollVertical(scrollChain(calendar), event.deltaY * scale);
  }
  function touchStart(event) {
    if (event.touches.length !== 1) { suppressClick(); return; }
    if (activeDrag()) return;
    resetClickGuard();
    const touch = event.touches[0];
    gesture = { id: touch.identifier, x: touch.clientX, y: touch.clientY,
      lastX: touch.clientX, horizontalScale: horizontalTouchScale(win.innerWidth),
      fromEditableSlot: Boolean(event.target.closest(".schedule-free-time-block.is-editable")),
      lastY: touch.clientY, lastTime: performance.now(), velocity: 0, direction: null };
  }
  function touchMove(event) {
    if (activeDrag()) {
      if (event.touches.length === 1 && event.cancelable) event.preventDefault();
      stop();
      return;
    }
    if (!gesture || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (touch.identifier !== gesture.id) return;
    if (!gesture.direction) {
      const dx = Math.abs(touch.clientX - gesture.x);
      const dy = Math.abs(touch.clientY - gesture.y);
      if (Math.max(dx, dy) < 6) return;
      gesture.direction = dy > dx ? "vertical" : "horizontal";
      if (gesture.direction === "vertical") gesture.chain = scrollChain(calendar);
    }
    if (!event.cancelable) return;
    if (gesture.direction === "horizontal") {
      // Larger touch screens travel further per swipe; no uncontrolled fling.
      if (win.innerWidth > 1366 && !gesture.fromEditableSlot) return;
      event.preventDefault();
      pendingDelta += (gesture.lastX - touch.clientX) * gesture.horizontalScale;
      gesture.lastX = touch.clientX;
      if (!touchFrame) touchFrame = win.requestAnimationFrame(flushTouch);
      return;
    }
    event.preventDefault();
    const now = performance.now();
    const delta = gesture.lastY - touch.clientY;
    const sample = Math.max(-2.5, Math.min(2.5, delta / Math.max(8, now - gesture.lastTime)));
    gesture.velocity = gesture.velocity * 0.35 + sample * 0.65;
    gesture.lastTime = now;
    gesture.lastY = touch.clientY;
    pendingDelta += delta;
    if (!touchFrame) touchFrame = win.requestAnimationFrame(flushTouch);
  }
  function touchEnd() {
    flushTouch();
    const ended = gesture;
    gesture = null;
    if (ended?.direction) suppressClick();
    if (ended?.direction !== "vertical" || performance.now() - ended.lastTime > 90 ||
        win.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let velocity = ended.velocity;
    let last = performance.now();
    function glide(now) {
      const dt = Math.min(32, now - last);
      last = now;
      velocity *= Math.pow(0.94, dt / 16);
      if (Math.abs(velocity) < 0.04 || activeDrag()) { frame = 0; return; }
      const moved = scrollVertical(ended.chain, velocity * dt);
      frame = Math.abs(moved) > 0.01 ? win.requestAnimationFrame(glide) : 0;
    }
    frame = win.requestAnimationFrame(glide);
  }
  function touchCancel() {
    if (gesture) suppressClick();
    stop();
  }
  // Cancel ongoing momentum on any new touch, including outside this calendar.
  doc.addEventListener("touchstart", stop, { capture: true, passive: true });
  calendar.addEventListener("wheel", wheel, { passive: false });
  calendar.addEventListener("touchstart", touchStart, { passive: true });
  calendar.addEventListener("touchmove", touchMove, { passive: false });
  calendar.addEventListener("touchend", touchEnd, { passive: true });
  calendar.addEventListener("touchcancel", touchCancel, { passive: true });
  return () => {
    releasePosition();
    releaseDates();
    headerObserver.disconnect();
    win.cancelAnimationFrame(headerFrame);
    doc.removeEventListener("scroll", queueDateInset, true);
    win.removeEventListener("resize", queueDateInset);
    calendar.style.removeProperty("--schedule-date-inset");
    stop();
    doc.removeEventListener("touchstart", stop, true);
    calendar.removeEventListener("wheel", wheel);
    calendar.removeEventListener("touchstart", touchStart);
    calendar.removeEventListener("touchmove", touchMove);
    calendar.removeEventListener("touchend", touchEnd);
    calendar.removeEventListener("touchcancel", touchCancel);
  };
}
