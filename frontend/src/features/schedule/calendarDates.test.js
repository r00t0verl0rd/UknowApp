import test from "node:test";
import assert from "node:assert/strict";
import { calendarDays, calendarNavigationBounds, calendarDateKey, dayStart, formatCalendarTime, readScheduleLink, calendarDayOffset } from "./calendarDates.js";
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

test("schedule push opens the correct local date and participant", () => {
  setTimezoneValue("Asia/Novosibirsk");
  try {
    const link = readScheduleLink("?lessonAt=2026-12-26T18%3A30%3A00Z&participant=12");
    assert.equal(link.participant, "12");
    assert.equal(calendarDateKey(link.instant), "2026-12-27");
    assert.equal(calendarDayOffset(link.instant, new Date("2026-12-26T12:00:00Z")), 1);
    assert.deepEqual(readScheduleLink("?lessonAt=bad&participant=-2"), { instant: null, participant: null });
  } finally { setTimezoneValue("auto"); }
});

test("calendar times past midnight wrap to the next day", () => {
  assert.equal(formatCalendarTime(23 * 60 + 55 + 50), "00:45");
  assert.equal(formatCalendarTime(23 * 60 + 10), "23:10");
  assert.equal(formatCalendarTime(0), "00:00");
});

test("calendar headers follow local dates across clock changes and year boundaries", () => {
  try {
    for (const zone of ["Europe/Berlin", "Asia/Novosibirsk", "America/New_York"]) {
      setTimezoneValue(zone);
      for (const instant of ["2026-03-22T23:30Z", "2026-10-25T02:30Z", "2026-12-31T20:30Z"]) {
        const origin = new Date(instant);
        const days = calendarDays(origin, -14, 42);
        assert.equal(days.length, 42);
        days.forEach((day, i) => assert.equal(day.key, calendarDateKey(dayStart(i - 14, origin))));
      }
    }
  } finally { setTimezoneValue("auto"); }
});
