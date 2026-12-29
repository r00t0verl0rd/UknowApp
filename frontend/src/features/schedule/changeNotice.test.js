import { test } from "node:test";
import assert from "node:assert/strict";
import { isWithinChangeNotice, noticeDuration, noticeOptions } from "./changeNotice.js";

test("notice options match the compact schedule menu", () => {
  assert.deepEqual(noticeOptions.map(option => option.value), [1, 2, 3, 4, 5, 6, 12, 24, 48, 72]);
  assert.equal(noticeOptions[0].label, "1 час");
  assert.equal(noticeOptions[7].label, "1 день");
  assert.equal(noticeDuration(1), "1 час");
  assert.equal(noticeDuration(5), "5 часов");
  assert.equal(noticeDuration(22), "22 часа");
  assert.equal(noticeDuration(72), "3 дня");
});

test("notice is exclusive of the boundary, and zero removes the notice", () => {
  const startsAt = "2026-12-30T12:00:00Z";
  const start = Date.parse(startsAt);
  for (const hours of [1, 5, 24, 48, 72]) {
    assert.equal(isWithinChangeNotice(startsAt, start - hours * 3600_000, hours), false);
    assert.equal(isWithinChangeNotice(startsAt, start - hours * 3600_000 + 1, hours), true);
  }
  assert.equal(isWithinChangeNotice(startsAt, start - 1, 0), false);
});
