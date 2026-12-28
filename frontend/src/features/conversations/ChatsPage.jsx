import { For, Show } from "solid-js";
import { MAX_ATTACHMENTS, sortAddedFiles, groupVisibleMessages } from "./services/attachmentSelection.js";
import { createSignal, createEffect, createMemo } from "solid-js";
import {
  IconArrowLeft as ArrowLeft,
  IconMessageCircle as MessageCircle,
  IconEye as Eye,
  IconPaperclip as Paperclip,
  IconMic as Mic,
  IconStop as Stop,
  IconPlus as Plus,
  IconSearch as Search,
  IconSend as Send,
  IconTrash2 as Trash2,
  IconX as X,
} from "../../shared/components/Icons.jsx";
import { chatUnreadCount } from "../../shared/services/inboxState.js";
import { isUnreadIncoming } from "./services/messageState.js";
import { messageTextParts } from "./services/messageTextParts.js";
import MessageBubble, { DeliveryDetails, MessageReadReceipt } from "./components/MessageBubble.jsx";
import { AttachmentDownloadLink } from "./components/AttachmentDownload.jsx";
import { messageMediaUrl } from "./services/conversationsApi.js";
import { nextLocalMidnight, formatMessageTime, attachmentArchiveName } from "./services/formatMessageTime.js";
import EmptyState from "../../shared/components/EmptyState.jsx";
import CountBadge from "../../shared/components/CountBadge.jsx";
import IconButton from "../../shared/components/IconButton.jsx";
import PanelResizer from "../../shared/components/PanelResizer.jsx";
import ToolbarSelect from "../../shared/components/ToolbarSelect.jsx";
import AutoFitText from "./components/AutoFitText.jsx";
import { createVoiceRecorder } from "./state/createVoiceRecorder.js";
// Имена и стрелка остаются в одной строке.
function ParticipantHeading(props) {
  const title = () => props.student + " ↔ " + props.teacher;
  return (
    <b class="participant-dialog-title" title={title()} aria-label={title()}>
      <AutoFitText text={title()} baseSize={15}
        class="participant-heading-fit">
        <span data-chat-name-role="student">{props.student}</span>
        <span class="participant-dialog-arrow" aria-hidden="true">↔</span>
        <span data-chat-name-role="teacher">{props.teacher}</span>
      </AutoFitText>
    </b>
  );
}

