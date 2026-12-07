import { Show } from "solid-js";
import { originalDownloadUrl, nativeDownloadTarget } from "../services/originalDownloadUrl.js";
import { IconDownload as Download } from "../../../shared/components/Icons.jsx";

// All saves use the original file URL and browser-native download handling.
// No application share menu, file buffering, or secondary network request.
export function AttachmentDownloadLink(options) {
  const label = () => options.label || "Скачать файл: " + options.fileName;
  return <a class="chat-media-download" href={originalDownloadUrl(options.src)}
    download={options.fileName} target={nativeDownloadTarget()} rel="noopener" aria-label={label()} title={label()}>
    <Download size={18} />
    <Show when={!options.compact}><span>{options.label || "Скачать"}</span></Show>
  </a>;
}

export default function AttachmentDownload(options) {
  return <div class="chat-attachment-actions"><AttachmentDownloadLink {...options} /></div>;
}
