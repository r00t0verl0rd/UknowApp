import { createSignal, createMemo, createUniqueId, createEffect, Show } from "solid-js";
import {
  IconTrash2 as Trash2,
  IconInfo as Info,
  IconX as X,
  IconCheck as Check,
  IconCheckCheck as CheckCheck,
  IconCircleX as CircleX,
  IconPlay as Play,
} from "../../../shared/components/Icons.jsx";
import { formatMessageTime } from "../services/formatMessageTime.js";
import { messageTextParts } from "../services/messageTextParts.js";
import { getMessageDeliverySummary, hasExternalDelivery, hasInternalDeliveryError, getReadReceiptState } from "../services/deliveryPresentation.js";
import FitText from "../../../shared/components/FitText.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import { messageMediaUrl } from "../services/conversationsApi.js";
import CachedChatImage from "./CachedChatImage.jsx";
import DeferredVideoPlayer from "./DeferredVideoPlayer.jsx";
import { startInlineAudio, startInlineVideo, stopActiveInlineVideo } from "../services/inlineVideo.js";
import { toggleAudio } from "../services/audioTransport.js";
import { AudioGlyphs, AudioTimeline } from "./AudioTransport.jsx";
import MessageLinkPreview from "./MessageLinkPreview.jsx";
import ImageViewer from "./ImageViewer.jsx";
import { AttachmentDownloadLink } from "./AttachmentDownload.jsx";
import { attachmentKind, viewerType, photoDisplayUrl, convertedImageExtension } from "../services/attachmentViewer.js";
import { attachmentLayoutRatio } from "../services/attachmentLayout.js";
import { originalDownloadUrl, nativeDownloadTarget } from "../services/originalDownloadUrl.js";
import AttachmentPreview, { attachmentFormat, formatFileSize } from "./AttachmentPreview.jsx";
import { formatUploadSpeed, formatUploadRemaining } from "../services/uploadPresentation.js";

function AttachmentUploadProgress(options) {
  const progress = () => options.message.local_upload_progress;
  const size = () => formatFileSize(options.message.metadata?.media?.file_size);
  const failed = () => options.message.local_send_state === "failed";
  const processing = () => progress()?.phase === "processing";
  const label = () => failed() ? "Отправка не завершена"
    : processing() ? "Обработка…" : progress() ? "Загрузка…" : "В очереди";
  return <div class="chat-upload-progress">
    <small class="chat-upload-heading">
      <span>{label()}</span>
      <Show when={!failed() && progress()?.percent != null}>
        <span>{progress().percent}%</span>
      </Show>
    </small>
    <Show when={size()}>
      <small class="chat-upload-details chat-upload-size">Размер: {size()}</small>
    </Show>
    <Show when={!failed()}>
      <Show when={!progress() || progress()?.percent != null}
        fallback={<progress max="100" aria-label="Загрузка файла" />}>
        <progress max="100" value={progress()?.percent ?? 0} aria-label="Загрузка файла" />
      </Show>
      <Show when={!processing()}>
        <small class="chat-upload-details">
          <span>{formatUploadSpeed(progress()?.speed)}</span>
          <span>Осталось: {formatUploadRemaining(progress()?.remaining)}</span>
        </small>
      </Show>
    </Show>
  </div>;
}

