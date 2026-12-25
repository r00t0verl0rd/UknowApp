import test from "node:test";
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
  globalThis.fetch = async (_, options) => {
    calls.push(options.method || "GET");
    const values = { "value:navigation.page": "schedule" };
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
  queueViewValue("admin:1", "value:navigation.page", "users");
  assert.equal(syncedViewValue("teacher:1", "value:navigation.page", null), null);
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.ok(calls.includes("PATCH"));
  deactivateViewPreferences();
  await activateViewPreferences("teacher:1");
  assert.equal(syncedViewValue("teacher:1", "value:navigation.page"), "schedule");
});
