import { createEffect, createSignal, For, Show } from "solid-js";
import Modal from "../../../shared/components/Modal.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import { IconX as X } from "../../../shared/components/Icons.jsx";
import AttachmentDownload from "./AttachmentDownload.jsx";
import { observePreview, schedulePreview } from "../services/previewQueue.js";

const CODE = new Set("js jsx mjs cjs ts tsx py rb php java kt swift c h cpp hpp cs go rs sh bash zsh ps1 sql html htm css scss sass less json jsonl xml yaml yml toml ini conf dockerfile vue svelte lua r ipynb svg".split(" "));
const OFFICE = new Set(["docx", "xlsx", "pptx", "odt", "ods", "odp"]);
const TEXT = new Set(["txt", "csv", "md"]);
const SIZE_FORMAT = new Intl.NumberFormat("ru", { maximumFractionDigits: 1 });
const ARCHIVE = new Set(["zip", "rar", "7z", "tar", "gz", "bz2", "xz"]);
const MIME_EXTENSIONS = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};
export function attachmentFormat(name, mime) {
  const lower = String(name || "").toLowerCase();
  const ext = MIME_EXTENSIONS[mime] || (lower.match(/\.([a-z0-9]{1,10})$/)?.[1]) || (lower === "dockerfile" ? "dockerfile" : "");
  const category = ext === "pdf" ? "pdf" : OFFICE.has(ext) ? "office" : TEXT.has(ext) ? "text" :
    CODE.has(ext) ? "code" : ARCHIVE.has(ext) ? "archive" : "file";
  return { ext, category, label: ext ? ext.toUpperCase() : "ФАЙЛ",
    previewable: category === "pdf" || category === "office" || category === "text" };
}
export function formatFileSize(value) {
  if (value == null || !Number.isFinite(Number(value)) || Number(value) < 0) return "";
  const size = Number(value);
  if (size < 1024) return size + " Б";
  const units = ["КБ", "МБ", "ГБ"];
  const index = Math.min(2, Math.floor(Math.log(size) / Math.log(1024)) - 1);
  return SIZE_FORMAT.format(size / 1024 ** (index + 1)) + " " + units[index];
}

// Only generated SVG shapes, never uploaded SVG or user-controlled markup.
function FileCover(options) {
  return <div class="chat-file-cover" data-file-category={options.format.category} data-file-type={options.format.ext}>
    <svg viewBox="0 0 48 56" width="38" height="44" fill="none" stroke="currentColor"
      stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M9 3h20l10 10v39H9z M29 3v10h10" />
      <Show when={options.format.category === "code"} fallback={
        <Show when={["xlsx", "csv", "ods"].includes(options.format.ext)} fallback={
          <Show when={options.format.category === "archive"} fallback={<path d="M16 23h16M16 29h16M16 35h12M16 41h9" />}>
            <path d="M23 15v20m-3-17h6m-6 5h6m-6 5h6m-6 5h6m-6 3h6v8h-6z" />
          </Show>
        }><path d="M15 22h18v19H15zM15 28h18M15 34h18M21 22v19M27 22v19" /></Show>
      }>
        <Show when={["sh", "bash", "zsh", "ps1"].includes(options.format.ext)} fallback={
          <Show when={options.format.ext === "sql"} fallback={
            <Show when={["json", "jsonl"].includes(options.format.ext)} fallback={<path d="m19 24-6 6 6 6m10-12 6 6-6 6m-3-14-4 16" />}>
              <path d="M21 21h-3v6l-3 3 3 3v6h3m6-18h3v6l3 3-3 3v6h-3" />
            </Show>
          }><><ellipse cx="24" cy="24" rx="10" ry="4" /><path d="M14 24v14c0 5 20 5 20 0V24M14 31c0 5 20 5 20 0" /></></Show>
        }><path d="m16 24 6 6-6 6m9 0h8" /></Show>
      </Show>
    </svg>
    <strong>{options.format.label}</strong>
  </div>;
}

