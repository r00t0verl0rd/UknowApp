import { createSignal, createEffect, Show } from "solid-js";
import { IconDownload as Download, IconShare2, IconShareApple } from "../../../shared/components/Icons.jsx";

const SHARE_LIMIT = 32 * 1024 * 1024;
const appleTouch = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const iosStandalone = () => navigator.standalone === true ||
  (matchMedia("(display-mode: standalone)").matches && appleTouch());

export default function AttachmentDownload(options) {
  const requiresShareForDownload = iosStandalone();
  const Share = appleTouch() || /Macintosh/.test(navigator.userAgent) ? IconShareApple : IconShare2;
  const supportsFileShare = () => typeof navigator.share === "function" && typeof navigator.canShare === "function";
  const canOfferShare = () => supportsFileShare() && !(options.size > SHARE_LIMIT);
  const [busy, setBusy] = createSignal(false);
  const [prepared, setPrepared] = createSignal(null);
  const [fallback, setFallback] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  let controller = new AbortController();
  createEffect(() => [options.src, options.version], () => {
    controller.abort();
    const active = controller = new AbortController();
    setPrepared(null);
    setBusy(false);
    setFallback(false);
    setCopied(false);
    return () => active.abort();
  });
  const buttonLabel = () => options.label || "Скачать файл: " + options.fileName;
  const shareLabel = () => "Поделиться: " + options.fileName;
  const downloadUrl = () => options.src + (options.src.includes("?") ? "&" : "?") + "download=true";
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
  const share = async () => {
    if (busy()) return;
    if (!canOfferShare()) {
      shareUnavailable("Передача файла через системное меню недоступна");
      return;
    }
    const active = controller;
    const wasPrepared = Boolean(prepared());
    setBusy(true);
    try {
      let file = prepared();
      if (!file) {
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
        const blob = new Blob(chunks, { type: response.headers.get("content-type") || "application/octet-stream" });
        if (active.signal.aborted) return;
        file = new File([blob], options.fileName, { type: blob.type });
        setPrepared(file);
      }
      if (!navigator.canShare({ files: [file] })) throw new Error("Формат не поддерживается системным меню");
      // A slow fetch may consume activation. The next tap uses the prepared file.
      if (navigator.userActivation && !navigator.userActivation.isActive) return;
      try {
        await navigator.share({ files: [file] });
        if (!active.signal.aborted) setPrepared(null);
      } catch (error) {
        if (error.name === "NotAllowedError" && !wasPrepared) return;
        if (error.name === "AbortError") { if (!active.signal.aborted) setPrepared(null); return; }
        throw error;
      }
    } catch (error) {
      if (!active.signal.aborted) {
        setPrepared(null);
        shareUnavailable(error.message || "Не удалось поделиться файлом");
      }
    } finally {
      if (!active.signal.aborted) setBusy(false);
    }
  };
  return (
    <div class="chat-attachment-actions">
      {requiresShareForDownload
        ? <button class="chat-media-download" type="button" disabled={busy()} onClick={share}
            aria-label={busy() ? "Подготовка файла" : prepared() ? "Сохранить / поделиться" : buttonLabel()}
            title={buttonLabel()}>
            <Share size={18} />
            <Show when={!options.compact || busy() || prepared()}>
              <span>{busy() ? "Подготовка…" : prepared() ? "Сохранить / поделиться" : options.label || "Сохранить"}</span>
            </Show>
          </button>
        : <a class="chat-media-download" href={downloadUrl()} download={options.fileName}
            aria-label={buttonLabel()} title={buttonLabel()}>
            <Download size={18} />
            <Show when={!options.compact}><span>{options.label || "Скачать"}</span></Show>
          </a>}
      <Show when={requiresShareForDownload && fallback()}>
        <button class="chat-media-download" type="button" onClick={copyLink}>
          {copied() ? "Ссылка скопирована" : "Скопировать ссылку для Safari"}
        </button>
      </Show>
      <Show when={!requiresShareForDownload && canOfferShare()}>
        <button type="button" class="chat-media-share" onClick={share} disabled={busy()}
          aria-label={shareLabel()} title={prepared() ? "Файл готов. Нажмите, чтобы поделиться" : shareLabel()}
          aria-busy={busy()}>
          <Share size={18} />
          <Show when={busy() || prepared()}>
            <span>{busy() ? "Подготовка…" : "Поделиться"}</span>
          </Show>
        </button>
      </Show>
    </div>
  );
}
