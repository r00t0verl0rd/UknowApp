import { createEffect, createSignal, Show } from "solid-js";
import { iosStandalone, originalDownloadUrl } from "../services/originalDownloadUrl.js";
import { readShareFile } from "../services/standaloneDownload.js";
import { IconDownload as Download, IconX as X } from "../../../shared/components/Icons.jsx";
import Modal from "../../../shared/components/Modal.jsx";
import Button from "../../../shared/components/Button.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";

// Prepare on the first tap, then open the real OS share sheet on a fresh
// user gesture. Slow connections cannot expire that gesture during fetch.
function StandaloneDownload(options) {
  const [file, setFile] = createSignal(null);
  const [error, setError] = createSignal("");
  const [sharing, setSharing] = createSignal(false);
  const [progress, setProgress] = createSignal(null);
  const percent = () => file() ? 100 : progress();
  let live = true;
  createEffect(() => [], () => {
    const controller = new AbortController();
    if (typeof navigator.share !== "function" || typeof navigator.canShare !== "function") {
      setError("Сохранение файлов здесь недоступно. Откройте этот чат в Safari.");
    } else {
      void readShareFile(options.url, options.fileName, controller.signal, undefined, (received, total) => {
        if (live) setProgress(total && received <= total ? Math.min(99, Math.floor(received / total * 100)) : null);
      }).then(result => {
        if (!live) return;
        if (!navigator.canShare({ files: [result] })) {
          setError("Этот тип файла нельзя сохранить через системное меню. Откройте чат в Safari.");
          return;
        }
        setFile(result);
      }).catch(reason => {
        if (live) setError(reason?.message || "Не удалось получить файл. Откройте чат в Safari.");
      });
    }
    return () => { live = false; controller.abort(); };
  });
  const share = async () => {
    if (!file() || sharing()) return;
    setSharing(true);
    try {
      await navigator.share({ files: [file()] });
      if (live) options.onClose();
    } catch (reason) {
      if (live && reason?.name !== "AbortError") {
        setError("Не удалось открыть системное меню. Откройте чат в Safari.");
      }
    } finally {
      if (live) setSharing(false);
    }
  };
  return <Modal class="chat-download-dialog" onClose={options.onClose}>
    <div class="modal-head">
      <h2>Подготовка файла</h2>
      <IconButton aria-label="Закрыть сохранение" onClick={options.onClose}><X size={20} /></IconButton>
    </div>
    <p style={{ "overflow-wrap": "anywhere" }}>{options.fileName}</p>
    <Show when={!error()}>
      <div class="chat-download-progress" role="progressbar" aria-label="Загрузка файла"
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent() ?? undefined}
        data-indeterminate={percent() === null ? "true" : "false"}>
        <span class="chat-download-progress-fill" style={{ width: percent() === null ? undefined : percent() + "%" }} />
      </div>
    </Show>
    <Show when={error() || file()}>
      <p class="hint" role="status">{error() || "Нажмите «Сохранить…», затем выберите «Сохранить в Файлы» в системном меню."}</p>
    </Show>
    <div class="modal-actions">
      <Button onClick={options.onClose}>Отмена</Button>
      <Button variant="primary" disabled={!file() || Boolean(error()) || sharing()} onClick={share}>Сохранить…</Button>
    </div>
  </Modal>;
}

// Safari and other browsers keep a genuine download link. Only an explicit
// save click in iOS standalone is intercepted; native long-press stays intact.
export function AttachmentDownloadLink(options) {
  const [request, setRequest] = createSignal(null);
  const label = () => options.label || "Скачать файл: " + options.fileName;
  const save = event => {
    if (!iosStandalone()) return;
    event.preventDefault();
    if (!request()) setRequest({ url: originalDownloadUrl(options.src), fileName: options.fileName });
  };
  return <>
    <a class="chat-media-download" href={originalDownloadUrl(options.src)}
      download={options.fileName} rel="noopener" aria-label={label()} title={label()} onClick={save}>
      <Download size={18} />
      <Show when={!options.compact}><span>{options.label || "Скачать"}</span></Show>
    </a>
    <Show when={request()}>
      <StandaloneDownload url={request().url} fileName={request().fileName} onClose={() => setRequest(null)} />
    </Show>
  </>;
}

export default function AttachmentDownload(options) {
  return <div class="chat-attachment-actions"><AttachmentDownloadLink {...options} /></div>;
}
