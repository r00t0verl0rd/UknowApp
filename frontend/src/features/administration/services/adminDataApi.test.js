import assert from "node:assert/strict";
import test from "node:test";
import { downloadAdminBackup } from "./adminDataApi.js";

test("backup errors are not returned as downloadable ZIP blobs", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(
    JSON.stringify({ detail: "SQLite is corrupt" }),
    { status: 409, headers: { "content-type": "application/json" } },
  ));
  await assert.rejects(downloadAdminBackup("full"), /SQLite is corrupt/);
});

test("successful partial backup reports the omitted attachment count", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response("zip contents", {
    headers: { "content-type": "application/zip", "X-Skipped-Media-Count": "2" },
  }));
  const result = await downloadAdminBackup("full");
  assert.equal(result.skipped, 2);
  assert.equal(await result.blob.text(), "zip contents");
});
