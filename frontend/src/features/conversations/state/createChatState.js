import { createSignal } from "solid-js";
import { createConversationCache } from "../services/conversationCache.js";
export function createChatState() {
  const [draft, setDraft] = createSignal("");
  const [attachments, setAttachments] = createSignal([]);
  // The outbox belongs to the authenticated app session, not a mounted chat.
  // It holds File references only in memory and serializes network requests.
  const [pendingSends, setPendingSends] = createSignal([]);
  let sendScope = null, sendGeneration = 0, sendQueue = Promise.resolve();
  const setSendScope = next => {
    if (sendScope === next) return;
    for (const job of pendingSends()) for (const part of job.parts) {
      if (part.row.local_preview) URL.revokeObjectURL(part.row.local_preview);
    }
    sendScope = next;
    sendGeneration++;
    setPendingSends([]);
    sendQueue = Promise.resolve();
  };
  const enqueueSend = task => {
    sendQueue = sendQueue.then(task, task).catch(() => {});
  };
  const [chats, setChats] = createSignal([]);
  const [selectedChat, setSelectedChat] = createSignal(null);
  const [messages, setMessages] = createSignal([]);
  const [messagesLoading, setMessagesLoading] = createSignal(false);
  const [messagesViewport, setMessagesViewport] = createSignal(null);
  const messagesViewportRef = {
    get current() { return messagesViewport(); },
    set current(element) { setMessagesViewport(element); },
  };
  const [chatSearch, setChatSearch] = createSignal("");
  const [chatFilter, setChatFilter] = createSignal("all");
  const [messageFilter, setMessageFilter] = createSignal("all");
  return {
    cache: createConversationCache(),
    get draft() {
      return draft();
    },
    setDraft,
    get attachments() {
      return attachments();
    },
    setAttachments,
    get pendingSends() { return pendingSends(); },
    setPendingSends,
    setSendScope,
    get sendGeneration() { return sendGeneration; },
    enqueueSend,
    get chats() {
      return chats();
    },
    setChats,
    get selectedChat() {
      return selectedChat();
    },
    setSelectedChat,
    get messages() {
      return messages();
    },
    setMessages,
    get messagesLoading() {
      return messagesLoading();
    },
    setMessagesLoading,
    messagesViewportRef,
    get chatSearch() {
      return chatSearch();
    },
    setChatSearch,
    get chatFilter() {
      return chatFilter();
    },
    setChatFilter,
    get messageFilter() {
      return messageFilter();
    },
    setMessageFilter,
  };
}
