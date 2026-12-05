// One event dispatcher for the mounted chat, independent of gallery size.
// Actual images retain the OS context menu. Native player controls are not
// repurposed as long-press targets.
const menus = new WeakMap();
let count = 0, pending = null, suppressed = null, activeMenu = null;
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
  const warm = menu && menus.get(menu);
  if (!warm) return null;
  return { target, menu, warm };
}
function cancel() {
  if (pending) clearTimeout(pending.timer);
  pending = null;
}
function dismiss() {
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
    menu.style.setProperty("--file-menu-y", Math.max(8, Math.min(y, innerHeight - 170)) + "px");
    menu.showPopover();
  }
  warm();
}
function down(event) {
  cancel();
  suppressed = null;
  if (activeMenu && !activeMenu.contains(event.target)) dismiss();
  if (event.pointerType === "mouse" || !event.isPrimary) return;
  const owner = resolve(event);
  if (!owner) return;
  const { clientX: x, clientY: y, pointerId } = event;
  const video = owner.target.closest("video[controls]");
  if (video && y > video.getBoundingClientRect().bottom - 64) return;
  pending = { menu: owner.menu, x, y, pointerId, timer: setTimeout(() => open(owner, x, y), 450) };
}
function move(event) {
  if (pending && event.pointerId === pending.pointerId &&
      Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > 10) cancel();
}
function up(event) {
  if (pending && event.pointerId === pending.pointerId) cancel();
}
function context(event) {
  const owner = resolve(event);
  if (!owner) return;
  event.preventDefault();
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
  if (resolve(event)) event.preventDefault();
}
function touchEnd(event) {
  if (suppressed && performance.now() < suppressed.until &&
      resolve(event)?.menu === suppressed.menu && event.cancelable) {
    event.preventDefault();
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
export function registerFileMenu(menu, warm) {
  menus.set(menu, warm);
  if (++count === 1) {
    for (const [type, handler] of listeners) document.addEventListener(type, handler, { capture: true, passive: false });
  }
  return () => {
    if (activeMenu === menu) dismiss();
    menus.delete(menu);
    if (pending?.menu === menu) cancel();
    if (suppressed?.menu === menu) suppressed = null;
    if (--count === 0) {
      cancel();
      for (const [type, handler] of listeners) document.removeEventListener(type, handler, true);
    }
  };
}
