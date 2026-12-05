import { createSignal, createEffect, Show } from "solid-js";
import { registerFileMenu } from "../services/fileMenuGestures.js";
import { IconDownload as Download, IconShare2, IconShareApple, IconClock3 as Clock } from "../../../shared/components/Icons.jsx";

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
  const [preparing, setPreparing] = createSignal(false);
  const [prepared, setPrepared] = createSignal(null);
  const [fallback, setFallback] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  let controller = new AbortController();
  let request = null, menu, retryMenu;
  createEffect(() => [options.src, options.version], () => {
    controller.abort();
    const active = controller = new AbortController();
    request = null;
    setPrepared(null);
    if (retryMenu?.matches(":popover-open")) retryMenu.hidePopover();
    setBusy(false);
    setPreparing(false);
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
  const retryShare = () => {
    // Web Share needs a fresh trusted gesture. Never signal success before it opens.
    if (retryMenu?.showPopover) {
      if (!retryMenu.matches(":popover-open")) retryMenu.showPopover();
    } else showError("Файл готов. Нажмите «Поделиться» ещё раз.");
  };
  const share = async (fromHold = false) => {
    if (busy()) return;
    if (!canOfferShare()) {
      shareUnavailable("Передача файла через системное меню недоступна");
      return;
    }
    const active = controller;
    if (retryMenu?.matches(":popover-open")) retryMenu.hidePopover();
    setBusy(true);
    setPreparing(!prepared());
    try {
      const file = prepared() || await getFile();
      if (!active.signal.aborted) setPreparing(false);
      if (active.signal.aborted) return;
      // A hold opens the same native share sheet as the explicit button.
      // If the user dismissed the fallback while bytes were loading, do not
      // surprise them with a delayed system dialog.
      if (fromHold === true && !menu?.matches(":popover-open")) return;
      if (!navigator.canShare({ files: [file] })) {
        if (fromHold === true) { setPrepared(null); if (requiresShareForDownload) setFallback(true); return; }
        throw new Error("Формат не поддерживается системным меню");
      }
      // The first user gesture may expire on a slow connection. Keep the
      // original ready for a second tap without moving or relabeling controls.
      if (navigator.userActivation && !navigator.userActivation.isActive) {
        if (fromHold !== true) retryShare();
        return;
      }
      try {
        await navigator.share({ files: [file] });
        if (!active.signal.aborted) { setPrepared(null); if (fromHold === true) closeMenu(); }
      } catch (error) {
        if (error.name === "NotAllowedError") { if (fromHold !== true) retryShare(); return; }
        if (error.name === "AbortError") {
          if (!active.signal.aborted) { setPrepared(null); if (fromHold === true) closeMenu(); }
          return;
        }
        throw error;
      }
    } catch (error) {
      if (!active.signal.aborted) {
        setPrepared(null);
        if (fromHold === true) {
          if (requiresShareForDownload) setFallback(true);
          return;
        }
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
  const closeMenu = () => { if (menu?.matches(":popover-open")) menu.hidePopover(); };
  const nativeSave = () => {
    if (canOfferShare() && navigator.userActivation?.isActive !== false) void share(true);
  };
  const saveFromMenu = () => {
    // Keep the fallback open until the native action succeeds or is canceled.
    void share(true);
  };
  // Bind after the Show branch has mounted its popover. The shared document
  // dispatcher resolves ownership from the actual event target, not a
  // potentially detached ancestor at component construction time.
  createEffect(() => [options.context, options.src], ([enabled]) => {
    if (!enabled) return;
    let disposed = false, unregister;
    queueMicrotask(() => {
      if (!disposed && typeof menu?.showPopover === "function") {
        unregister = registerFileMenu(menu, warm, nativeSave);
      }
    });
    return () => {
      disposed = true;
      unregister?.();
      closeMenu();
    };
  });

  return (
    <div class={options.contextOnly ? "chat-attachment-context" : "chat-attachment-actions"}>
      <Show when={!options.contextOnly}>
      {requiresShareForDownload
        ? <button class="chat-media-download" type="button" onPointerDown={warm} onClick={share}
            aria-label={buttonLabel()} aria-busy={preparing()}
            data-share-preparing={preparing() ? "true" : undefined}
            title={buttonLabel()}>
            <Show when={preparing()} fallback={<Share size={18} />}><span class="chat-share-progress" aria-hidden="true"><Clock size={12} /></span></Show>
            <Show when={!options.compact}><span>{options.label || "Сохранить"}</span></Show>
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
        <button type="button" class="chat-media-share" onPointerDown={warm} onClick={share}
          aria-label={shareLabel()} title={shareLabel()}
          aria-busy={preparing()}
          data-share-preparing={preparing() ? "true" : undefined}>
          <Show when={preparing()} fallback={<Share size={18} />}><span class="chat-share-progress" aria-hidden="true"><Clock size={12} /></span></Show>
        </button>
      </Show>
      </Show>
      <Show when={canOfferShare() && typeof HTMLElement.prototype.showPopover === "function"}>
        <div ref={retryMenu} class="chat-share-confirm" popover="auto" role="dialog" aria-label="Файл готов к отправке">
          <button type="button" class="chat-media-share" onClick={share}>
            <Share size={18} /> {requiresShareForDownload ? "Сохранить файл" : "Поделиться файлом"}
          </button>
        </div>
      </Show>
      <Show when={options.context && typeof HTMLElement.prototype.showPopover === "function"}>
        <div ref={menu} class="chat-file-menu" popover="manual" role="dialog" aria-label="Действия с файлом">
          <strong title={options.fileName}>{options.fileName}</strong>
          {requiresShareForDownload
            ? <button type="button" onClick={saveFromMenu} disabled={busy()} aria-busy={preparing()}>
                <Show when={preparing()} fallback={<Share size={18} />}><span class="chat-share-progress" aria-hidden="true"><Clock size={12} /></span></Show>
                Сохранить файл
              </button>
            : <a href={downloadUrl()} download={options.fileName} onClick={closeMenu}><Download size={18} /> Скачать файл</a>}
          <Show when={!requiresShareForDownload && canOfferShare()}>
            <button type="button" onClick={saveFromMenu} disabled={busy()} aria-busy={preparing()}>
              <Show when={preparing()} fallback={<Share size={18} />}><span class="chat-share-progress" aria-hidden="true"><Clock size={12} /></span></Show>
              {appleTouch() ? "Сохранить / поделиться" : "Поделиться файлом"}
            </button>
          </Show>
          <Show when={requiresShareForDownload && (fallback() || !canOfferShare())}>
            <a href={downloadUrl()} download={options.fileName} target="_blank" rel="noopener" onClick={closeMenu}><Download size={18} /> Скачать оригинал</a>
            <button type="button" onClick={() => { closeMenu(); void copyLink(); }}>Скопировать ссылку для Safari</button>
          </Show>
        </div>
      </Show>
    </div>
  );
}
