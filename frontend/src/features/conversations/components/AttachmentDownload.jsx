import { Show, createSignal, createEffect } from "solid-js";
import { appleTouch, iosStandalone, originalDownloadUrl, nativeDownloadTarget } from "../services/originalDownloadUrl.js";
import { IconDownload as Download, IconX as X } from "../../../shared/components/Icons.jsx";
import Modal from "../../../shared/components/Modal.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import Button from "../../../shared/components/Button.jsx";

// Desktop and Android keep the streaming original-file link. On iOS an
// attachment navigation can trap an installed app in Quick Look. Prepare the
// original once, then invoke the OS file share sheet from a fresh user gesture.
export function AttachmentDownloadLink(options) {
  const label = () => options.label || "Скачать файл: " + options.fileName;
  const [session, setSession] = createSignal(null);
  const [file, setFile] = createSignal(null);
  const [error, setError] = createSignal("");
  const [sharing, setSharing] = createSignal(false);
  let controller;
  const close = () => {
    controller?.abort();
    controller = undefined;
    setSession(null);
    setFile(null);
    setError("");
    setSharing(false);
  };
  createEffect(() => [], () => () => controller?.abort());
  const prepare = async event => {
    if (!appleTouch() && !iosStandalone()) return;
    event.preventDefault();
    if (session()) return;
    const job = new AbortController();
    controller = job;
    const filename = options.fileName;
    setSession({ filename });
    setError("");
    try {
      if (typeof navigator.share !== "function") {
        throw new Error("Системное сохранение файлов недоступно в этом браузере. Откройте сайт в Safari.");
      }
      const response = await fetch(originalDownloadUrl(options.src), {
        credentials: "include", cache: "no-store", signal: job.signal,
      });
      if (!response.ok) throw new Error("Не удалось загрузить файл. Попробуйте ещё раз.");
      const blob = await response.blob();
      if (job.signal.aborted) return;
      const original = new File([blob], filename, { type: blob.type || "application/octet-stream" });
      if (typeof navigator.canShare === "function" && !navigator.canShare({ files: [original] })) {
        throw new Error("Этот формат нельзя сохранить через системное меню браузера.");
      }
      setFile(original);
    } catch (reason) {
      if (!job.signal.aborted) setError(reason?.message || "Не удалось подготовить файл.");
    }
  };
  const save = () => {
    if (!file() || sharing()) return;
    setSharing(true);
    // Do not await a fetch here: WebKit requires a fresh trusted activation.
    try {
      void navigator.share({ files: [file()] }).then(() => close()).catch(reason => {
        setSharing(false);
        if (reason?.name !== "AbortError") setError("Не удалось открыть системное меню. Попробуйте ещё раз.");
      });
    } catch {
      setSharing(false);
      setError("Не удалось открыть системное меню. Попробуйте ещё раз.");
    }
  };
  return <>
    <a class="chat-media-download" href={originalDownloadUrl(options.src)}
      download={options.fileName} target={nativeDownloadTarget()} rel="noopener" aria-label={label()} title={label()}
      onClick={prepare}>
      <Download size={18} />
      <Show when={!options.compact}><span>{options.label || "Скачать"}</span></Show>
    </a>
    <Show when={session()}>
      <Modal class="chat-download-dialog" onClose={close}>
        <div class="modal-head">
          <h2>Сохранение файла</h2>
          <IconButton aria-label="Закрыть сохранение" onClick={close}><X size={20} /></IconButton>
        </div>
        <p class="chat-download-name">{session().filename}</p>
        <p role="status" aria-live="polite" class="hint">{error() || (file()
          ? "Выберите «Сохранить в Файлы» в системном меню."
          : "Подготавливаем оригинальный файл…")}</p>
        <div class="modal-actions">
          <Button variant="ghost" onClick={close}>Отмена</Button>
          <Button variant="primary" disabled={!file() || sharing()} onClick={save}>Сохранить</Button>
        </div>
      </Modal>
    </Show>
  </>;
}

export default function AttachmentDownload(options) {
  return <div class="chat-attachment-actions"><AttachmentDownloadLink {...options} /></div>;
}
