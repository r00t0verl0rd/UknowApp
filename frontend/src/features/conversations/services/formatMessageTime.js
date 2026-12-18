// Даты без часового пояса считаем временем UTC.
export function parseMessageDate(value) {
  if (!value) return null;
  const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value + "Z";
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? timestamp : null;
}

// Use the browser's local calendar and clock, not a rolling 24-hour window.
const two = number => String(number).padStart(2, "0");
const localDate = date => two(date.getDate()) + "." + two(date.getMonth() + 1);
const messageDate = date => two(date.getDate()) + "/" + two(date.getMonth() + 1);
const localTime = date => two(date.getHours()) + ":" + two(date.getMinutes());
const weekdays = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

export function nextLocalMidnight(nowMs = Date.now()) {
  const next = new Date(nowMs);
  return next.setHours(24, 0, 0, 0);
}

export function formatMessageTime(value, nowMs = Date.now()) {
  const timestamp = parseMessageDate(value);
  if (timestamp === null) return "";
  const today = new Date(nowMs);
  today.setHours(0, 0, 0, 0);
  const date = new Date(timestamp);
  if (timestamp >= today.getTime() && date.getDate() === today.getDate() && date.getMonth() === today.getMonth() && date.getFullYear() === today.getFullYear()) {
    return localTime(date);
  }
  const weekStart = new Date(today);
  weekStart.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  if (timestamp >= weekStart.getTime() && timestamp < today.getTime()) {
    return weekdays[date.getDay()] + ", " + localTime(date);
  }
  return messageDate(date) + ", " + localTime(date);
}

// The archive always includes the message date, including today's messages.
export function attachmentArchiveName(value) {
  const timestamp = parseMessageDate(value);
  if (timestamp === null) return { fileName: "Attachments.zip", offset: 0 };
  const date = new Date(timestamp);
  const stamp = localDate(date) + ", " + localTime(date);
  return { fileName: "Attachments (" + stamp + ").zip", offset: -date.getTimezoneOffset() };
}