export default function ChatsPage(options) {
  const [messageNowMs, setMessageNowMs] = createSignal(Date.now());
  const groupedMessages = createMemo(() => groupVisibleMessages(options.visibleMessages));
  const [draggingFiles, setDraggingFiles] = createSignal(false);
  const isFileDrag = event => Array.from(event.dataTransfer?.types || []).includes("Files");
  const addAttachments = files => {
    const limit = options.profile?.max_attachment_bytes;
    const accepted = [];
    const rejected = [];
    const empty = [];
    const overflow = [];
    const remaining = MAX_ATTACHMENTS - options.attachments.length;
    for (const file of sortAddedFiles(files)) {
      if (!file.size) {
        empty.push(file.name);
        continue;
      }
      if (limit && file.size > limit) {
        rejected.push(file.name);
        continue;
      }
      if (accepted.length >= remaining) { overflow.push(file.name); continue; }
      const id = globalThis.crypto?.randomUUID?.() ||
        Date.now().toString(36) + Math.random().toString(36).slice(2);
      accepted.push({ file, id });
    }
    if (accepted.length) options.setAttachments(current => [...current, ...accepted]);
    const errors = [];
    if (rejected.length) errors.push("Слишком большие файлы: " + rejected.join(", ") +
      ". Максимальный размер каждого вложения — " + limit / 1024 ** 2 + " МиБ");
    if (empty.length) errors.push("Пустые файлы: " + empty.join(", "));
    if (overflow.length) errors.push("До 13 файлов в сообщении. Не добавлены: " + overflow.join(", "));
    if (errors.length) options.setError(errors.join(". "));
  };
  createEffect(
    () => [options.selectedChat?.id, options.selectedChat?.type],
    () => { setDraggingFiles(false); },
  );

  createEffect(
    () => [options.selectedChat?.id, options.selectedChat?.type, options.profile?.role, options.visibleMessages, options.positionReady],
    () => {
      const chat = options.selectedChat;
      const viewport = options.messagesViewportRef.current;
      const role = options.profile?.role;
      if (!options.positionReady || !chat || !viewport || !role) return;
      const unread = new Set(options.visibleMessages
        .filter(message => isUnreadIncoming(message, chat, role))
        .map(message => Number(message.id))
        .filter(id => Number.isSafeInteger(id) && id > 0));
      if (!unread.size) return;

      const messageId = element => Number(element.dataset.viewAnchor.slice("message:".length));
      const visible = new Set();
      let retry;
      let disposed = false;
      const report = () => {
        if (!visible.size || document.visibilityState !== "visible" || !document.hasFocus()) return;
        clearTimeout(retry);
        Promise.resolve(options.acknowledgeVisible(chat, [...visible])).catch(() => {
          if (!disposed) retry = setTimeout(report, 2000);
        });
      };
      const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
          const id = messageId(entry.target);
          if (entry.isIntersecting && entry.intersectionRect.height > 0) visible.add(id);
          else visible.delete(id);
        }
        report();
      });
      for (const element of viewport.querySelectorAll('[data-view-anchor^="message:"]')) {
        if (unread.has(messageId(element))) observer.observe(element);
      }
      window.addEventListener("focus", report);
      document.addEventListener("visibilitychange", report);
      return () => {
        disposed = true;
        clearTimeout(retry);
        observer.disconnect();
        window.removeEventListener("focus", report);
        document.removeEventListener("visibilitychange", report);
      };
    },
  );

  // Один таймер обновляет даты всех сообщений в локальную полночь.
  createEffect(
    () => messageNowMs(),
    () => {
      const refresh = () => setMessageNowMs(Date.now());
      const timeout = window.setTimeout(
        refresh,
        Math.max(1, nextLocalMidnight(messageNowMs()) - Date.now()),
      );
      // После сна устройства или возвращения на вкладку сверяем локальное время.
      const refreshVisible = () => {
        if (document.visibilityState === "visible") refresh();
      };
      window.addEventListener("focus", refresh);
      document.addEventListener("visibilitychange", refreshVisible);
      return () => {
        window.clearTimeout(timeout);
        window.removeEventListener("focus", refresh);
        document.removeEventListener("visibilitychange", refreshVisible);
      };
    },
  );
  const deliveryRecipients = () => options.selectedChat.type === "personal"
    ? [options.selectedChat.participant].filter(Boolean)
    : [
      options.selectedChat.student && { ...options.selectedChat.student, role: "student" },
      options.selectedChat.teacher && { ...options.selectedChat.teacher, role: "teacher" },
    ].filter(Boolean);
  const renderBubble = (message, grouped = false, groupMessages, omitAnchor) => (
                  <MessageBubble
                    holdPosition={options.holdPosition}
                    message={message()}
                    cache={options.cache}
                    chatKey={selectedChatKey()}
                    onDelete={options.setDeleteMessageCandidate}
                    onRetry={options.retryPending}
                    viewerRole={options.profile?.role}
                    personalChat={options.selectedChat.type === "personal"}
                    deliveryRecipients={deliveryRecipients()}
                    nowMs={messageNowMs()}
                     grouped={grouped}
                     groupMessages={groupMessages}
                     omitAnchor={omitAnchor?.()}
                  />
  );
  function titleRole(chat) {
    if (chat.type === "personal") return options.profile?.role === "admin" ? chat.participant?.role : "admin";
    return options.profile?.role === "student" ? "teacher" : "student";
  }
  const unreadPersonalCount = () =>
    options.personalChats.reduce((total, chat) => total + (Number(chat.unread_count) || 0), 0);
  const selectedChatKey = () => {
    const chat = options.selectedChat;
    return chat ? (chat.type === "personal" ? "personal:" : "conversation:") + chat.id : null;
  };
  const recorder = createVoiceRecorder({
    scope: () => ((options.selectedChat?.type === "personal" && !options.selectedChat?.participant?.archived) || options.selectedChat?.status === "active") ? selectedChatKey() : null,
    maxBytes: () => options.profile?.max_attachment_bytes,
    onFile: file => addAttachments([file]),
    onError: message => options.setError(message),
  });
  const recordingTime = () => {
    const seconds = recorder.seconds();
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  };
  return (
    <>
      <section class="chat-list workspace-panel">
        <div class="chat-list-actions workspace-control-row">
          {options.profile?.permissions?.includes("dialogs.observe") && (
            <div
              class="chat-section-tabs ui-toolbar-control ui-toolbar-segmented"
              role="group"
              aria-label="Тип диалогов"
            >
              <button
                type="button"
                class={options.chatSection === "participants" ? "chat-section-tab ui-toolbar-tab is-current" : "chat-section-tab ui-toolbar-tab"}
                aria-pressed={options.chatSection === "participants" ? "true" : "false"}
                title="Чаты участников"
                onClick={() => {
                  options.setChatSection("participants");
                  options.setSelectedChat(null);
                  options.setMessages([]);
                }}
              >
                Участники
              </button>
              <button
                type="button"
                class={options.chatSection === "personal" ? "chat-section-tab ui-toolbar-tab is-current" : "chat-section-tab ui-toolbar-tab"}
                aria-pressed={options.chatSection === "personal" ? "true" : "false"}
                title="Личные диалоги"
                onClick={() => {
                  options.setChatSection("personal");
                  options.setChatFilter("all");
                  options.setSelectedChat(null);
                  options.setMessages([]);
                }}
              >
                Личные
                <CountBadge
                  value={unreadPersonalCount()}
                  unread={unreadPersonalCount() > 0}
                  label="непрочитанных личных сообщений"
                  hideWhenZero
                />
              </button>
            </div>
          )}
          {options.profile?.role === "admin" && options.chatSection === "personal" && (
            <IconButton
              class="personal-chat-create ui-toolbar-icon"
              onClick={options.openCreatePersonalChat}
              aria-label="Новый диалог"
              title="Новый личный диалог"
            >
              <Plus size={17} />
            </IconButton>
          )}
        </div>
        {options.profile?.role !== "student" && (
          <div class="chat-list-filters workspace-control-row">
            <label class="search workspace-search ui-toolbar-control">
              <Search size={16} />
              <input
                aria-label="Поиск по имени"
                placeholder="Поиск по имени"
                value={options.chatSearch}
                onInput={(event) => options.setChatSearch(event.target.value)}
              />
              {options.chatSearch && (
                <IconButton
                  size="compact"
                  onClick={() => options.setChatSearch("")}
                  aria-label="Очистить поиск"
                >
                  <X size={14} />
                </IconButton>
              )}
            </label>
            {(options.profile?.role === "teacher" ||
              (options.profile?.role === "admin" && options.chatSection === "personal")) && (
              <label class="chat-filter">
                <ToolbarSelect
                  class="chat-filter-field"
                  aria-label="Фильтр диалогов"
                  value={options.chatFilter}
                  onChange={(event) => options.setChatFilter(event.target.value)}
                >
                  <option value="all">
                    {options.profile?.role === "admin" ? "Все личные" : "Все диалоги"}
                  </option>
                  <option value="unread">Непрочитанные</option>
                </ToolbarSelect>
              </label>
            )}
          </div>
        )}

        <div class="chat-items" role="region" aria-label="Список диалогов">
          <For each={options.visibleChats} keyed={(chat) => (chat.type === "personal" ? "personal:" : "conversation:") + chat.id}>
            {(chat) => {
              const row = () => chat();
              const personal = () => row().type === "personal";
              const showMessageCount = () =>
                options.profile?.role === "admin" && options.chatSection === "participants" && !personal();
              const unreadCount = () => chatUnreadCount(row(), options.profile?.role);
              const displayedCount = () =>
                showMessageCount() ? Number(row().message_count) || 0 : unreadCount();
              const isSelected = () =>
                options.selectedChat?.id === row().id &&
                (options.selectedChat?.type === "personal") === personal();
              const title = () =>
                personal()
                  ? row().title
                  : options.profile?.role === "student"
                    ? row().teacher.full_name
                    : options.profile?.role === "admin"
                      ? row().teacher.full_name
                      : row().student.full_name;
              const secondary = () =>
                !personal() && options.profile?.role === "admin"
                  ? row().student.full_name
                  : !personal() && options.profile?.role === "student"
                    ? "Учитель"
                    : "";
              return (
                <button
                  type="button"
                  class={
                    "student-card chat-item" +
                    (isSelected() ? " selected" : "") +
                    (unreadCount() > 0 && !showMessageCount() ? " has-unread" : "")
                  }
                  aria-pressed={isSelected()}
                  data-view-anchor={"chat:" + (personal() ? "personal:" : "conversation:") + row().id}
                  onClick={() => options.openChat(row())}
                >
                  <div class="person-main">
                    <div class="avatar chat-avatar">
                      {showMessageCount() ? <Eye size={19} aria-hidden="true" /> : <MessageCircle size={17} aria-hidden="true" />}
                    </div>
                    <div class={"person-info" + (showMessageCount() ? " participant-chat-names" : "")}>
                      {showMessageCount() ? (
                        <>
                          <b><AutoFitText text={row().teacher.full_name} baseSize={14}>
                            <span data-chat-name-role="teacher">{row().teacher.full_name}</span>
                          </AutoFitText></b>
                          <b><AutoFitText text={row().student.full_name} baseSize={14}>
                            <span data-chat-name-role="student">{row().student.full_name}</span>
                          </AutoFitText></b>
                        </>
                      ) : (
                        <>
                          <b><AutoFitText text={title()} baseSize={14}>
                            <span data-chat-name-role={titleRole(row())}>{title()}</span>
                          </AutoFitText></b>
                          {secondary() && <small>{secondary()}</small>}
                        </>
                      )}
                    </div>
                  </div>
                  {(showMessageCount() || unreadCount() > 0) && (
                    <CountBadge
                      value={displayedCount()}
                      unread={!showMessageCount() && unreadCount() > 0}
                      title={showMessageCount() ? "Всего сообщений" : "Непрочитанные сообщения"}
                      label={showMessageCount() ? "сообщений всего" : "непрочитанных сообщений"}
                    />
                  )}
                  {showMessageCount() && unreadCount() > 0 && (
                    <CountBadge
                      value={unreadCount()}
                      prefix="+"
                      unread
                      title="Непрочитанные администратором сообщения"
                      label="непрочитанных администратором сообщений"
                      hideWhenZero
                    />
                  )}
                </button>
              );
            }}
          </For>
          {!options.inboxLoading && !options.visibleChats.length && (
            <EmptyState>
              {options.profile?.role === "admin" && options.chatSection === "personal"
                ? "Личных диалогов пока нет"
                : options.profile?.role === "student"
                  ? "Пока нет активной переписки с учителем"
                  : options.profile?.role === "admin"
                    ? "Активных диалогов участников нет"
                    : "По выбранному фильтру ничего не найдено"}
            </EmptyState>
          )}
        </div>
      </section>
      <PanelResizer name="chat-list" label="Ширина списка диалогов" property="--chat-list-width"
        container=".workspace-content" measure=".chat-list" min={280} max={480} fraction={0.45} fallback={300} />

      <section class="chat-detail workspace-panel">
        <Show
          when={selectedChatKey()}
          keyed
          fallback={
            <EmptyState>
              {options.profile?.role === "student"
                ? "Ваша переписка с учителем появится здесь"
                : "Выберите диалог из списка"}
            </EmptyState>
          }
        >
          {() => (
            <>
            <header class="chat-head">
              <button
                type="button"
                class="btn small mobile-chat-back"
                onClick={() => {
                  options.setSelectedChat(null);
                  options.setMessages([]);
                }}
                aria-label="Назад к списку диалогов"
              >
                <ArrowLeft size={17} />
                <span>Диалоги</span>
              </button>
              <div class="chat-head-person">
                {options.selectedChat.type !== "personal" && options.profile?.role === "admin" ? (
                  <ParticipantHeading
                    student={options.selectedChat.student.full_name}
                    teacher={options.selectedChat.teacher.full_name}
                  />
                ) : (
                  <b data-chat-name-role={titleRole(options.selectedChat)}>
                    <AutoFitText text={options.selectedChat.type === "personal"
                      ? options.selectedChat.title
                      : options.profile?.role === "student"
                        ? options.selectedChat.teacher.full_name
                        : options.selectedChat.student.full_name} baseSize={15}>
                      {options.selectedChat.type === "personal"
                      ? options.selectedChat.title
                      : options.profile?.role === "student"
                        ? options.selectedChat.teacher.full_name
                        : options.selectedChat.student.full_name}
                    </AutoFitText>
                  </b>
                )}
                {options.selectedChat.type !== "personal" && options.profile?.role === "student" && (
                  <small>Ваш учитель</small>
                )}
              </div>
              <div class="chat-head-tools">
                <label
                  class="chat-message-filter-control ui-chat-head-action"
                  title={{
                    all: "Все сообщения",
                    media: "Все вложения",
                    audio: "Аудио",
                    photos: "Фото",
                    files: "Файлы и видео",
                  }[options.messageFilter] || "Фильтр сообщений"}
                >
                  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M4 7h16M7 12h10M10 17h4" />
                  </svg>
                  <ToolbarSelect
                    class="chat-message-filter"
                    aria-label="Фильтр сообщений"
                    value={options.messageFilter}
                    onChange={(event) => options.setMessageFilter(event.target.value)}
                  >
                    <option value="all">Все сообщения</option>
                    <option value="media">Все вложения</option>
                    <option value="audio">Аудио</option>
                    <option value="photos">Фото</option>
                    <option value="files">Файлы и видео</option>
                  </ToolbarSelect>
                </label>
                {options.profile?.role === "admin" && options.selectedChat.type === "personal" && !options.selectedChat.participant?.archived && (
                  <IconButton
                    size="large"
                    class="ui-chat-head-action"
                    onClick={() => options.setDeletePersonalChatCandidate(options.selectedChat)}
                    aria-label="Закрыть и удалить личный диалог"
                    title="Закрыть личный диалог и удалить историю у всех"
                  >
                    <Trash2 size={18} />
                  </IconButton>
                )}
                {options.selectedChat.type === "personal" && options.selectedChat.participant?.archived && <span class="role-tag">В архиве</span>}
                {options.selectedChat.type !== "personal" && options.selectedChat.status !== "active" && (
                  <span class="role-tag">Закрыта</span>
                )}
              </div>
            </header>

            <div
              class="messages"
              style={{ visibility: options.positionReady ? "visible" : "hidden" }}
              aria-busy={!options.positionReady}
              onScroll={event => {
                const pane = event.currentTarget;
                if (options.hasNewer && options.positionReady && pane.scrollHeight - pane.clientHeight - pane.scrollTop < 160) options.loadNewer();
              }}
              data-view-scroll-key={options.selectedChat
                ? (options.selectedChat.type === "personal" ? "personal:" : "conversation:") + options.selectedChat.id
                : ""}
              ref={(element) => {
                options.messagesViewportRef.current = element;
              }}
            >
              {options.hasOlder && <button type="button" class="btn" disabled={options.loadingOlder}
                onClick={options.loadOlder}>{options.loadingOlder ? "Загружаем…" : "Показать предыдущие сообщения"}</button>}
              <For each={groupedMessages()} keyed={item => item.key}>
                {item => (
                  <Show when={item().grouped} fallback={renderBubble(() => item().messages[0])}>
                    <div class={"message chat-attachment-group " + item().messages[0].sender_role}
                      data-send-pending={item().messages.some(message => message.local_send_job && message.local_send_state !== "failed") ? "true" : undefined}
                      data-view-anchor={"message:" + item().messages[0].id}>
                      <div class="chat-attachment-group-heading message-topline">
                        <b data-chat-name-role={item().messages[0].sender_role} title={item().messages[0].sender}>{item().messages[0].sender}</b>
                        <div class="message-tools">
                          <time class="message-time">{formatMessageTime((item().messages.find(message => message.local_send_job && message.local_send_state !== "failed") || item().messages[0]).created_at, messageNowMs())}</time>
                          <MessageReadReceipt messages={item().messages} viewerRole={options.profile?.role}
                            personalChat={options.selectedChat.type === "personal"} />
                          <Show when={options.selectedChat.type !== "personal" || !item().messages.some(message => message.local_send_job && message.local_send_state !== "failed")}>
                            <DeliveryDetails messages={item().messages} viewerRole={options.profile?.role}
                              participants={deliveryRecipients()} personalChat={options.selectedChat.type === "personal"} />
                          </Show>
                          <Show when={item().messages.find(message => message.local_send_state === "failed")}>
                            <button type="button" class="chat-send-retry"
                              onClick={() => options.retryPending(item().messages.find(message => message.local_send_state === "failed")?.local_send_job)}>Повторить</button>
                          </Show>
                          <Show when={!item().messages.some(message => message.local_send_job) && item().messages.some(message =>
                            message.metadata?.media?.archive_status === "stored" && message.metadata.media.available !== false)}>
                            <AttachmentDownloadLink src={messageMediaUrl(item().messages[0].id, options.selectedChat.type === "personal") + "?group=true&tz_offset=" + attachmentArchiveName(item().messages[0].created_at).offset}
                              fileName={attachmentArchiveName(item().messages[0].created_at).fileName} label="Скачать все" compact
                              senderRole={item().messages[0].sender_role} />
                          </Show>
                        </div>
                      </div>
                      <Show when={item().messages.find(message => message.text)?.text}>
                        <p class="chat-attachment-caption">{messageTextParts(item().messages.find(message => message.text)?.text || "").map(part =>
                          part.href ? <a class="chat-message-link" href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a> : part.text
                        )}</p>
                      </Show>
                      <div class="chat-attachment-grid" aria-label="Вложения сообщения">
                        <For each={item().messages} keyed={message => message.id}>
                          {message => renderBubble(message, true, () => item().messages,
                            () => message().id === item().messages[0].id)}
                        </For>
                      </div>

                    </div>
                  </Show>
                )}
              </For>
              {options.hasNewer && <button type="button" class="btn" disabled={options.loadingNewer}
                onClick={options.loadNewer}>{options.loadingNewer ? "Загружаем…" : "Показать следующие сообщения"}</button>}
              {!options.messagesLoading && !options.messages.length && (
                <EmptyState>Сообщений пока нет</EmptyState>
              )}
              {!!options.messages.length && !options.visibleMessages.length && (
                <EmptyState>Нет сообщений этого типа</EmptyState>
              )}
            </div>

            <div class="chat-latest-control">
              <Show when={options.positionReady && options.showLatest}>
                <button type="button" class="btn chat-latest-button"
                  onClick={options.scrollToLatest}
                  aria-label="К последнему сообщению" title="К последнему сообщению">
                  <svg viewBox="0 0 24 24" width="20" height="20" fill="none"
                    stroke="currentColor" stroke-width="2" stroke-linecap="round"
                    stroke-linejoin="round" aria-hidden="true">
                    <path d="M12 5v14m-6-6 6 6 6-6" />
                  </svg>
                </button>
              </Show>
            </div>

            {((options.selectedChat.type === "personal" && !options.selectedChat.participant?.archived) || options.selectedChat.status === "active") && (
              <>
              <PanelResizer name="composer" label="Высота поля сообщения" property="--chat-input-height"
                container=".chat-detail" measure="textarea" verticalSize reverse min={44} max={320}
                fraction={0.3} fallback={64} />
              <form
                class={"chat-composer" + (draggingFiles() ? " is-file-drag" : "")}
                onSubmit={event => {
                  if (recorder.busy()) { event.preventDefault(); return; }
                  options.sendChatMessage(event);
                }}
                onDragEnter={event => {
                  if (!isFileDrag(event)) return;
                  event.preventDefault();
                  setDraggingFiles(true);
                }}
                onDragOver={event => {
                  if (!isFileDrag(event)) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "copy";
                  setDraggingFiles(true);
                }}
                onDragLeave={event => {
                  if (!event.currentTarget.contains(event.relatedTarget)) setDraggingFiles(false);
                }}
                onDrop={event => {
                  const files = Array.from(event.dataTransfer?.files || []);
                  if (!files.length && !isFileDrag(event)) return;
                  event.preventDefault();
                  setDraggingFiles(false);
                  if (!recorder.busy()) addAttachments(files);
                }}
              >
                <textarea
                  value={options.draft}

                  onInput={(event) => options.setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      event.currentTarget.form?.requestSubmit();
                    }
                  }}
                  placeholder={
                    options.selectedChat.type === "personal"
                      ? "Личное сообщение…"
                      : options.profile?.role === "admin"
                        ? "Сообщение ученику и учителю…"
                        : options.profile?.role === "student"
                          ? "Сообщение учителю…"
                          : "Ответить ученику…"
                  }
                  rows={1}
                  maxLength={4000}
                />
                <Show when={options.attachments.length > 0}>
                  <div class="composer-attachments" aria-label={`Вложения к сообщению: ${options.attachments.length} из ${MAX_ATTACHMENTS}`}>
                    <For each={options.attachments} keyed={entry => entry.id}>
                      {entry => (
                        <span class="selected-file">
                          <span class="selected-file-name" title={entry().file.name}>{entry().file.name}</span>
                          <IconButton
                            size="compact"

                            onClick={() => options.setAttachments(current => current.filter(item => item.id !== entry().id))}
                            aria-label={"Убрать файл " + entry().file.name}
                          >
                            <X size={14} />
                          </IconButton>
                        </span>
                      )}
                    </For>
                  </div>
                </Show>
                <Show when={recorder.busy()}>
                  <div class="composer-recording">
                    <span role="status">{recorder.phase() === "requesting" ? "Доступ к микрофону…"
                      : recorder.phase() === "stopping" ? "Сохранение записи…"
                        : "Запись аудио · " + recordingTime()}</span>
                    <IconButton class="composer-record-cancel" aria-label="Отменить запись" title="Отменить запись"
                      onClick={recorder.cancel}>
                      <X size={17} aria-hidden="true" />
                    </IconButton>
                  </div>
                </Show>
                <div class="composer-footer">
                  <div class="composer-tools">
                    <label
                      class="attach-control ui-icon-button"
                      aria-label="Прикрепить файл"
                      title="Прикрепить файлы"
                    >
                      <Paperclip size={17} />
                      <input
                        type="file"
                        multiple
                        disabled={recorder.busy()}
                        aria-label="Выбрать файл для сообщения"
                        onInput={event => {
                          addAttachments(Array.from(event.currentTarget.files || []));
                          event.currentTarget.value = "";
                        }}
                      />
                    </label>
                    <IconButton class={"composer-record" + (recorder.phase() === "recording" ? " is-recording" : "")}
                      aria-label={recorder.phase() === "recording" ? "Остановить запись аудио" : "Записать аудио"}
                      title={recorder.phase() === "recording" ? "Остановить запись аудио" : "Записать аудио"}
                      aria-pressed={recorder.phase() === "recording"}
                      disabled={recorder.phase() === "requesting" || recorder.phase() === "stopping" ||
                        (!recorder.busy() && options.attachments.length >= MAX_ATTACHMENTS)}
                      onClick={() => recorder.phase() === "recording" ? recorder.stop() : recorder.start()}>
                      <Show when={recorder.phase() === "recording"} fallback={<Mic size={17} aria-hidden="true" />}>
                        <Stop size={17} aria-hidden="true" />
                      </Show>
                    </IconButton>
                  </div>
                  <button
                    type="submit"
                    class="btn primary composer-send"
                    aria-label="Отправить сообщение"
                    title="Отправить сообщение"
                    disabled={recorder.busy() || (!options.draft.trim() && !options.attachments.length)}
                  >
                    <Send size={16} />
                    <span>Отправить</span>
                  </button>
                </div>
              </form>
              </>
            )}
            </>
          )}
        </Show>
      </section>
    </>
  );
}
