import { createSignal } from "solid-js";
import { persistentViewValue, savePersistentViewValue } from "./viewSession.js";

const preferenceKey = "settings.timezone";
const fallbackZones = ["UTC", "Europe/Moscow", "Asia/Novosibirsk", "Asia/Tomsk", "Asia/Almaty"];
const supportedZones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : fallbackZones;
export function isValidTimezone(value) {
  if (typeof value !== "string" || !value || value.length > 100) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
}
export const timezoneOptions = ["auto", ...new Set([...fallbackZones, ...supportedZones])]
  .filter(zone => zone === "auto" || isValidTimezone(zone));
const browserZoneKey = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
export const [timezone, setTimezoneValue] = createSignal("auto");
const [browserZone, setBrowserZone] = createSignal(browserZoneKey());
const [clock, setClock] = createSignal(Date.now());
export const currentTimezoneClock = () => clock();
export const activeTimezone = () => timezone() === "auto" ? browserZone() : timezone();
export const effectiveTimezone = () => timezone() === "auto" ? "auto:" + browserZone() : timezone();

export function restoreTimezone(account) {
  const saved = persistentViewValue(account, preferenceKey, "auto");
  // Old numeric UTC offsets cannot encode DST rules, so revert to browser detection.
  setTimezoneValue(saved === "auto" || isValidTimezone(saved) ? saved : "auto");
  setBrowserZone(browserZoneKey());
}
export function saveTimezone(account, value) {
  if (!account || value !== "auto" && !isValidTimezone(value)) return;
  setBrowserZone(browserZoneKey());
  setTimezoneValue(value);
  savePersistentViewValue(account, preferenceKey, value);
}
export function installBrowserTimezoneTracking() {
  const refresh = () => { setBrowserZone(browserZoneKey()); setClock(Date.now()); };
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
  const timer = window.setInterval(refresh, 60_000);
  return () => {
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refresh);
    window.clearInterval(timer);
  };
}
const zoneFormatter = (zone, options) => new Intl.DateTimeFormat("en-GB", { ...options, timeZone: zone });
export function timezoneOffsetMinutes(zone, instant = new Date()) {
  const date = new Date(instant);
  const parts = zoneFormatter(zone, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const values = Object.fromEntries(parts.filter(p => p.type !== "literal").map(p => [p.type, Number(p.value)]));
  const equivalent = Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second);
  return Math.round((equivalent - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}
export function offsetLabel(minutes) {
  const absolute = Math.abs(minutes);
  return "UTC" + (minutes < 0 ? "-" : "+") + String(Math.floor(absolute / 60)).padStart(2, "0") + ":" + String(absolute % 60).padStart(2, "0");
}
/** Short form for compact labels: UTC+7, UTC-3:30, UTC+0. */
export function compactOffsetLabel(minutes) {
  const absolute = Math.abs(minutes);
  const hours = Math.floor(absolute / 60);
  const rest = absolute % 60 ? ":" + String(absolute % 60).padStart(2, "0") : "";
  return "UTC" + (minutes < 0 ? "-" : "+") + hours + rest;
}
const russianCities = {
  "Europe/Moscow": "Москва, Санкт-Петербург",
  "Europe/Kaliningrad": "Калининград",
  "Europe/Samara": "Самара",
  "Europe/Volgograd": "Волгоград",
  "Europe/Saratov": "Саратов",
  "Europe/Ulyanovsk": "Ульяновск",
  "Europe/Astrakhan": "Астрахань",
  "Asia/Yekaterinburg": "Екатеринбург",
  "Asia/Omsk": "Омск",
  "Asia/Novosibirsk": "Новосибирск",
  "Asia/Tomsk": "Томск",
  "Asia/Barnaul": "Барнаул",
  "Asia/Krasnoyarsk": "Красноярск",
  "Asia/Irkutsk": "Иркутск",
  "Asia/Yakutsk": "Якутск",
  "Asia/Vladivostok": "Владивосток",
  "Asia/Magadan": "Магадан",
  "Asia/Kamchatka": "Петропавловск-Камчатский",
  "Asia/Almaty": "Алматы",
  "Asia/Aqtau": "Актау",
  "Asia/Aqtobe": "Актобе",
  "Asia/Atyrau": "Атырау",
  "Asia/Qostanay": "Костанай",
  "Asia/Qyzylorda": "Кызылорда",
  "Asia/Oral": "Уральск",
  "Asia/Shanghai": "Шанхай",
  "Asia/Tokyo": "Токио",
  "Asia/Dubai": "Дубай",
  "Europe/Paris": "Париж",
  "Europe/London": "Лондон",
  "America/New_York": "Нью-Йорк",
  "UTC": "UTC",
};
export const timezoneCity = zone => russianCities[zone] || zone.split("/").pop().replaceAll("_", " ");
export function timezoneLabel(zone, date = new Date()) {
  const actual = zone === "auto" ? browserZoneKey() : zone;
  const time = zoneFormatter(actual, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  return "(" + offsetLabel(timezoneOffsetMinutes(actual, date)) + ") " + timezoneCity(actual) + " — " + time;
}
export function searchTimezones(search, date = new Date()) {
  const query = search.trim().toLocaleLowerCase("ru").replace(/\s+/g, "");
  const offsetQuery = query.match(/^(?:utc|gmt)?([+-])(\d{1,2})(?::?(\d{2}))?$/i);
  const offsetMinutes = offsetQuery
    ? (offsetQuery[1] === "-" ? -1 : 1) * (Number(offsetQuery[2]) * 60 + Number(offsetQuery[3] || 0))
    : null;
  return timezoneOptions.slice(1).filter(zone => {
    if (!query) return true;
    if (offsetMinutes !== null && offsetMinutes === timezoneOffsetMinutes(zone, date)) return true;
    return (timezoneCity(zone) + " " + zone + " " + offsetLabel(timezoneOffsetMinutes(zone, date)))
      .toLocaleLowerCase("ru").replace(/\s+/g, "").includes(query);
  });
}
function wallDateInZone(date, zone) {
  return new Date(date.getTime() + timezoneOffsetMinutes(zone, date) * 60000);
}
export function wallDate(date) {
  return wallDateInZone(new Date(date), activeTimezone());
}
export function formatZoned(date, options) {
  return new Intl.DateTimeFormat("ru-RU", { ...options, timeZone: activeTimezone() }).format(new Date(date));
}
export function zonedSlotStart(day, minute, zone = activeTimezone()) {
  const [year, month, dayOfMonth] = day.split("-").map(Number);
  const localMs = Date.UTC(year, month - 1, dayOfMonth, Math.floor(minute / 60), minute % 60);
  if (!Number.isFinite(localMs)) throw new Error("Некорректная дата.");
  const offsets = new Set([-36, 0, 36].map(hours =>
    timezoneOffsetMinutes(zone, new Date(localMs + hours * 3600000))));
  const matches = [...offsets].map(offset => new Date(localMs - offset * 60000))
    .filter(date => {
      const wall = wallDateInZone(date, zone);
      return wall.toISOString().slice(0, 10) === day &&
        wall.getUTCHours() * 60 + wall.getUTCMinutes() === minute;
    });
  if (matches.length !== 1) throw new Error(matches.length
    ? "Это местное время повторяется при переводе часов. Выберите другое время."
    : "Это местное время недоступно из-за перевода часов.");
  return matches[0].toISOString();
}
export function startOfZonedDay(day, zone = activeTimezone()) {
  const [year, month, d] = day.split("-").map(Number);
  const probe = Date.UTC(year, month - 1, d, 12);
  const offsets = [...new Set([-36, 0, 36].map(h => timezoneOffsetMinutes(zone, new Date(probe + h * 3600000))))];
  const candidates = offsets.map(offset => Date.UTC(year, month - 1, d) - offset * 60000)
    .filter(ms => wallDateInZone(new Date(ms), zone).toISOString().slice(0, 10) === day);
  if (candidates.length) return new Date(Math.min(...candidates));
  // When local midnight is skipped, take the earliest instant later on that date.
  const next = offsets.map(offset => Date.UTC(year, month - 1, d) - offset * 60000)
    .filter(ms => wallDateInZone(new Date(ms), zone).toISOString().slice(0, 10) > day);
  if (!next.length) throw new Error("Эта календарная дата недоступна в выбранном часовом поясе.");
  return new Date(Math.min(...next));
}
