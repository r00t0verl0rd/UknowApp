import assert from "node:assert/strict";
import test from "node:test";
import { mergeInboxSnapshot, chatUnreadCount, compareInboxChats } from "./inboxState.js";

test("keeps an SSE-updated row when an older inbox snapshot resolves", () => {
  const snapshot = [
    { id: 1, unread_count: 0, last_message: "old" },
    { id: 2, unread_count: 0 },
  ];
  const live = [
    { id: 1, unread_count: 3, last_message: "new" },
    { id: 9, unread_count: 1 },
  ];

  assert.deepEqual(mergeInboxSnapshot(snapshot, live), [
    { id: 1, unread_count: 3, last_message: "new" },
    { id: 2, unread_count: 0 },
    { id: 9, unread_count: 1 },
  ]);
});

test("returns the snapshot unchanged when there is no live state", () => {
  const snapshot = [{ id: 1, unread_count: 0 }];
  assert.equal(mergeInboxSnapshot(snapshot, []), snapshot);
});

test("recovery preserves only rows changed while its snapshot was loading", () => {
  const snapshot = [
    { id: 1, unread_count: 0 },
    { id: 2, unread_count: 0 },
  ];
  const live = [
    { id: 1, unread_count: 4 },
    { id: 2, unread_count: 9 },
    { id: 3, unread_count: 1 },
  ];

  assert.deepEqual(mergeInboxSnapshot(snapshot, live, new Set([2, 3])), [
    { id: 1, unread_count: 0 },
    { id: 2, unread_count: 9 },
    { id: 3, unread_count: 1 },
  ]);
});

test("an authoritative snapshot removes stale rows when no live event changed them", () => {
  const snapshot = [{ id: 1, unread_count: 0 }];
  const stale = [{ id: 1, unread_count: 5 }, { id: 8, unread_count: 2 }];

  assert.deepEqual(mergeInboxSnapshot(snapshot, stale, new Set()), snapshot);
});

test("observer unread is independent from participant unread and personal inbox", () => {
  const older = { id: 1, unread_count: 0, admin_unread_count: 1, last_message_at: "2026-12-01" };
  const newer = { id: 2, unread_count: 8, admin_unread_count: 0, last_message_at: "2026-12-02" };
  assert.equal(chatUnreadCount(older, "admin"), 1);
  assert.equal(chatUnreadCount(newer, "admin"), 0);
  assert.equal(chatUnreadCount({ unread_count: 8 }, "admin"), 0);
  assert.equal(chatUnreadCount({ type: "personal", unread_count: 2, admin_unread_count: 0 }, "admin"), 2);
  assert.equal(chatUnreadCount(older, "teacher"), 0);
  assert.equal(chatUnreadCount(newer, "student"), 8);
  assert.deepEqual([newer, older].sort((a,b) => compareInboxChats(a,b,"admin")).map(row => row.id), [1,2]);
  assert.deepEqual([older, newer].sort((a,b) => compareInboxChats(a,b,"teacher")).map(row => row.id), [2,1]);
  assert.deepEqual([{ ...older, admin_unread_count: 0 }, newer]
    .sort((a,b) => compareInboxChats(a,b,"admin")).map(row => row.id), [2,1]);
});

test("periodic refresh keeps identical inbox rows and applies real changes", () => {
  const old = [{ id: 1, last: { text: "hello" } }, { id: 2, unread_count: 1 }];
  const fresh = structuredClone(old);
  assert.equal(mergeInboxSnapshot(fresh, old, new Set()), old);
  fresh[1].unread_count = 0;
  const next = mergeInboxSnapshot(fresh.reverse(), old, new Set());
  assert.equal(next[1], old[0]);
  assert.equal(next[0].unread_count, 0);
});
