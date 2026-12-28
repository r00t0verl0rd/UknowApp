import test from "node:test";
import assert from "node:assert/strict";
import { loadTimezoneCatalog, timezoneOffsetMinutes, timezoneLabel, searchTimezones, zonedSlotStart, startOfZonedDay } from "./timezone.js";

await loadTimezoneCatalog();

test("Novosibirsk, Tomsk and Almaty are searchable by Russian names and offset", () => {
  const date = new Date("2026-12-26T08:00:00Z");
  assert.ok(searchTimezones("Томск", date).includes("Asia/Tomsk"));
  assert.ok(searchTimezones("Алматы", date).includes("Asia/Almaty"));
  assert.ok(searchTimezones("+7", date).includes("Asia/Novosibirsk"));
  assert.match(timezoneLabel("Asia/Novosibirsk", date), /UTC\+07:00.*Новосибирск.*15:00/);
});
test("date-specific IANA offsets handle daylight saving transitions", () => {
  assert.equal(timezoneOffsetMinutes("Europe/Paris", new Date("2026-01-15T12:00:00Z")), 60);
  assert.equal(timezoneOffsetMinutes("Europe/Paris", new Date("2026-07-15T12:00:00Z")), 120);
});
test("creating a slot converts wall time to UTC", () => {
  assert.equal(zonedSlotStart("2026-12-26", 15 * 60, "Asia/Novosibirsk"), "2026-12-26T08:00:00.000Z");
  assert.equal(zonedSlotStart("2026-07-15", 10 * 60, "Europe/Paris"), "2026-07-15T08:00:00.000Z");
});
test("DST gaps and repeated clock hours are rejected", () => {
  assert.throws(() => zonedSlotStart("2026-03-29", 2 * 60 + 30, "Europe/Paris"), /недоступно/);
  assert.throws(() => zonedSlotStart("2026-10-25", 2 * 60 + 30, "Europe/Paris"), /повторяется/);
});
test("start of day observes the selected zone", () => {
  assert.equal(startOfZonedDay("2026-12-26", "Asia/Novosibirsk").toISOString(), "2026-12-25T17:00:00.000Z");
  assert.equal(startOfZonedDay("2026-07-15", "Europe/Paris").toISOString(), "2026-07-14T22:00:00.000Z");
});

test("the full geographic catalog includes fractional offsets and Russian city names", () => {
  const date = new Date("2026-12-26T08:00:00Z");
  assert.ok(searchTimezones("", date).length > 400);
  for (const [zone, city, offset] of [
    ["Asia/Kathmandu", "Катманду", 345],
    ["Asia/Yangon", "Янгон", 390],
    ["Australia/Adelaide", "Аделаида", 630],
  ]) {
    assert.equal(timezoneOffsetMinutes(zone, date), offset);
    assert.ok(searchTimezones(city, date).length, city);
  }
  assert.ok(searchTimezones("UTC+6:30", date).includes("Asia/Yangon"));
  assert.ok(searchTimezones("+05:45", date).includes("Asia/Kathmandu"));
});
