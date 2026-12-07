import { createSignal, createMemo, createEffect, For, Show } from "solid-js";
import Modal from "../../../shared/components/Modal.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import { IconX as X, IconChevronLeft as ChevronLeft, IconChevronRight as ChevronRight } from "../../../shared/components/Icons.jsx";
import AttachmentDownload from "./AttachmentDownload.jsx";
import { DocumentContent, attachmentFormat } from "./AttachmentPreview.jsx";
import MediaContent from "./MediaViewer.jsx";
import { swipeDirection } from "../services/attachmentViewer.js";
import ZoomablePhoto from "./ZoomablePhoto.jsx";
import { originalDownloadUrl, nativeDownloadTarget } from "../services/originalDownloadUrl.js";

// The dialog, title element, and action toolbar live for the entire session.
// Navigation changes only the active file and its content.
export default function ImageViewer(options) {
  const items = createMemo(() => options.items?.length ? options.items : [{
    src: options.src, fileName: options.fileName, size: options.size, type: "photo",
  }]);
  const initialSrc = options.src;
  const initial = options.initial || {};
  createEffect(() => [], () => () => initial.releasePosition?.());
  // Commit a file/page transition as one signal update (Solid 2).
  const [navigation, setNavigation] = createSignal({
    src: initialSrc, page: 1, pages: initial.thumbnail?.pages || null,
    play: Boolean(initial.play), enterLastPage: false,
  });
  // Scalar memos isolate the preview loader from unrelated navigation changes.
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
  let fileStrip;
  createEffect(() => [selected(), items().length], () => {
    let frame = 0;
    const reveal = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        const strip = fileStrip;
        const active = strip?.querySelector('[aria-current="true"]');
        if (!active) return;
        const a = active.getBoundingClientRect(), b = strip.getBoundingClientRect();
        if (a.left < b.left || a.right > b.right) {
          strip.scrollLeft += (a.left + a.right - b.left - b.right) / 2;
        }
      });
    };
    reveal();
    window.addEventListener("resize", reveal);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("resize", reveal);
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
  const showArrows = () => items().length > 1 || pageCounter();
  // Native selection owns gestures while the user is selecting or copying text.
  const selectingText = () => {
    const selection = window.getSelection();
    return Boolean(selection && !selection.isCollapsed &&
      selection.anchorNode?.parentElement?.closest('[data-selectable-text="true"]'));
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
    if (event.touches.length !== 1 || selectingText()) return;
    const point = event.touches[0];
    const target = event.target;
    // Native media controls own the entire video surface, not just its lower
    // scrubber. Gallery navigation remains available in the margins and toolbar.
    if (!(target instanceof Element) || target.closest("button, a:not(.chat-native-file-link), input, audio, video")) return;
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
    swipe(swipeDirection(start, point));
  };
  const closeLabel = () => document() ? "Закрыть документ" : media() ? "Закрыть медиа" : "Закрыть изображение";
  return <Modal class="chat-image-viewer chat-gallery-viewer" onClose={options.onClose}>
    <div class="modal-head">
      <h2 title={item().fileName}><Show when={item().type !== "photo"} fallback={item().fileName}>
        <a class="chat-native-file-link" href={originalDownloadUrl(item().src)} download={item().fileName} target={nativeDownloadTarget()} rel="noopener">{item().fileName}</a>
      </Show></h2>
      <Show when={pageCounter()}>
        <span class="chat-viewer-page-position" aria-live="polite">Стр. {page()} / {pages() ?? "…"}</span>
      </Show>
      <IconButton type="button" onClick={options.onClose} aria-label={closeLabel()}><X size={20} /></IconButton>
    </div>
    <div class="chat-viewer-main" classList={{ "chat-viewer-pagination": showArrows() }}>
      <Show when={showArrows()}>
        <button type="button" class="chat-media-download chat-viewer-arrow chat-viewer-arrow-prev" disabled={!canGoBack()} onClick={() => move(-1)}
          aria-label={pageBefore() ? "Предыдущая страница" : "Предыдущее вложение"}><ChevronLeft size={22} /></button>
      </Show>
    <div class="chat-viewer-stage" data-file-kind={item().type} tabindex="0" aria-label="Область просмотра вложения"
      onTouchStart={touchStart} onTouchMove={touchMove} onTouchEnd={touchEnd}
      onTouchCancel={() => { touch = null; }} onContextMenu={() => { touch = null; }}
      onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight"].includes(event.key) || event.shiftKey || event.ctrlKey ||
            event.metaKey || event.altKey || selectingText() ||
            event.target.closest('video, audio, input, button, a, [data-selectable-text="true"]')) return;
        event.preventDefault();
        swipe(event.key === "ArrowLeft" ? -1 : 1);
      }}>
      <Show when={item().type === "photo"}>
        <div class="chat-image-viewer-body">
          <div class="chat-image-viewer-track" aria-label="Галерея изображений">
            <div class="chat-image-viewer-slide">
              <ZoomablePhoto src={item().src} alt={item().fileName} />
            </div>
          </div>
        </div>
      </Show>
      <Show when={document()}>
        <For each={[item()]} keyed={value => value.src}>
          {current => <DocumentContent src={current().src} fileName={current().fileName}
            format={attachmentFormat(current().fileName, current().mime)} size={current().size}
            thumbnail={current().src === initialSrc ? initial.thumbnail : undefined}
            page={page()} onPages={count => receivePages(current().src, count)} />}
        </For>
      </Show>
      <Show when={media()}>
        <For each={[item()]} keyed={value => value.src}>
          {current => <MediaContent src={current().src} fileName={current().fileName}
            audio={current().type === "audio"} poster={current().src === initialSrc ? initial.poster : ""}
            ratio={current().src === initialSrc ? initial.ratio : 0} play={play()} />}
        </For>
      </Show>
    </div>
      <Show when={showArrows()}>
        <button type="button" class="chat-media-download chat-viewer-arrow chat-viewer-arrow-next" disabled={!canGoForward()} onClick={() => move(1)}
          aria-label={pageAfter() ? "Следующая страница" : "Следующее вложение"}><ChevronRight size={22} /></button>
      </Show>
    </div>
    <footer class="chat-viewer-toolbar">
      <Show when={items().length > 1}>
        <div ref={fileStrip} class="chat-viewer-file-strip" role="group" aria-label="Все вложения сообщения">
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
      </Show>
      <AttachmentDownload src={item().src} fileName={item().fileName} compact />
    </footer>
  </Modal>;
}
