// LRU-кеш текущей сессии; историю и файлы не сохраняем.
export function createConversationCache({
  createImage = () => document.createElement("img"),
  now = () => Date.now(),
  maxChats = 12,
  maxMessages = 1200,
  historyTtl = 10 * 60 * 1000,
  maxIdleImages = 48,
  maxIdleBytes = 48 * 1024 * 1024,
} = {}) {
  let account = null;
  let allowed = new Set();
  const links = new Map();
  function getLink(chatKey, id, href) {
    const entry = links.get(imageKey(chatKey, id));
    return entry?.href === href && now() - entry.at < historyTtl ? entry.data : null;
  }
  function saveLink(chatKey, id, href, data) {
    if (!allowed.has(chatKey)) return;
    const key = imageKey(chatKey, id);
    links.delete(key);
    links.set(key, { chatKey, href, data, at: now() });
    if (links.size > 32) links.delete(links.keys().next().value);
  }
  const histories = new Map();
  // Повторно используем изображение; размер кеша ограничен.
  const images = new Map();
  const imageKey = (chatKey, messageId) => chatKey + ":" + messageId;
  function dropImage(key, entry, revoke = false) {
    if (images.get(key) === entry) images.delete(key);
    if (!entry.active || revoke) entry.image.removeAttribute("src");
  }
  function removeChat(chatKey) {
    histories.delete(chatKey);
    for (const [key, link] of links) if (link.chatKey === chatKey) links.delete(key);
    for (const [key, entry] of images) {
      if (entry.chatKey === chatKey) dropImage(key, entry, true);
    }
  }
  function setScope(nextAccount, chatKeys) {
    const nextAllowed = new Set(nextAccount == null ? [] : chatKeys);
    if (account !== nextAccount) {
      histories.clear();
      links.clear();
      for (const [key, entry] of images) dropImage(key, entry, true);
      account = nextAccount;
    }
    for (const key of histories.keys()) {
      if (!nextAllowed.has(key)) histories.delete(key);
    }
    for (const [key, entry] of images) {
      if (!nextAllowed.has(entry.chatKey)) dropImage(key, entry, true);
    }
    for (const [key, link] of links) if (!nextAllowed.has(link.chatKey)) links.delete(key);
    allowed = nextAllowed;
  }
  function saveHistory(chatKey, messages, olderCursor) {
    if (account == null || !allowed.has(chatKey) || !Array.isArray(messages)) return;
    histories.delete(chatKey);
    if (messages.length > maxMessages) return;
    histories.set(chatKey, { messages, olderCursor, at: now() });
    while (histories.size > maxChats) histories.delete(histories.keys().next().value);
  }
  function getHistory(chatKey) {
    const entry = histories.get(chatKey);
    if (!entry || !allowed.has(chatKey)) return null;
    histories.delete(chatKey);
    if (now() - entry.at > historyTtl) return null;
    histories.set(chatKey, entry);
    return entry;
  }
  function removeMessage(chatKey, messageId) {
    links.delete(imageKey(chatKey, messageId));
    const history = histories.get(chatKey);
    if (history) {
      const id = String(messageId);
      history.messages = history.messages.filter(row => String(row.id) !== id);
    }
    const key = imageKey(chatKey, messageId);
    const entry = images.get(key);
    if (entry) dropImage(key, entry, true);
  }
  function clearInactiveHistories(activeKey) {
    for (const key of histories.keys()) {
      if (key !== activeKey) histories.delete(key);
    }
  }
  function imageBytes(entry) {
    const { image, estimatedBytes } = entry;
    return image.naturalWidth && image.naturalHeight
      ? image.naturalWidth * image.naturalHeight * 4
      : estimatedBytes;
  }
  function trimImages() {
    let bytes = 0;
    let count = 0;
    for (const entry of images.values()) {
      if (entry.active) continue;
      bytes += imageBytes(entry);
      count++;
    }
    for (const [key, entry] of images) {
      if (count <= maxIdleImages && bytes <= maxIdleBytes) break;
      if (entry.active) continue;
      bytes -= imageBytes(entry);
      count--;
      dropImage(key, entry);
    }
  }
  function acquireImage(chatKey, messageId, src, width, height) {
    const key = imageKey(chatKey, messageId);
    const existing = images.get(key);
    if (existing && !existing.active && existing.src === src) {
      existing.active = true;
      images.delete(key);
      images.set(key, existing);
      return existing;
    }
    const image = createImage();
    const entry = {
      image, chatKey, src, key, active: true,
      estimatedBytes: width > 0 && height > 0 ? width * height * 4 : 4 * 1024 * 1024,
    };
    // Не передаём изображение другому владельцу.
    if (account != null && allowed.has(chatKey) && !existing?.active) {
      if (existing) dropImage(key, existing);
      images.set(key, entry);
      image.addEventListener("load", trimImages);
      image.addEventListener("error", () => {
        if (!entry.active && images.get(key) === entry) dropImage(key, entry);
      });
    }
    return entry;
  }
  function releaseImage(entry) {
    entry.active = false;
    if (images.get(entry.key) !== entry) return;
    const image = entry.image;
    if (!image.getAttribute("src") || (image.complete && !image.naturalWidth)) {
      dropImage(entry.key, entry);
      return;
    }
    images.delete(entry.key);
    images.set(entry.key, entry);
    trimImages();
  }
  return { getLink, saveLink, setScope, getHistory, saveHistory, removeChat, removeMessage,
    clearInactiveHistories, acquireImage, releaseImage };
}
