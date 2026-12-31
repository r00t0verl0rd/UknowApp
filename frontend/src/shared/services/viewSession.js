import { syncedViewValue, syncedViewValues, queueViewValue, queueViewValues } from "./viewPreferenceSync.js";
// Старые локальные ключи читаются до первого изменения настройки.
const VERSION = "uknowapp-view-v1";
const MAX_SCROLL = 10_000_000;

// Include the role: administrator IDs belong to a separate database table.
export function viewAccountKey(profile) {
  return profile?.id != null ? `${profile.role}:${profile.id}`
    : (profile?.role === "admin" ? "admin" : null);
}

function key(userId) {
  return userId == null ? "" : `${VERSION}:${encodeURIComponent(String(userId))}`;
}

// Настройки аккаунта хранятся отдельно от поиска и навигации вкладки.
export function persistentViewValue(userId, name, fallback) {
  if (userId == null) return fallback;
  const synced = syncedViewValue(userId, "value:" + name, undefined);
  if (synced !== undefined) return synced;
  try {
    return JSON.parse(localStorage.getItem(key(userId) + ":" + name)) ?? fallback;
  } catch {
    return fallback;
  }
}

export function savePersistentViewValue(userId, name, value) {
  if (userId == null) return;
  queueViewValue(userId, "value:" + name, value);
}

