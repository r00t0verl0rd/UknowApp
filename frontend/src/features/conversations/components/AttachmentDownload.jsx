import { createSignal, createEffect, Show } from "solid-js";
import { originalDownloadUrl } from "../services/originalDownloadUrl.js";
import { IconDownload as Download, IconShare2, IconShareApple, IconClock3 as Clock } from "../../../shared/components/Icons.jsx";

const SHARE_LIMIT = 32 * 1024 * 1024;
const appleTouch = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const iosStandalone = () => navigator.standalone === true ||
  (matchMedia("(display-mode: standalone)").matches && appleTouch());

// Chat cards use a direct browser download, never Web Share or a buffered File.
export function AttachmentDownloadLink(options) {
  const label = () => options.label || "Скачать файл: " + options.fileName;
  return <a class="chat-media-download" href={originalDownloadUrl(options.src)}
    download={options.fileName} aria-label={label()} title={label()}>
    <Download size={18} />
    <Show when={!options.compact}><span>{options.label || "Скачать"}</span></Show>
  </a>;
}

export default function AttachmentDownload(options) {
  const requiresShareForDownload = iosStandalone();
  const Share = appleTouch() || /Macintosh/.test(navigator.userAgent) ? IconShareApple : IconShare2;
  const supportsFileShare = () => typeof navigator.share === "function" && typeof navigator.canShare === "function";
  const canOfferShare = () => supportsFileShare() && !(options.size > SHARE_LIMIT);
  const [busy, setBusy] = createSignal(false);
  const [preparing, setPreparing] = createSignal(false);
  const [prepared, setPrepared] = createSignal(null);
  const [fallback, setFallback] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  let controller = new AbortController();
  let request = null;
  createEffect(() => [options.src, options.version], () => {
    controller.abort();
    const active = controller = new AbortController();
    request = null;
    setPrepared(null);
    setBusy(false);
    setPreparing(false);
    setFallback(false);
    setCopied(false);
    return () => active.abort();
  });
  const buttonLabel = () => options.label || "Скачать файл: " + options.fileName;
  const shareLabel = () => "Поделиться: " + options.fileName;
  const downloadUrl = () => originalDownloadUrl(options.src);
  const showError = message => options.onError?.(message);
  const useSafari = message => {
    setFallback(true);
    showError(message + ". Скопируйте ссылку и откройте её в Safari. Для фото также доступно долгое нажатие.");
  };
  const shareUnavailable = message => {
    if (requiresShareForDownload) useSafari(message);
    else showError(message + ". Файл можно скачать обычным способом.");
  };
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(new URL(downloadUrl(), location.href).href);
      setCopied(true);
    } catch {
      showError("Не удалось скопировать ссылку. Откройте UknowApp в Safari и скачайте файл из чата.");
    }
  };
  // Start only on explicit intent, not on scrolling or rendering a gallery.
  // Keep the original bytes, deduplicate a long press and the subsequent tap.
  const getFile = () => {
    if (prepared()) return Promise.resolve(prepared());
    if (request) return request;
    const active = controller;
    const name = options.fileName;
    request = (async () => {
      const response = await fetch(downloadUrl(), { credentials: "include", signal: active.signal });
      if (!response.ok) throw new Error("Не удалось получить файл");
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Не удалось прочитать файл");
      const chunks = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > SHARE_LIMIT) throw new Error("Файл слишком большой для системного меню");
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      active.signal.throwIfAborted();
      const file = new File(chunks, name, { type: response.headers.get("content-type") || "application/octet-stream" });
      setPrepared(file);
      return file;
    })().finally(() => { if (!active.signal.aborted) request = null; });
    return request;
  };
  const warm = () => {
    if (canOfferShare() && Number(options.size) > 0 && options.size <= 8 * 1024 * 1024) {
      void getFile().catch(() => {});
    }
  };
  const share = async () => {
    if (busy()) return;
    if (!canOfferShare()) {
      shareUnavailable("Передача файла через системное меню недоступна");
      return;
    }
    const active = controller;
    setBusy(true);
    setPreparing(!prepared());
    try {
      const file = prepared() || await getFile();
      if (!active.signal.aborted) setPreparing(false);
      if (active.signal.aborted) return;
      if (!navigator.canShare({ files: [file] })) throw new Error("Формат не поддерживается системным меню");
      // The first user gesture may expire on a slow connection. Keep the
      // original ready for a second tap without moving or relabeling controls.
      if (navigator.userActivation && !navigator.userActivation.isActive) {
        showError("Файл готов. Нажмите эту же кнопку ещё раз.");
        return;
      }
      try {
        await navigator.share({ files: [file] });
        if (!active.signal.aborted) setPrepared(null);
      } catch (error) {
        if (error.name === "NotAllowedError") { showError("Файл готов. Нажмите эту же кнопку ещё раз."); return; }
        if (error.name === "AbortError") {
          if (!active.signal.aborted) setPrepared(null);
          return;
        }
        throw error;
      }
    } catch (error) {
      if (!active.signal.aborted) {
        setPrepared(null);
        shareUnavailable(error.message === "Load failed" || error instanceof TypeError
          ? "Не удалось получить файл. Проверьте соединение и повторите попытку" : error.message || "Не удалось поделиться файлом");
      }
    } finally {
      if (!active.signal.aborted) {
        setBusy(false);
        setPreparing(false);
      }
    }
  };
  return (
    <div class="chat-attachment-actions">
      {requiresShareForDownload && canOfferShare() && !fallback()
        ? <button class="chat-media-download" type="button" onPointerDown={warm} onClick={share}
            aria-label={buttonLabel()} aria-busy={preparing()}
            data-share-preparing={preparing() ? "true" : undefined}
            title={buttonLabel()}>
            <Show when={preparing()} fallback={<Share size={18} />}><span class="chat-share-progress" aria-hidden="true"><Clock size={12} /></span></Show>
            <Show when={!options.compact}><span>{options.label || "Сохранить"}</span></Show>
          </button>
        : <AttachmentDownloadLink src={options.src} fileName={options.fileName} label={options.label} compact={options.compact} />}
      <Show when={requiresShareForDownload && fallback()}>
        <button class="chat-media-download" type="button" onClick={copyLink}>
          {copied() ? "Ссылка скопирована" : "Скопировать ссылку для Safari"}
        </button>
      </Show>
      <Show when={!requiresShareForDownload && canOfferShare()}>
        <button type="button" class="chat-media-share" onPointerDown={warm} onClick={share}
          aria-label={shareLabel()} title={shareLabel()}
          aria-busy={preparing()}
          data-share-preparing={preparing() ? "true" : undefined}>
          <Show when={preparing()} fallback={<Share size={18} />}><span class="chat-share-progress" aria-hidden="true"><Clock size={12} /></span></Show>
        </button>
      </Show>
    </div>
  );
}
