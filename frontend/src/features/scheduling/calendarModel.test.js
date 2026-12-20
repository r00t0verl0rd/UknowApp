import test from "node:test";
import assert from "node:assert/strict";
import { calendarDays, dayAt, dateKey, monday, lessonLanes, slotGroups, nearestSlot, visibleRange, displayHours } from "./calendarModel.js";

test("calendar dates use local days and weeks begin on Monday", () => {
  assert.equal(monday(dayAt("2026-12-20")), "2026-12-14");
  assert.equal(dateKey(dayAt("2026-12-31", 1)), "2027-01-01");
  const days = calendarDays("2026-12-28", 7, {});
  assert.equal(days.at(-1).key, "2027-01-03");
  assert.equal(days[0].end, days[1].begin);
});
test("events spanning midnight show on both days, and expand visible hours", () => {
  const end = dayAt("2026-12-22").getTime() / 1000;
  const event = { start: end - 1800, finish: end + 1800 };
  const days = calendarDays("2026-12-21", 2, { lessons: [event], slots: [end] });
  assert.equal(days[0].lessons[0], event);
  assert.equal(days[1].lessons[0], event);
  assert.deepEqual(days[0].slots, []);
  assert.deepEqual(days[1].slots, [end]);
  const hours = displayHours(days);
  assert.deepEqual(hours, { first: 0, last: 24 });
  assert.equal(visibleRange(days[0], hours).end, end);
});
test("adjacent valid starts are grouped, nearest start never invents a slot", () => {
  assert.deepEqual(slotGroups([300, 600, 900, 1800]), [[300, 600, 900], [1800]]);
  assert.equal(nearestSlot([300, 600, 900], 720), 600);
});
test("overlapping lessons have separate lanes; adjacent events can use full width", () => {
  const [a, b, c] = lessonLanes([
    { id: 1, start: 0, finish: 50 },
    { id: 2, start: 10, finish: 30 },
    { id: 3, start: 50, finish: 70 },
  ]);
  assert.equal(a.columns, 2);
  assert.equal(b.columns, 2);
  assert.notEqual(a.lane, b.lane);
  assert.equal(c.columns, 1);
});
