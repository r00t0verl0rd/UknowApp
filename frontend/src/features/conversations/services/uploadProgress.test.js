import assert from "node:assert/strict";
import test from "node:test";
import { uploadRequest } from "../../../shared/services/api.js";
import { sendConversationAttachment } from "./conversationsApi.js";
import { formatUploadSpeed, formatUploadRemaining } from "./uploadPresentation.js";

test("attachment uploads preserve multipart fields, credentials and wait for server confirmation", async () => {
  const original = globalThis.XMLHttpRequest;
  const originalPerformance = globalThis.performance;
  let now = 0, xhr;
  class MockXHR extends EventTarget {
    upload = new EventTarget();
    constructor() { super(); xhr = this; }
    open(method, url) { this.method = method; this.url = url; }
    send(body) { this.body = body; }
  }
  const fire = (target, type, fields = {}) => target.dispatchEvent(Object.assign(new Event(type), fields));
  globalThis.XMLHttpRequest = MockXHR;
  globalThis.performance = { now: () => now };
  try {
    const updates = [];
    let resolved = false;
    const file = new Blob(["hello"], { type: "text/plain" });
    const sending = sendConversationAttachment(5, file, "caption", "client-id", true, p => updates.push(p))
      .then(result => { resolved = true; return result; });
    assert.equal(xhr.method, "POST");
    assert.equal(xhr.url, "/api/panel/personal-conversations/5/attachments");
    assert.equal(xhr.withCredentials, true);
    assert.equal(xhr.body.get("text"), "caption");
    assert.equal(xhr.body.get("client_message_id"), "client-id");
    assert.equal(await xhr.body.get("file").text(), "hello");
    now = 1000;
    fire(xhr.upload, "progress", { lengthComputable: true, loaded: 500, total: 2000 });
    assert.deepEqual(updates.at(-1), { phase: "uploading", percent: 25, speed: 500, remaining: 3 });
    now = 2000;
    fire(xhr.upload, "progress", { lengthComputable: false, loaded: 1000, total: 0 });
    assert.equal(updates.at(-1).percent, null);
    assert.equal(updates.at(-1).remaining, null);
    fire(xhr.upload, "load");
    assert.deepEqual(updates.at(-1), { phase: "processing", percent: 100, speed: null, remaining: null });
    await Promise.resolve();
    assert.equal(resolved, false);
    xhr.status = 201;
    xhr.responseText = '{"id":42}';
    fire(xhr, "load");
    assert.deepEqual(await sending, { id: 42 });
    const retry = uploadRequest("/test", new FormData());
    xhr.status = 503;
    xhr.responseText = '{"detail":"Временная ошибка"}';
    fire(xhr, "load");
    await assert.rejects(retry, { message: "Временная ошибка", status: 503 });
    const interrupted = uploadRequest("/test", new FormData());
    fire(xhr, "error");
    await assert.rejects(interrupted, /Ошибка сети/);
  } finally {
    globalThis.XMLHttpRequest = original;
    globalThis.performance = originalPerformance;
  }
});

test("upload speed and remaining time use readable units and unknown values", () => {
  assert.equal(formatUploadSpeed(null), "—");
  assert.equal(formatUploadSpeed(0), "0 Б/с");
  assert.equal(formatUploadSpeed(1536), "1.5 КБ/с");
  assert.equal(formatUploadSpeed(2 * 1024 ** 2), "2.0 МБ/с");
  assert.equal(formatUploadRemaining(null), "—");
  assert.equal(formatUploadRemaining(61), "1 мин 1 с");
  assert.equal(formatUploadRemaining(3661), "1 ч 1 мин");
});
