import test from "node:test";
import assert from "node:assert/strict";
import { calendarNavigationBounds, calendarDateKey, dayStart } from "./calendarDates.js";
import { setTimezoneValue } from "../../shared/services/timezone.js";

test("calendar limits are three calendar months back and one calendar year ahead, clamped to month ends", () => {
  setTimezoneValue("UTC");
  try {
    for (const [today, earliest, latest] of [
      ["2026-05-31", "2026-02-28", "2027-05-31"],
      ["2024-02-29", "2023-11-29", "2025-02-28"],
      ["2026-12-26", "2026-09-26", "2027-12-26"],
    ]) {
      const now = new Date(today + "T12:00:00Z");
      const limits = calendarNavigationBounds(now, now);
      assert.equal(limits.todayOffset, 0);
      assert.equal(calendarDateKey(dayStart(limits.minDayOffset, now)), earliest);
      assert.equal(calendarDateKey(dayStart(limits.maxDayOffset, now)), latest);
    }
  } finally { setTimezoneValue("auto"); }
});
test("navigation limits roll with the current date in the selected timezone", () => {
  setTimezoneValue("Asia/Novosibirsk");
  try {
    const origin = new Date("2026-12-26T16:30:00Z");
    const now = new Date("2026-12-26T17:30:00Z");
    const limits = calendarNavigationBounds(origin, now);
    assert.equal(limits.todayOffset, 1);
    assert.equal(calendarDateKey(dayStart(limits.minDayOffset, origin)), "2026-09-27");
    assert.equal(calendarDateKey(dayStart(limits.maxDayOffset, origin)), "2027-12-27");
  } finally { setTimezoneValue("auto"); }
});