// The same authenticated route serves chat thumbnails and the document viewer.
// No original document is embedded in an iframe or interpreted as HTML.
function usePreview(options, element) {
  const [state, setState] = createSignal({ status: "loading" });
  createEffect(() => [options.src, options.page, options.enabled], ([src, page, enabled]) => {
    setState({ status: "loading" });
    if (!enabled) return;
    const controller = new AbortController();
    let stopObserving, timer, objectUrl;
    let attempts = 0;
    const load = async () => {
      stopObserving?.();
      attempts++;
      try {
        const result = await schedulePreview(async () => {
          const response = await fetch(src + "?document_preview=true&page=" + (page || 1), {
            credentials: "include", signal: controller.signal,
          });
          if (response.status === 503) return { retry: true };
          if (!response.ok) throw new Error("preview unavailable");
          const type = response.headers.get("content-type") || "";
          if (type.startsWith("image/png")) return {
            blob: await response.blob(), pages: Math.max(1, Number(response.headers.get("x-preview-pages")) || 1),
          };
          if (type.startsWith("application/json")) {
            const json = await response.json();
            return { lines: Array.isArray(json.lines) ? json.lines.filter(line => typeof line === "string") : [] };
          }
          throw new Error("unsupported preview");
        }, controller.signal, !element);
        if (controller.signal.aborted) return;
        if (result.retry && attempts < 12) {
          timer = setTimeout(load, 900 + Math.random() * 600);
          return;
        }
        if (result.retry) throw new Error("preview unavailable");
        if (result.blob) {
          objectUrl = URL.createObjectURL(result.blob);
          setState({ status: "ready", image: objectUrl, pages: result.pages });
        } else setState({ status: "ready", lines: result.lines });
      } catch {
        if (!controller.signal.aborted) setState({ status: "error" });
      }
    };
    if (element) stopObserving = observePreview(element(), load);
    else void load();
    return () => {
      stopObserving?.();
      controller.abort();
      clearTimeout(timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  });
  return state;
}
function DocumentViewer(options) {
  const [page, setPage] = createSignal(1);
  const reuse = () => page() === 1 && options.thumbnail?.status === "ready";
  const loaded = usePreview({ get src() { return options.src; }, get page() { return page(); },
    get enabled() { return options.format.previewable && !reuse(); } });
  const state = () => reuse() ? options.thumbnail : loaded();
  const [pages, setPages] = createSignal(1);
  createEffect(() => [state().pages], ([count]) => { if (count) setPages(count); });
  return <Modal class="chat-image-viewer chat-document-viewer" onClose={options.onClose}>
    <div class="modal-head">
      <h2 title={options.fileName}>{options.fileName}</h2>
      <IconButton type="button" onClick={options.onClose} aria-label="Закрыть документ"><X size={20} /></IconButton>
    </div>
    <div class="chat-document-viewer-content" aria-busy={options.format.previewable && state().status === "loading"}>
      <Show when={state().image}><img class="chat-image-full" src={state().image} alt={"Страница " + page()} /></Show>
      <Show when={state().lines?.length}>
        <small>Текстовый предпросмотр · оригинальное оформление в файле</small>
        <For each={state().lines}>{line => <p>{line()}</p>}</For>
      </Show>
      <Show when={options.format.previewable} fallback={
        <div class="chat-full-file-cover">
          <FileCover format={options.format} />
          <small>{formatFileSize(options.size)}</small>
        </div>
      }>
        <Show when={state().status !== "ready" || (!state().image && !state().lines?.length)}>
          <p>{state().status === "loading" ? "Загрузка…" : "Предпросмотр недоступен. Скачайте оригинал."}</p>
        </Show>
      </Show>
    </div>
    <footer class="chat-viewer-toolbar">
    <Show when={options.format.category === "pdf"}>
      <div class="chat-viewer-pagination" role="group" aria-label="Навигация по страницам">
        <button type="button" class="chat-media-download" disabled={page() <= 1} onClick={() => setPage(p => p - 1)} aria-label="Предыдущая страница">‹</button>
        <span aria-live="polite">{page()} / {pages()}</span>
        <button type="button" class="chat-media-download" disabled={page() >= pages()} onClick={() => setPage(p => p + 1)} aria-label="Следующая страница">›</button>
      </div>
    </Show>
      <AttachmentDownload src={options.src} fileName={options.fileName} size={options.size} compact onError={options.onError} />
    </footer>
  </Modal>;
}
export default function AttachmentPreview(options) {
  let element;
  const [open, setOpen] = createSignal(false);
  const state = usePreview({ get src() { return options.src; }, page: 1,
    get enabled() { return options.format.previewable && !(options.size > 32 * 1024 ** 2); } }, () => element);
  return <div ref={element} class="chat-file-preview">
      <button type="button" class="chat-document-preview" aria-label={"Предпросмотр: " + options.fileName}
        title="Открыть предпросмотр" onClick={() => setOpen(true)}>
        <Show when={options.format.previewable} fallback={<FileCover format={options.format} />}>
        <Show when={state().image} fallback={
          <div class="chat-document-excerpt">
            <FileCover format={options.format} />
            <Show when={state().lines?.length} fallback={<small>{state().status === "loading" && !(options.size > 32 * 1024 ** 2) ? "Предпросмотр" : "Открыть документ"}</small>}>
              <div class="chat-document-lines">{state().lines.slice(0, 4).join("\n")}</div>
            </Show>
          </div>
        }>
          <img class="chat-document-thumbnail" src={state().image} alt={"Первая страница: " + options.fileName} decoding="async" />
        </Show>
        </Show>
      </button>
      <Show when={open()}><DocumentViewer src={options.src} fileName={options.fileName} format={options.format} thumbnail={state()}
        size={options.size} onError={options.onError} onClose={() => setOpen(false)} /></Show>
  </div>;
}
