import { wallDate, zonedSlotStart, startOfZonedDay } from "../../shared/services/timezone.js";
export const weekDays = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
export const hours = Array.from({ length: 24 }, (_, index) => `${String(index).padStart(2, "0")}:00`);
export const calendarHourHeight = 48;
export const calendarDefaultHour = 10;
export const freeTimeDuration = 50;
export const snapToCalendarStep = minute => Math.min(24 * 60 - freeTimeDuration, Math.max(0, Math.round(minute / 5) * 5));
export const snapToCursorStep = minute => Math.min(23 * 60 + 55, Math.max(0, Math.round(minute / 5) * 5));
// Times past midnight wrap to the next day's clock: 1485 (23:55 + 50 min) -> 00:45.
export const formatCalendarTime = minute => {
  const wrapped = ((minute % 1440) + 1440) % 1440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, "0")}:${String(wrapped % 60).padStart(2, "0")}`;
};
export const dayKey = day => day.key;
export const entryId = entry => entry.id;
export const formatDayMonth = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short", timeZone: "UTC" });
export const formatMonth = new Intl.DateTimeFormat("ru", { month: "short", timeZone: "UTC" });
export const calendarDateKey = date => wallDate(date).toISOString().slice(0, 10);
export const calendarMinute = date => { const wall = wallDate(date); return wall.getUTCHours() * 60 + wall.getUTCMinutes() + wall.getUTCSeconds() / 60; };
// Headers only need civil dates. Resolve the zone once, then step in calendar days.
export function calendarDays(origin, offset, count) {
  const local = wallDate(origin);
  const first = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + offset);
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(first + index * 86_400_000);
    const weekday = date.getUTCDay();
    return { key: date.toISOString().slice(0, 10), label: `${weekDays[weekday]} ${date.getUTCDate()}`,
      isWeekend: weekday === 0 || weekday === 6 };
  });
}
export const dayStart = (offset, origin = new Date()) => {
  const local = wallDate(origin);
  const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + offset))
    .toISOString().slice(0, 10);
  return startOfZonedDay(day);
};
// Date arithmetic is performed in the selected calendar timezone, not in
// elapsed milliseconds. Clamp month ends (e.g. May 31 -> February 28/29).
const dayNumber = date => Math.floor(date.getTime() / 86_400_000);
const shiftMonths = (date, months) => {
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return target;
};
export function calendarNavigationBounds(origin, now = new Date()) {
  const baseDay = dayNumber(wallDate(origin));
  const today = wallDate(now);
  return {
    todayOffset: dayNumber(today) - baseDay,
    minDayOffset: dayNumber(shiftMonths(today, -3)) - baseDay,
    maxDayOffset: dayNumber(shiftMonths(today, 12)) - baseDay,
  };
}
export const slotStart = (day, minute) => zonedSlotStart(day, minute);

// The push carries the UTC instant; calendar days are compared in the account timezone.
export function readScheduleLink(search) {
  const params = new URLSearchParams(search);
  const raw = params.get("lessonAt");
  const instant = raw ? new Date(raw) : null;
  const participant = Number(params.get("participant"));
  return {
    instant: instant && Number.isFinite(instant.getTime()) ? instant : null,
    participant: Number.isSafeInteger(participant) && participant > 0 ? String(participant) : null,
  };
}
export function calendarDayOffset(date, origin) {
  return (Date.parse(calendarDateKey(date)) - Date.parse(calendarDateKey(origin))) / 86_400_000;
}
