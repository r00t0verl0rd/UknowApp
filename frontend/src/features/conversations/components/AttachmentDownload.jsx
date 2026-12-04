import { createSignal, onCleanup } from "solid-js";

const SHARE_LIMIT = 32 * 1024 * 1024;
const iosStandalone = () => navigator.standalone === true ||
  (matchMedia("(display-mode: standalone)").matches &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)));

export default function AttachmentDownload(options) {
  const [busy, setBusy] = createSignal(false);
  const [prepared, setPrepared] = createSignal(null);
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const downloadUrl = () => options.src + (options.src.includes("?") ? "&" : "?") + "download=true";
  const showError = message => options.onError?.(message);
  const share = async () => {
    if (busy()) return;
    if (!navigator.share || !navigator.canShare || !(options.size > 0 && options.size <= SHARE_LIMIT)) {
      showError("Откройте UknowApp в Safari для скачивания файла. Для фото также доступно долгое нажатие.");
      return;
    }
    setBusy(true);
    try {
      let file = prepared();
      if (!file) {
        const response = await fetch(downloadUrl(), { credentials: "include", signal: controller.signal });
        if (!response.ok) throw new Error("Не удалось получить файл");
        const blob = await response.blob();
        if (blob.size > SHARE_LIMIT) throw new Error("Файл слишком большой для системного меню");
        file = new File([blob], options.fileName, { type: blob.type });
        if (controller.signal.aborted) return;
        setPrepared(file);
      }
      if (!navigator.canShare({ files: [file] })) throw new Error("Формат не поддерживается системным меню");
      // A slow fetch may consume the transient activation. The next tap shares the prepared file.
      if (navigator.userActivation && !navigator.userActivation.isActive) return;
      try {
        await navigator.share({ files: [file] });
        setPrepared(null);
      } catch (error) {
        if (error.name === "NotAllowedError") return;
        if (error.name === "AbortError") { setPrepared(null); return; }
        throw error;
      }
    } catch (error) {
      setPrepared(null);
      if (!controller.signal.aborted) showError(error.message + ". Откройте UknowApp в Safari для скачивания.");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return iosStandalone()
    ? <button class="btn chat-media-download" type="button" disabled={busy()} onClick={share}>
        {busy() ? "Подготовка…" : prepared() ? "Сохранить / поделиться" : "Скачать файл: " + options.fileName}
      </button>
    : <a class="chat-media-download" href={downloadUrl()} download={options.fileName}>
        Скачать файл: {options.fileName}
      </a>;
}
