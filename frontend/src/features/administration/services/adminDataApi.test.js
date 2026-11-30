import assert from "node:assert/strict";
import test from "node:test";
import { prepareAdminBackup } from "./adminDataApi.js";

const ID = "94d82efa-8cc2-4c61-a481-777e257346a1";

test("backup preparation errors are shown before starting a download", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(
    JSON.stringify({ detail: "SQLite is corrupt" }),
    { status: 409, headers: { "content-type": "application/json" } },
  ));
  await assert.rejects(prepareAdminBackup("full"), /SQLite is corrupt/);
});

test("backup returns a native download URL and the omitted attachment count", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/api/admin/data/prepare/full");
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "include");
    return Response.json({ download_id: ID, skipped: 2 });
  });
  const result = await prepareAdminBackup("full");
  assert.deepEqual(result, { url: "/api/admin/data/download/full/" + ID, skipped: 2 });
  assert.equal(fetch.mock.callCount(), 1);
});

test("backup rejects invalid download identifiers", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    download_id: "../../other", skipped: 0,
  }));
  await assert.rejects(prepareAdminBackup("full"), /не подтвердил/);
});
