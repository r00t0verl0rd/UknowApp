import assert from "node:assert/strict";
import test from "node:test";
import { formatMessageTime, nextLocalMidnight, parseMessageDate, attachmentArchiveName } from "./formatMessageTime.js";

test("messages since local midnight show only the hour and minute", () => {
  const now = new Date(2026, 10, 22, 12, 30).getTime();
  for (const [hour, minute, expected] of [[0, 0, "00:00"], [9, 15, "09:15"], [12, 30, "12:30"]]) {
    const timestamp = new Date(2026, 10, 22, hour, minute).toISOString();
    assert.equal(formatMessageTime(timestamp, now), expected);
  }
});

test("messages from earlier in the current Monday-starting week show weekday and time", () => {
  const now = new Date(2026, 10, 22, 12, 30).getTime(); // Sunday
  for (const [day, expected] of [[16, "пн"], [17, "вт"], [18, "ср"], [19, "чт"], [20, "пт"], [21, "сб"]]) {
    assert.equal(formatMessageTime(new Date(2026, 10, day, 9, 15).toISOString(), now), expected + ", 09:15");
  }
  assert.equal(formatMessageTime(new Date(2026, 10, 15, 23, 59).toISOString(), now), "15/11, 23:59");
});

test("a new week starts exactly at Monday 00:00 local time", () => {
  const monday = new Date(2026, 10, 23, 0, 0).getTime();
  const sunday = new Date(2026, 10, 22, 23, 59).toISOString();
  assert.equal(formatMessageTime(sunday, monday - 1), "23:59");
  assert.equal(formatMessageTime(sunday, monday), "22/11, 23:59");
  assert.equal(formatMessageTime(new Date(2026, 10, 23, 0, 0).toISOString(), monday), "00:00");
});

test("messages from the prior week or year show DD/MM and time", () => {
  const now = new Date(2027, 0, 4, 9, 0).getTime(); // Monday
  assert.equal(formatMessageTime(new Date(2027, 0, 3, 23, 59).toISOString(), now), "03/01, 23:59");
  assert.equal(formatMessageTime(new Date(2026, 11, 31, 10, 5).toISOString(), now), "31/12, 10:05");
});

test("open conversations change message labels at exactly local midnight", () => {
  const stamp = new Date(2026, 11, 31, 23, 59).toISOString();
  const midnight = new Date(2027, 0, 1).getTime();
  assert.equal(nextLocalMidnight(midnight - 1), midnight);
  assert.equal(formatMessageTime(stamp, midnight - 1), "23:59");
  assert.equal(formatMessageTime(stamp, midnight), "чт, 23:59");
});

test("next midnight follows the local calendar across daylight saving changes", () => {
  for (const [year, month, day] of [[2026, 2, 8], [2026, 2, 29], [2026, 9, 25], [2026, 10, 1]]) {
    const start = new Date(year, month, day).getTime();
    assert.equal(nextLocalMidnight(start), new Date(year, month, day + 1).getTime());
  }
});

test("naive timestamps are interpreted as UTC and offsets are preserved", () => {
  assert.equal(parseMessageDate("2026-11-22T09:15:00"), Date.parse("2026-11-22T09:15:00Z"));
  assert.equal(parseMessageDate("2026-11-22T12:15:00+03:00"), Date.parse("2026-11-22T09:15:00Z"));
  assert.equal(formatMessageTime(null), "");
  assert.equal(formatMessageTime("not-a-date"), "");
});

test("archive filename always contains the local message date and minute", () => {
  const stamp = "2026-12-05T10:22:00Z";
  const date = new Date(stamp);
  const localStamp = String(date.getDate()).padStart(2, "0") + "." + String(date.getMonth() + 1).padStart(2, "0")
    + ", " + String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
  assert.deepEqual(attachmentArchiveName(stamp), {
    fileName: "Attachments (" + localStamp + ").zip",
    offset: -date.getTimezoneOffset(),
  });
  assert.equal(attachmentArchiveName("invalid").fileName, "Attachments.zip");
});
