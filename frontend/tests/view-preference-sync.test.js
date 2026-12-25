import test from "node:test";
import { readScrollPositions, saveScrollPositions, saveViewPreference, viewPreference } from "../src/shared/services/viewSession.js";
import assert from "node:assert/strict";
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
  deactivateViewPreferences();
  server["value:navigation.page"] = "schedule";
  await activateViewPreferences("teacher:1");
  assert.equal(syncedViewValue("teacher:1", "value:navigation.page"), "schedule");
});
