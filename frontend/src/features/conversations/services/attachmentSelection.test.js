import test from "node:test";
import assert from "node:assert/strict";
import { MAX_ATTACHMENTS, sortAddedFiles } from "./attachmentSelection.js";

test("sort each addition independently and preserve previous selections", () => {
  const names = values => values.map(name => ({ name }));
  const files = [...sortAddedFiles(names(["Z.pdf"])),
    ...sortAddedFiles(names(["Page_10.jpg", "Page_2.jpg", "Page_1.jpg"])),
    ...sortAddedFiles(names(["A.mp3"]))];
  assert.deepEqual(files.map(file => file.name), ["Z.pdf", "Page_1.jpg", "Page_2.jpg", "Page_10.jpg", "A.mp3"]);
  assert.equal(MAX_ATTACHMENTS, 13);
});
