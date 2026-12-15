import { createEffect, createSignal, Show } from "solid-js";
import { iosStandalone, originalDownloadUrl } from "../services/originalDownloadUrl.js";
import { readShareFile } from "../services/standaloneDownload.js";
import { IconDownload as Download, IconX as X } from "../../../shared/components/Icons.jsx";
import { formatFileSize } from "./AttachmentPreview.jsx";
import Modal from "../../../shared/components/Modal.jsx";
import Button from "../../../shared/components/Button.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";

function duration(seconds) {
  const minutes = Math.floor(seconds / 60);
  return minutes ? minutes + " мин " + seconds % 60 + " с" : seconds + " с";
}

// Prepare on the first tap, then open the real OS share sheet on a fresh
// user gesture. Slow connections cannot expire that gesture during fetch.
function StandaloneDownload(options) {
  const [file, setFile] = createSignal(null);
  const [error, setError] = createSignal("");
  const [sharing, setSharing] = createSignal(false);
  const [stats, setStats] = createSignal({ received:0, total:null, elapsed:0, speed:0 });
  const percent = () => file() ? 100 : stats().total
    ? Math.min(99, Math.floor(stats().received / stats().total * 100)) : null;
  const remaining = () => Math.ceil((stats().total - stats().received) / stats().speed);
  let live = true;
  createEffect(() => [], () => {
    const controller = new AbortController();
    if (typeof navigator.share !== "function" || typeof navigator.canShare !== "function") {
      setError("Сохранение файлов здесь недоступно. Откройте этот чат в Safari.");
    } else {
      const start = performance.now();
      let received = 0, total = null;
      const samples = [{ time:start, bytes:0 }];
      const update = (done = false) => {
        const now = performance.now();
        // Recent throughput for the estimate, whole transfer average on completion.
        while (samples.length > 1 && samples[1].time <= now - 4000) samples.shift();
        const base = done ? { time:start, bytes:0 } : samples[0];
        const speed = Math.round((received - base.bytes) * 1000 / Math.max(1, now - base.time));
        samples.push({ time:now, bytes:received });
        setStats({ received, total, elapsed:Math.floor((now - start) / 1000), speed });
      };
      const timer = setInterval(update, 500);
      controller.signal.addEventListener("abort", () => clearInterval(timer), { once:true });
      void readShareFile(options.url, options.fileName, controller.signal, (bytes, length) => {
        received = bytes;
        total = length && bytes <= length ? length : null;
        if (!bytes) update();
      }).then(result => {
        if (!live) return;
        if (!navigator.canShare({ files: [result] })) {
          setError("Этот тип файла нельзя сохранить через системное меню. Откройте чат в Safari.");
          return;
        }
        total = received = result.size;
        update(true);
        setFile(result);
      }).catch(reason => {
        if (live) setError(reason?.message || "Не удалось получить файл. Откройте чат в Safari.");
      }).finally(() => clearInterval(timer));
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
  const roleClass = ["admin", "teacher", "student"].includes(options.senderRole)
    ? " role-" + options.senderRole : "";
  return <Modal class={"chat-download-dialog" + roleClass} onClose={options.onClose}>
    <div class="modal-head">
      <div>
        <h2 aria-live="polite">{file() ? "Скачено" : "Скачивание"}</h2>
      </div>
      <IconButton aria-label="Закрыть сохранение" onClick={options.onClose}><X /></IconButton>
    </div>
    <div class="chat-download-body">
      <p class="chat-download-name">{options.fileName}</p>
      <Show when={!error()}>
        <div class="chat-download-size">
          <Show when={file() || stats().received || stats().total} fallback={<span>Ожидаем ответ сервера</span>}>
            <span>{file() || !stats().received ? formatFileSize(stats().total) :
              formatFileSize(stats().received) + (stats().total ? " из " + formatFileSize(stats().total) : "")}</span>
          </Show>
          <Show when={percent() !== null}>
            <span>{percent()}%</span>
          </Show>
        </div>
        <div class="chat-download-progress" role="progressbar" aria-label="Скачивание файла"
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent() ?? undefined}
          data-indeterminate={percent() === null ? "true" : "false"}>
          <span class="chat-download-progress-fill" style={{ width: percent() === null ? undefined : percent() + "%" }} />
        </div>
        <div class="chat-download-stats">
          <span>{file() ? "Средняя скорость: " : ""}{stats().received ? formatFileSize(stats().speed) + "/с" : "—"}</span>
          <Show when={file()} fallback={
            <span>Осталось: {stats().total && stats().speed ? "≈ " + duration(remaining()) : "—"}</span>
          }>
            <span>Время: {stats().elapsed ? duration(stats().elapsed) : "Меньше секунды"}</span>
          </Show>
        </div>
      </Show>
      <Show when={error() || file()}>
        <p class="hint" role="status">{error() || "Нажмите «Сохранить», затем выберите «Сохранить в Файлы» в системном меню."}</p>
      </Show>
    </div>
    <div class="modal-actions">
      <Button variant="ghost" onClick={options.onClose}>Отмена</Button>
      <Button variant="primary" disabled={!file() || Boolean(error()) || sharing()} onClick={share}>Сохранить</Button>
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
    if (!request()) setRequest({
      url: originalDownloadUrl(options.src), fileName: options.fileName, senderRole: options.senderRole,
    });
  };
  return <>
    <a class="chat-media-download" href={originalDownloadUrl(options.src)}
      download={options.fileName} rel="noopener" aria-label={label()} title={label()} onClick={save}>
      <Download size={18} />
      <Show when={!options.compact}><span>{options.label || "Скачать"}</span></Show>
    </a>
    <Show when={request()}>
      <StandaloneDownload url={request().url} fileName={request().fileName}
        senderRole={request().senderRole} onClose={() => setRequest(null)} />
    </Show>
  </>;
}

export default function AttachmentDownload(options) {
  return <div class="chat-attachment-actions"><AttachmentDownloadLink {...options} /></div>;
}
