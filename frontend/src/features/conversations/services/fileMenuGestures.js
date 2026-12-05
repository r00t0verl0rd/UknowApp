// One event dispatcher for the mounted chat, independent of gallery size.
// Actual images retain the OS context menu. Native player controls are not
// repurposed as long-press targets.
const menus = new WeakMap();
let count = 0, pending = null, held = null, suppressed = null, activeMenu = null;
const scopeSelector = "dialog.chat-gallery-viewer, .chat-attachment-item, .chat-single-attachment";

function resolve(event) {
  const target = event.composedPath().find(node => node instanceof Element);
  if (!target || !target.closest(".chat-attachment-visual, .chat-attachment-filename, .chat-viewer-stage") ||
      target.closest(".chat-media-image, .chat-zoom-photo img, .chat-audio-seek, audio, a")) return null;
  const scope = target.closest(scopeSelector);
  if (!scope) return null;
  const menu = scope.querySelector(scope.matches("dialog")
    ? ":scope > .chat-viewer-toolbar > .chat-attachment-actions > .chat-file-menu"
    : ":scope > .message-content > .chat-attachment-footer > .chat-attachment-actions > .chat-file-menu, :scope > .message-content > .chat-attachment-context > .chat-file-menu");
  const actions = menu && menus.get(menu);
  if (!actions) return null;
  return { target, menu, ...actions };
}
function cancel() {
  if (pending) clearTimeout(pending.timer);
  pending = null;
}
function releaseHold() {
  const previous = held;
  held = null;
  previous?.owner.menu.removeAttribute("data-holding");
  return previous;
}
function dismiss() {
  releaseHold();
  const menu = activeMenu;
  activeMenu = null;
  if (menu?.matches(":popover-open")) menu.hidePopover();
}
function open(owner, x, y) {
  cancel();
  const { menu, warm } = owner;
  if (!menu.isConnected) return;
  if (activeMenu !== menu) dismiss();
  activeMenu = menu;
  suppressed = { menu, until: performance.now() + 900 };
  // Only clear selections that originated in this file, never chat text.
  const selection = document.getSelection();
  const anchor = selection?.anchorNode;
  const anchorElement = anchor instanceof Element ? anchor : anchor?.parentElement;
  if (anchorElement?.closest(scopeSelector) === owner.target.closest(scopeSelector)) {
    selection.removeAllRanges();
  }
  if (!menu.matches(":popover-open")) {
    menu.style.setProperty("--file-menu-x", Math.max(8, Math.min(x, innerWidth - 244)) + "px");
    menu.style.setProperty("--file-menu-y", Math.max(8, Math.min(y + 12, innerHeight - 170)) + "px");
    menu.showPopover();
  }
  warm();
}
function beginHold(owner, x, y, pointerId) {
  // While the finger is down, the popover must not become a new selection
  // target. It becomes interactive only after the originating finger lifts.
  open(owner, x, y);
  if (activeMenu !== owner.menu) return;
  held = { owner, pointerId, x, y };
  owner.menu.setAttribute("data-holding", "");
}
function down(event) {
  cancel();
  releaseHold();
  suppressed = null;
  if (activeMenu && !activeMenu.contains(event.target)) dismiss();
  if (event.pointerType === "mouse" || !event.isPrimary) return;
  const owner = resolve(event);
  if (!owner) return;
  const { clientX: x, clientY: y, pointerId } = event;
  const video = owner.target.closest("video[controls]");
  if (video && y > video.getBoundingClientRect().bottom - 64) return;
  pending = { menu: owner.menu, x, y, pointerId, timer: setTimeout(() => beginHold(owner, x, y, pointerId), 450) };
}
function move(event) {
  if (pending && event.pointerId === pending.pointerId &&
      Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > 10) cancel();
  if (held && event.pointerId === held.pointerId &&
      Math.hypot(event.clientX - held.x, event.clientY - held.y) > 10) dismiss();
}
function up(event) {
  if (pending && event.pointerId === pending.pointerId) cancel();
  if (!held || event.pointerId !== held.pointerId) return;
  const { owner } = releaseHold();
  suppressed = { menu: owner.menu, until: performance.now() + 900 };
  // Only a trusted touch/pen release is allowed to invoke Web Share.
  // Synthetic events and desktop right-click keep the standard file menu.
  if (event.type === "pointerup" && event.isTrusted && event.pointerType !== "mouse") {
    suppressed.nativeRelease = true;
    owner.nativeSave();
  }
}
function context(event) {
  const owner = resolve(event);
  if (!owner) return;
  event.preventDefault();
  if (suppressed?.menu === owner.menu && suppressed.nativeRelease &&
      performance.now() < suppressed.until) return;
  if (held?.owner.menu === owner.menu) return;
  if (pending?.menu === owner.menu) {
    const { x, y, pointerId } = pending;
    beginHold(owner, x, y, pointerId);
    return;
  }
  open(owner, event.clientX, event.clientY);
}
function click(event) {
  if (!suppressed || performance.now() >= suppressed.until) return;
  if (resolve(event)?.menu !== suppressed.menu) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}
function key(event) {
  if (event.key === "Escape" && activeMenu?.matches(":popover-open")) {
    event.preventDefault();
    event.stopPropagation();
    dismiss();
    return;
  }
  if (!(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) return;
  const owner = resolve(event);
  if (!owner) return;
  event.preventDefault();
  const rect = owner.target.getBoundingClientRect();
  open(owner, rect.left, rect.bottom);
}
// Safari's selection recognizer can run before contextmenu. Scope the
// prevention to file surfaces; real photos, chat text and controls stay native.
function select(event) {
  if (resolve(event) || event.target instanceof Element && event.target.closest(".chat-file-menu, .chat-share-confirm")) event.preventDefault();
}
function touchEnd(event) {
  // WebKit can deliver touchend instead of pointerup after a context gesture.
  // Never reuse a release from another attachment or a multitouch gesture.
  if (held && event.touches.length === 0 && resolve(event)?.menu === held.owner.menu) {
    const { owner } = releaseHold();
    suppressed = { menu: owner.menu, until: performance.now() + 900 };
    if (event.isTrusted) {
      suppressed.nativeRelease = true;
      owner.nativeSave();
    }
  }
  if (suppressed && performance.now() < suppressed.until &&
      resolve(event)?.menu === suppressed.menu && event.cancelable) {
    event.preventDefault();
    event.stopPropagation();
  }
}
function outsideClick(event) {
  if (activeMenu && !activeMenu.contains(event.target) &&
      resolve(event)?.menu !== activeMenu) dismiss();
}
const listeners = [
  ["pointerdown", down], ["pointermove", move], ["pointerup", up],
  ["pointercancel", up], ["contextmenu", context], ["click", click], ["click", outsideClick],
  ["keydown", key], ["selectstart", select], ["touchend", touchEnd],
];
export function registerFileMenu(menu, warm, nativeSave) {
  menus.set(menu, { warm, nativeSave });
  if (++count === 1) {
    for (const [type, handler] of listeners) document.addEventListener(type, handler, { capture: true, passive: false });
  }
  return () => {
    if (activeMenu === menu) dismiss();
    if (held?.owner.menu === menu) releaseHold();
    menus.delete(menu);
    if (pending?.menu === menu) cancel();
    if (suppressed?.menu === menu) suppressed = null;
    if (--count === 0) {
      cancel();
      for (const [type, handler] of listeners) document.removeEventListener(type, handler, true);
    }
  };
}
