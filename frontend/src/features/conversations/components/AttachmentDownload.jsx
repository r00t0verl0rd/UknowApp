import { Show } from "solid-js";
import { originalDownloadUrl } from "../services/originalDownloadUrl.js";
import { IconDownload as Download } from "../../../shared/components/Icons.jsx";

// A genuine same-origin download anchor delegates the entire transfer to the
// browser. The server returns Content-Disposition: attachment. No new window,
// blob buffering, application confirmation dialog or share-sheet interception.
export function AttachmentDownloadLink(options) {
  const label = () => options.label || "Скачать файл: " + options.fileName;
  return <a class="chat-media-download" href={originalDownloadUrl(options.src)}
    download={options.fileName} rel="noopener" aria-label={label()} title={label()}>
    <Download size={18} />
    <Show when={!options.compact}><span>{options.label || "Скачать"}</span></Show>
  </a>;
}

export default function AttachmentDownload(options) {
  return <div class="chat-attachment-actions"><AttachmentDownloadLink {...options} /></div>;
}
