export const MAX_ATTACHMENTS = 13;
const collator = new Intl.Collator(["ru", "en"], { numeric: true, sensitivity: "base" });

// Sort only the current picker/drop event, never previously queued entries.
export function sortAddedFiles(files) {
  return Array.from(files).sort((a, b) => collator.compare(a.name, b.name));
}

export function assignAttachmentGroups(entries, newId = () => globalThis.crypto.randomUUID()) {
  const fresh = entries.filter(entry => !entry.grouped);
  if (fresh.length < 2) return entries;
  const group = newId().replaceAll("-", "");
  let index = 0;
  return entries.map(entry => entry.grouped ? entry : {
    ...entry, grouped: true, id: "ag:" + group + ":" + String(index++).padStart(2, "0"),
  });
}

// Keep one stable top-level item for a group, including across SSE updates.
export function groupVisibleMessages(messages) {
  const result = [];
  const groups = new Map();
  for (const message of messages) {
    const group = message.metadata?.attachment_group;
    if (!group?.id || !Number.isInteger(group.index) || !message.metadata?.media) {
      result.push({ key: "message:" + message.id, messages: [message], grouped: false });
      continue;
    }
    const key = "group:" + group.id;
    let item = groups.get(key);
    if (!item) {
      item = { key, messages: [], grouped: true };
      groups.set(key, item);
      result.push(item);
    }
    item.messages.push(message);
  }
  for (const item of groups.values()) item.messages.sort((a, b) =>
    a.metadata.attachment_group.index - b.metadata.attachment_group.index);
  return result;
}
