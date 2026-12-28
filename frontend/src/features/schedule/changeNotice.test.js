import { test } from "node:test";
import assert from "node:assert/strict";
import { changeNoticeMessage, isWithinChangeNotice, noticeOptions } from "./changeNotice.js";

test("notice options cover every hour and two or three days", () => {
  assert.deepEqual(noticeOptions.map(option => option.value), [...Array.from({ length: 25 }, (_, i) => i), 48, 72]);
  assert.equal(noticeOptions[0].label, "Без лимита");
  assert.equal(noticeOptions[24].label, "24 часа (1 день)");
  assert.match(changeNoticeMessage(1), /за 1 час до/);
  assert.match(changeNoticeMessage(5), /за 5 часов до/);
  assert.match(changeNoticeMessage(72), /за 3 дня до/);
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
