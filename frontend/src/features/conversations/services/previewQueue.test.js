import assert from "node:assert/strict";
import test from "node:test";
import { createPreviewQueue } from "./previewQueue.js";

test("document jobs are serialized, viewer takes priority, and queued cancellation releases work", async () => {
  const schedule = createPreviewQueue();
  const order = [];
  let release;
  const first = schedule(() => new Promise(resolve => {
    order.push("first");
    release = resolve;
  }), new AbortController().signal);
  const queued = schedule(() => { order.push("thumbnail"); }, new AbortController().signal);
  const controller = new AbortController();
  const cancelled = schedule(() => { order.push("cancelled"); }, controller.signal);
  const rejection = assert.rejects(cancelled, { name: "AbortError" });
  controller.abort();
  const viewer = schedule(() => { order.push("viewer"); }, new AbortController().signal, true);
  await Promise.resolve();
  assert.deepEqual(order, ["first"]);
  release();
  await Promise.all([first, queued, viewer, rejection]);
  assert.deepEqual(order, ["first", "viewer", "thumbnail"]);
});

test("a failed request does not stall the queue", async () => {
  const schedule = createPreviewQueue();
  const signal = new AbortController().signal;
  const first = schedule(() => { throw new Error("failed"); }, signal);
  const next = schedule(() => 42, signal);
  await assert.rejects(first, /failed/);
  assert.equal(await next, 42);
});
