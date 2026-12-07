import test from "node:test";
import assert from "node:assert/strict";
import { MAX_ATTACHMENTS, sortAddedFiles, assignAttachmentGroups, groupVisibleMessages } from "./attachmentSelection.js";

test("sort each addition independently and preserve previous selections", () => {
  const names = values => values.map(name => ({ name }));
  const files = [...sortAddedFiles(names(["Z.pdf"])),
    ...sortAddedFiles(names(["Page_10.jpg", "Page_2.jpg", "Page_1.jpg"])),
    ...sortAddedFiles(names(["A.mp3"]))];
  assert.deepEqual(files.map(file => file.name), ["Z.pdf", "Page_1.jpg", "Page_2.jpg", "Page_10.jpg", "A.mp3"]);
  assert.equal(MAX_ATTACHMENTS, 13);
});

test("group IDs stay stable after partial upload and new files get a separate group", () => {
  const entries = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const assigned = assignAttachmentGroups(entries, () => "a".repeat(32));
  assert.deepEqual(assigned.map(entry => entry.id.slice(-2)), ["00", "01", "02"]);
  assert.equal(assignAttachmentGroups(assigned.slice(1), () => "b".repeat(32))[0].id, assigned[1].id);
  const retry = assignAttachmentGroups([...assigned.slice(1), { id: "d" }, { id: "e" }], () => "b".repeat(32));
  assert.equal(retry[0].id, assigned[1].id);
  assert.equal(retry[2].id, "ag:" + "b".repeat(32) + ":00");
});
test("group rows by persisted metadata in attachment order, without grouping legacy messages", () => {
  const item = (id, index) => ({ id, metadata: { media: {}, attachment_group: { id: "g", index } } });
  const result = groupVisibleMessages([item(8, 1), { id: 9 }, item(10, 0)]);
  assert.deepEqual(result.map(row => row.messages.map(message => message.id)), [[10, 8], [9]]);
});

test("an ambiguous single-file failure cannot change the id on retry", () => {
  const initial = assignAttachmentGroups([{ id: "single" }]);
  assert.equal(assignAttachmentGroups([...initial, { id: "new" }])[0].id, "single");
});

test("a standalone file remains before the later group on either device and after history reload", () => {
  const single = { id: 41, created_at: "2026-12-05T10:00:04Z", metadata: { media: {} } };
  const part = (id, index) => ({ id, created_at: "2026-12-05T10:00:00", metadata: { media: {}, attachment_group: { id: "next", index } } });
  const first = part(42, 0), second = part(43, 1), third = part(44, 2);
  for (const rows of [[single, first, second, third], [third, first, single, second], [second, third, single, first]]) {
    assert.deepEqual(groupVisibleMessages(rows).map(row => row.messages.map(message => message.id)), [[41], [42, 43, 44]]);
  }
  assert.deepEqual(groupVisibleMessages([third, single]).map(row => row.messages.map(message => message.id)), [[41], [44]]);
});

test("a group collapses to a normal message when only one visible file remains", () => {
  const part = (id, index) => ({ id, metadata: { media: {}, attachment_group: { id: "batch", index } } });
  const a = part(8, 0), b = part(9, 1);
  assert.equal(groupVisibleMessages([a, b])[0].grouped, true);
  for (const remaining of [a, b]) {
    assert.deepEqual(groupVisibleMessages([remaining]), [
      { key: "message:" + remaining.id, messages: [remaining], grouped: false },
    ]);
  }
  assert.deepEqual(groupVisibleMessages([]), []);
});

test("optimistic batch remains one stable group throughout individual server confirmations", () => {
  const batch = "a".repeat(32);
  const local = [0, 1, 2].map(index => ({
    id: "local-" + index, sender_role: "admin",
    metadata: { media: {}, client_message_id: "ag:" + batch + ":0" + index,
      attachment_group: { id: batch, index } },
  }));
  const stored = local.map((row, index) => ({ ...row, id: 100 + index,
    metadata: { ...row.metadata, attachment_group: { id: "b".repeat(64), index } },
  }));
  const key = groupVisibleMessages(local)[0].key;
  for (let count = 0; count <= local.length; count++) {
    const groups = groupVisibleMessages([...stored.slice(0, count), ...local.slice(count)]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].key, key);
    assert.equal(groups[0].grouped, true);
    assert.deepEqual(groups[0].messages.map(row => row.metadata.attachment_group.index), [0, 1, 2]);
  }
  const differentRole = { ...stored[0], id: 200, sender_role: "teacher" };
  assert.equal(groupVisibleMessages([...stored, differentRole]).length, 2);
  const collision = { ...stored[0], id: 201, metadata: { ...stored[0].metadata,
    attachment_group: { id: "c".repeat(64), index: 0 } } };
  assert.equal(groupVisibleMessages([...stored, collision]).length, 2);
});
