import test from "node:test";
import assert from "node:assert/strict";
import { scheduleCounterRefresh } from "./scheduleEvents.js";

test("schedule counters refresh from the server clock instead of the device clock", () => {
  const originalSetTimeout = globalThis.setTimeout;
  let delay;
  const refresh = () => {};
  globalThis.setTimeout = (_callback, milliseconds) => {
    delay = milliseconds;
    return 17;
  };
  try {
    const timer = scheduleCounterRefresh(1_000, 700, refresh);
    assert.equal(timer, 17);
    assert.equal(delay, 300_100);
    scheduleCounterRefresh(700 + 30 * 86400, 700, refresh);
    assert.equal(delay, 2_147_483_647);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("schedule counter deadline already passed is refreshed once promptly", () => {
  const originalSetTimeout = globalThis.setTimeout;
  let delay;
  globalThis.setTimeout = (_callback, milliseconds) => {
    delay = milliseconds;
    return 18;
  };
  try {
    scheduleCounterRefresh(699, 700, () => {});
    assert.equal(delay, 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});
