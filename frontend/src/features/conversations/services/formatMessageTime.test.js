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

test("yesterday's messages show date and time even if less than 24 hours old", () => {
  const now = new Date(2026, 10, 22, 0, 1).getTime();
  assert.equal(formatMessageTime(new Date(2026, 10, 21, 23, 59).toISOString(), now), "21.11, 23:59");
  assert.equal(formatMessageTime(new Date(2026, 10, 20, 12, 30).toISOString(), now), "20.11, 12:30");
});

test("open conversations change message labels at exactly local midnight", () => {
  const stamp = new Date(2026, 11, 31, 23, 59).toISOString();
  const midnight = new Date(2027, 0, 1).getTime();
  assert.equal(nextLocalMidnight(midnight - 1), midnight);
  assert.equal(formatMessageTime(stamp, midnight - 1), "23:59");
  assert.equal(formatMessageTime(stamp, midnight), "31.12, 23:59");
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
  assert.deepEqual(attachmentArchiveName(stamp), {
    fileName: "Attachments (" + formatMessageTime(stamp, nextLocalMidnight(date.getTime())) + ").zip",
    offset: -date.getTimezoneOffset(),
  });
  assert.equal(attachmentArchiveName("invalid").fileName, "Attachments.zip");
});
