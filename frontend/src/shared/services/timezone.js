import { createSignal } from "solid-js";
import { persistentViewValue, savePersistentViewValue } from "./viewSession.js";

const preferenceKey = "settings.timezone";
export function isValidTimezone(value) {
  if (typeof value !== "string" || !value || value.length > 100) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
}
const [catalog, setCatalog] = createSignal(null);
export const timezoneCatalogReady = () => Boolean(catalog());
const [catalogFailed, setCatalogFailed] = createSignal(false);
export const timezoneCatalogFailed = catalogFailed;
let catalogRequest;
export function loadTimezoneCatalog() {
  if (!catalogRequest) {
    setCatalogFailed(false);
    catalogRequest = import("./timezoneCatalog.js").then(({ zoneIds, zoneCities }) => {
      setCatalog({ zoneIds, cities: zoneCities });
    }).catch(() => { catalogRequest = undefined; setCatalogFailed(true); });
  }
  return catalogRequest;
}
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
  const refresh = () => { if (document.hidden) return; setBrowserZone(browserZoneKey()); setClock(Date.now()); };
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
  const timer = window.setInterval(refresh, 60_000);
  return () => {
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refresh);
    window.clearInterval(timer);
  };
}
const zoneFormatters = new Map();
const zoneFormatter = (zone, options, locale = "en-GB") => {
  const key = locale + "|" + zone + "|" + JSON.stringify(options);
  if (!zoneFormatters.has(key)) zoneFormatters.set(key, new Intl.DateTimeFormat(locale, { ...options, timeZone: zone }));
  return zoneFormatters.get(key);
};
// Cache by exact second so DST transitions retain their original boundaries.
const offsetsByInstant = new Map();
export function timezoneOffsetMinutes(zone, instant = new Date()) {
  const date = new Date(instant);
  const second = Math.floor(date.getTime() / 1000);
  const key = zone + "|" + second;
  const cached = offsetsByInstant.get(key);
  if (cached !== undefined) return cached;
  const parts = zoneFormatter(zone, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const values = Object.fromEntries(parts.filter(p => p.type !== "literal").map(p => [p.type, Number(p.value)]));
  const equivalent = Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second);
  const offset = Math.round((equivalent - second * 1000) / 60_000);
  if (offsetsByInstant.size >= 2048) offsetsByInstant.delete(offsetsByInstant.keys().next().value);
  offsetsByInstant.set(key, offset);
  return offset;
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
export function timezoneCity(zone) {
  const data = catalog();
  if (!data && zone !== "UTC") void loadTimezoneCatalog();
  return (zone === "Asia/Kamchatka" ? "Петропавловск-Камчатский" : data?.cities[zone]) || (zone === "UTC" ? "UTC" : zone.split("/").pop().replaceAll("_", " "));
}
export function timezoneLabel(zone, date = new Date()) {
  const actual = zone === "auto" ? browserZoneKey() : zone;
  const time = zoneFormatter(actual, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  return "(" + offsetLabel(timezoneOffsetMinutes(actual, date)) + ") " + timezoneCity(actual) + " — " + time;
}
let geographicZones;
function supportedGeographicZones(data) {
  if (geographicZones) return geographicZones;
  const supported = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const canonical = new Set();
  geographicZones = [...new Set(["UTC", ...data.zoneIds, ...supported])].filter(zone => {
    try {
      const key = new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
      if (canonical.has(key)) return false;
      canonical.add(key);
      return true;
    } catch { return false; }
  });
  return geographicZones;
}
let catalogMinute;
let catalogEntries;
let catalogByZone;
const cityOrder = new Intl.Collator("ru");
function timezoneEntries(date) {
  const data = catalog();
  if (!data) { void loadTimezoneCatalog(); return []; }
  const minute = Math.floor(new Date(date).getTime() / 60_000);
  if (catalogMinute !== minute) {
    catalogMinute = minute;
    catalogEntries = supportedGeographicZones(data).map(zone => {
      const offset = timezoneOffsetMinutes(zone, date);
      const city = timezoneCity(zone);
      const searchable = [city, zone, offsetLabel(offset), compactOffsetLabel(offset)]
        .join(" ").toLocaleLowerCase("ru").replace(/\s+/g, "");
      return { zone, city, offset, searchable };
    }).sort((a, b) => a.offset - b.offset || cityOrder.compare(a.city, b.city));
    catalogByZone = new Map(catalogEntries.map(entry => [entry.zone, entry]));
  }
  return catalogEntries;
}
export function searchTimezones(search, date = new Date()) {
  const query = search.trim().toLocaleLowerCase("ru").replace(/\s+/g, "");
  const offsetQuery = query.match(/^(?:utc|gmt)?([+-])(\d{1,2})(?::?(\d{2}))?$/i);
  const offsetMinutes = offsetQuery && Number(offsetQuery[3] || 0) < 60
    ? (offsetQuery[1] === "-" ? -1 : 1) * (Number(offsetQuery[2]) * 60 + Number(offsetQuery[3] || 0))
    : null;
  return timezoneEntries(date).filter(entry => !query ||
    (offsetMinutes !== null ? entry.offset === offsetMinutes : entry.searchable.includes(query)))
    .map(entry => entry.zone);
}
export function timezoneSummary(zone, date = new Date()) {
  const entry = catalogMinute === Math.floor(new Date(date).getTime() / 60_000) ? catalogByZone?.get(zone) : undefined;
  return { city: entry?.city ?? timezoneCity(zone), offset: offsetLabel(entry?.offset ?? timezoneOffsetMinutes(zone, date)) };
}
function wallDateInZone(date, zone) {
  return new Date(date.getTime() + timezoneOffsetMinutes(zone, date) * 60000);
}
export function wallDate(date) {
  return wallDateInZone(new Date(date), activeTimezone());
}
export function formatZoned(date, options) {
  return zoneFormatter(activeTimezone(), options, "ru-RU").format(new Date(date));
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
