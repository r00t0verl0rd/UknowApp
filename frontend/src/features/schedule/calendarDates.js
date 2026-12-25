export const weekDays = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
export const hours = Array.from({ length: 24 }, (_, index) => `${String(index).padStart(2, "0")}:00`);
export const calendarHourHeight = 36;
export const freeTimeDuration = 50;
export const snapToCalendarStep = (minute) => Math.min(24 * 60 - freeTimeDuration, Math.max(0, Math.round(minute / 5) * 5));
export const snapToCursorStep = (minute) => Math.min(23 * 60 + 55, Math.max(0, Math.round(minute / 5) * 5));
export const formatCalendarTime = (minute) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
export const dayKey = (day) => day.key;
export const entryId = (entry) => entry.id;
export const formatDayMonth = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
export const formatMonth = new Intl.DateTimeFormat("ru", { month: "short" });
export const calendarDateKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
export const dayStart = (offset, origin = new Date()) => {
  const date = new Date(origin);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return date;
};
export function slotStart(day, minute) {
  const localTime = `${day}T${formatCalendarTime(minute)}`;
  const date = new Date(localTime);
  if (calendarDateKey(date) !== day || date.getHours() * 60 + date.getMinutes() !== minute) {
    throw new Error("Это местное время недоступно из-за перевода часов.");
  }
  return date.toISOString();
}
