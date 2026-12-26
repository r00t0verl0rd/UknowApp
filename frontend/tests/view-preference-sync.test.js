import test from "node:test";
import { readScrollPositions, saveScrollPositions, saveViewPreference, viewPreference } from "../src/shared/services/viewSession.js";
import assert from "node:assert/strict";
import { timezone, restoreTimezone, saveTimezone, wallDate } from "../src/shared/services/timezone.js";
import { dayStart, slotStart } from "../src/features/schedule/calendarDates.js";
import {
  activateViewPreferences, deactivateViewPreferences, queueViewValue, syncedViewValue,
} from "../src/shared/services/viewPreferenceSync.js";

test("account preferences restore from the server and keep pending changes isolated", async t => {
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const savedFetch = globalThis.fetch;
  const data = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  } });
  const calls = [];
  const server = {
    "value:navigation.page": "schedule",
    "value:settings.timezone": "Europe/Moscow",
    state: { preferences: { "chats.filter": "all", "users.sort": "teachers" } },
  };
  globalThis.fetch = async (_, options) => {
    calls.push(options.method || "GET");
    const values = server;
    if (options.method === "PATCH") Object.assign(values, JSON.parse(options.body).values);
    return new Response(JSON.stringify({ values }), { status: 200 });
  };
  t.after(() => {
    deactivateViewPreferences();
    globalThis.fetch = savedFetch;
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else delete globalThis.localStorage;
  });
  await activateViewPreferences("admin:1");
  assert.equal(syncedViewValue("admin:1", "value:navigation.page"), "schedule");
  assert.equal(viewPreference("admin:1", "users.sort"), "teachers");
  restoreTimezone("admin:1");
  assert.equal(timezone(), "Europe/Moscow");
  const instant = new Date("2026-12-26T21:30:00Z");
  assert.equal(wallDate(instant).toISOString(), "2026-12-27T00:30:00.000Z");
  saveTimezone("admin:1", "Asia/Novosibirsk");
  assert.equal(timezone(), "Asia/Novosibirsk");
  assert.equal(dayStart(0, instant).toISOString(), "2026-12-26T17:00:00.000Z");
  assert.equal(slotStart("2026-12-27", 270), "2026-12-26T21:30:00.000Z");
  // A second device changes the filter while this device scrolls and changes the sort.
  server["preference:chats.filter"] = "unread";
  saveScrollPositions("admin:1", "users", { content: { top: 210, left: 0 } });
  saveViewPreference("admin:1", "users.sort", "students");
  queueViewValue("admin:1", "value:navigation.page", "users");
  assert.equal(syncedViewValue("teacher:1", "value:navigation.page", null), null);
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.ok(calls.includes("PATCH"));
  deactivateViewPreferences();
  assert.equal(server["preference:chats.filter"], "unread");
  assert.equal(server.state.preferences["users.sort"], "teachers");
  data.clear();
  await activateViewPreferences("admin:1");
  assert.equal(viewPreference("admin:1", "chats.filter"), "unread");
  assert.equal(viewPreference("admin:1", "users.sort"), "students");
  assert.equal(readScrollPositions("admin:1", "users").content.top, 210);
  restoreTimezone("admin:1");
  assert.equal(timezone(), "Asia/Novosibirsk");
  assert.equal(server["value:settings.timezone"], "Asia/Novosibirsk");
  saveTimezone("admin:1", "auto");
  const previousZone = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    restoreTimezone("admin:1");
    assert.equal(wallDate(instant).toISOString(), "2026-12-26T16:30:00.000Z");
    process.env.TZ = "Asia/Novosibirsk";
    restoreTimezone("admin:1");
    assert.equal(wallDate(instant).toISOString(), "2026-12-27T04:30:00.000Z");
    assert.equal(timezone(), "auto");
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.equal(server["value:settings.timezone"], "auto");
  deactivateViewPreferences();
  server["value:navigation.page"] = "schedule";
  delete server["value:settings.timezone"];
  await activateViewPreferences("teacher:1");
  assert.equal(syncedViewValue("teacher:1", "value:navigation.page"), "schedule");
  restoreTimezone("teacher:1");
  assert.equal(timezone(), "auto");
  saveTimezone("teacher:1", "America/New_York");
  restoreTimezone("admin:1");
  assert.equal(timezone(), "auto");
  restoreTimezone("teacher:1");
  assert.equal(timezone(), "America/New_York");
});
