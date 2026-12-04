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
