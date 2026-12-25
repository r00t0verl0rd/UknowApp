import { createSignal } from "solid-js";

export const timezoneOptions = ["auto", ...Array.from({ length: 27 }, (_, i) => String(i - 12))];
const key = "uknowapp-timezone";
let saved = "auto";
try { saved = localStorage.getItem(key) ?? "auto"; } catch {}
export const [timezone, setTimezoneValue] = createSignal(timezoneOptions.includes(saved) ? saved : "auto");
export function setTimezone(value) {
  if (!timezoneOptions.includes(value)) return;
  setTimezoneValue(value);
  try { localStorage.setItem(key, value); } catch {}
}
export const timezoneLabel = value => value === "auto" ? "Автоматически" : Number(value) === 0 ? "UTC+0" : "UTC" + (Number(value) > 0 ? "+" : "−") + Math.abs(Number(value));
export function wallDate(date) {
  const value = timezone();
  const offset = value === "auto" ? -date.getTimezoneOffset() : Number(value) * 60;
  return new Date(date.getTime() + offset * 60000);
}
export function formatZoned(date, options) {
  return new Intl.DateTimeFormat("ru-RU", { ...options, timeZone: "UTC" }).format(wallDate(new Date(date)));
}
