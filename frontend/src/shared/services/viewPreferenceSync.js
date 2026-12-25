import { request } from "./api.js";

const PREFIX = "uknowapp-view-sync-v1:";
let active = null;
let timer;
let sending = false;
let generation = 0;

function read(key) {
  try { return JSON.parse(localStorage.getItem(PREFIX + key) || "{}"); }
  catch { return {}; }
}
function write(key, value) {
  try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* Storage is optional. */ }
}
function schedule(delay = 500) {
  clearTimeout(timer);
  timer = setTimeout(flush, delay);
}
async function flush() {
  if (!active || sending) return;
  const account = active;
  const pending = read("pending:" + account);
  if (!Object.keys(pending).length) return;
  sending = true;
  let succeeded = false;
  try {
    const entries = Object.entries(pending);
    for (let i = 0; i < entries.length; i += 80) {
      if (active !== account) return;
      await request("/api/view-preferences", {
        method: "PATCH", body: JSON.stringify({ values: Object.fromEntries(entries.slice(i, i + 80)) }),
      });
    }
    const latest = read("pending:" + account);
    for (const [key, value] of Object.entries(pending)) {
      if (JSON.stringify(latest[key]) === JSON.stringify(value)) delete latest[key];
    }
    write("pending:" + account, latest);
    succeeded = true;
  } catch {
    // Keep unsent changes for the next connection or login.
    if (active === account) schedule(5000);
  } finally {
    sending = false;
    if (active && (active !== account || (succeeded && Object.keys(read("pending:" + active)).length))) schedule();
  }
}

export function activeViewAccount() { return active; }

export function syncedViewValue(account, name, fallback) {
  if (!account) return fallback;
  const values = read("values:" + account);
  return Object.hasOwn(values, name) ? values[name] : fallback;
}
export function queueViewValue(account, name, value) {
  if (!account) return;
  const values = read("values:" + account);
  if (JSON.stringify(values[name]) === JSON.stringify(value)) return;
  write("values:" + account, { ...values, [name]: value });
  write("pending:" + account, { ...read("pending:" + account), [name]: value });
  if (active === account) schedule();
}

export async function activateViewPreferences(account) {
  if (!account || active === account) return;
  const attempt = ++generation;
  active = null;
  let remote;
  try { remote = (await request("/api/view-preferences")).values; } catch { /* Local fallback. */ }
  if (attempt !== generation) return;
  const local = read("values:" + account);
  const pending = read("pending:" + account);
  write("values:" + account, { ...local, ...(remote || {}), ...pending });
  active = account;
  schedule();
}

export function deactivateViewPreferences() {
  generation++;
  active = null;
  clearTimeout(timer);
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => schedule(0));
}