// Older clients stored preferences and all page positions in one object.
function legacyState(userId, values) {
  try {
    const value = values.state ?? JSON.parse(localStorage.getItem(key(userId) + ":state") ||
      sessionStorage.getItem(key(userId)) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function readViewState(userId) {
  if (userId == null) return {};
  const values = syncedViewValues(userId);
  const state = legacyState(userId, values);
  for (const [name, value] of Object.entries(values)) {
    if (name.startsWith("preference:")) {
      (state.preferences ??= {})[name.slice("preference:".length)] = value;
    } else if (name.startsWith("scroll:")) {
      (state.pages ??= {})[name.slice("scroll:".length)] = { scroll: value };
    }
  }
  return state;
}

export function viewPreference(userId, name, fallback) {
  const value = readViewState(userId).preferences?.[name];
  return value === undefined ? fallback : value;
}

export function saveViewPreferences(userId, patch) {
  queueViewValues(userId, Object.fromEntries(
    Object.entries(patch).map(([name, value]) => ["preference:" + name, value]),
  ));
}

export function saveViewPreference(userId, name, value) {
  saveViewPreferences(userId, { [name]: value });
}

export function readScrollPositions(userId, page) {
  return readViewState(userId).pages?.[page]?.scroll || {};
}

export function saveScrollPositions(userId, page, patch) {
  queueViewValue(userId, "scroll:" + page, { ...readScrollPositions(userId, page), ...patch });
}

// Выход завершает сессию, сохраняя настройки аккаунта.
export function clearViewState(userId) {
  if (!key(userId)) return;
  try { sessionStorage.removeItem(key(userId)); } catch { /* Storage is optional. */ }
}

const CONTAINERS = [
  [".workspace-content", "content"],
  [".structure-scroll", "structure"],
  [".user-list", "users"],
  [".chat-items", "chat-list"],
  [".sidebar nav", "navigation"],
];

function readPosition(element, withAnchor = false) {
  if (!element) return null;
  const top = Math.min(MAX_SCROLL, Math.max(0, Math.round(element.scrollTop || 0)));
  const left = Math.min(MAX_SCROLL, Math.max(0, Math.round(element.scrollLeft || 0)));
  const position = { top, left };
  if (!withAnchor) return position;
  const bounds = element.getBoundingClientRect();
  // Якорь строки надёжнее смещения при изменении высоты контента.
  for (const child of element.querySelectorAll("[data-view-anchor]")) {
    // Nested calendar slots move independently of the outer page and change with the participant.
    if (child.closest(".schedule-calendar-scroll")) continue;
    const row = child.getBoundingClientRect();
    if (row.bottom > bounds.top + 2 && row.top < bounds.bottom) {
      position.anchor = {
        id: child.getAttribute("data-view-anchor"),
        offset: Math.round(row.top - bounds.top),
      };
      break;
    }
  }
  return position;
}

function getContainers(root) {
  return Object.fromEntries(CONTAINERS
    .map(([selector, name]) => {
      const element = root.querySelector(selector);
      const scoped = element?.dataset?.viewScrollKey;
      return [scoped ? `${name}:${scoped}` : name, element];
    })
    .filter(([, el]) => el));
}

export function installViewRestoration({ root, userId, page }) {
  if (!root || userId == null) return () => {};
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const fixedDocument = () => (win.navigator.standalone === true ||
    win.matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches) &&
    win.matchMedia("(max-width: 1024px)").matches;
  const previousRestoration = win.history.scrollRestoration;
  win.history.scrollRestoration = "manual";
  let activePage = page;
  let frame = 0;
  let disposed = false;
  let pendingRestore = {};
  let restoring = false;
  let userInteracted = new Set();
  let lastUserScrollIntent = 0;
  // Отменяем восстановление только после жеста пользователя.
  const onScrollIntent = event => {
    if (!event.isTrusted) return;
    // Переключение вкладки не отменяет восстановление прокрутки.
    if (event.type === "keydown" &&
        !["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) return;
    if (event.type === "pointermove" && !event.buttons) return;
    lastUserScrollIntent = Date.now();
  };
  let flushTimer = 0;
  let queuedScroll = {};

  const flushScroll = () => {
    if (flushTimer) win.clearTimeout(flushTimer);
    flushTimer = 0;
    if (!Object.keys(queuedScroll).length) return;
    saveScrollPositions(userId, activePage, queuedScroll);
    queuedScroll = {};
  };
  const collect = () => {
    const scrolling = doc.scrollingElement;
    const documentPosition = fixedDocument() ? { top:0, left:0 }
      : readPosition(scrolling, true) || { top: 0, left: 0 };
    const patch = { document: documentPosition };
    for (const [name, element] of Object.entries(getContainers(root))) {
      patch[name] = readPosition(element, true);
    }
    return patch;
  };
  const save = () => {
    if (disposed) return;
    flushScroll();
    const patch = collect();
    // Пустой экран не сбрасывает ожидающее восстановление прокрутки.
    for (const [name, saved] of Object.entries(pendingRestore)) {
      if (!userInteracted.has(name)) patch[name] = saved;
    }
    saveScrollPositions(userId, activePage, patch);
  };
  const apply = () => {
    frame = 0;
    if (disposed || !root.isConnected) return;
    if (!Object.keys(pendingRestore).length) return;
    restoring = true;
    const nodes = getContainers(root);
    for (const [name, saved] of Object.entries(pendingRestore)) {
      if (userInteracted.has(name)) {
        delete pendingRestore[name];
        continue;
      }
      if (name === "document" && fixedDocument()) {
        // Do not restore an offset captured in a Safari tab into a PWA.
        win.scrollTo(0,0);
        delete pendingRestore[name];
        continue;
      }
      const el = name === "document" ? doc.scrollingElement : nodes[name];
      if (!el || !saved || !Number.isFinite(saved.top)) continue;
      const available = Math.max(0, el.scrollHeight - el.clientHeight);
      let desired = Math.max(0, saved.top);
      let anchorFound = false;
      const stableAnchor = saved.anchor?.id && !saved.anchor.id.startsWith("schedule-free-time:");
      if (stableAnchor) {
        const anchor = [...el.querySelectorAll("[data-view-anchor]")]
          .find(node => node.getAttribute("data-view-anchor") === saved.anchor.id);
        if (anchor) {
          desired = Math.max(0, el.scrollTop +
            anchor.getBoundingClientRect().top - el.getBoundingClientRect().top -
            (saved.anchor.offset || 0));
          anchorFound = true;
        }
      }
      const current = Math.min(desired, available);
      if (name === "document") {
        win.scrollTo(saved.left || 0, current);
      } else {
        el.scrollTop = current;
        el.scrollLeft = saved.left || 0;
      }
      // Сохраняем якорь, пока нужные строки не загружены.
      if (available + 2 >= desired && (!stableAnchor || anchorFound)) {
        delete pendingRestore[name];
      }
    }
    if (!Object.keys(pendingRestore).length) resize?.disconnect();
    win.requestAnimationFrame(() => { restoring = false; });
  };
  const scheduleApply = () => {
    if (!frame) frame = win.requestAnimationFrame(apply);
  };
  const onScroll = event => {
    if (restoring || disposed || !event.isTrusted) return;
    if (Date.now() - lastUserScrollIntent > 1600) return;
    const target = event.target;
    const baseName = target === doc || target === win
      ? "document"
      : CONTAINERS.find(([selector]) => target?.matches?.(selector))?.[1];
    if (!baseName || (baseName === "document" && fixedDocument())) return;
    const name = target?.dataset?.viewScrollKey
      ? `${baseName}:${target.dataset.viewScrollKey}`
      : baseName;
    userInteracted.add(name);
    delete pendingRestore[name];
    queuedScroll[name] = name === "document"
      ? { top: Math.round(win.scrollY), left: Math.round(win.scrollX) }
      : readPosition(target);
    // Persist after the gesture, not in the middle of inertial scrolling.
    if (flushTimer) win.clearTimeout(flushTimer);
    flushTimer = win.setTimeout(flushScroll, 180);
  };
  // An explicit disclosure action owns the current page position. An offset
  // that was unreachable while collapsed must not be replayed as it opens.
  const onCancelOuterRestore = () => {
    for (const name of ["content", "document"]) {
      userInteracted.add(name);
      delete pendingRestore[name];
    }
    if (!Object.keys(pendingRestore).length) resize?.disconnect();
  };
  const onPageHide = () => save();
  const onToggle = event => {
    if (event.target?.tagName !== "DETAILS" || !event.isTrusted) return;
    const details = [...root.querySelectorAll(".workspace-content details")];
    const index = details.indexOf(event.target);
    if (index < 0) return;
    const id = `expanded:${event.target.dataset.viewKey || event.target.id || index}`;
    saveViewPreference(userId, `${activePage}:${id}`, event.target.open);
  };
  const restoreDetails = () => {
    const details = root.querySelectorAll(".workspace-content details");
    if (!details.length) return;
    const preferences = readViewState(userId).preferences;
    details.forEach((element, index) => {
      const expected = preferences?.[`${activePage}:expanded:${element.dataset.viewKey || element.id || index}`] ?? null;
      if (expected !== null && element.open !== expected) element.open = expected;
    });
  };

  const observer = new MutationObserver(records => {
    const touchesDetails = records.some(record => [...record.addedNodes, ...record.removedNodes].some(node =>
      node.nodeType === 1 && (node.matches("details") || node.querySelector("details"))));
    if (touchesDetails) restoreDetails();
    if (Object.keys(pendingRestore).length) {
      attachObservers();
      scheduleApply();
    }
  });
  observer.observe(root, { childList: true, subtree: true });
  const resize = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => {
        if (Object.keys(pendingRestore).length) scheduleApply();
      })
    : null;
  const attachObservers = () => {
    resize?.observe(root);
    for (const element of Object.values(getContainers(root))) resize?.observe(element);
  };
  const startRestore = () => {
    userInteracted = new Set();
    const fromLessonPush = activePage === "schedule" && new URLSearchParams(win.location.search).has("lessonAt");
    const saved = fromLessonPush ? {} : readScrollPositions(userId, activePage);
    // Историю чата восстанавливает контроллер после загрузки строк.
    const relevant = Object.fromEntries(Object.entries(saved).filter(([name]) =>
      !name.startsWith("messages:"),
    ));
    pendingRestore = Object.keys(relevant).length
      ? relevant
      : { content: { top: 0, left: 0 }, document: { top: 0, left: 0 } };
    // Для мобильного диалога не используем старые смещения страницы.
    if (activePage === "chats" && win.matchMedia("(max-width: 1024px)").matches) {
      pendingRestore.document = { top: 0, left: 0 };
      pendingRestore.content = { top: 0, left: 0 };
    }
    restoreDetails();
    attachObservers();
    scheduleApply();
  };
  doc.addEventListener("wheel", onScrollIntent, { capture: true, passive: true });
  doc.addEventListener("touchmove", onScrollIntent, { capture: true, passive: true });
  doc.addEventListener("pointermove", onScrollIntent, { capture: true, passive: true });
  doc.addEventListener("keydown", onScrollIntent, true);
  doc.addEventListener("scroll", onScroll, true);
  win.addEventListener("scroll", onScroll, { passive: true });
  doc.addEventListener("toggle", onToggle, true);
  root.addEventListener("uknow:cancel-outer-scroll-restore", onCancelOuterRestore);
  win.addEventListener("pagehide", onPageHide);
  win.addEventListener("beforeunload", onPageHide);
  const onResize = () => {
    if (Object.keys(pendingRestore).length) scheduleApply();
  };
  win.addEventListener("resize", onResize);
  startRestore();
  return {
    capture: save,
    changePage(nextPage) {
      if (nextPage === activePage) return;
      flushScroll();
      // Сохраняем прокрутку независимо от способа навигации.
      activePage = nextPage;
      startRestore();
    },
    dispose() {
      save();
      disposed = true;
      if (frame) win.cancelAnimationFrame(frame);
      observer.disconnect();
      resize?.disconnect();
      doc.removeEventListener("wheel", onScrollIntent, true);
      doc.removeEventListener("touchmove", onScrollIntent, true);
      doc.removeEventListener("pointermove", onScrollIntent, true);
      doc.removeEventListener("keydown", onScrollIntent, true);
      doc.removeEventListener("scroll", onScroll, true);
      doc.removeEventListener("toggle", onToggle, true);
      root.removeEventListener("uknow:cancel-outer-scroll-restore", onCancelOuterRestore);
      win.removeEventListener("scroll", onScroll);
      win.removeEventListener("pagehide", onPageHide);
      win.removeEventListener("beforeunload", onPageHide);
      win.removeEventListener("resize", onResize);
      win.history.scrollRestoration = previousRestoration;
    },
  };
}
