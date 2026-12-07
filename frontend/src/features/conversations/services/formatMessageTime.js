// Даты без часового пояса считаем временем UTC.
export const MESSAGE_DAY_MS = 24 * 60 * 60 * 1000;

export function parseMessageDate(value) {
  if (!value) return null;
  const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value + "Z";
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? timestamp : null;
}

// Reuse the two expensive locale formatters across all message rows.
const timeFormat = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" });
const dateTimeFormat = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
});

export function formatMessageTime(value, nowMs = Date.now()) {
  const timestamp = parseMessageDate(value);
  if (timestamp === null) return "";
  const showDate = nowMs - timestamp >= MESSAGE_DAY_MS;
  return (showDate ? dateTimeFormat : timeFormat).format(timestamp);
}

// The archive always includes the message date, including today's messages.
export function attachmentArchiveName(value) {
  const timestamp = parseMessageDate(value);
  if (timestamp === null) return { fileName: "Attachments.zip", offset: 0 };
  const date = new Date(timestamp);
  const two = number => String(number).padStart(2, "0");
  const stamp = two(date.getDate()) + "." + two(date.getMonth() + 1) + ", " +
    two(date.getHours()) + ":" + two(date.getMinutes());
  return { fileName: "Attachments (" + stamp + ").zip", offset: -date.getTimezoneOffset() };
}
