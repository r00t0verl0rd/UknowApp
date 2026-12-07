import assert from "node:assert/strict";
import test from "node:test";
import { createPreviewQueue, createSharedPreview } from "./previewQueue.js";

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

test("mounted previews share pending and ready work, with last-owner cleanup", async () => {
  const disposed = [];
  const acquire = createSharedPreview({ dispose: value => disposed.push(value) });
  let calls = 0, finish, signal;
  const load = value => {
    calls++;
    signal = value;
    return new Promise(resolve => { finish = resolve; });
  };
  const thumbnail = acquire("/one", load);
  const viewer = acquire("/one", load);
  await Promise.resolve();
  assert.equal(calls, 1);
  thumbnail.release();
  assert.equal(signal.aborted, false, "closing one consumer does not cancel the other");
  finish("page");
  assert.equal(await viewer.promise, "page");
  const reopen = acquire("/one", load);
  assert.equal(await reopen.promise, "page");
  assert.equal(calls, 1);
  viewer.release();
  assert.deepEqual(disposed, []);
  reopen.release();
  assert.equal(signal.aborted, true);
  assert.deepEqual(disposed, ["page"]);
  const again = acquire("/one", load);
  const rejected = assert.rejects(again.promise, { name: "AbortError" });
  await Promise.resolve();
  assert.equal(calls, 2);
  again.release();
  finish("late");
  await rejected;
  assert.deepEqual(disposed, ["page", "late"]);
});