// The play surface is a real original-file link, like the video thumbnail.
function AudioPreview(options) {
  return <div class="chat-audio-player">
    <div class="chat-audio-track">
      <div class="chat-audio-wave chat-radial-audio" aria-hidden="true" />
      <a role="button" class="chat-media-open-play chat-audio-play chat-audio-center chat-native-file-link" href={originalDownloadUrl(options.src)}
        download={options.fileName} target={nativeDownloadTarget()} rel="noopener"
        aria-label={"Воспроизвести аудио: " + options.fileName}
        onTouchStart={options.onTouchStart} onTouchEnd={options.onTouchEnd}
        onTouchCancel={options.onTouchEnd} onContextMenu={options.onContextMenu}
        onClick={options.onPlay} onKeyDown={event => { if (event.key === " ") options.onPlay(event); }}>
        <AudioGlyphs />
      </a>
    </div>
    <AudioTimeline />
    {options.children}
  </div>;
}
// One native popover is shared by a standalone message or an attachment group.
export function DeliveryDetails(options) {
  const deliveryPopoverId = createUniqueId();
  const summary = createMemo(() => getMessageDeliverySummary(
    options.messages || [], options.participants || [], options.personalChat,
  ));
  return <Show when={options.viewerRole === "admin" && summary().visible}>
    <IconButton
              type="button"
              size="compact"
              class="message-detail-btn"
              popovertarget={deliveryPopoverId}
              aria-controls={deliveryPopoverId}
              aria-haspopup="dialog"
              title="Подробности внешней доставки"
              aria-label="Подробности внешней доставки"
            >
              <Info aria-hidden="true" />
            </IconButton>
    <section
          id={deliveryPopoverId}
          popover="auto"
          class="message-delivery-popover"
          role="dialog"
          aria-label="Подробности внешней доставки"
        >
          <div class="message-delivery-popover-heading">
            <h3>Статус отправки в мессенджеры</h3>
            <button
              type="button"
              class="message-delivery-popover-close"
              popovertarget={deliveryPopoverId}
              popovertargetaction="hide"
              aria-label="Закрыть подробности доставки"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          <ul class="message-delivery-summary">
            {summary().people.map(person => (
              <li class="message-delivery-person">
                <strong data-chat-name-role={person.role}>{person.name}</strong>
                {person.sender
                  ? <span class="delivery-state sender">Отправитель</span>
                  : <span class="delivery-state recipient">Получатель</span>}
              </li>
            ))}
            <Show when={summary().internalError}>
              <li>
                <strong>UknowSchool</strong>
                <span class="delivery-state failed">Не доставлено</span>
              </li>
            </Show>
            {summary().people.length ? summary().people.flatMap(person => person.rows.map(group => (
              <li>
                <strong>{group.channel}{summary().people.filter(item => item.rows.length).length > 1 ? " · " + person.name : ""}</strong>
                <span class={"delivery-state external " + group.state}>{group.label}</span>
              </li>
            ))) : summary().details.map(group => (
              <li>
                <strong>{group.channel}</strong>
                <span class={"delivery-state external " + group.state}>{group.label}</span>
              </li>
            ))}
          </ul>
        </section>
  </Show>;
}

// Use the browser's monotonic clock, not a component-local animation timeline.
// SVG coordinates avoid transform-origin/interpolation differences in WebKit.
// Even a remounted receipt draws the same clockwise phase on its first frame.
function AnimatedSendClock() {
  let hands;
  createEffect(() => [], () => {
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = null;
    const paint = () => {
      const angle = (performance.now() % 1400) * 2 * Math.PI / 1400;
      const x = 6 * Math.sin(angle), y = 6 * Math.cos(angle);
      hands.setAttribute("d", `M${12 + x} ${12 - y} L12 12 L${12 + y} ${12 + x}`);
      frame = requestAnimationFrame(paint);
    };
    const sync = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      if (motion.matches) hands.setAttribute("d", "M12 6V12H18");
      else paint();
    };
    motion.addEventListener("change", sync);
    sync();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      motion.removeEventListener("change", sync);
    };
  });
  return <svg class="lucide lucide-clock-3" width="15" height="15" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="10" />
    <path ref={hands} d="M12 6V12H18" />
  </svg>;
}

// The same receipt is used by ordinary messages and the outer group header.
export function MessageReadReceipt(options) {
  const status = createMemo(() => getReadReceiptState(options.messages || []));
  const local = createMemo(() => Boolean(options.messages?.some(message => message.local_send_job)));
  // The pending flag only changes at the batch boundary, never on a partial confirmation.
  const pending = createMemo(() => status() === "pending" && local());
  const visible = () => options.messages?.length > 0 &&
    options.messages[0].sender_role === options.viewerRole &&
    (local() || options.viewerRole !== "admin" || options.personalChat);
  const title = () => status() === "read" ? "Прочитано в UknowSchool"
    : status() === "failed" ? "Сообщение не доставлено"
    : status() === "pending" ? (local() ? "Отправляется" : "Отправлено из UknowSchool") : "Доставлено в UknowSchool";
  return <Show when={visible()}>
    <span class={"message-read-status" + (status() === "read" ? " is-read" : status() === "failed" ? " is-failed" : "")}
      title={title()} aria-label={title()}>
      <Show when={pending()} fallback={status() === "failed" ? <CircleX size={15} /> : status() === "pending" ? <Check size={14} /> : <CheckCheck size={15} />}>
        <AnimatedSendClock />
      </Show>
    </span>
  </Show>;
}

