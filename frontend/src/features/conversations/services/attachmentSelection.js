import { orderConversationMessages } from "./messageState.js";

export const MAX_ATTACHMENTS = 13;
const collator = new Intl.Collator(["ru", "en"], { numeric: true, sensitivity: "base" });

// Sort only the current picker/drop event, never previously queued entries.
export function sortAddedFiles(files) {
  return Array.from(files).sort((a, b) => collator.compare(a.name, b.name));
}

const randomGroupId = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, "0")).join("");

export function assignAttachmentGroups(entries, newId = randomGroupId) {
  const fresh = entries.filter(entry => !entry.grouped);
  // A standalone failed upload must also keep its original id on retries.
  if (fresh.length < 2) return entries.map(entry => entry.grouped ? entry : { ...entry, grouped: true });
  const group = newId().replaceAll("-", "");
  let index = 0;
  return entries.map(entry => entry.grouped ? entry : {
    ...entry, grouped: true, id: "ag:" + group + ":" + String(index++).padStart(2, "0"),
  });
}

// Server group IDs are hashes scoped to the sender and conversation. During
// optimistic delivery use the shared client batch ID to keep the very same
// group mounted while each local row is replaced by its authoritative echo.
function clientGroupKey(message) {
  const match = /^ag:([0-9a-f]{32}):([0-9]{2})$/.exec(message.metadata?.client_message_id || "");
  if (!match || Number(match[2]) !== message.metadata?.attachment_group?.index) return null;
  return "group:client:" + message.sender_role + ":" + match[1];
}

export function groupVisibleMessages(messages) {
  const result = [];
  const groups = new Map();
  // Never combine distinct authoritative groups even if a malformed client
  // reuses a batch ID. A conversation normally has one sender per role.
  const authoritative = new Map();
  for (const message of messages) {
    const key = clientGroupKey(message);
    const group = message.metadata?.attachment_group;
    if (!key || !group?.id || Number(message.id) <= 0 || !Number.isSafeInteger(Number(message.id))) continue;
    if (!authoritative.has(key)) authoritative.set(key, group.id);
    else if (authoritative.get(key) !== group.id) authoritative.set(key, null);
  }
  // Anchor each group to its earliest visible persisted ID, never its timestamp
  // or the order in which the HTTP/SSE responses reached this device.
  for (const message of orderConversationMessages(messages)) {
    const group = message.metadata?.attachment_group;
    if (!group?.id || !Number.isInteger(group.index) || !message.metadata?.media) {
      result.push({ key: "message:" + message.id, messages: [message], grouped: false });
      continue;
    }
    const clientKey = clientGroupKey(message);
    const key = clientKey && authoritative.get(clientKey) !== null ? clientKey : "group:" + group.id;
    let item = groups.get(key);
    if (!item) {
      item = { key, messages: [], grouped: true };
      groups.set(key, item);
      result.push(item);
    }
    item.messages.push(message);
  }
  for (const item of groups.values()) {
    if (item.messages.length === 1) {
      item.key = "message:" + item.messages[0].id;
      item.grouped = false;
    } else {
      item.messages.sort((a, b) =>
        a.metadata.attachment_group.index - b.metadata.attachment_group.index || Number(a.id) - Number(b.id));
    }
  }
  return result;
}
