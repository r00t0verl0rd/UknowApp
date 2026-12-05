import { createSignal, createMemo, createEffect, For, Show } from "solid-js";
import Modal from "../../../shared/components/Modal.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import { IconX as X } from "../../../shared/components/Icons.jsx";
import AttachmentDownload from "./AttachmentDownload.jsx";

export default function ImageViewer(options) {
  const images = () => options.images?.length ? options.images : [{
    src: options.src, fileName: options.fileName, size: options.size,
  }];
  const [selected, setSelected] = createSignal(options.src);
  const index = createMemo(() => Math.max(0, images().findIndex(image => image.src === selected())));
  const image = () => images()[index()];
  let track;
  let positioned = false;
  const align = () => {
    if (track) track.scrollLeft = index() * track.clientWidth;
  };
  createEffect(() => [images().map(item => item.src).join("|")], () => {
    positioned = false;
    const frame = requestAnimationFrame(() => { align(); positioned = true; });
    const resize = () => align();
    window.addEventListener("resize", resize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", resize);
    };
  });
  const move = direction => {
    const next = index() + direction;
    if (next >= 0 && next < images().length && track) {
      track.scrollLeft = next * track.clientWidth;
      setSelected(images()[next].src);
    }
  };
  return (
    <Modal class="chat-image-viewer" onClose={options.onClose}>
      <div class="modal-head">
        <h2 title={image().fileName}>{image().fileName}</h2>
        <IconButton type="button" onClick={options.onClose} aria-label="Закрыть изображение"><X size={20} /></IconButton>
      </div>
      <div class="chat-image-viewer-body" onKeyDown={event => {
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          move(event.key === "ArrowLeft" ? -1 : 1);
        }
      }}>
        <div ref={track} class="chat-image-viewer-track" tabindex="0" aria-label="Галерея изображений"
          onScroll={() => {
            if (!positioned || !track.clientWidth) return;
            const next = images()[Math.round(track.scrollLeft / track.clientWidth)];
            if (next) setSelected(next.src);
          }}>
          <For each={images()} keyed={item => item.src}>
            {item => <div class="chat-image-viewer-slide">
              <img class="chat-image-full" src={item().src} alt={item().fileName} loading="lazy" decoding="async" />
            </div>}
          </For>
        </div>
      </div>
      <footer class="chat-viewer-toolbar">
        <Show when={images().length > 1}>
          <div class="chat-viewer-pagination" role="group" aria-label="Навигация по изображениям">
            <button type="button" class="chat-media-download" disabled={index() === 0} onClick={() => move(-1)}
              aria-label="Предыдущее изображение">‹</button>
            <span aria-live="polite">{index() + 1} / {images().length}</span>
            <button type="button" class="chat-media-download" disabled={index() === images().length - 1} onClick={() => move(1)}
              aria-label="Следующее изображение">›</button>
          </div>
        </Show>
        <AttachmentDownload src={image().src} fileName={image().fileName}
          size={image().size} compact onError={options.onError} />
      </footer>
    </Modal>
  );
}
