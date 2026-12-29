import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { cleanMessengerIdInput, normalizeMessengerId } from "../src/features/users/services/messengerId.js";

const dialogs = readFileSync(new URL("../src/features/users/components/UserDialogs.jsx", import.meta.url), "utf8");

test("the participant access code is masked by default", () => {
  assert.match(dialogs, /<b>XXX-XXX<\/b>/);
  assert.doesNotMatch(dialogs, /<b>Скрыт<\/b>/);
});

test("both messenger ID inputs remove whitespace immediately", () => {
  assert.match(dialogs, /setTelegramId\(cleanMessengerIdInput\(event.currentTarget\)\)/);
  assert.match(dialogs, /setMaxId\(cleanMessengerIdInput\(event.currentTarget\)\)/);
  for (const raw of [" 12345", "12345 ", "12 345", " 12\u00a034\u202f5\t\n"]) {
    assert.equal(normalizeMessengerId(raw), "12345");
  }
  assert.equal(normalizeMessengerId(" \t "), "");
  assert.equal(normalizeMessengerId("12a3"), "12a3");
  const input = {
    value: "12 345",
    selectionStart: 3,
    selectionEnd: 3,
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
  };
  assert.equal(cleanMessengerIdInput(input), "12345");
  assert.equal(input.value, "12345");
  assert.equal(input.selectionStart, 2);
  assert.equal(input.selectionEnd, 2);
});

test("each participant action names and describes itself with a single button", () => {
  for (const action of ["archive", "purge"]) {
    const id = "participant-" + action;
    const pattern = new RegExp(
      '<button[^>]*aria-labelledby="' + id + '-label"[^>]*aria-describedby="' + id +
      '-description"[^>]*>[\\s\\S]*?id="' + id + '-label"[\\s\\S]*?id="' + id +
      '-description"[\\s\\S]*?</button>',
    );
    assert.match(dialogs, pattern);
  }
});
