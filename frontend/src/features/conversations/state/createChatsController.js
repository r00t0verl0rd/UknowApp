import { createSignal, createMemo, createEffect } from "solid-js";
import { MAX_ATTACHMENTS, assignAttachmentGroups } from "../services/attachmentSelection.js";
import { chatUnreadCount, compareInboxChats } from "../../../shared/services/inboxState.js";
import { createChatActionState } from "./createChatActionState.js";
import { createMessageViewport } from "./createMessageViewport.js";
import { viewAccountKey, saveViewPreference, viewPreference } from "../../../shared/services/viewSession.js";
import { markConversationMessageDeleted, mergeConversationMessages } from "../services/messageState.js";
import {
  createPersonalConversation,
  deleteChatMessage,
  deletePersonalConversation,
  getChatMessages,
  getChatWindow,
  HISTORY_PAGE_SIZE,
  sendConversationAttachment,
  sendConversationText,
  sendPersonalMessage,
  syncChatState,
} from "../services/conversationsApi.js";
export function createChatsController(options) {
  const actions = createChatActionState();
  const [creating, setCreating] = createSignal(false);
  const cache = options.chatState.cache;
  const selected = options.chatState.selectedChat;
  const initialKey = selected ? (selected.type === "personal" ? "personal:" : "conversation:") + selected.id : "";
  const [olderCursor, setOlderCursor] = createSignal(cache.getHistory(initialKey)?.olderCursor || 0);
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  const [newerCursor, setNewerCursor] = createSignal(0);
  const [loadingNewer, setLoadingNewer] = createSignal(false);
  let newerRequest;
  let olderRequest;
  let openingChatRequest = null;
  let attemptedRestoreForUser = null;
  createEffect(
    () => [],
    () => () => {
      openingChatRequest?.controller.abort();
      olderRequest?.abort();
      newerRequest?.abort();
    },
  );
  const activeChatKey = () =>
    options.chatState.selectedChat
      ? (options.chatState.selectedChat.type === "personal" ? "personal:" : "conversation:") +
        options.chatState.selectedChat.id
      : "";
  createEffect(
    () => [
      options.auth,
      options.profile,
      options.personalState.personalChats,
      options.chatState.chats,
      options.personalState.setChatSection,
    ],
    () => {
      if (!options.auth || !options.profile) return;
      const params = new URLSearchParams(window.location.search);
      const conversationId = Number(params.get("openConversation"));
      if (!conversationId) return;
      const personal = params.get("type") === "personal";
      const source = personal ? options.personalState.personalChats : options.chatState.chats;
      const chat = source.find((item) => Number(item.id) === conversationId);
      if (!chat) return;
      window.history.replaceState({}, "", window.location.pathname + window.location.hash);
      if (personal) options.personalState.setChatSection("personal");
      void openChat(chat);
    },
  );
  // Обновляем кеш диалога из ответа сервера и событий SSE.
  createEffect(
    () => [activeChatKey(), options.chatState.messages, options.chatState.messagesLoading, olderCursor(), newerCursor()],
    ([key, messages, loading, cursor, newer]) => {
      if (key && !loading && !newer) cache.saveHistory(key, messages, cursor);
    },
  );
  const allMessages = createMemo(() => {
    const key = activeChatKey();
    const history = options.chatState.messages;
    const jobs = options.chatState.pendingSends;
    // The authoritative history is already ordered and deduplicated.
    // Avoid rebuilding maps and sorting the entire history during normal use.
    if (!jobs.some(job => job.key === key)) return history;
    const pending = jobs.filter(job => job.key === key)
      .flatMap(job => job.parts.map(part => ({
        ...part.row, local_send_state: job.status,
        local_upload_progress: part.uploadProgress,
        delivery_status: job.status === "failed" ? "failed" : "pending",
      })));
    // SSE can confirm a client ID before its HTTP response arrives.
    return mergeConversationMessages(pending, history, key);
  });
  const visibleMessages = createMemo(() => {
    if (options.chatState.messageFilter === "all") return allMessages();
    return allMessages().filter((message) => {
      const kind = message.metadata?.media?.kind || message.content_type;
      if (options.chatState.messageFilter === "media")
        return kind !== "text" || Boolean(message.metadata?.media);
      if (options.chatState.messageFilter === "audio") return ["voice", "audio"].includes(kind);
      if (options.chatState.messageFilter === "photos") return kind === "photo";
      if (options.chatState.messageFilter === "files")
        return [
          "document",
          "video",
          "video_note",
          "video_sticker",
          "animation",
          "animated_sticker",
          "sticker",
        ].includes(kind);
      return true;
    });
  });
  const visibleChats = createMemo(() => {
    const role = options.profile?.role;
    const query = options.chatState.chatSearch.trim().toLocaleLowerCase("ru");
    const personal = options.personalState.personalChats.filter(
      (chat) =>
        (!query || chat.title.toLocaleLowerCase("ru").includes(query)) &&
        (options.chatState.chatFilter === "all" || chatUnreadCount(chat, role) > 0),
    );
    const regular =
      options.profile?.role === "student"
        ? options.chatState.chats.slice(0, 1)
        : options.chatState.chats.filter((chat) => {
            const names =
              options.profile?.role === "admin"
                ? chat.teacher.full_name + " " + chat.student.full_name
                : chat.student.full_name + " " + chat.teacher.full_name;
            const matchesSearch = !query || names.toLocaleLowerCase("ru").includes(query);
            const matchesFilter =
              options.profile?.role !== "teacher" ||
              options.chatState.chatFilter === "all" ||
              chatUnreadCount(chat, role) > 0;
            return matchesSearch && matchesFilter;
          });
    const rows =
      options.profile?.role === "admin"
        ? options.personalState.chatSection === "personal"
          ? personal
          : regular
        : [...regular, ...personal];
    return rows.sort((a, b) => compareInboxChats(a, b, role));
  });
  const viewport = createMessageViewport(options, activeChatKey, () => openingChatRequest);
  const openChat = async (chat, { restoring = false } = {}) => {
    const chatKey = (chat.type === "personal" ? "personal:" : "conversation:") + chat.id;
    saveViewPreference(viewAccountKey(options.profile), "chats.active", chatKey);
    const previousRequest = openingChatRequest;
    if (activeChatKey() === chatKey && (previousRequest?.key === chatKey ||
      !options.chatState.messagesLoading)) return;
    viewport.capture();
    viewport.setUnreadAnchor(null);
    previousRequest?.controller.abort();
    olderRequest?.abort();
    newerRequest?.abort();
    setLoadingOlder(false);
    const previousKey = activeChatKey();
    if (previousKey && previousKey !== chatKey && !newerCursor() && !options.chatState.messagesLoading) {
      cache.saveHistory(previousKey, options.chatState.messages, olderCursor());
    }
    const role = options.profile?.role;
    const position = viewport.savedPosition(chatKey, restoring ? options.chatState.messageFilter : "all");
    const unreadCount = !position ? chatUnreadCount(chat, role) : 0;
    const candidate = unreadCount ? null : cache.getHistory(chatKey);
    const cached = candidate && (!position?.anchor || position.bottom === true ||
      candidate.messages.some(item => "message:" + item.id === position.anchor.id)) ? candidate : null;
    const cachedMessages = cached?.messages || null;
    const controller = new AbortController();
    openingChatRequest = { key: chatKey, controller, hasCache: Boolean(cachedMessages) };
    // Не записываем старую историю после переключения диалога.
    options.chatState.setMessagesLoading(true);
    setNewerCursor(0);
    setLoadingNewer(false);
    setOlderCursor(cached?.olderCursor || 0);
    options.chatState.setSelectedChat(chat);
    options.chatState.setMessages(cachedMessages || []);
    options.chatState.setMessagesLoading(!cachedMessages);
    options.setPage("chats");
    options.chatState.setDraft("");
    options.chatState.setAttachments([]);
    if (!restoring) options.chatState.setMessageFilter("all");
    try {
      if (cached) {
        // Обновляем кешированный диалог без сброса прокрутки.
        let afterId = cachedMessages.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0);
        let knownIds = cachedMessages.map(row => Number(row.id)).filter(id => Number.isSafeInteger(id) && id > 0);
        for (;;) {
          const result = await syncChatState(options.request, chat, afterId, knownIds, controller.signal);
          if (controller.signal.aborted || activeChatKey() !== chatKey) return;
          const deleted = new Set(result.deleted_message_ids.map(Number));
          for (const id of deleted) {
            markConversationMessageDeleted(chatKey, id);
            cache.removeMessage(chatKey, id);
          }
          options.chatState.setMessages(previous => mergeConversationMessages(
            previous.filter(row => !deleted.has(Number(row.id))),
            [...result.updated_messages, ...result.messages], chatKey));
          const next = result.messages.reduce((max, row) => Math.max(max, Number(row.id) || 0), afterId);
          if (!result.has_more || next <= afterId) break;
          afterId = next;
          knownIds = [];
        }
        openingChatRequest.windowReady = true;
        viewport.schedule();
        return;
      }
      const anchor = position?.anchor?.id;
      const targetId = position?.bottom !== true && /^message:\d+$/.test(anchor || "") ? Number(anchor.slice(8)) : 0;
      let loadedMessages;
      let hasOlder;
      if (targetId || unreadCount) {
        const window = await getChatWindow(options.request, chat, controller.signal, targetId);
        loadedMessages = window.messages;
        hasOlder = window.has_older;
        if (!controller.signal.aborted && activeChatKey() === chatKey) {
          setNewerCursor(window.has_newer ? Number(loadedMessages.at(-1)?.id) || 0 : 0);
        }
        if (!targetId && window.anchor_id) viewport.setUnreadAnchor({ key: chatKey, id: window.anchor_id });
      } else {
        loadedMessages = await getChatMessages(options.request, chat, controller.signal);
        hasOlder = loadedMessages.length === HISTORY_PAGE_SIZE;
      }
      if (controller.signal.aborted || activeChatKey() !== chatKey) return;
      setOlderCursor(hasOlder ? loadedMessages[0].id : 0);
      // Обновляем кеш с учётом удаления и событий SSE во время запроса.
      options.chatState.setMessages((previous) => {
        return mergeConversationMessages(loadedMessages, previous, chatKey);
      });
      openingChatRequest.windowReady = true;
      viewport.schedule();
    } catch (error) {
      if (!controller.signal.aborted && activeChatKey() === chatKey) {
        openingChatRequest = null;
        if ([401, 403, 404].includes(error.status)) {
          cache.removeChat(chatKey);
          options.chatState.setSelectedChat(null);
          options.chatState.setMessages([]);
          options.chatState.setMessagesLoading(false);
        }
        options.setError(error.message);
      }
    } finally {
      if (!controller.signal.aborted && activeChatKey() === chatKey) {
        options.chatState.setMessagesLoading(false);
        viewport.schedule();
      }
      if (openingChatRequest?.controller === controller) openingChatRequest = null;
    }
  };
  // Открываем выбранный диалог после загрузки списка.
  createEffect(
    () => [
      viewAccountKey(options.profile),
      options.inboxLoading,
      options.chatState.chats,
      options.personalState.personalChats,
    ],
    ([userId, loading, conversations, personals]) => {
      if (userId == null || attemptedRestoreForUser === userId) return;
      const selected = options.chatState.selectedChat;
      if (selected) {
        attemptedRestoreForUser = userId;
        if (options.chatState.messagesLoading) void openChat(selected, { restoring: true });
        return;
      }
      const key = viewPreference(userId, "chats.active", "");
      if (!/^(conversation|personal):\d+$/.test(key)) return;
      const [type, idText] = key.split(":");
      const chat = (type === "personal" ? personals : conversations)
        .find(item => String(item.id) === idText);
      // Открываем диалог сразу после загрузки нужного списка.
      if (!chat && loading) return;
      attemptedRestoreForUser = userId;
      if (!chat) {
        saveViewPreference(userId, "chats.active", null);
        return;
      }
      if (type === "personal") options.personalState.setChatSection("personal");
      void openChat(chat, { restoring: true });
    },
  );
  const loadNewer = async (latest = false) => {
    const chat = options.chatState.selectedChat;
    const key = activeChatKey();
    const after = newerCursor();
    if (!chat || !after || (loadingNewer() && !latest)) return;
    if (latest) {
      newerRequest?.abort();
      olderRequest?.abort();
    }
    const controller = new AbortController();
    newerRequest = controller;
    setLoadingNewer(true);
    try {
      const page = await getChatMessages(options.request, chat, controller.signal, null, latest ? null : after);
      if (controller.signal.aborted || key !== activeChatKey()) return;
      if (latest) {
        const first = Number(page[0]?.id) || 0;
        options.chatState.setMessages(rows => mergeConversationMessages(page, rows.filter(row => first && Number(row.id) >= first), key));
        setOlderCursor(page.length >= HISTORY_PAGE_SIZE ? first : 0);
        setNewerCursor(0);
        viewport.scrollToLatest();
      } else {
        const next = Number(page.at(-1)?.id) || 0;
        options.chatState.setMessages(rows => mergeConversationMessages(page, rows, key));
        setNewerCursor(page.length >= HISTORY_PAGE_SIZE && next > after ? next : 0);
        viewport.schedule();
      }
    } catch (error) {
      if (!controller.signal.aborted && key === activeChatKey()) options.setError(error.message);
    } finally {
      if (newerRequest === controller) setLoadingNewer(false);
    }
  };
  const scrollToLatest = () => newerCursor() ? loadNewer(true) : viewport.scrollToLatest();
  const loadOlder = async () => {
    const chat = options.chatState.selectedChat;
    const key = activeChatKey();
    if (!chat || !olderCursor() || loadingOlder()) return;
    const controller = new AbortController();
    olderRequest = controller;
    setLoadingOlder(true);
    try {
      const page = await getChatMessages(options.request, chat, controller.signal, olderCursor());
      if (controller.signal.aborted || key !== activeChatKey()) return;
      viewport.capture();
      options.chatState.setMessages(rows => mergeConversationMessages(page, rows, key));
      setOlderCursor(page.length >= HISTORY_PAGE_SIZE ? page[0].id : 0);
      viewport.schedule();
    } catch (error) {
      if (!controller.signal.aborted && key === activeChatKey()) options.setError(error.message);
    } finally {
      if (controller === olderRequest) setLoadingOlder(false);
    }
  };
  const [colleagues, setColleagues] = createSignal([]);
  const openCreatePersonalChat = async () => {
    const owner = options.profile?.id;
    setColleagues([]);
    options.setModal({ mode: "create-personal" });
    if (!owner || options.profile.role !== "admin") return;
    try {
      const directory = await options.request("/api/scheduling/people");
      if (options.profile?.id === owner) {
        setColleagues((directory.admins || []).filter(user => user.active && user.id !== owner));
      }
    } catch (error) {
      options.setError(error.message);
    }
  };
  const createPersonalChat = async (userId) => {
    if (creating()) return;
    setCreating(true);
    try {
      let chat = options.personalState.personalChats.find((item) => item.participant.id === userId);
      if (!chat) {
        chat = await createPersonalConversation(options.request, userId);
        options.personalState.setPersonalChats((current) =>
          current.some((item) => item.id === chat.id) ? current : [chat, ...current],
        );
      }
      options.setModal(null);
      await openChat(chat);
    } catch (error) {
      options.setError(error.message);
    } finally {
      setCreating(false);
    }
  };
  const confirmDeletePersonalChat = async () => {
    const chat = actions.deletePersonalChatCandidate;
    if (!chat || chat.type !== "personal" || options.profile?.role !== "admin" || actions.deletingPersonalChat) return;
    actions.setDeletingPersonalChat(true);
    const key = "personal:" + chat.id;
    try {
      const result = await deletePersonalConversation(options.request, chat.id);
      cache.removeChat(key);
      options.personalState.setPersonalChats((current) => current.filter((row) => row.id !== chat.id));
      if (viewPreference(viewAccountKey(options.profile), "chats.active", "") === key) {
        saveViewPreference(viewAccountKey(options.profile), "chats.active", null);
      }
      if (activeChatKey() === key) {
        openingChatRequest?.controller.abort();
        olderRequest?.abort();
        newerRequest?.abort();
        setNewerCursor(0);
        setOlderCursor(0);
        setLoadingOlder(false);
        options.chatState.setSelectedChat(null);
        options.chatState.setMessages([]);
        options.chatState.setMessagesLoading(false);
        options.chatState.setDraft("");
        options.chatState.setAttachments([]);
      }
      actions.setDeletePersonalChatCandidate(null);
      options.notify(result.media_cleanup_pending
        ? "Диалог удалён у всех. Очистка вложений продолжится автоматически."
        : "Личный диалог и все его сообщения и вложения удалены у всех участников");
    } catch (error) {
      options.setError(error.message || "Не удалось удалить личный диалог");
    } finally {
      actions.setDeletingPersonalChat(false);
    }
  };
  const confirmDeleteMessage = async () => {
    const message = actions.deleteMessageCandidate;
    if (!message || actions.deletingMessage) return;
    const chat = options.chatState.selectedChat;
    if (!chat) return;
    const chatKey = activeChatKey();
    actions.setDeletingMessage(true);
    try {
      const result = await deleteChatMessage(options.request, message, chat.type === "personal");
      markConversationMessageDeleted(chatKey, message.id);
      cache.removeMessage(chatKey, message.id);
      if (activeChatKey() === chatKey) {
        options.chatState.setMessages((current) => current.filter((item) => item.id !== message.id));
      }
      actions.setDeleteMessageCandidate(null);
      // Successful deletion (including queued external cleanup) is silent.
      const messengerFailed = Number(result.messenger_failed ?? result.telegram_failed ?? 0);
      if (messengerFailed > 0) {
        options.setError(
          "Сообщение удалено из UknowSchool, но удаление части копий в мессенджерах не подтверждено (" + messengerFailed + ").",
        );
      }
    } catch (error) {
      options.setError(error.message || "Не удалось удалить сообщение");
    } finally {
      actions.setDeletingMessage(false);
    }
  };
  const newClientId = () => window.crypto?.randomUUID?.() ||
    Date.now().toString(36) + Math.random().toString(36).slice(2);
  const updateJob = (id, update) => options.chatState.setPendingSends(jobs =>
    jobs.flatMap(job => job.id === id ? (update(job) || []) : [job]));
  const validJob = job => options.chatState.sendGeneration === job.generation && options.auth;
  const confirmPart = (job, part, message) => {
    if (!validJob(job)) return;
    const history = cache.getHistory(job.key);
    if (activeChatKey() === job.key) {
      options.chatState.setMessages(current => mergeConversationMessages(current, [message], job.key));
    } else if (history) {
      cache.saveHistory(job.key, mergeConversationMessages(history.messages, [message], job.key), history.olderCursor);
    }
    updateJob(job.id, current => {
      const remaining = current.parts.filter(item => item.id !== part.id);
      return remaining.length ? { ...current, parts: remaining } : null;
    });
    if (part.row.local_preview) URL.revokeObjectURL(part.row.local_preview);
  };
  const runJob = async id => {
    let job = options.chatState.pendingSends.find(item => item.id === id);
    if (!job || !validJob(job) || job.status !== "queued") return;
    updateJob(id, current => ({ ...current, status: "sending" }));
    for (const part of job.parts) {
      if (!validJob(job)) return;
      try {
        const message = part.file
          ? await sendConversationAttachment(job.chat.id, part.file, part.text, part.id, job.chat.type === "personal", progress => {
            if (!validJob(job)) return;
            updateJob(id, current => ({
              ...current,
              parts: current.parts.map(item => item.id === part.id ? { ...item, uploadProgress: progress } : item),
            }));
          })
          : await (job.chat.type === "personal" ? sendPersonalMessage : sendConversationText)(
            options.request, job.chat.id, part.text, part.id);
        if (!message || !(Number(message.id) > 0)) throw new Error("Сервер не подтвердил сообщение");
        confirmPart(job, part, message);
      } catch (error) {
        if (!validJob(job)) return;
        const known = activeChatKey() === job.key ? options.chatState.messages : cache.getHistory(job.key)?.messages || [];
        const confirmed = known.find(message => Number(message.id) > 0 &&
          message.sender_role === part.row.sender_role && message.metadata?.client_message_id === part.id);
        if (confirmed) {
          confirmPart(job, part, confirmed);
          continue;
        }
        // Keep the remaining files and their exact client IDs. A retry never
        // changes another draft or uploads already confirmed group members.
        updateJob(id, current => ({ ...current, status: "failed" }));
        options.setError((part.file ? "Не удалось отправить «" + part.file.name + "»" : "Не удалось отправить сообщение") +
          ": " + (error.message || "Ошибка запроса") + ". Повторите отправку в чате.");
        return;
      }
    }
  };
  const retryPending = id => {
    const job = options.chatState.pendingSends.find(item => item.id === id);
    if (!job || job.status !== "failed" || !validJob(job)) return;
    updateJob(id, current => ({
      ...current, status: "queued",
      parts: current.parts.map(part => ({ ...part, uploadProgress: undefined })),
    }));
    options.chatState.enqueueSend(() => runJob(id));
  };
  const sendChatMessage = event => {
    event.preventDefault();
    const chat = options.chatState.selectedChat;
    const chatKey = activeChatKey();
    const text = options.chatState.draft.trim();
    let entries = options.chatState.attachments;
    if (!chat || !options.auth || (!text && !entries.length)) return;
    if (entries.length) {
      if (entries.length > MAX_ATTACHMENTS) {
        options.setError("До 13 файлов в сообщении");
        return;
      }
      if ([...text].length > 3900) {
        options.setError("Текст к вложению слишком длинный (максимум 3900 символов)");
        return;
      }
      const limit = options.profile?.max_attachment_bytes;
      const oversized = limit && entries.find(entry => entry.file.size > limit);
      if (oversized) {
        options.setError("«" + oversized.file.name + "»: максимальный размер вложения — " + limit / 1024 ** 2 + " МиБ");
        return;
      }
      entries = assignAttachmentGroups(entries);
    }
    const jobId = newClientId();
    const timestamp = new Date().toISOString();
    const parts = (entries.length ? entries : [{ id: jobId }]).map((entry, index) => {
      const file = entry.file;
      const mime = file?.type || "application/octet-stream";
      const kind = !file ? "text" : mime.startsWith("image/") ? "photo" :
        mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "document";
      const caption = index === 0 ? text : "";
      const group = entry.id.startsWith("ag:") ? entry.id.split(":") : null;
      return { id: entry.id, file, text: caption, row: {
        id: "local-" + entry.id, sender: options.profile?.full_name || "",
        sender_role: options.profile?.role || "", can_delete: false,
        content_type: kind, text: caption, created_at: timestamp, panel_read_at: null,
        delivery_status: "pending", local_send_job: jobId,
        local_preview: kind === "photo" ? URL.createObjectURL(file) : undefined,
        metadata: { client_message_id: entry.id,
          ...(group ? { attachment_group: { id: group[1], index: Number(group[2]) } } : {}),
          ...(file ? { media: { kind, file_name: file.name, file_size: file.size,
            mime_type: mime, archive_status: "pending" } } : {}),
        },
      }};
    });
    const job = { id: jobId, key: chatKey, chat, parts, generation: options.chatState.sendGeneration, status: "queued" };
    // Update the UI before starting any request. Subsequent clicks can queue
    // new messages while the first upload is still running.
    options.chatState.setPendingSends(current => [...current, job]);
    options.chatState.setDraft("");
    options.chatState.setAttachments([]);
    void scrollToLatest();
    options.chatState.enqueueSend(() => runJob(jobId));
  };
  return {
    get creating() {
      return creating();
    },
    get visibleChats() {
      return visibleChats();
    },
    get visibleMessages() {
      return visibleMessages();
    },
    get allMessages() { return allMessages(); },
    retryPending,
    capturePosition: () => viewport.capture(),
    holdPosition: viewport.hold,
    get showLatest() { return Boolean(newerCursor()) || viewport.showLatest; },
    scrollToLatest,
    get hasNewer() { return Boolean(newerCursor()); },
    get loadingNewer() { return loadingNewer(); },
    loadNewer: () => loadNewer(),
    get positionReady() { return viewport.positionReady; },
    get hasOlder() { return olderCursor() > 0; },
    get loadingOlder() { return loadingOlder(); },
    loadOlder,
    openChat,
    get colleagues() { return colleagues(); },
    openCreatePersonalChat,
    createPersonalChat,
    confirmDeleteMessage,
    confirmDeletePersonalChat,
    sendChatMessage,
    get deleteMessageCandidate() {
      return actions.deleteMessageCandidate;
    },
    get deletingMessage() {
      return actions.deletingMessage;
    },
    setDeleteMessageCandidate: actions.setDeleteMessageCandidate,
    get deletePersonalChatCandidate() {
      return actions.deletePersonalChatCandidate;
    },
    get deletingPersonalChat() {
      return actions.deletingPersonalChat;
    },
    setDeletePersonalChatCandidate: actions.setDeletePersonalChatCandidate,
  };
}
