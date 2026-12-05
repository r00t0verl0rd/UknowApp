import assert from "node:assert/strict";
import test from "node:test";
import {
  isUnreadIncoming,
  markConversationMessageDeleted,
  mergeConversationMessages,
} from "./messageState.js";

test("a deleted message cannot be reintroduced by a late history response", () => {
  const scope = "conversation:41";
  markConversationMessageDeleted(scope, 105);
  assert.deepEqual(
    mergeConversationMessages([], [
      { id: 104, text: "still here" },
      { id: 105, text: "deleted" },
    ], scope),
    [{ id: 104, text: "still here" }],
  );
});

test("message tombstones are isolated by conversation", () => {
  markConversationMessageDeleted("personal:41", 105);
  assert.deepEqual(
    mergeConversationMessages([], [{ id: 105, text: "different chat" }], "conversation:42"),
    [{ id: 105, text: "different chat" }],
  );
});

test("older API snapshots cannot roll back read or delivered state", () => {
  const result = mergeConversationMessages(
    [{
      id: 7,
      delivery_status: "delivered",
      panel_read_at: "2026-11-21T10:03:00Z",
    }],
    [{
      id: 7,
      delivery_status: "pending",
      panel_read_at: "2026-11-21T10:01:00Z",
    }],
    "conversation:7",
  );
  assert.equal(result[0].delivery_status, "delivered");
  assert.equal(result[0].panel_read_at, "2026-11-21T10:03:00Z");
});

test("duplicate updates are collapsed and messages remain chronological", () => {
  const result = mergeConversationMessages(
    [{ id: 2, created_at: "2026-11-21T10:02:00Z", text: "second" }],
    [
      { id: 1, created_at: "2026-11-21T10:01:00Z", text: "first" },
      { id: 2, created_at: "2026-11-21T10:02:00Z", text: "updated" },
      { id: 2, created_at: "2026-11-21T10:02:00Z", text: "latest" },
    ],
    "conversation:2",
  );
  assert.deepEqual(result.map(item => item.id), [1, 2]);
  assert.equal(result[1].text, "latest");
});

test("server echo replaces optimistic client message without duplication", () => {
  const result = mergeConversationMessages(
    [
      { id: 14, sender_role: "student", metadata: { client_message_id: "client-1" } },
      { id: "local-1", sender_role: "teacher", metadata: { client_message_id: "client-1" }, text: "hello" },
    ],
    [{ id: 15, sender_role: "teacher", metadata: { client_message_id: "client-1" }, text: "hello" }],
    "conversation:15",
  );
  assert.deepEqual(result.map(item => item.id), [14, 15]);
});

test("terminal delivery and metadata read markers never move backwards", () => {
  const result = mergeConversationMessages(
    [{
      id: 21,
      delivery_status: "failed",
      metadata: { teacher_read_at: "2026-11-21T10:05:00Z" },
    }],
    [{
      id: 21,
      delivery_status: "delivered",
      metadata: { teacher_read_at: "2026-11-21T10:01:00Z" },
    }],
    "conversation:21",
  );
  assert.equal(result[0].delivery_status, "failed");
  assert.equal(result[0].metadata.teacher_read_at, "2026-11-21T10:05:00Z");
});

test("repeated status sync reuses the loaded history and its message objects", () => {
  const previous = [{ id: 9, text: "hello", panel_read_at: null }];
  const updated = mergeConversationMessages(previous, [{ id: 9, panel_read_at: null }]);
  assert.equal(updated, previous);
});

test("a repeated server echo with a client ID preserves confirmed read state", () => {
  const metadata = { client_message_id: "client-9" };
  const previous = [{ id: 9, metadata, panel_read_at: "2026-11-21T10:03:00Z" }];
  const updated = mergeConversationMessages(previous, [{ id: 9, metadata, panel_read_at: null }]);
  assert.equal(updated[0].panel_read_at, previous[0].panel_read_at);
});

test("admin observer unread state is independent of participant read receipts", () => {
  const chat = { id: 5 };
  const msg = { id: 1, sender_role: "teacher", admin_read_at: null, panel_read_at: "2026-11-26T10:00:00Z" };
  assert.equal(isUnreadIncoming(msg, chat, "admin"), true);
  assert.equal(isUnreadIncoming(msg, chat, "student"), false);
  assert.equal(isUnreadIncoming({ ...msg, sender_role: "admin" }, chat, "admin"), false);
  const read = { ...msg, admin_read_at: "2026-11-26T10:01:00Z" };
  assert.equal(isUnreadIncoming(read, chat, "admin"), false);
  assert.equal(mergeConversationMessages([read], [msg])[0].admin_read_at, read.admin_read_at);
});


