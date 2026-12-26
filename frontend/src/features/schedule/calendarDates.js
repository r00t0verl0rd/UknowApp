import { wallDate, zonedSlotStart, startOfZonedDay } from "../../shared/services/timezone.js";
export const weekDays = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
export const hours = Array.from({ length: 24 }, (_, index) => `${String(index).padStart(2, "0")}:00`);
export const calendarHourHeight = 36;
export const calendarDefaultHour = 10;
export const freeTimeDuration = 50;
export const snapToCalendarStep = minute => Math.min(24 * 60 - freeTimeDuration, Math.max(0, Math.round(minute / 5) * 5));
export const snapToCursorStep = minute => Math.min(23 * 60 + 55, Math.max(0, Math.round(minute / 5) * 5));
export const formatCalendarTime = minute => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
export const dayKey = day => day.key;
export const entryId = entry => entry.id;
export const formatDayMonth = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short", timeZone: "UTC" });
export const formatMonth = new Intl.DateTimeFormat("ru", { month: "short", timeZone: "UTC" });
export const calendarDateKey = date => wallDate(date).toISOString().slice(0, 10);
export const calendarMinute = date => { const wall = wallDate(date); return wall.getUTCHours() * 60 + wall.getUTCMinutes() + wall.getUTCSeconds() / 60; };
export const dayStart = (offset, origin = new Date()) => {
  const local = wallDate(origin);
  const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + offset))
    .toISOString().slice(0, 10);
  return startOfZonedDay(day);
};
export const slotStart = (day, minute) => zonedSlotStart(day, minute);
