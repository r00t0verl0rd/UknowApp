// One event dispatcher for the mounted chat, independent of gallery size.
// Actual images retain the OS context menu. Native player controls are not
// repurposed as long-press targets.
const menus = new WeakMap();
let count = 0, pending = null, suppressed = null;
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
function open(owner, x, y) {
  cancel();
  const { menu, warm } = owner;
  if (!menu.isConnected) return;
  suppressed = { menu, until: performance.now() + 700 };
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
  if (!(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) return;
  const owner = resolve(event);
  if (!owner) return;
  event.preventDefault();
  const rect = owner.target.getBoundingClientRect();
  open(owner, rect.left, rect.bottom);
}
const listeners = [
  ["pointerdown", down], ["pointermove", move], ["pointerup", up],
  ["pointercancel", up], ["contextmenu", context], ["click", click], ["keydown", key],
];
export function registerFileMenu(menu, warm) {
  menus.set(menu, warm);
  if (++count === 1) {
    for (const [type, handler] of listeners) document.addEventListener(type, handler, true);
  }
  return () => {
    menus.delete(menu);
    if (pending?.menu === menu) cancel();
    if (suppressed?.menu === menu) suppressed = null;
    if (--count === 0) {
      cancel();
      for (const [type, handler] of listeners) document.removeEventListener(type, handler, true);
    }
  };
}
