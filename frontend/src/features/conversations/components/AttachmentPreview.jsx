import { createEffect, createSignal, Show } from "solid-js";
import { observePreview, schedulePreview, createSharedPreview } from "../services/previewQueue.js";
import { convertedImageExtension } from "../services/attachmentViewer.js";
import { setPreviewRatio } from "../services/previewRatio.js";
import { originalDownloadUrl, nativeDownloadTarget } from "../services/originalDownloadUrl.js";

const CODE = new Set("js jsx mjs cjs ts tsx py rb php java kt swift c h cpp hpp cs go rs sh bash zsh ps1 sql html htm css scss sass less json jsonl xml yaml yml toml ini conf dockerfile vue svelte lua r ipynb svg".split(" "));
const OFFICE = new Set(["docx", "xlsx", "pptx", "odt", "ods", "odp"]);
const TEXT = new Set("txt csv tsv md markdown log rst rtf srt vtt text".split(" "));
const SIZE_FORMAT = new Intl.NumberFormat("ru", { maximumFractionDigits: 1 });
const ARCHIVE = new Set(["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "dmg"]);
const MIME_EXTENSIONS = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};
export function attachmentFormat(name, mime) {
  const lower = String(name || "").toLowerCase();
  const converted = convertedImageExtension(name, mime);
  const ext = converted || MIME_EXTENSIONS[mime] || (lower.match(/\.([a-z0-9]{1,10})$/)?.[1]) || (lower === "dockerfile" ? "dockerfile" : "");
  const category = converted ? "image" : ext === "pdf" ? "pdf" : OFFICE.has(ext) ? "office" : TEXT.has(ext) ? "text" :
    CODE.has(ext) ? "code" : ARCHIVE.has(ext) ? "archive" :
    String(mime || "").startsWith("text/") ? "text" : "file";
  return { ext, category, label: ext ? ext.toUpperCase() : "ФАЙЛ",
    previewable: category === "image" || category === "pdf" || category === "office" || category === "text" || category === "code" };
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
const acquireDocumentPreview = createSharedPreview({
  dispose: value => { if (value.image) URL.revokeObjectURL(value.image); },
});

async function loadDocumentPreview(url, signal, priority) {
  for (let attempt = 1; attempt <= 12; attempt++) {
    const result = await schedulePreview(async () => {
      const response = await fetch(url, { credentials: "include", signal });
      if (response.status === 503) return null;
      if (!response.ok) throw new Error("preview unavailable");
      const type = response.headers.get("content-type") || "";
      if (type.startsWith("image/png")) return {
        blob: await response.blob(), pages: Math.max(1, Number(response.headers.get("x-preview-pages")) || 1),
      };
      if (type.startsWith("application/json")) {
        const json = await response.json();
        return { lines: Array.isArray(json.lines) ? json.lines.filter(line => typeof line === "string") : [], truncated: json.truncated === true };
      }
      throw new Error("unsupported preview");
    }, signal, priority);
    signal.throwIfAborted();
    if (result) return result.blob
      ? { status: "ready", image: URL.createObjectURL(result.blob), pages: result.pages }
      : { status: "ready", ...result };
    if (attempt === 12) break;
    await new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, 900 + Math.random() * 600);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  throw new Error("preview unavailable");
}

function usePreview(options, element) {
  const [state, setState] = createSignal({ status: "loading" });
  createEffect(() => [options.src, options.page, options.enabled], ([src, page, enabled]) => {
    setState({ status: "loading" });
    if (!enabled) return;
    let live = true, lease;
    const url = src + "?document_preview=true&page=" + (page || 1);
    const load = () => {
      if (!live || lease) return;
      lease = acquireDocumentPreview(url, signal => loadDocumentPreview(url, signal, !element));
      void lease.promise.then(result => {
        if (live) setState(result);
      }).catch(() => {
        if (live) setState({ status: "error" });
      });
    };
    const stopObserving = element ? observePreview(element(), load) : undefined;
    if (!element) load();
    return () => {
      live = false;
      stopObserving?.();
      lease?.release();
    };
  });
  return state;
}
export function DocumentContent(options) {
  const state = usePreview({ get src() { return options.src; }, get page() { return options.page; },
    get enabled() { return options.format.previewable; } });
  createEffect(() => [state().status, state().pages, options.format.previewable], ([status, count, previewable]) => {
    // Unavailable previews still allow navigation to the next attachment.
    if (count || status === "ready" || status === "error" || !previewable) options.onPages(count || 1);
  });
  // A text preview is real, selectable text, never an interactive download link.
  // Non-text previews keep the native file context menu.
  return (
    <Show when={state().lines?.length} fallback={
    <a class="chat-document-viewer-content chat-native-file-link" href={originalDownloadUrl(options.src)}
      download={options.fileName} target={nativeDownloadTarget()} rel="noopener" aria-label={"Оригинал: " + options.fileName}
      onClick={event => { if (event.detail !== 0) event.preventDefault(); }}
      aria-busy={options.format.previewable && state().status === "loading"}>
      <Show when={state().image}><img class="chat-image-full" src={state().image} alt={options.format.category === "image" ? options.fileName : "Страница " + options.page} /></Show>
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
    </a>
    }>
      <div class="chat-document-viewer-content" data-selectable-text="true" tabindex="0"
        aria-label={state().truncated ? "Показана часть файла. Полный текст в оригинале." : undefined}>
        <pre class="chat-document-full-text">{state().lines.join("\n")}</pre>
      </div>
    </Show>
  );
}
export default function AttachmentPreview(options) {
  const tooLarge = () => options.size > (options.format.category === "image" ? 128 : 32) * 1024 ** 2;
  let element;
  const state = usePreview({ get src() { return options.src; }, page: 1,
    get enabled() { return options.format.previewable && !tooLarge(); } }, () => element);
  return <div ref={element} class="chat-file-preview" data-file-category={options.format.category}>
      <a role="button" class="chat-document-preview chat-native-file-link" href={originalDownloadUrl(options.src)}
        download={options.fileName} target={nativeDownloadTarget()} rel="noopener" aria-label={"Предпросмотр: " + options.fileName}
        title="Открыть предпросмотр" data-text-preview={state().lines?.length ? "true" : "false"}
        onClick={event => { event.preventDefault(); options.onOpen?.(); }}
        onKeyDown={event => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            options.onOpen?.();
          }
        }}>
        <Show when={options.format.previewable} fallback={<FileCover format={options.format} />}>
        <Show when={state().image} fallback={
          <div class="chat-document-excerpt">
            <FileCover format={options.format} />
            <Show when={state().lines?.length} fallback={<small>{state().status === "loading" && !tooLarge() ? "Предпросмотр" : "Открыть документ"}</small>}>
              <span class="chat-document-lines">{state().lines.join("\n")}
                <Show when={state().truncated}><span class="chat-preview-truncated">… Полный текст в оригинале</span></Show>
              </span>
            </Show>
          </div>
        }>
          <img class="chat-document-thumbnail" src={state().image} alt={(options.format.category === "image" ? "Изображение: " : "Первая страница: ") + options.fileName} decoding="async" onLoad={event => setPreviewRatio(event.currentTarget)} />
        </Show>
        </Show>
      </a>
  </div>;
}
