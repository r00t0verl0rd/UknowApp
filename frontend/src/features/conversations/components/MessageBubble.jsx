import { createSignal, createMemo, createUniqueId, Show } from "solid-js";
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
import { getDeliveryOverview, getDeliveryParticipantOverview, hasInternalDeliveryError } from "../services/deliveryPresentation.js";
import AutoFitText from "./AutoFitText.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import { messageMediaUrl } from "../services/conversationsApi.js";
import CachedChatImage from "./CachedChatImage.jsx";
import DeferredVideoPlayer from "./DeferredVideoPlayer.jsx";
import MessageLinkPreview from "./MessageLinkPreview.jsx";
import ImageViewer from "./ImageViewer.jsx";
import { attachmentKind, viewerType } from "../services/attachmentViewer.js";
import { AttachmentDownloadLink } from "./AttachmentDownload.jsx";
import { originalDownloadUrl, nativeDownloadTarget } from "../services/originalDownloadUrl.js";
import AttachmentPreview, { attachmentFormat } from "./AttachmentPreview.jsx";

// Высоты декоративной звуковой волны общие для всех плееров — не создаём массив при каждом рендере.
const AUDIO_WAVE_BARS = [
  4, 7, 10, 6, 13, 8, 15, 10, 6, 12, 17, 9, 5, 13, 8, 16, 11, 6, 14, 9, 17, 7, 12, 5, 15, 9, 13, 6, 11, 16, 8,
  12, 5, 14, 9, 7,
];
// Playback belongs to the single native player in the attachment viewer.
function AudioPreview() {
  return <div class="chat-audio-player" aria-hidden="true">
    <span class="chat-audio-play"><Play size={17} fill="currentColor" /></span>
    <div class="chat-audio-track">
      <div class="chat-audio-wave">
        {AUDIO_WAVE_BARS.map(height => <span style={{ height: height + "px" }} />)}
      </div>
    </div>
  </div>;
}
function MessageBubble(options) {
  const deliveryPopoverId = createUniqueId();
  const [viewerOpen, setViewerOpen] = createSignal(null);
  let bubble;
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
  const viewerItems = () => (options.groupMessages?.() || [options.message])
    .filter(message => message.metadata?.media?.archive_status === "stored" && message.metadata.media.available !== false)
    .map(message => {
      const file = message.metadata.media;
      return { src: messageMediaUrl(message.id, options.personalChat), fileName: file.file_name ||
        (message.id === options.message.id ? fileName() : "Вложение"), size: file.file_size,
        mime: String(file.mime_type || "").toLowerCase(), type: viewerType(attachmentKind(message)) };
    });
  const openViewer = (extra = {}) => {
    if (viewerOpen()) return;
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
  const deliveryDetails = createMemo(() => {
    if (options.viewerRole !== "admin") return [];
    const metadata = options.message.metadata;
    // Internal personal chats have no external routes unless historical data records one.
    if (options.personalChat && !Object.keys(metadata?.messenger_deliveries || {}).length &&
      !metadata?.telegram_deliveries?.length && !metadata?.telegram_delivery_errors?.length) return [];
    return getDeliveryOverview(metadata);
  });
  const deliveryPeople = createMemo(() => deliveryDetails().length ? getDeliveryParticipantOverview(
    options.message.metadata, options.deliveryRecipients || [], options.message.sender_role,
    options.personalChat, options.message.sender,
  ) : []);
  const internalDeliveryError = () => hasInternalDeliveryError(options.message.delivery_status);
  const showDeliveryDetails = () => options.viewerRole === "admin" && (internalDeliveryError() || deliveryDetails().length > 0);
  const renderActions = () => (options.message.can_delete || showDeliveryDetails()) && (
        <div class="message-actions">
          {showDeliveryDetails() && (
            <IconButton
              type="button"
              size="compact"
              class="message-detail-btn"
              data-delivery-complete={!internalDeliveryError() && (deliveryPeople().length
                ? deliveryPeople().flatMap(person => person.rows)
                : deliveryDetails()).every(detail => detail.state === "delivered") ? "true" : "false"}
              popovertarget={deliveryPopoverId}
              aria-controls={deliveryPopoverId}
              aria-haspopup="dialog"
              title="Подробности внешней доставки"
              aria-label="Подробности внешней доставки"
            >
              <Info aria-hidden="true" />
            </IconButton>
          )}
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
        </div>
      );
  return (
    <div ref={bubble} class={"message " + options.message.sender_role + (options.grouped ? " chat-attachment-item" : hasAttachment() ? " chat-single-attachment" : "")} data-view-anchor={options.omitAnchor ? undefined : "message:" + options.message.id}>
      <div class="message-content">
        <div class="message-topline">
          <b data-chat-name-role={options.grouped ? undefined : options.message.sender_role}>
            <Show when={options.grouped} fallback={
              <AutoFitText text={options.message.sender} baseSize={13} minSize={11}>
                {options.message.sender}
              </AutoFitText>
            }>
              <a class="chat-attachment-filename chat-native-file-link" href={originalDownloadUrl(mediaUrl())}
                download={mediaUrl() ? fileName() : undefined} target={nativeDownloadTarget()} rel="noopener" title={media()?.file_name || label()}>{media()?.file_name || label()}</a>
            </Show>
          </b>
          <div class="message-tools">
            <Show when={!options.grouped}><time class="message-time">{formatMessageTime(options.message.created_at, options.nowMs)}</time></Show>
            {options.message.sender_role === options.viewerRole &&
              (options.viewerRole !== "admin" || options.personalChat) &&
              (() => {
                const status = options.message.delivery_status || "unknown";
                const read = Boolean(options.message.panel_read_at);
                const pending = status === "pending";
                const failed = status === "failed";
                const title = read
                  ? "Прочитано в UknowApp"
                  : failed
                    ? "Сообщение не доставлено"
                    : pending
                      ? "Отправлено из UknowApp"
                      : "Доставлено в UknowApp";
                const statusClass = read ? " is-read" : failed ? " is-failed" : "";
                return (
                  <span class={"message-read-status" + statusClass} title={title} aria-label={title}>
                    {failed ? <CircleX size={15} /> : pending ? <Check size={14} /> : <CheckCheck size={15} />}
                  </span>
                );
              })()}
            {renderActions()}
          </div>
        </div>
        {!options.grouped && options.message.text && <p>{textParts().map(part =>
          part.href ? <a class="chat-message-link" href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a> : part.text
        )}</p>}
        <Show when={!options.grouped && firstLink() && Number(options.message.id) > 0}>
          <MessageLinkPreview messageId={options.message.id} personal={options.personalChat} href={firstLink()} />
        </Show>
        <Show when={mediaUrl() && !options.grouped && media()?.file_name}>
          <a class="chat-attachment-filename chat-native-file-link" href={originalDownloadUrl(mediaUrl())} download={fileName()} target={nativeDownloadTarget()} rel="noopener" title={fileName()}>{fileName()}</a>
        </Show>
        {/* Keep existing media nodes when only read/delivery status changes. */}
        <Show when={hasAttachment()}>
          <div class="chat-attachment-visual">
        <Show when={mediaUrl() && kind() === "photo"}>
          <CachedChatImage cache={options.cache} chatKey={options.chatKey} messageId={options.message.id}
            src={mediaUrl()} alt={label()} width={media()?.width} height={media()?.height} tile={options.grouped}
             onOpen={() => openViewer()} />
        </Show>
        <Show when={mediaUrl() && ["voice", "audio"].includes(kind())}>
          <AudioPreview />
        </Show>
        <Show when={mediaUrl() && isVideo()}>
          <DeferredVideoPlayer src={mediaUrl()} circular={kind() === "video_note"} />
        </Show>
        <Show when={mediaUrl() && (isAudio() || isVideo())}>
          <a role="button" class="chat-media-open chat-native-file-link" href={originalDownloadUrl(mediaUrl())}
            download={fileName()} target={nativeDownloadTarget()} rel="noopener" aria-label={"Открыть файл: " + fileName()}
            onTouchStart={mediaTouchStart} onTouchEnd={mediaTouchEnd} onTouchCancel={mediaTouchEnd} onContextMenu={mediaContextMenu}
            onClick={event => openMedia(event, isAudio())}
            onKeyDown={event => { if (event.key === " ") openMedia(event, isAudio()); }} />
          <Show when={isVideo()}>
            <a role="button" class="chat-media-open-play chat-native-file-link" href={originalDownloadUrl(mediaUrl())}
              download={fileName()} target={nativeDownloadTarget()} rel="noopener" aria-label={"Воспроизвести видео: " + fileName()}
              onTouchStart={mediaTouchStart} onTouchEnd={mediaTouchEnd} onTouchCancel={mediaTouchEnd} onContextMenu={mediaContextMenu}
              onClick={event => openMedia(event, true)}
              onKeyDown={event => { if (event.key === " ") openMedia(event, true); }}><Play size={24} fill="currentColor" /></a>
          </Show>
        </Show>
        <Show when={mediaUrl() && isDocument()}>
          <AttachmentPreview src={mediaUrl()} fileName={fileName()} format={fileFormat()}
            size={media()?.file_size} onOpen={thumbnail => openViewer({ thumbnail })} />
        </Show>
        {!mediaUrl() &&
          ["too_large_for_telegram_download", "download_failed"].includes(media()?.archive_status) && (
            <small class="chat-media-status">
              {media().archive_status === "too_large_for_telegram_download"
                ? "Файл больше 20 МБ: Telegram не позволяет сохранить копию для веб-панели. Оригинал остаётся в исходном чате Telegram."
                : "Не удалось сохранить копию вложения. Проверьте оригинал в исходном чате."}
            </small>
          )}
        {unavailable() && <small class="chat-media-status">Вложение недоступно</small>}
          </div>
        </Show>
        {/* Always preserve access to the original, including codecs the browser cannot play. */}
        <Show when={mediaUrl()}>
          <div class="chat-attachment-footer">
            <AttachmentDownloadLink src={mediaUrl()} fileName={fileName()} size={media()?.file_size} compact onError={options.onError} />
          </div>
        </Show>
        <Show when={options.grouped && !mediaUrl()}>
          <div class="chat-attachment-footer" aria-hidden="true" />
        </Show>
        <Show when={viewerOpen() && mediaUrl()}>
          <ImageViewer src={mediaUrl()} fileName={fileName()} size={media()?.file_size}
            items={viewerItems()} initial={viewerOpen()} onError={options.onError}
            onClose={() => setViewerOpen(null)} />
        </Show>
      </div>
      {showDeliveryDetails() && (
        <section
          id={deliveryPopoverId}
          popover="auto"
          class="message-delivery-popover"
          role="dialog"
          aria-label="Подробности внешней доставки"
        >
          <div class="message-delivery-popover-heading">
            <h3>Статус отправки</h3>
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
            {deliveryPeople().map(person => (
              <li class="message-delivery-person">
                <strong data-chat-name-role={person.role}>{person.name}</strong>
                {person.sender
                  ? <span class="delivery-state sender">Отправитель</span>
                  : <span class="delivery-state recipient">Получатель</span>}
              </li>
            ))}
            <Show when={internalDeliveryError()}>
              <li>
                <strong>UknowApp</strong>
                <span class="delivery-state failed">Не доставлено</span>
              </li>
            </Show>
            {deliveryPeople().length ? deliveryPeople().flatMap(person => person.rows.map(group => (
              <li>
                <strong>{group.channel}{deliveryPeople().filter(item => item.rows.length).length > 1 ? " · " + person.name : ""}</strong>
                <span class={"delivery-state external " + group.state}>{group.label}</span>
              </li>
            ))) : deliveryDetails().map(group => (
              <li>
                <strong>{group.channel}</strong>
                <span class={"delivery-state external " + group.state}>{group.label}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
export default MessageBubble;
