import { createSignal } from "solid-js";
import { persistentViewValue, savePersistentViewValue } from "./viewSession.js";

export const timezoneOptions = ["auto", ...Array.from({ length: 27 }, (_, i) => String(i - 12))];
const preferenceKey = "settings.timezone";
const normalize = value => timezoneOptions.includes(value) ? value : "auto";
export const [timezone, setTimezoneValue] = createSignal("auto");
const browserZoneKey = () => Intl.DateTimeFormat().resolvedOptions().timeZone + ":" + new Date().getTimezoneOffset();
const [browserZone, setBrowserZone] = createSignal(browserZoneKey());
export const effectiveTimezone = () => timezone() === "auto" ? "auto:" + browserZone() : timezone();

export function restoreTimezone(account) {
  setTimezoneValue(normalize(persistentViewValue(account, preferenceKey, "auto")));
  setBrowserZone(browserZoneKey());
}
export function saveTimezone(account, value) {
  if (!account || !timezoneOptions.includes(value)) return;
  setBrowserZone(browserZoneKey());
  setTimezoneValue(value);
  savePersistentViewValue(account, preferenceKey, value);
}
export function installBrowserTimezoneTracking() {
  const refresh = () => setBrowserZone(browserZoneKey());
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
  const timer = window.setInterval(refresh, 60_000);
  return () => {
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refresh);
    window.clearInterval(timer);
  };
}
export const timezoneLabel = value => value === "auto" ? "Автоматически" : Number(value) === 0 ? "UTC+0" : "UTC" + (Number(value) > 0 ? "+" : "−") + Math.abs(Number(value));
export function wallDate(date) {
  const value = timezone();
  if (value === "auto") browserZone();
  const offset = value === "auto" ? -date.getTimezoneOffset() : Number(value) * 60;
  return new Date(date.getTime() + offset * 60000);
}
export function formatZoned(date, options) {
  return new Intl.DateTimeFormat("ru-RU", { ...options, timeZone: "UTC" }).format(wallDate(new Date(date)));
}
