import { request } from "./api.js";

const PREFIX = "uknowapp-view-sync-v1:";
let active = null;
let timer;
let sending = false;
let generation = 0;

function read(key) {
  try {
    const value = JSON.parse(localStorage.getItem(PREFIX + key) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }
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

// Read-only API snapshots use the existing account-scoped storage, not the PATCH queue.
export function readViewSnapshot(account, name) {
  return account ? read("snapshot:" + account)[name] ?? null : null;
}
export function saveViewSnapshot(account, name, value) {
  if (account) write("snapshot:" + account, { ...read("snapshot:" + account), [name]: value });
}

export function activeViewAccount() { return active; }

export function syncedViewValues(account) {
  return account == null ? {} : read("values:" + account);
}

export function syncedViewValue(account, name, fallback) {
  if (!account) return fallback;
  const values = read("values:" + account);
  return Object.hasOwn(values, name) ? values[name] : fallback;
}
export function queueViewValues(account, patch) {
  if (account == null) return;
  const values = syncedViewValues(account);
  const changes = Object.entries(patch).filter(([name, value]) =>
    JSON.stringify(values[name]) !== JSON.stringify(value));
  if (!changes.length) return;
  const next = Object.fromEntries(changes);
  write("values:" + account, { ...values, ...next });
  write("pending:" + account, { ...read("pending:" + account), ...next });
  if (active === account) schedule();
}

export function queueViewValue(account, name, value) {
  queueViewValues(account, { [name]: value });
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
