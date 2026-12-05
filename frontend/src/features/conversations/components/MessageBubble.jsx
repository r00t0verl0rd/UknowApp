import { createSignal, createEffect, createMemo, createUniqueId, Show } from "solid-js";
import {
  IconTrash2 as Trash2,
  IconInfo as Info,
  IconX as X,
  IconCheck as Check,
  IconCheckCheck as CheckCheck,
  IconCircleX as CircleX,
  IconPlay as Play,
  IconPause as Pause,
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
import { originalDownloadUrl } from "../services/originalDownloadUrl.js";
import AttachmentPreview, { attachmentFormat, formatFileSize } from "./AttachmentPreview.jsx";

// Высоты декоративной звуковой волны общие для всех плееров — не создаём массив при каждом рендере.
const AUDIO_WAVE_BARS = [
  4, 7, 10, 6, 13, 8, 15, 10, 6, 12, 17, 9, 5, 13, 8, 16, 11, 6, 14, 9, 17, 7, 12, 5, 15, 9, 13, 6, 11, 16, 8,
  12, 5, 14, 9, 7,
];
function formatAudioTime(value) {
  if (!Number.isFinite(value) || value < 0) return "0:00";
  const minutes = Math.floor(value / 60);
  const seconds = Math.floor(value % 60)
    .toString()
    .padStart(2, "0");
  return minutes + ":" + seconds;
}
// Создаём аудиоплеер незадолго до появления на экране.
const pendingPlayers = new WeakMap();
let playerObserver;
function DeferredAudioPlayer(options) {
  let placeholder;
  const [ready, setReady] = createSignal(false);
  createEffect(() => [], () => {
    if (typeof IntersectionObserver !== "function") {
      setReady(true);
      return;
    }
    playerObserver ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        playerObserver.unobserve(entry.target);
        pendingPlayers.get(entry.target)?.(true);
        pendingPlayers.delete(entry.target);
      }
    }, { rootMargin: "400px", scrollMargin: "400px" });
    const element = placeholder;
    pendingPlayers.set(element, setReady);
    playerObserver.observe(element);
    return () => {
      playerObserver.unobserve(element);
      pendingPlayers.delete(element);
    };
  });
  return () => ready()
    ? <ChatAudioPlayer src={options.src} label={options.label} previewOnly={options.previewOnly} />
    : <div ref={placeholder} class="chat-audio-player chat-audio-placeholder" />;
}
function ChatAudioPlayer(options) {
  let audioRef = null;
  const [playing, setPlaying] = createSignal(false);
  const [currentTime, setCurrentTime] = createSignal(0);
  const [duration, setDuration] = createSignal(0);
  createEffect(
    () => [options.src],
    () => {
      setPlaying(false);
      setCurrentTime(0);
      setDuration(0);
    },
  );
  createEffect(() => [options.previewOnly], ([previewOnly]) => {
    if (previewOnly) audioRef?.pause();
  });
  const togglePlayback = async () => {
    const audio = audioRef;
    if (!audio) return;
    if (audio.paused) {
      try {
        await audio.play();
      } catch {
        setPlaying(false);
      }
    } else {
      audio.pause();
    }
  };
  const progress = () => (duration() > 0 ? Math.min(100, (currentTime() / duration()) * 100) : 0);
  return (
    <div class={"chat-audio-player" + (playing() ? " is-playing" : "")} inert={options.previewOnly}>
      <audio
        ref={audioRef}
        class="chat-audio-native"
        src={options.src}
        preload="none"
        onLoadedMetadata={(event) =>
          setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)
        }
        onDurationChange={(event) =>
          setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)
        }
        onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setCurrentTime(0);
        }}
      />
      <button
        class="btn primary chat-audio-play"
        type="button"
        onClick={togglePlayback}
        aria-label={playing() ? "Приостановить аудио" : "Воспроизвести аудио"}
      >
        {playing() ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}
      </button>
      <div class="chat-audio-track">
        <div class="chat-audio-wave" aria-hidden="true">
          {AUDIO_WAVE_BARS.map((height, index) => (
            <span
              class={((index + 1) / AUDIO_WAVE_BARS.length) * 100 <= progress() ? "is-progress" : ""}
              style={{
                height: height + "px",
                "--bar-index": index,
              }}
            />
          ))}
        </div>
        <input
          class="chat-audio-seek"
          type="range"
          min="0"
          max={duration() || 0}
          step="0.1"
          value={Math.min(currentTime(), duration() || 0)}
          disabled={!duration()}
          onInput={(event) => {
            const nextTime = Number(event.target.value);
            if (audioRef) {
              audioRef.currentTime = nextTime;
              setCurrentTime(nextTime);
            }
          }}
          aria-label={"Позиция аудио: " + options.label}
        />
        <div class="chat-audio-time">
          <span>{formatAudioTime(currentTime())}</span>
          <span>{formatAudioTime(duration())}</span>
        </div>
      </div>
    </div>
  );
}
function MessageBubble(options) {
  const deliveryPopoverId = createUniqueId();
  const [viewerOpen, setViewerOpen] = createSignal(null);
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
  const openViewer = (extra = {}) => setViewerOpen(extra);
  const openMedia = (event, play = false) => openViewer({
    play, poster: event.currentTarget.parentElement.querySelector("video")?.poster || "",
  });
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
    options.personalChat,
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
    <div class={"message " + options.message.sender_role + (options.grouped ? " chat-attachment-item" : hasAttachment() ? " chat-single-attachment" : "")} data-view-anchor={options.omitAnchor ? undefined : "message:" + options.message.id}>
      <div class="message-content">
        <div class="message-topline">
          <b data-chat-name-role={options.grouped ? undefined : options.message.sender_role}>
            <Show when={options.grouped} fallback={
              <AutoFitText text={options.message.sender} baseSize={13} minSize={11}>
                {options.message.sender}
              </AutoFitText>
            }>
              <a class="chat-attachment-filename chat-native-file-link" href={originalDownloadUrl(mediaUrl())}
                download={mediaUrl() ? fileName() : undefined} title={media()?.file_name || label()}>{media()?.file_name || label()}</a>
            </Show>
          </b>
          <div class="message-tools">
            <Show when={options.mobileAttachments && mediaUrl() && kind() !== "photo"}>
              <AttachmentDownloadLink src={mediaUrl()} fileName={fileName()} compact />
            </Show>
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
            {options.grouped && renderActions()}
          </div>
        </div>
        {!options.grouped && options.message.text && <p>{textParts().map(part =>
          part.href ? <a class="chat-message-link" href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a> : part.text
        )}</p>}
        <Show when={!options.grouped && firstLink() && Number(options.message.id) > 0}>
          <MessageLinkPreview messageId={options.message.id} personal={options.personalChat} href={firstLink()} />
        </Show>
        <Show when={mediaUrl() && !options.grouped && media()?.file_name}>
          <a class="chat-attachment-filename chat-native-file-link" href={originalDownloadUrl(mediaUrl())} download={fileName()} title={fileName()}>{fileName()}</a>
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
          <DeferredAudioPlayer src={mediaUrl()} label={label()} previewOnly={true} />
        </Show>
        <Show when={mediaUrl() && isVideo()}>
          <DeferredVideoPlayer src={mediaUrl()} label={label()} circular={kind() === "video_note"} previewOnly={true} />
        </Show>
        <Show when={mediaUrl() && (isAudio() || isVideo())}>
          <a role="button" class="chat-media-open chat-native-file-link" href={originalDownloadUrl(mediaUrl())}
            download={fileName()} aria-label={"Открыть файл: " + fileName()}
            onClick={event => { event.preventDefault(); openMedia(event); }}
            onKeyDown={event => { if (event.key === " ") { event.preventDefault(); openMedia(event); } }} />
          <Show when={isVideo()}>
            <a role="button" class="chat-media-open-play chat-native-file-link" href={originalDownloadUrl(mediaUrl())}
              download={fileName()} aria-label={"Воспроизвести видео: " + fileName()}
              onClick={event => { event.preventDefault(); openMedia(event, true); }}
              onKeyDown={event => { if (event.key === " ") { event.preventDefault(); openMedia(event, true); } }}><Play size={24} fill="currentColor" /></a>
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
        <Show when={mediaUrl() && !options.mobileAttachments}>
          <div class="chat-attachment-footer">
            <small class="chat-attachment-size">{formatFileSize(media()?.file_size)}</small>
            <AttachmentDownloadLink src={mediaUrl()} fileName={fileName()} compact />
          </div>
        </Show>
        <Show when={options.grouped && !mediaUrl() && !options.mobileAttachments}>
          <div class="chat-attachment-footer" aria-hidden="true" />
        </Show>
        <Show when={viewerOpen() && mediaUrl()}>
          <ImageViewer src={mediaUrl()} fileName={fileName()} size={media()?.file_size}
            items={viewerItems()} initial={viewerOpen()} onError={options.onError}
            onClose={() => setViewerOpen(null)} />
        </Show>
      </div>
      {!options.grouped && renderActions()}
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
            <Show when={internalDeliveryError()}>
              <li>
                <strong>UknowApp</strong>
                <span class="delivery-state failed">Не доставлено</span>
              </li>
            </Show>
            {deliveryPeople().length ? deliveryPeople().map(person => (
              <>
                <li class="message-delivery-person">
                  <strong data-chat-name-role={person.role}>{person.name}</strong>
                  {person.sender && <span class="delivery-state sender">Отправитель</span>}
                </li>
                {person.rows.map(group => (
                  <li>
                    <strong>{group.channel}</strong>
                    <span class={"delivery-state external " + group.state}>{group.label}</span>
                  </li>
                ))}
              </>
            )) : deliveryDetails().map(group => (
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
