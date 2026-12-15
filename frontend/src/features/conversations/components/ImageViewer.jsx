import { createSignal, createMemo, createEffect, For, Show } from "solid-js";
import Modal from "../../../shared/components/Modal.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import { IconRotateCw, IconX as X, IconEye as Eye } from "../../../shared/components/Icons.jsx";
import AttachmentDownload from "./AttachmentDownload.jsx";
import { DocumentContent, attachmentFormat } from "./AttachmentPreview.jsx";
import MediaContent from "./MediaViewer.jsx";
import { swipeDirection, carouselResistance, photoDisplayUrl } from "../services/attachmentViewer.js";
import { appleTouch, iosStandalone } from "../services/originalDownloadUrl.js";
import ZoomablePhoto from "./ZoomablePhoto.jsx";

// The dialog, title element, and action toolbar live for the entire session.
// Navigation changes only the active file and its content.
export default function ImageViewer(options) {
  const items = createMemo(() => options.items?.length ? options.items : [{
    src: options.src, fileName: options.fileName, size: options.size, type: "photo", senderRole: options.senderRole,
  }]);
  const initialSrc = options.src;
  const initial = options.initial || {};
  createEffect(() => [], () => () => initial.releasePosition?.());
  // Commit a file/page transition as one signal update (Solid 2).
  const [navigation, setNavigation] = createSignal({
    src: initialSrc, page: 1, pages: null,
    play: Boolean(initial.play), enterLastPage: false,
  });
  // Scalar memos isolate the preview loader from unrelated navigation changes.
  // File changes replace navigation, while page changes preserve the document angle.
  const turns = createMemo(() => navigation().turns ?? 0);
  const rotate = () => setNavigation(current => ({
    ...current, turns: ((current.turns ?? 0) + 1) % 4,
  }));
  const selected = createMemo(() => navigation().src);
  const page = createMemo(() => navigation().page);
  const pages = createMemo(() => navigation().pages);
  const play = createMemo(() => navigation().play);
  const index = createMemo(() => Math.max(0, items().findIndex(item => item.src === selected())));
  const item = createMemo(() => items()[index()]);
  const format = createMemo(() => attachmentFormat(item().fileName, item().mime));
  const document = () => item().type === "document";
  const pdf = () => document() && format().category === "pdf";
  const media = () => item().type === "video" || item().type === "audio";
  const pageBefore = () => pdf() && page() > 1;
  const pageAfter = () => pdf() && pages() !== null && page() < pages();
  const canGoBack = () => pageBefore() || index() > 0;
  const canGoForward = () => !(pdf() && pages() === null) &&
    (pageAfter() || index() < items().length - 1);
  const move = direction => {
    if (direction < 0 ? !canGoBack() : !canGoForward()) return;
    if (direction < 0 ? pageBefore() : pageAfter()) {
      setNavigation(current => ({ ...current, page: current.page + direction }));
      return;
    }
    const next = items()[index() + direction];
    setNavigation({
      src: next.src, page: 1, pages: null, play: false,
      enterLastPage: direction < 0 && next.type === "document" &&
        attachmentFormat(next.fileName, next.mime).category === "pdf",
    });
  };
  // Jump directly to an attachment, independently of PDF page loading.
  const selectFile = src => {
    if (src === selected() || !items().some(value => value.src === src)) return;
    setNavigation({ src, page: 1, pages: null, play: false, enterLastPage: false });
  };
  const kindLabel = value => {
    if (value.type === "photo") return "Фото";
    if (value.type === "video") return "Видео";
    if (value.type === "audio") return "Аудио";
    const extension = value.fileName.split(".").pop();
    return extension && extension !== value.fileName && extension.length <= 6 ? extension.toUpperCase() : "Файл";
  };
  let fileStrip, fileTrack, previousStripSelection;
  const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  createEffect(() => [selected(), items().length], ([src]) => {
    let frame = 0;
    const animate = previousStripSelection !== undefined && previousStripSelection !== src;
    previousStripSelection = src;
    const reveal = (smooth = false) => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        const strip = fileStrip;
        const active = strip?.querySelector('[aria-current="true"]');
        if (!active) return;
        const a = active.getBoundingClientRect(), b = strip.getBoundingClientRect();
        if (a.left < b.left || a.right > b.right) {
          const left = Math.max(0, Math.min(strip.scrollWidth - strip.clientWidth,
            strip.scrollLeft + (a.left + a.right - b.left - b.right) / 2));
          strip.scrollTo({ left, behavior: smooth && !reducedMotion() ? "smooth" : "auto" });
        }
      });
    };
    const resize = () => reveal(false);
    reveal(animate);
    window.addEventListener("resize", resize);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("resize", resize);
    };
  });

  // Preserve native momentum scrolling inside the strip. Only claim an
  // outward horizontal gesture at a boundary, and only on the thumbnail
  // track; never transform, preload or replace the active video surface.
  createEffect(() => [items().length > 1], ([hasStrip]) => {
    if (!hasStrip || !fileStrip || !fileTrack) return;
    const strip = fileStrip, track = fileTrack;
    let gesture = null, suppressUntil = 0;
    const release = (animate = true) => {
      if (gesture?.claimed) suppressUntil = performance.now() + 450;
      gesture = null;
      track.classList.toggle("is-edge-returning", animate && !reducedMotion());
      track.style.removeProperty("transform");
      track.style.removeProperty("transform-origin");
    };
    const begin = event => {
      release(false);
      if (event.touches.length !== 1 || reducedMotion()) return;
      const p = event.touches[0];
      const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
      gesture = { id: p.identifier, x: p.clientX, y: p.clientY, max,
        atStart: strip.scrollLeft <= 1, atEnd: strip.scrollLeft >= max - 1, claimed: false };
    };
    const drag = event => {
      if (!gesture || event.touches.length !== 1 || reducedMotion()) { release(); return; }
      const p = event.touches[0];
      if (p.identifier !== gesture.id) { release(); return; }
      const dx = p.clientX - gesture.x, dy = p.clientY - gesture.y;
      if (!gesture.claimed) {
        if (Math.abs(dx) < 7 && Math.abs(dy) < 7) return;
        if (Math.abs(dy) >= Math.abs(dx) || !((dx > 0 && gesture.atStart) || (dx < 0 && gesture.atEnd)) ||
            !event.cancelable) { gesture = null; return; }
        gesture.claimed = true;
      }
      if (event.cancelable) event.preventDefault();
      const outward = gesture.atStart && dx > 0 || gesture.atEnd && dx < 0;
      const offset = outward ? carouselResistance(dx, strip.clientWidth) : 0;
      track.style.transformOrigin = offset >= 0 ? "right center" : "left center";
      track.style.transform = "translate3d(" + offset + "px,0,0) scaleX(" +
        (1 + Math.abs(offset) / Math.max(1, strip.clientWidth) * .15) + ")";
    };
    const end = event => {
      if (gesture?.claimed && event.cancelable) event.preventDefault();
      release();
    };
    const cancel = () => release();
    const suppressClick = event => {
      if (performance.now() < suppressUntil && event.detail !== 0) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const reset = () => release(false);
    strip.addEventListener("touchstart", begin, { passive:true });
    strip.addEventListener("touchmove", drag, { passive:false });
    strip.addEventListener("touchend", end, { passive:false });
    strip.addEventListener("touchcancel", cancel);
    strip.addEventListener("contextmenu", reset);
    strip.addEventListener("click", suppressClick, true);
    window.addEventListener("resize", reset);
    return () => {
      reset();
      strip.removeEventListener("touchstart", begin);
      strip.removeEventListener("touchmove", drag);
      strip.removeEventListener("touchend", end);
      strip.removeEventListener("touchcancel", cancel);
      strip.removeEventListener("contextmenu", reset);
      strip.removeEventListener("click", suppressClick, true);
      window.removeEventListener("resize", reset);
    };
  });
  const receivePages = (src, count) => {
    if (src !== selected()) return;
    setNavigation(current => {
      if (current.src !== src) return current;
      const nextPage = current.enterLastPage ? count : Math.min(current.page, count);
      // A repeated preview receipt must not invalidate the document that emitted it.
      if (current.pages === count && current.page === nextPage && !current.enterLastPage) return current;
      return { ...current, pages: count, page: nextPage, enterLastPage: false };
    });
  };
  const swipe = direction => {
    if (direction) move(direction);
  };
  const pageCounter = () => pdf() && (pages() === null || pages() > 1);
  const pageOptions = createMemo(() => Array.from({ length: pages() || 1 }, (_, index) => ({
    number: index + 1,
  })));
  const selectPage = value => {
    const next = Number(value);
    if (!pdf() || !Number.isInteger(next) || next < 1 || next > (pages() || 1)) return;
    setNavigation(current => ({ ...current, page: next, enterLastPage: false }));
  };
  // Native selection owns gestures while the user is selecting or copying text.
  const selectingText = () => {
    const selection = window.getSelection();
    return Boolean(selection && !selection.isCollapsed &&
      selection.anchorNode?.parentElement?.closest('[data-selectable-text="true"]'));
  };
  const [controlsHidden, setControlsHidden] = createSignal(false);
  let stageRef, ignoreStageClickUntil = 0;
  const toggleControls = event => {
    const hide = !controlsHidden();
    setControlsHidden(hide);
    // Focusing the photo on a touch can pan the installed WebKit viewport.
    // Preserve keyboard focus transfer, but never do it for a screen tap.
    if (hide && event?.detail === 0 && !iosStandalone()) stageRef?.focus({ preventScroll: true });
  };
  const zoomedPhotoTap = () => {
    ignoreStageClickUntil = performance.now() + 450;
    toggleControls();
  };
  const stageClick = event => {
    if (event.detail === 0 || performance.now() < ignoreStageClickUntil || selectingText()) return;
    if (!(event.target instanceof Element) ||
        event.target.closest('button, input, select, audio, video, [data-selectable-text="true"], a:not(.chat-native-file-link)')) return;
    toggleControls();
  };
  let touch = null;
  createEffect(() => [], () => {
    const reset = () => { touch = null; };
    window.addEventListener("resize", reset);
    window.visualViewport?.addEventListener("resize", reset);
    window.addEventListener("uknow:viewportsettle", reset);
    window.addEventListener("orientationchange", reset);
    window.document.addEventListener("webkitendfullscreen", reset, true);
    window.document.addEventListener("fullscreenchange", reset);
    return () => {
      window.removeEventListener("resize", reset);
      window.visualViewport?.removeEventListener("resize", reset);
      window.removeEventListener("uknow:viewportsettle", reset);
      window.removeEventListener("orientationchange", reset);
      window.document.removeEventListener("webkitendfullscreen", reset, true);
      window.document.removeEventListener("fullscreenchange", reset);
    };
  });
  const touchStart = event => {
    touch = null;
    if (event.touches.length === 1) ignoreStageClickUntil = 0;
    if (event.touches.length !== 1 || selectingText()) return;
    const point = event.touches[0];
    const target = event.target;
    // Native media controls own the entire video surface, not just its lower
    // scrubber. Gallery navigation remains available in the margins and toolbar.
    if (!(target instanceof Element) || target.closest("button, a:not(.chat-native-file-link), input, select, audio, video")) return;
    touch = { id: point.identifier, x: point.clientX, y: point.clientY, at: performance.now(),
      text: Boolean(target.closest('[data-selectable-text="true"]')), horizontal: false };
  };
  const touchMove = event => {
    if (!touch || event.touches.length !== 1 || selectingText()) { touch = null; return; }
    const point = event.touches[0];
    const dx = Math.abs(point.clientX - touch.x), dy = Math.abs(point.clientY - touch.y);
    if (touch.horizontal) return;
    if ((dy >= 6 && dy >= dx) || (performance.now() - touch.at > (touch.text ? 350 : 500))) {
      touch = null;
    } else if (dx >= 6 && dx > dy) touch.horizontal = true;
  };
  const touchEnd = event => {
    const start = touch;
    touch = null;
    if (!start || event.touches.length || selectingText() ||
        (start.text && !start.horizontal && performance.now() - start.at > 350) ||
        (window.visualViewport?.scale || 1) > 1.05) return;
    const point = Array.from(event.changedTouches).find(value => value.identifier === start.id);
    const direction = swipeDirection(start, point);
    if (direction) {
      ignoreStageClickUntil = performance.now() + 450;
      swipe(direction);
    }
  };
  const closeLabel = () => document() ? "Закрыть документ" : media() ? "Закрыть медиа" : "Закрыть изображение";
  // A compatibility click can land on the underlying chat after dismissal.
  const suppressTrailingClick = ({ clientX, clientY }) => {
    let timer;
    const clear = () => {
      clearTimeout(timer);
      window.document.removeEventListener("click", suppress, true);
      window.document.removeEventListener("touchstart", clear, true);
      window.document.removeEventListener("pointerdown", clear, true);
    };
    const suppress = next => {
      if (next.detail === 0 || Math.hypot(next.clientX - clientX, next.clientY - clientY) > 28) return;
      next.preventDefault();
      next.stopImmediatePropagation();
      clear();
    };
    window.document.addEventListener("click", suppress, true);
    window.document.addEventListener("touchstart", clear, { capture: true, passive: true });
    // Hybrid devices also support a real mouse. A new pointer press must
    // never be mistaken for the delayed compatibility click.
    window.document.addEventListener("pointerdown", clear, { capture: true, passive: true });
    timer = setTimeout(clear, 450);
  };
  const closeFromButton = event => {
    const touchClick = event.pointerType === "touch" ||
      event.sourceCapabilities?.firesTouchEvents ||
      (!event.pointerType && window.matchMedia("(pointer: coarse)").matches);
    if (event.detail !== 0 && touchClick) suppressTrailingClick(event);
    options.onClose?.();
  };

  // Route toolbar taps before photo gestures. WebKit can deliver a touch to
  // the stage after a rotation or retarget its delayed click after hiding UI.
  createEffect(() => [], () => {
    if (!iosStandalone() && !appleTouch()) return;
    const stage = stageRef;
    const dialog = stage.closest("dialog");
    let pending, settleFrame = 0;
    // The OS may retarget a touch to body after a PWA orientation change.
    // Never intercept a different dialog, native media controls, or the chat.
    const ownsEvent = event => {
      if (!dialog.open || !dialog.isConnected) return false;
      const target = event.target;
      if (!(target instanceof Element)) return false;
      if ([...window.document.querySelectorAll("dialog[open]")].some(other => other !== dialog)) return false;
      return dialog.contains(target) || (iosStandalone() &&
        (target === window.document.body || target === window.document.documentElement));
    };
    const hit = point => {
      const controls = dialog.querySelectorAll(
        ".modal-head > button, .chat-viewer-rotate, .chat-viewer-toolbar .chat-media-download, .chat-viewer-file",
      );
      for (const control of controls) {
        const r = control.getBoundingClientRect();
        if (point.clientX < r.left || point.clientX >= r.right ||
            point.clientY < r.top || point.clientY >= r.bottom) continue;
        if (control.disabled || !control.getClientRects().length ||
            getComputedStyle(control).visibility !== "visible") continue;
        if (control.classList.contains("chat-viewer-file")) {
          const strip = fileStrip.getBoundingClientRect();
          if (point.clientX < strip.left || point.clientX >= strip.right) continue;
        }
        return control;
      }
    };
    // Client coordinates are authoritative when they hit a current control.
    // In a fullscreen PWA, screen coordinates can recover a stale origin even
    // when the usable viewport excludes the status/home-indicator insets.
    const controlAt = point => {
      const direct = hit(point);
      if (direct || !iosStandalone()) return direct;
      const viewport = window.visualViewport;
      if (viewport && Math.abs(viewport.scale - 1) > .02) return;
      const bounds = dialog.getBoundingClientRect();
      const style = getComputedStyle(dialog);
      const inset = name => parseFloat(style.getPropertyValue("--safe-" + name)) || 0;
      const widthTolerance = Math.max(24,inset("left")+inset("right")+8);
      const heightTolerance = Math.max(96,inset("top")+inset("bottom")+8);
      if ((screen.width > screen.height) !== (bounds.width > bounds.height) ||
          Math.abs(screen.width - bounds.width) > widthTolerance ||
          Math.abs(screen.height - bounds.height) > heightTolerance) return;
      if (point.screenX > 0 && point.screenY > 0 &&
          point.screenX < screen.width && point.screenY < screen.height &&
          Math.abs(point.screenX-point.clientX) <= widthTolerance &&
          Math.abs(point.screenY-point.clientY) <= heightTolerance &&
          Math.hypot(point.screenX-point.clientX,point.screenY-point.clientY)>2) {
        return hit({ clientX:point.screenX, clientY:point.screenY });
      }
    };
    const reset = () => { pending = null; };
    const settle = () => {
      reset();
      touch = null;
      ignoreStageClickUntil = 0;
      if (settleFrame) cancelAnimationFrame(settleFrame);
      // Re-read the new toolbar geometry after layout settles, without
      // remounting media, resetting the zoom or changing native safe areas.
      settleFrame = requestAnimationFrame(() => {
        settleFrame = 0;
        if (!dialog.open) return;
        if (iosStandalone()) {
          if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
          for (const el of [window.document.documentElement, window.document.body, dialog]) {
            if (el.scrollTop) el.scrollTop = 0;
            if (el.scrollLeft) el.scrollLeft = 0;
          }
        }
        for (const panel of dialog.querySelectorAll(".modal-head, .chat-viewer-toolbar")) {
          panel.getBoundingClientRect();
        }
      });
    };
    const start = event => {
      reset();
      if (!ownsEvent(event) || event.touches.length !== 1) return;
      const point = event.touches[0];
      // Leave scrolling file strips, native selects and long presses intact.
      const native = event.target.closest(".modal-head > button, .chat-viewer-rotate, .chat-viewer-toolbar .chat-media-download");
      if (native?.matches("a") && !iosStandalone()) return;
      // Never reroute a genuine player/seek/select gesture to a toolbar.
      if (!native && event.target.closest("audio, video, input, select, button, .chat-audio-center, .chat-audio-timeline")) return;
      // A stale native event target is not proof of the physical hit.
      // Prefer the current geometry; fall back to a real native target
      // only if its current bounds still contain the touch.
      const control = controlAt(point);
      if (!control) return;
      touch = null;
      pending = { control, native: native === control, point, time: performance.now() };
      event.stopPropagation();
    };
    const move = event => {
      if (!pending) return;
      const p = event.touches[0];
      if (event.touches.length !== 1 ||
          Math.hypot(p.clientX - pending.point.clientX, p.clientY - pending.point.clientY) > 10) reset();
    };
    const end = event => {
      const tap = pending;
      reset();
      if (!tap || !ownsEvent(event) || event.touches.length) return;
      if (performance.now() - tap.time > 500) {
        ignoreStageClickUntil = performance.now() + 450;
        return;
      }
      const point = event.changedTouches[0];
      if (!point || point.identifier !== tap.point.identifier ||
          Math.hypot(point.clientX - tap.point.clientX, point.clientY - tap.point.clientY) > 10 ||
          (!tap.native && controlAt(point) !== tap.control)) return;
      event.preventDefault();
      event.stopPropagation();
      suppressTrailingClick(point);
      tap.control.click();
      ignoreStageClickUntil = performance.now() + 450;
    };
    const click = event => {
      if (!ownsEvent(event) || !event.detail || event.button !== 0 || performance.now() < ignoreStageClickUntil || selectingText()) return;
      // Real toolbar clicks should follow their native handler. This path
      // recovers only misdirected compatibility clicks.
      if (event.target.closest("button, input, select, audio, video, .chat-audio-center, .chat-media-download, a:not(.chat-native-file-link)")) return;
      const control = controlAt(event);
      if (!control) return;
      event.preventDefault();
      event.stopPropagation();
      control.click();
    };
    const listeners = new AbortController();
    const capture = { capture:true, passive:true, signal:listeners.signal };
    window.document.addEventListener("touchstart", start, capture);
    window.document.addEventListener("touchmove", move, capture);
    window.document.addEventListener("touchcancel", reset, capture);
    window.document.addEventListener("touchend", end, { ...capture, passive:false });
    window.document.addEventListener("click", click, { ...capture, passive:false });
    window.addEventListener("orientationchange", settle, capture);
    window.addEventListener("resize", settle, capture);
    window.visualViewport?.addEventListener("resize", settle, capture);
    window.addEventListener("uknow:viewportsettle", settle, capture);
    window.screen?.orientation?.addEventListener?.("change", settle, capture);
    return () => {
      listeners.abort();
      if (settleFrame) cancelAnimationFrame(settleFrame);
    };
  });
  return <Modal documentView class={"chat-image-viewer chat-gallery-viewer" + (controlsHidden() ? " is-chrome-hidden" : "")}
    onClose={options.onClose}>
    <div class="modal-head">
      <h2 class="chat-viewer-accessible-title">{item().fileName}</h2>
      <button type="button" class="chat-viewer-chrome-toggle" aria-pressed={controlsHidden()}
        aria-label={controlsHidden() ? "Показать элементы управления" : "Скрыть элементы управления"}
        title={controlsHidden() ? "Показать элементы управления" : "Скрыть элементы управления"}
        onClick={toggleControls}><Eye size={20} /></button>
      <Show when={pageCounter()}>
        <select class="chat-viewer-page-position" aria-label="Страница PDF"
          disabled={pages() === null} value={String(page())}
          onChange={event => selectPage(event.currentTarget.value)}>
          <For each={pageOptions()}>
            {option => <option value={String(option.number)} selected={option.number === page()}>Стр. {option.number} / {pages() ?? "…"}</option>}
          </For>
        </select>
      </Show>
      <IconButton type="button" onClick={closeFromButton} aria-label={closeLabel()}><X size={20} /></IconButton>
    </div>
    <div ref={stageRef} class="chat-viewer-stage" data-turns={turns()} data-file-kind={item().type} tabindex="0" aria-label="Область просмотра вложения"
      onClick={stageClick} onTouchStart={touchStart} onTouchMove={touchMove} onTouchEnd={touchEnd}
      onTouchCancel={() => { touch = null; }} onContextMenu={() => { touch = null; ignoreStageClickUntil = performance.now() + 700; }}
      onKeyDown={event => {
        if (event.target === stageRef && event.key === " ") {
          event.preventDefault();
          toggleControls();
          return;
        }
        if (!["ArrowLeft", "ArrowRight"].includes(event.key) || event.shiftKey || event.ctrlKey ||
            event.metaKey || event.altKey || selectingText() ||
            event.target.closest('video, audio, input, select, button, a, [data-selectable-text="true"]')) return;
        event.preventDefault();
        swipe(event.key === "ArrowLeft" ? -1 : 1);
      }}>
      <Show when={item().type === "photo"}>
        <ZoomablePhoto src={photoDisplayUrl(item().src, item().fileName, item().mime)} alt={item().fileName} turns={turns()} onTap={zoomedPhotoTap} />
      </Show>
      <Show when={document()}>
        <For each={[item()]} keyed={value => value.src}>
          {current => <DocumentContent src={current().src} fileName={current().fileName}
            format={attachmentFormat(current().fileName, current().mime)} size={current().size}
            page={page()} onPages={count => receivePages(current().src, count)} />}
        </For>
      </Show>
      <Show when={media()}>
        <For each={[item()]} keyed={value => value.src}>
          {current => <MediaContent src={current().src} fileName={current().fileName}
            audio={current().type === "audio"} poster={current().src === initialSrc ? initial.poster : ""}
            ratio={(current().src === initialSrc && initial.ratio) || current().ratio || 0} play={play()} />}
        </For>
      </Show>
    </div>
    <footer class="chat-viewer-toolbar">
      <Show when={items().length > 1}>
        <div ref={fileStrip} class="chat-viewer-file-strip" role="group" aria-label="Все вложения сообщения">
          <div ref={fileTrack} class="chat-viewer-file-track">
          <For each={items()} keyed={value => value.src}>
            {current => <button type="button" class="chat-viewer-file"
              aria-current={current().src === selected() ? "true" : undefined}
              aria-label={"Перейти к вложению: " + current().fileName} title={current().fileName}
              onClick={() => selectFile(current().src)}>
              <strong>{items().findIndex(value => value.src === current().src) + 1}</strong>
              <small>{kindLabel(current())}</small>
            </button>}
          </For>
          </div>
        </div>
      </Show>
      <IconButton class="chat-viewer-rotate" onClick={rotate}
        aria-label="Повернуть на 90° по часовой стрелке" title="Повернуть на 90° по часовой стрелке">
        <IconRotateCw size={20} />
      </IconButton>
      <AttachmentDownload src={item().src} fileName={item().fileName} compact senderRole={item().senderRole || options.senderRole} />
    </footer>
  </Modal>;
}
