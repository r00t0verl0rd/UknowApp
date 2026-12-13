import { Portal } from "@solidjs/web";
import { createUniqueId, createEffect } from "solid-js";
// Ordinary forms use the native top layer. Attachments use document flow
// in browser tabs, and a viewport-sized surface in installed apps to avoid
// the system's scroll-edge blur. Both retain native dialog semantics without
// a modal top layer and explicitly isolate the underlying workspace.
function enterDocumentView(dialog, onClose) {
  const page = document.documentElement;
  const app = document.getElementById("root");
  const previousFocus = document.activeElement;
  const previousInert = app?.inert;
  const scroll = { x:window.scrollX, y:window.scrollY };
  // Removing the workspace from layout releases its cached sticky edge in
  // WebKit. Save actual scroll offsets before hiding it; the DOM stays mounted.
  const workspaceScroll = app ? [app, ...app.querySelectorAll("*")]
    .filter(element => element.scrollTop || element.scrollLeft)
    .map(element => ({ element, top:element.scrollTop, left:element.scrollLeft })) : [];
  const standalone = navigator.standalone === true ||
    window.matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches;
  const keydown = event => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      // Native video fullscreen must get first refusal of Escape.
      if (document.fullscreenElement || document.webkitFullscreenElement ||
          dialog.querySelector("video")?.webkitDisplayingFullscreen) return;
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const items = [...dialog.querySelectorAll(
      'button, a[href], input, select, textarea, [tabindex], video[controls], audio[controls]',
    )].filter(element => element.tabIndex >= 0 && !element.disabled &&
      element.getClientRects().length && getComputedStyle(element).visibility === "visible");
    if (!items.length) {
      event.preventDefault();
      dialog.querySelector(".dialog-focus-start")?.focus({ preventScroll:true });
      return;
    }
    const index = items.indexOf(document.activeElement);
    if ((event.shiftKey && index <= 0) || (!event.shiftKey && index === items.length - 1)) {
      event.preventDefault();
      items[event.shiftKey ? items.length - 1 : 0].focus({ preventScroll:true });
    }
  };
  if (app) app.inert = true;
  page.setAttribute("data-gallery-document", standalone ? "standalone" : "browser");
  dialog.show();
  window.scrollTo(0, 0);
  dialog.addEventListener("keydown", keydown);
  return () => {
    dialog.removeEventListener("keydown", keydown);
    if (dialog.open) dialog.close();
    page.removeAttribute("data-gallery-document");
    if (app) app.inert = previousInert;
    for (const { element, top, left } of workspaceScroll) {
      if (!element.isConnected) continue;
      element.scrollTop = top;
      element.scrollLeft = left;
    }
    if (previousFocus?.isConnected && typeof previousFocus.focus === "function") {
      previousFocus.focus({ preventScroll:true });
    }
    window.scrollTo(scroll.x, scroll.y);
  };
}
export default function Modal(options) {
  let dialogRef = null;
  const fallbackTitleId = createUniqueId();
  createEffect(
    () => [fallbackTitleId, options.labelledBy],
    () => {
      const dialog = dialogRef;
      if (!dialog) return undefined;
      let leaveDocumentView;
      if (!dialog.open) {
        if (options.documentView) leaveDocumentView = enterDocumentView(dialog, () => options.onClose?.());
        else dialog.showModal();
        // Keep the focus inside the modal without highlighting a control.
        // Subsequent Tab/Shift+Tab and native focus restoration still work.
        dialog.querySelector(".dialog-focus-start")?.focus({ preventScroll: true });
      }

      // Для старых окон без aria-labelledby используем их видимый h2.
      if (!options.labelledBy) {
        const heading = dialog.querySelector(".modal-head h2");
        if (heading && !heading.id) heading.id = fallbackTitleId;
      }
      return () => {
        if (leaveDocumentView) leaveDocumentView();
        else if (dialog.open) dialog.close();
        // Native dialog focus restoration and iOS media dismissal can change
        // the viewport without firing a normal window resize.
        if (dialog.classList.contains("chat-gallery-viewer")) {
          window.dispatchEvent(new Event("uknow:viewportsettle"));
        }
      };
    },
  );
  const requestClose = () => {
    if (options.closeOnBackdrop ?? true) options.onClose?.();
  };
  const handleCancel = (event) => {
    // Когда идёт сохранение или удаление, запретить Escape и закрытие фона.
    event.preventDefault();
    requestClose();
  };
  const handleBackdropClick = (event) => {
    if (event.target !== event.currentTarget || !(options.closeOnBackdrop ?? true)) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const outside =
      event.clientX < bounds.left ||
      event.clientX > bounds.right ||
      event.clientY < bounds.top ||
      event.clientY > bounds.bottom;
    if (outside) requestClose();
  };
  return (
    <Portal mount={document.body}>
      <dialog
        ref={dialogRef}
        class={["modal", "native-dialog", options.class ?? ""].filter(Boolean).join(" ")}
        role={options.role ?? "dialog"}
        aria-modal={(options.ariaModal ?? true) ? "true" : undefined}
        aria-labelledby={options.labelledBy || fallbackTitleId}
        aria-describedby={options.describedBy}
        onCancel={handleCancel}
        onClick={handleBackdropClick}
      >
        <span class="dialog-focus-start" tabindex="-1" autofocus />
        {options.children}
      </dialog>
    </Portal>
  );
}