test("late delivery snapshot never erases a sent MAX or Telegram copy", () => {
  const maxCopy = { user_id: 2, external_chat_id: "222", external_message_id: "mid" };
  const tgCopy = { user_id: 3, external_chat_id: "333", external_message_id: "12" };
  const previous = [{ id: 8, metadata: { messenger_deliveries: {
    max: { status: "delivered", delivered: [maxCopy] },
    telegram: { status: "delivered", delivered: [tgCopy] },
  } } }];
  const updated = mergeConversationMessages(previous, [{ id: 8, metadata: {
    messenger_deliveries: { max: { status: "queued", delivered: [] } },
  } }]);
  assert.deepEqual(updated[0].metadata.messenger_deliveries.max.delivered, [maxCopy]);
  assert.deepEqual(updated[0].metadata.messenger_deliveries.telegram.delivered, [tgCopy]);
});

test("periodic sync reuses unchanged media messages and keeps omitted dimensions", () => {
  const media = { kind: "video", mime_type: "video/mp4", archive_status: "stored", width: 640, height: 360 };
  const deliveries = { telegram: { status: "delivered", delivered: [{ user_id: 2 }] } };
  const previous = [{ id: 33, delivery_status: "delivered", metadata: { media, messenger_deliveries: deliveries } }];
  const partial = { id: 33, delivery_status: "delivered", metadata: {
    media: { kind: "video", mime_type: "video/mp4", archive_status: "stored" },
    messenger_deliveries: JSON.parse(JSON.stringify(deliveries)),
  } };
  assert.equal(mergeConversationMessages(previous, [partial]), previous);
  const updated = mergeConversationMessages(previous, [{ ...partial, panel_read_at: "2026-11-30T12:00:00Z" }]);
  assert.equal(updated[0].metadata.media, media);
  assert.equal(updated[0].panel_read_at, "2026-11-30T12:00:00Z");
  const changed = mergeConversationMessages(updated, [{ id: 33, metadata: { media: { archive_status: "download_failed" } } }]);
  assert.equal(changed[0].metadata.media.archive_status, "download_failed");
  assert.equal(changed[0].metadata.media.width, 640);
});

test("reconciliation with equal full nested metadata does not replace a message", () => {
  const rows = [{ id: 34, metadata: { media: { kind: "photo", width: 320 }, messenger_deliveries: { max: { delivered: [] } } } }];
  assert.equal(mergeConversationMessages(rows, JSON.parse(JSON.stringify(rows))), rows);
});

test("stored messages always follow server IDs despite mixed timestamps and late events", () => {
  const single = { id: 101, created_at: "2026-12-05T10:00:02Z", metadata: { media: {} } };
  const part = (id, index, created_at) => ({ id, created_at, metadata: { media: {}, attachment_group: { id: "batch", index } } });
  const first = part(102, 0, "2026-12-05T10:00:01");
  const second = part(103, 1, "2026-12-05T03:00:01+00:00");
  const last = part(104, 2, null);
  const expected = [101, 102, 103, 104];
  for (const events of [[single, first, second, last], [last, second, first, single], [first, single, last, second]]) {
    let history = [];
    for (const message of events) history = mergeConversationMessages(history, [message]);
    assert.deepEqual(history.map(row => row.id), expected);
    assert.deepEqual(mergeConversationMessages(history, [{ id: 103, created_at: "2026-12-04T00:00:00Z" }]).map(row => row.id), expected);
    assert.equal(mergeConversationMessages(history, JSON.parse(JSON.stringify(history)).reverse()), history);
    assert.deepEqual(mergeConversationMessages(events, []).map(row => row.id), expected);
  }
});

test("optimistic text stays after stored rows until confirmed regardless of device clock", () => {
  const local = { id: "local-pending", sender_role: "teacher", created_at: "2020-01-01T00:00:00Z", metadata: { client_message_id: "pending" } };
  const saved = { id: 52, created_at: "2026-12-05T00:00:00Z" };
  const history = mergeConversationMessages([local], [saved]);
  assert.deepEqual(history.map(row => row.id), [52, "local-pending"]);
  assert.deepEqual(mergeConversationMessages(history, [{ ...local, id: 53 }]).map(row => row.id), [52, 53]);
});
