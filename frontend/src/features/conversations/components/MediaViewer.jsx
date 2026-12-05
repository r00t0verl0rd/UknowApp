import { createSignal, Show } from "solid-js";
import Modal from "../../../shared/components/Modal.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import { IconX as X } from "../../../shared/components/Icons.jsx";
import AttachmentDownload from "./AttachmentDownload.jsx";
import { formatFileSize } from "./AttachmentPreview.jsx";

// Native controls exist only while this viewer is open. No automatic playback
// or background download is initiated by mounting the attachment list.
export default function MediaViewer(options) {
  const [failed, setFailed] = createSignal(false);
  return <Modal class="chat-image-viewer chat-media-viewer" onClose={options.onClose}>
    <div class="modal-head">
      <h2 title={options.fileName}>{options.fileName}</h2>
      <IconButton type="button" onClick={options.onClose} aria-label="Закрыть медиа"><X size={20} /></IconButton>
    </div>
    <div class="chat-media-viewer-body">
      <Show when={options.audio} fallback={
        <video controls playsInline preload="metadata" src={options.src} poster={options.poster || undefined}
          aria-label={options.fileName} onError={() => setFailed(true)} />
      }>
        <audio controls preload="metadata" src={options.src} aria-label={options.fileName}
          onError={() => setFailed(true)} />
      </Show>
      <Show when={failed()}><small>Этот формат не воспроизводится в браузере. Скачайте оригинал.</small></Show>
    </div>
    <footer class="chat-viewer-toolbar">
      <small>{formatFileSize(options.size)}</small>
      <AttachmentDownload src={options.src} fileName={options.fileName} size={options.size} compact onError={options.onError} />
    </footer>
  </Modal>;
}
