import { createSignal, createMemo, Show } from "solid-js";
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
  const move = direction => {
    const next = images()[index() + direction];
    if (next) setSelected(next.src);
  };
  return (
    <Modal class="chat-image-viewer" onClose={options.onClose}>
      <div class="modal-head">
        <h2>{image().fileName}</h2>
        <Show when={images().length > 1}>
          <span>{index() + 1} / {images().length}</span>
        </Show>
        <IconButton type="button" onClick={options.onClose} aria-label="Закрыть изображение"><X size={20} /></IconButton>
      </div>
      <div class="chat-image-viewer-body" onKeyDown={event => {
        if (event.key === "ArrowLeft") move(-1);
        if (event.key === "ArrowRight") move(1);
      }}>
        <Show when={images().length > 1}>
          <button type="button" class="btn" disabled={index() === 0} onClick={() => move(-1)}
            aria-label="Предыдущее изображение">‹</button>
        </Show>
        <img class="chat-image-full" src={image().src} alt={image().fileName} tabindex="0" />
        <Show when={images().length > 1}>
          <button type="button" class="btn" disabled={index() === images().length - 1} onClick={() => move(1)}
            aria-label="Следующее изображение">›</button>
        </Show>
      </div>
      <Show when={image().src} keyed>
        {src => <AttachmentDownload src={src} fileName={image().fileName}
          size={image().size} onError={options.onError} />}
      </Show>
    </Modal>
  );
}
