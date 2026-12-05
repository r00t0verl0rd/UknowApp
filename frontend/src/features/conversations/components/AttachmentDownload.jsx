import { createSignal, createEffect, Show } from "solid-js";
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
  let request = null, actionRoot, menu, retryMenu;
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
  const share = async () => {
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
      if (!navigator.canShare({ files: [file] })) throw new Error("Формат не поддерживается системным меню");
      // The first user gesture may expire on a slow connection. Keep the
      // original ready for a second tap without moving or relabeling controls.
      if (navigator.userActivation && !navigator.userActivation.isActive) { retryShare(); return; }
      try {
        await navigator.share({ files: [file] });
        if (!active.signal.aborted) setPrepared(null);
      } catch (error) {
        if (error.name === "NotAllowedError") { retryShare(); return; }
        if (error.name === "AbortError") { if (!active.signal.aborted) setPrepared(null); return; }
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
  const closeMenu = () => { if (menu?.matches(":popover-open")) menu.hidePopover(); };
  // Keep the OS image/video context menu and player controls untouched. For
  // other attachments, a single native popover supplies equivalent file actions.
  createEffect(() => [options.context, options.src], ([enabled]) => {
    if (!enabled || typeof menu?.showPopover !== "function") return;
    const card = actionRoot.closest("dialog.chat-gallery-viewer") || actionRoot.closest(".message");
    if (!card) return;
    let timer, start, suppressUntil = 0;
    const cancel = () => { clearTimeout(timer); start = null; };
    const eligible = event => {
      // A scrollable text preview may receive the event on a text node or
      // nested SVG. Resolve the real DOM path before any descendant handler.
      const target = event.composedPath().find(node => node instanceof Element);
      if (!target) return false;
      // The fullscreen dialog is nested in its source message. Only its own
      // action controller handles the gesture, never the source card too.
      return (target.closest("dialog.chat-gallery-viewer") || target.closest(".message")) === card &&
        Boolean(target.closest(".chat-attachment-visual, .chat-attachment-filename, .chat-viewer-stage")) &&
        !target.closest(".chat-media-image, .chat-zoom-photo img, .chat-audio-seek, audio, a");
    };
    const open = (x, y) => {
      cancel();
      suppressUntil = performance.now() + 700;
      if (!menu.matches(":popover-open")) {
        menu.style.setProperty("--file-menu-x", Math.max(8, Math.min(x, innerWidth - 244)) + "px");
        menu.style.setProperty("--file-menu-y", Math.max(8, Math.min(y, innerHeight - 170)) + "px");
        menu.showPopover();
      }
      warm();
    };
    const down = event => {
      cancel();
      suppressUntil = 0;
      if (event.pointerType === "mouse" || !event.isPrimary || !eligible(event)) return;
      const { clientX: x, clientY: y, pointerId } = event;
      const video = event.target.closest("video[controls]");
      if (video && y > video.getBoundingClientRect().bottom - 64) return;
      start = { x, y, pointerId };
      timer = setTimeout(() => open(x, y), 450);
    };
    const move = event => {
      if (start && event.pointerId === start.pointerId &&
          Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancel();
    };
    const context = event => {
      if (!eligible(event)) return;
      event.preventDefault();
      open(event.clientX, event.clientY);
    };
    const click = event => {
      if (performance.now() < suppressUntil && eligible(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const key = event => {
      if (!(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) || !eligible(event)) return;
      event.preventDefault();
      const rect = event.target.getBoundingClientRect();
      open(rect.left, rect.bottom);
    };
    card.addEventListener("pointerdown", down);
    card.addEventListener("pointermove", move);
    card.addEventListener("pointerup", cancel);
    card.addEventListener("pointercancel", cancel);
    card.addEventListener("contextmenu", context, true);
    card.addEventListener("click", click, true);
    card.addEventListener("keydown", key);
    return () => {
      cancel();
      closeMenu();
      card.removeEventListener("pointerdown", down);
      card.removeEventListener("pointermove", move);
      card.removeEventListener("pointerup", cancel);
      card.removeEventListener("pointercancel", cancel);
      card.removeEventListener("contextmenu", context, true);
      card.removeEventListener("click", click, true);
      card.removeEventListener("keydown", key);
    };
  });
  return (
    <div ref={actionRoot} class={options.contextOnly ? "chat-attachment-context" : "chat-attachment-actions"}>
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
        <div ref={menu} class="chat-file-menu" popover="auto" role="dialog" aria-label="Действия с файлом">
          <strong title={options.fileName}>{options.fileName}</strong>
          {requiresShareForDownload
            ? <button type="button" onClick={() => { closeMenu(); void share(); }}><Share size={18} /> Сохранить файл</button>
            : <a href={downloadUrl()} download={options.fileName} onClick={closeMenu}><Download size={18} /> Скачать файл</a>}
          <Show when={!requiresShareForDownload && canOfferShare()}>
            <button type="button" onClick={() => { closeMenu(); void share(); }}><Share size={18} /> Поделиться файлом</button>
          </Show>
          <Show when={requiresShareForDownload && fallback()}>
            <button type="button" onClick={() => { closeMenu(); void copyLink(); }}>Скопировать ссылку для Safari</button>
          </Show>
        </div>
      </Show>
    </div>
  );
}
