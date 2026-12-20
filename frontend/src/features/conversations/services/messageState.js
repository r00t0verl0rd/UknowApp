const deletedByConversation = new Map();
const MAX_DELETED_IDS = 5000;
const MAX_TOMBSTONE_CONVERSATIONS = 100;

export function markConversationMessageDeleted(conversationKey, messageId) {
  if (!conversationKey || !Number.isSafeInteger(Number(messageId))) return;
  let deleted = deletedByConversation.get(conversationKey);
  if (!deleted) {
    if (deletedByConversation.size >= MAX_TOMBSTONE_CONVERSATIONS) {
      deletedByConversation.delete(deletedByConversation.keys().next().value);
    }
    deleted = new Set();
    deletedByConversation.set(conversationKey, deleted);
  }
  deleted.add(String(messageId));
  if (deleted.size > MAX_DELETED_IDS) {
    deleted.delete(deleted.values().next().value);
  }
}

const messageId = item => String(item.id);
// The server history, pagination and SSE predecessor all use the persisted
// message ID. Timestamps are display metadata, not an ordering key: clock
// corrections, timezone representations and late echoes must not reorder rows.
function compareMessages(left, right) {
  const leftId = Number(left.id);
  const rightId = Number(right.id);
  const leftStored = Number.isSafeInteger(leftId) && leftId > 0;
  const rightStored = Number.isSafeInteger(rightId) && rightId > 0;
  if (leftStored && rightStored) return leftId - rightId;
  // Optimistic rows stay at the end until their authoritative echo arrives.
  if (leftStored !== rightStored) return leftStored ? -1 : 1;
  return 0;
}

export function orderConversationMessages(rows) {
  // Fast path keeps both the array and message objects stable on status updates.
  for (let index = 1; index < rows.length; index++) {
    if (compareMessages(rows[index - 1], rows[index]) > 0) {
      return [...rows].sort(compareMessages);
    }
  }
  return rows;
}

// API snapshots and live events can arrive out of order. An already recorded
// successful external send is immutable for a message, recipient and route.
function mergeMessengerSends(previous, incoming) {
  const merged = { ...previous, ...incoming };
  for (const [platform, old] of Object.entries(previous || {})) {
    const next = incoming?.[platform];
    if (!next || !old || typeof old !== "object") continue;
    const sent = [...(Array.isArray(next.delivered) ? next.delivered : [])];
    const key = item => JSON.stringify([item?.user_id ?? null, item?.name ?? null,
      item?.role ?? null, item?.external_chat_id ?? null, item?.external_thread_id ?? null,
      item?.external_message_id ?? null]);
    const seen = new Set(sent.map(key));
    for (const item of Array.isArray(old.delivered) ? old.delivered : []) {
      const deliveryKey = key(item);
      if (!seen.has(deliveryKey)) {
        sent.push(item);
        seen.add(deliveryKey);
      }
    }
    const status = old.status === "delivered" && !sent.length ? "delivered" : next.status;
    merged[platform] = { ...next, delivered: sent, status };
  }
  return merged;
}

// API snapshots are JSON: equal nested data must not replace live UI state.
function equalJson(left, right) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && equalJson(left[key], right[key]));
}

function preserveMonotonicState(previous, incoming) {
  // Сверка возвращает статусы известных сообщений.
  if (Object.keys(incoming).every(key => (
    key === "metadata"
      ? Object.keys(incoming.metadata || {}).every(field => equalJson(previous.metadata?.[field], incoming.metadata[field]))
      : Object.hasOwn(previous, key) && equalJson(previous[key], incoming[key])
  ))) return previous;

  const result = {
    ...previous,
    ...incoming,
    metadata: { ...(previous.metadata || {}), ...(incoming.metadata || {}) },
  };
  // Status sync only supplies part of media metadata. Retain dimensions and
  // any other fields from the full message so the media frame stays stable.
  if (previous.metadata?.media && incoming.metadata?.media) {
    const media = { ...previous.metadata.media, ...incoming.metadata.media };
    result.metadata.media = equalJson(previous.metadata.media, media) ? previous.metadata.media : media;
  }
  if (previous.metadata?.messenger_deliveries && incoming.metadata?.messenger_deliveries) {
    result.metadata.messenger_deliveries = mergeMessengerSends(
      previous.metadata.messenger_deliveries, incoming.metadata.messenger_deliveries,
    );
  }
  const previousRead = Date.parse(previous.panel_read_at || "");
  const incomingRead = Date.parse(incoming.panel_read_at || "");
  if (Number.isFinite(previousRead) && (!Number.isFinite(incomingRead) || previousRead > incomingRead)) {
    result.panel_read_at = previous.panel_read_at;
  }
  if (previous.admin_read_at && !incoming.admin_read_at) result.admin_read_at = previous.admin_read_at;
  const previousStatus = previous.delivery_status;
  if (previousStatus && previousStatus !== "pending" && incoming.delivery_status !== previousStatus) {
    result.delivery_status = previousStatus;
  }
  for (const key of ["teacher_read_at", "student_read_at"]) {
    const previousReadAt = Date.parse(previous.metadata?.[key] || "");
    const incomingReadAt = Date.parse(incoming.metadata?.[key] || "");
    if (Number.isFinite(previousReadAt)
      && (!Number.isFinite(incomingReadAt) || previousReadAt > incomingReadAt)) {
      result.metadata[key] = previous.metadata[key];
    }
  }
  return equalJson(previous, result) ? previous : result;
}

export function mergeConversationMessages(previous, incoming, conversationKey = "") {
  const deleted = deletedByConversation.get(conversationKey);
  const visiblePrevious = deleted
    ? previous.filter(item => !deleted.has(messageId(item)))
    : previous;
  const visibleIncoming = deleted
    ? incoming.filter(item => !deleted.has(messageId(item)))
    : incoming;
  if (!visibleIncoming.length) return orderConversationMessages(visiblePrevious);

  const incomingById = new Map();
  for (const item of visibleIncoming) incomingById.set(messageId(item), item);
  const confirmed = new Set();
  for (const item of incomingById.values()) {
    if (Number(item.id) > 0 && item.metadata?.client_message_id) {
      confirmed.add(item.sender_role + ":" + item.metadata.client_message_id);
    }
  }
  const mergedById = new Map();

  for (const item of visiblePrevious) {
    const id = messageId(item);
    const update = incomingById.get(id);
    if (!update && id.startsWith("local-") && item.metadata?.client_message_id &&
        confirmed.has(item.sender_role + ":" + item.metadata.client_message_id)) continue;
    mergedById.set(id, update ? preserveMonotonicState(item, update) : item);
  }
  for (const [id, item] of incomingById) {
    if (!mergedById.has(id)) mergedById.set(id, item);
  }

  const merged = [...mergedById.values()];
  if (merged.length === previous.length && merged.every((item, index) => item === previous[index])) {
    return orderConversationMessages(previous);
  }
  return orderConversationMessages(merged);
}

export function isUnreadIncoming(message, chat, role) {
  if (!role || (message.own ?? message.sender_role === role)) return false;
  if (role === "admin" && chat.type !== "personal") {
    return ["teacher", "student"].includes(message.sender_role) && Object.hasOwn(message, "admin_read_at") && !message.admin_read_at;
  }
  return chat.type === "personal" || message.sender_role !== "admin"
    ? !message.panel_read_at
    : !message.metadata?.[role + "_read_at"];
}
