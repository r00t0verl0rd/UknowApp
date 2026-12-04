import Modal from "../../../shared/components/Modal.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import { IconX as X } from "../../../shared/components/Icons.jsx";
import AttachmentDownload from "./AttachmentDownload.jsx";

export default function ImageViewer(options) {
  return (
    <Modal class="chat-image-viewer" onClose={options.onClose}>
      <div class="modal-head">
        <h2>{options.fileName}</h2>
        <IconButton onClick={options.onClose} aria-label="Закрыть изображение"><X size={20} /></IconButton>
      </div>
      <img class="chat-image-full" src={options.src} alt={options.fileName} />
      <AttachmentDownload src={options.src} fileName={options.fileName}
        size={options.size} onError={options.onError} />
    </Modal>
  );
}