function MessageBubble(options) {
  const [viewerOpen, setViewerOpen] = createSignal(null);
  const [inlineActive, setInlineActive] = createSignal(false);
  const [inlineFailed, setInlineFailed] = createSignal(false);
  const [inlinePlaying, setInlinePlaying] = createSignal(false);
  let bubble, inlineHost, stopInline;
  // Freeze the metadata geometry across SSE updates. Converted photos can
  // correct the placeholder once their actual preview has decoded.
  const layoutRatio = attachmentLayoutRatio(options.message);
  const textParts = createMemo(() => messageTextParts(options.message.text || ""));
  const firstLink = createMemo(() => textParts().find(part => part.href)?.href || "");
  const media = () => options.message.metadata?.media;
  const mediaUrl = createMemo(() => media()?.archive_status === "stored" && media()?.available !== false
    ? messageMediaUrl(options.message.id, options.personalChat) : "");
  const hasAttachment = () => Boolean(media()) || [
    "photo", "video", "audio", "voice", "document", "animation", "sticker",
    "video_note", "animated_sticker", "video_sticker",
  ].includes(options.message.content_type);
  const unavailable = () => hasAttachment() && !mediaUrl();
  const sourceKind = () => media()?.kind || options.message.content_type;
  const mimeType = () => typeof media()?.mime_type === "string" ? media().mime_type.toLowerCase() : "";
  // Вложения мессенджеров могут содержать воспроизводимое медиа.
  const kind = createMemo(() => attachmentKind(options.message));
  const label = () =>
    ({
      voice: "Голосовое сообщение",
      video_note: "Видеокружок",
      photo: mimeType() === "image/gif" ? "GIF-анимация" : "Фотография",
      video:
        sourceKind() === "video_sticker"
          ? "Видео-стикер"
          : sourceKind() === "animation"
            ? "Анимация"
            : "Видео",
      audio: "Аудио",
      document: "Документ",
      sticker: "Стикер",
      animated_sticker: "Анимированный стикер",
      video_sticker: "Видео-стикер",
      animation: "Анимация",
    })[sourceKind()] || "Вложение";
  const fileName = () => media()?.file_name || label();
  const fileFormat = createMemo(() => attachmentFormat(fileName(), mimeType()));
  const isAudio = () => viewerType(kind()) === "audio";
  const isVideo = () => viewerType(kind()) === "video";
  const isDocument = () => viewerType(kind()) === "document";
  createEffect(() => [mediaUrl(), options.chatKey], () => {
    return () => stopInline?.();
  });
  const viewerItems = () => (options.groupMessages?.() || [options.message])
    .filter(message => message.metadata?.media?.archive_status === "stored" && message.metadata.media.available !== false)
    .map(message => {
      const file = message.metadata.media;
      return { src: messageMediaUrl(message.id, options.personalChat), fileName: file.file_name ||
        (message.id === options.message.id ? fileName() : "Вложение"), size: file.file_size,
        mime: String(file.mime_type || "").toLowerCase(), type: viewerType(attachmentKind(message)),
        ratio: attachmentLayoutRatio(message), senderRole: message.sender_role };
    });
  const openViewer = (extra = {}) => {
    if (viewerOpen()) return;
    stopActiveInlineVideo();
    setViewerOpen({ ...extra, releasePosition: options.holdPosition?.(bubble) });
  };
  // A real original-file anchor exposes WebKit's native long-press menu.
  // Never cancel touch/contextmenu; suppress only the trailing synthetic click.
  let touchAt = null, suppressUntil = 0;
  const mediaTouchStart = () => { touchAt = performance.now(); suppressUntil = 0; };
  const mediaTouchEnd = () => {
    if (touchAt !== null && performance.now() - touchAt >= 500) suppressUntil = performance.now() + 700;
    touchAt = null;
  };
  const mediaContextMenu = () => { suppressUntil = performance.now() + 700; };
  const openMedia = (event, play = false) => {
    event.preventDefault();
    if (event.type === "click" && event.detail !== 0 && performance.now() < suppressUntil) return;
    const visual = event.currentTarget.closest(".chat-attachment-visual");
    openViewer({ play, poster: visual?.querySelector(".chat-video-poster img")?.src || "",
      ratio: Number(visual?.querySelector(".chat-video-preview")?.style.getPropertyValue("--preview-ratio")) || 0 });
  };
  const playInline = event => {
    event.preventDefault();
    if (event.type === "click" && event.detail !== 0 && performance.now() < suppressUntil) return;
    if (inlineActive()) {
      if (isAudio()) toggleAudio(inlineHost?.querySelector("audio"));
      return;
    }
    if (!inlineHost || !mediaUrl()) return;
    const visual = event.currentTarget.closest(".chat-attachment-visual");
    setInlineFailed(false);
    setInlinePlaying(false);
    setInlineActive(true);
    const start = isAudio() ? startInlineAudio : startInlineVideo;
    stopInline = start(inlineHost, {
      src: mediaUrl(), fileName: fileName(),
      poster: visual?.querySelector(".chat-video-poster img")?.src || "",
      waveHost:visual?.querySelector(".chat-audio-wave"),
      onPlaybackChange: setInlinePlaying,
      onStop: () => { setInlineActive(false); setInlineFailed(false); setInlinePlaying(false); stopInline = undefined; },
      onError: () => setInlineFailed(true),
    });
  };
  const renderActions = () => (
        <>
          <Show when={!options.grouped && options.message.local_send_state === "failed"}>
            <button type="button" class="chat-send-retry" onClick={() => options.onRetry?.(options.message.local_send_job)}>Повторить</button>
          </Show>
          <Show when={!options.message.local_send_job && !options.grouped && options.viewerRole === "admin" &&
            (!options.personalChat || hasExternalDelivery(options.message.metadata) ||
              hasInternalDeliveryError(options.message.delivery_status))}>
            <DeliveryDetails messages={[options.message]} viewerRole={options.viewerRole}
              participants={options.deliveryRecipients} personalChat={options.personalChat} />
          </Show>
          <Show when={!options.grouped && mediaUrl()}>
            <AttachmentDownloadLink src={mediaUrl()} fileName={fileName()} compact senderRole={options.message.sender_role} />
          </Show>
          {options.message.can_delete && (
            <IconButton
              type="button"
              size="compact"
              class="message-delete-btn"
              onClick={() => options.onDelete?.(options.message)}
              title="Удалить своё сообщение у всех"
              aria-label="Удалить своё сообщение"
            >
              <Trash2 aria-hidden="true" />
            </IconButton>
          )}
        </>
      );
  return (
    <div ref={bubble} class={"message " + options.message.sender_role + (options.grouped ? " chat-attachment-item" : hasAttachment() ? " chat-single-attachment" : "") + (inlineActive() && isVideo() ? " is-inline-video-playing" : "")} data-view-anchor={options.omitAnchor ? undefined : "message:" + options.message.id}
      data-attachment-available={mediaUrl() ? "true" : undefined}
      style={{ "--card-layout-ratio": String(layoutRatio) }}>
      <div class="message-content">
        <Show when={!options.grouped || options.message.can_delete}>
        <div class="message-topline">
          <Show when={!options.grouped}>
            <b data-chat-name-role={options.message.sender_role}>
              <FitText text={options.message.sender}>
                {options.message.sender}
              </FitText>
            </b>
          </Show>
          <div class="message-tools">
            <Show when={!options.grouped}><time class="message-time">{formatMessageTime(options.message.created_at, options.nowMs)}</time></Show>
            <Show when={!options.grouped}>
              <MessageReadReceipt messages={[options.message]} viewerRole={options.viewerRole} personalChat={options.personalChat} />
            </Show>
            {renderActions()}
          </div>
        </div>
        </Show>
        {!options.grouped && options.message.text && <p>{textParts().map(part =>
          part.href ? <a class="chat-message-link" href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a> : part.text
        )}</p>}
        <Show when={!options.grouped && firstLink() && Number(options.message.id) > 0}>
          <MessageLinkPreview cache={options.cache} chatKey={options.chatKey} messageId={options.message.id} personal={options.personalChat} href={firstLink()} />
        </Show>
        {/* Keep existing media nodes when only read/delivery status changes. */}
        <Show when={hasAttachment()}>
          <div class={"chat-attachment-visual" + (inlineActive() ? (isAudio() ? " is-inline-audio-active" + (inlinePlaying() ? " is-inline-audio-playing" : "") : " is-inline-video-active") : "")}>
        <Show when={mediaUrl() && kind() === "photo"}>
          <CachedChatImage cache={options.cache} chatKey={options.chatKey} messageId={options.message.id}
            src={photoDisplayUrl(mediaUrl(), fileName(), mimeType())} alt="Фотография" width={media()?.width} height={media()?.height} tile={true}
            useDecodedLayout={Boolean(convertedImageExtension(fileName(), mimeType()))}
             onOpen={() => openViewer()} />
        </Show>
        <Show when={mediaUrl() && isAudio()}>
          <AudioPreview src={mediaUrl()} fileName={fileName()} onPlay={playInline}
            onTouchStart={mediaTouchStart} onTouchEnd={mediaTouchEnd} onContextMenu={mediaContextMenu}>
            <div class="chat-inline-audio-layer">
              <div ref={inlineHost} class="chat-inline-audio-stage" />
              <Show when={inlineActive() && inlineFailed()}>
                <button type="button" class="chat-inline-audio-error" onClick={() => {
                  stopInline?.();
                  openViewer();
                }}>Аудио недоступно. Открыть файл</button>
              </Show>
            </div>
          </AudioPreview>
        </Show>
        <Show when={mediaUrl() && isVideo()}>
          <DeferredVideoPlayer src={mediaUrl()} circular={kind() === "video_note"} />
          <div class="chat-inline-video-layer">
            <div ref={inlineHost} class="chat-inline-video-stage" />
            <Show when={inlineActive() && inlineFailed()}>
              <small class="chat-inline-video-error" role="status">Видео недоступно. Откройте оригинал.</small>
            </Show>
          </div>
        </Show>
        <Show when={mediaUrl() && (isAudio() || isVideo())}>
          <a role="button" class="chat-media-open chat-native-file-link" href={originalDownloadUrl(mediaUrl())}
            download={fileName()} target={nativeDownloadTarget()} rel="noopener" aria-label={"Открыть файл: " + fileName()}
            onTouchStart={mediaTouchStart} onTouchEnd={mediaTouchEnd} onTouchCancel={mediaTouchEnd} onContextMenu={mediaContextMenu}
            onClick={event => openMedia(event)}
            onKeyDown={event => { if (event.key === " ") openMedia(event); }} />
          <Show when={isVideo()}>
            <a role="button" class="chat-media-open-play chat-native-file-link" href={originalDownloadUrl(mediaUrl())}
              download={fileName()} target={nativeDownloadTarget()} rel="noopener" aria-label={"Воспроизвести видео: " + fileName()}
              onTouchStart={mediaTouchStart} onTouchEnd={mediaTouchEnd} onTouchCancel={mediaTouchEnd} onContextMenu={mediaContextMenu}
              onClick={playInline}
              onKeyDown={event => { if (event.key === " ") playInline(event); }}><Play size={24} fill="currentColor" /></a>
          </Show>
        </Show>
        <Show when={mediaUrl() && isDocument()}>
          <AttachmentPreview src={mediaUrl()} fileName={fileName()} format={fileFormat()}
            size={media()?.file_size} onOpen={() => openViewer()} />
        </Show>
        {!mediaUrl() &&
          ["too_large_for_telegram_download", "download_failed"].includes(media()?.archive_status) && (
            <small class="chat-media-status">
              {media().archive_status === "too_large_for_telegram_download"
                ? "Файл больше 20 МБ: Telegram не позволяет сохранить копию для веб-панели. Оригинал остаётся в исходном чате Telegram."
                : "Не удалось сохранить копию вложения. Проверьте оригинал в исходном чате."}
            </small>
          )}
        <Show when={options.message.local_send_job}>
          <div class="chat-pending-attachment">
            <Show when={options.message.local_preview}>
              <img src={options.message.local_preview} alt={fileName()} />
            </Show>
            <span><FitText text={fileName()}>{fileName()}</FitText></span>
            <AttachmentUploadProgress message={options.message} />
          </div>
        </Show>
        {unavailable() && !options.message.local_send_job && <small class="chat-media-status">Вложение недоступно</small>}
          </div>
        </Show>
        <Show when={viewerOpen() && mediaUrl()}>
          <ImageViewer src={mediaUrl()} fileName={fileName()} size={media()?.file_size} senderRole={options.message.sender_role}
            items={viewerItems()} initial={viewerOpen()}
            onClose={() => setViewerOpen(null)} />
        </Show>
      </div>

    </div>
  );
}
export default MessageBubble;
