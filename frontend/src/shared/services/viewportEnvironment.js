// Единое позиционирование при открытой клавиатуре на мобильных устройствах.
export function installViewportEnvironment(win = window, doc = document) {
  const root = doc.documentElement;
  const viewport = win.visualViewport;
  const mobileQuery = win.matchMedia("(max-width: 1024px)");
  const browserQuery = win.matchMedia("(display-mode: browser)");
  const touchQuery = win.matchMedia("(pointer: coarse)");
  const installedQuery = win.matchMedia("(display-mode: standalone), (display-mode: fullscreen)");
  const installed = () => win.navigator.standalone === true || installedQuery.matches;
  // A standalone workspace owns its viewport. Only inner content may scroll.
  // WebKit can pan an overflow:hidden ancestor on focus/orientation changes.
  const resetWorkspaceOffset = () => {
    if (!installed() || !mobileQuery.matches || root.hasAttribute("data-gallery-document") ||
        root.hasAttribute("data-workspace-keyboard") || doc.querySelector("dialog[open]")) return;
    const shell = doc.querySelector(".workspace-shell");
    if (!shell) return;
    if (win.scrollX || win.scrollY) win.scrollTo(0, 0);
    for (const element of [root, doc.body, doc.getElementById("root"), shell,
      shell.querySelector(":scope > .sidebar"), shell.querySelector(":scope > .content")]) {
      if (!element) continue;
      if (element.scrollTop) element.scrollTop = 0;
      if (element.scrollLeft) element.scrollLeft = 0;
    }
  };
  let animationFrame = 0;
  let previousHeight = -1;
  let previousTop = NaN;
  let previousWidth = win.innerWidth;
  let settleTimers = [];
  let baselineHeight = Math.max(win.innerHeight, viewport?.height || 0);
  let loginHeight = null;
  let keyboardOpen = false;
  let workspaceKeyboardOpen = false;

  const isEditorFocused = () => doc.activeElement?.matches?.(
    "textarea, input:not([type]), input:is([type='text'], [type='search'], [type='email'], " +
      "[type='password'], [type='tel'], [type='url'], [type='number']), [contenteditable='true']",
  ) ?? false;

  const measure = () => {
    animationFrame = 0;
    root.toggleAttribute("data-workspace-installed", installed());
    const layoutWidth = win.innerWidth;
    const layoutHeight = win.innerHeight;
    // During rotation WebKit can briefly expose the previous visual viewport.
    const scale = viewport?.scale || 1;
    const visualHeight = viewport?.height || layoutHeight;
    // A zoomed or transient fullscreen viewport is not the application viewport.
    // In particular, Safari may report the old landscape dimensions on exit.
    const stale = viewport && (Math.abs(scale - 1) > 0.05 ||
      Math.abs((viewport.width || layoutWidth) - layoutWidth) > 24 ||
      visualHeight > layoutHeight + 24);
    const height = Math.round(stale ? layoutHeight : visualHeight);
    const visualTop = Math.round(stale ? 0 : viewport?.offsetTop || 0);
    if (previousWidth !== layoutWidth) {
      previousWidth = layoutWidth;
      baselineHeight = Math.max(layoutHeight, height);
      if (keyboardOpen) root.removeAttribute("data-app-keyboard");
      if (workspaceKeyboardOpen) root.removeAttribute("data-workspace-keyboard");
      if (loginHeight !== null) root.style.removeProperty("--login-height");
      keyboardOpen = false;
      workspaceKeyboardOpen = false;
      loginHeight = null;
    }
    if (!Number.isFinite(height) || height <= 0) return;
    const focused = isEditorFocused();
    const mobile = mobileQuery.matches && touchQuery.matches;
    const inBrowser = mobile && browserQuery.matches;
    // Сохраняем высоту, пока Safari закрывает клавиатуру.
    if ((!focused && !keyboardOpen) || !mobile) baselineHeight = Math.max(win.innerHeight, height);
    else baselineHeight = Math.max(baselineHeight, height);
    const heightLoss = baselineHeight - height;
    // Защита от скачков высоты при закрытии клавиатуры.
    const open = mobile && (!viewport || viewport.scale <= 1.1) &&
      (keyboardOpen ? heightLoss >= 80 : focused && heightLoss >= 120);
    // Готовим чат до изменения viewport клавиатурой Safari.
    const prepareChat = inBrowser && focused &&
      touchQuery.matches &&
      Boolean(doc.activeElement?.closest?.(".chat-composer"));
    // При редактировании сворачиваем меню; диалоги управляют своим viewport.
    const field = doc.activeElement;
    const form = field?.closest?.(".login-screen, dialog.native-dialog");
    const workspaceEditor = focused && !form && Boolean(field.closest(".workspace-shell"));
    const workspaceOpen = prepareChat || (open && !form &&
      (workspaceEditor || (!focused && workspaceKeyboardOpen)));

    // Не меняем форму входа, пока клавиатура полностью не закрыта.
    const loginKeyboard = open && (form?.matches(".login-screen") ||
      (loginHeight !== null && field === doc.body && doc.querySelector(".login-screen")));
    const nextLoginHeight = loginKeyboard ? Math.min(loginHeight ?? height, height) : null;
    if (loginHeight !== nextLoginHeight) {
      loginHeight = nextLoginHeight;
      if (loginHeight === null) root.style.removeProperty("--login-height");
      else root.style.setProperty("--login-height", `${loginHeight}px`);
    }

    if (open !== keyboardOpen) {
      keyboardOpen = open;
      if (open) root.setAttribute("data-app-keyboard", "open");
      else root.removeAttribute("data-app-keyboard");
    }
    if (workspaceOpen !== workspaceKeyboardOpen) {
      workspaceKeyboardOpen = workspaceOpen;
      if (workspaceOpen) root.setAttribute("data-workspace-keyboard", "open");
      else root.removeAttribute("data-workspace-keyboard");
    }
    if (height !== previousHeight) {
      const value = `${height}px`;
      root.style.setProperty("--app-viewport-height", value);
      previousHeight = height;
    }
    // A visual viewport offset without an editor is browser pan/zoom, not
    // an instruction to translate the entire application.
    const top = open ? Math.max(0, visualTop) : 0;
    if (top !== previousTop) {
      const value = `${top}px`;
      root.style.setProperty("--app-viewport-top", value);
      previousTop = top;
    }
    // Normal workspace geometry is owned by CSS dynamic viewport units.
    // JS overrides it only while a workspace editor needs keyboard avoidance.
    // Removing the override on close prevents stale WebKit values from
    // compressing the navigation or moving the whole chat.
    if (workspaceOpen) {
      const style = root.style;
      if (style.getPropertyValue("--workspace-viewport-height") !== height + "px")
        style.setProperty("--workspace-viewport-height", height + "px");
      if (style.getPropertyValue("--workspace-viewport-top") !== top + "px")
        style.setProperty("--workspace-viewport-top", top + "px");
    } else if (root.style.getPropertyValue("--workspace-viewport-height")) {
      root.style.removeProperty("--workspace-viewport-height");
      root.style.removeProperty("--workspace-viewport-top");
    }

    resetWorkspaceOffset();

    if (open && focused && form?.matches("dialog.native-dialog") && form.scrollHeight > form.clientHeight) {
      const bounds = field.getBoundingClientRect();
      const frame = form.getBoundingClientRect();
      const visibleTop = Math.max(top, frame.top + form.clientTop) + 12;
      const visibleBottom = Math.min(top + height, frame.top + form.clientTop + form.clientHeight) - 12;
      if (bounds.top < visibleTop) form.scrollTop += bounds.top - visibleTop;
      else if (bounds.bottom > visibleBottom) form.scrollTop += bounds.bottom - visibleBottom;
    }
  };
  const schedule = () => {
    if (!animationFrame) animationFrame = win.requestAnimationFrame(measure);
  };
  const settleViewport = () => {
    // Rotation, BFCache restoration and native fullscreen can rebuild browser
    // chrome without changing the app theme. Reassert both native hints.
    const scheme = root.dataset.theme === "light" ? "light" : "dark";
    const color = win.getComputedStyle(root).getPropertyValue("--surface").trim();
    doc.querySelector('meta[name="color-scheme"]')?.setAttribute("content", scheme);
    if (color) doc.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
    for (const timer of settleTimers) win.clearTimeout(timer);
    schedule();
    settleTimers = [80, 250, 500, 900].map(delay => win.setTimeout(schedule, delay));
  };
  const onOrientationChange = () => {
    loginHeight = null;
    root.style.removeProperty("--login-height");
    baselineHeight = win.innerHeight;
    settleViewport();
  };
  const onViewportScroll = () => {
    // При снятом фокусе обновляем layout только при изменении размера.
    if (mobileQuery.matches && browserQuery.matches &&
        !keyboardOpen && !isEditorFocused() && !doc.querySelector("dialog.chat-gallery-viewer[open]")) return;
    schedule();
  };

  // Native fullscreen and Picture-in-Picture can return without a window
  // resize on WebKit. Reuse the existing coalesced viewport measurement.
  const presentationEvents = ["fullscreenchange", "webkitfullscreenchange", "webkitendfullscreen",
    "webkitpresentationmodechanged", "leavepictureinpicture", "visibilitychange"];
  measure();
  for (const event of presentationEvents) doc.addEventListener(event, settleViewport, true);
  viewport?.addEventListener("resize", schedule);
  viewport?.addEventListener("scroll", onViewportScroll, { passive: true });
  win.addEventListener("resize", schedule);
  win.addEventListener("scroll", resetWorkspaceOffset, { passive:true });
  installedQuery.addEventListener("change", settleViewport);
  win.addEventListener("orientationchange", onOrientationChange);
  win.addEventListener("pageshow", settleViewport);
  win.addEventListener("uknow:viewportsettle", settleViewport);
  win.screen?.orientation?.addEventListener?.("change", onOrientationChange);
  doc.addEventListener("focusin", schedule);
  doc.addEventListener("focusout", schedule);

  return () => {
    if (animationFrame) win.cancelAnimationFrame(animationFrame);
    for (const timer of settleTimers) win.clearTimeout(timer);
    for (const event of presentationEvents) doc.removeEventListener(event, settleViewport, true);
    viewport?.removeEventListener("resize", schedule);
    viewport?.removeEventListener("scroll", onViewportScroll);
    win.removeEventListener("resize", schedule);
    win.removeEventListener("scroll", resetWorkspaceOffset);
    installedQuery.removeEventListener("change", settleViewport);
    root.removeAttribute("data-workspace-installed");
    win.removeEventListener("orientationchange", onOrientationChange);
    win.removeEventListener("pageshow", settleViewport);
    win.removeEventListener("uknow:viewportsettle", settleViewport);
    win.screen?.orientation?.removeEventListener?.("change", onOrientationChange);
    doc.removeEventListener("focusin", schedule);
    doc.removeEventListener("focusout", schedule);
    root.removeAttribute("data-app-keyboard");
    root.removeAttribute("data-workspace-keyboard");
    for (const key of [
      "--login-height", "--app-viewport-height", "--app-viewport-top",
      "--workspace-viewport-height", "--workspace-viewport-top",
    ]) root.style.removeProperty(key);
  };
}
