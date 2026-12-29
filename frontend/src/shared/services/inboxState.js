import { stableRows } from "./snapshotRows.js";

export function mergeInboxSnapshot(snapshot, current, preserveIds) {
  if (!current.length || preserveIds?.size === 0) return stableRows(current, snapshot);
  const liveById = new Map();
  for (const item of current) {
    const id = Number(item.id);
    if (!preserveIds || preserveIds.has(id)) liveById.set(id, item);
  }
  if (!liveById.size) return stableRows(current, snapshot);
  const matched = new Set();
  const merged = snapshot.map(item => {
    const id = Number(item.id);
    if (!liveById.has(id)) return item;
    matched.add(id);
    return liveById.get(id);
  });
  for (const [id, item] of liveById) {
    if (!matched.has(id)) merged.push(item);
  }
  return stableRows(current, merged);
}

// The admin participant list is an observer inbox, not the participants' unread inbox.
export function chatUnreadCount(chat, role) {
  const count = role === "admin" && chat.type !== "personal"
    ? chat.admin_unread_count : chat.unread_count;
  return Math.max(0, Number(count) || 0);
}

export function compareInboxChats(a, b, role) {
  return Number(chatUnreadCount(b, role) > 0) - Number(chatUnreadCount(a, role) > 0) ||
    (b.last_message_at || b.created_at || "").localeCompare(a.last_message_at || a.created_at || "") ||
    b.id - a.id;
}
