import assert from "node:assert/strict";
import test from "node:test";
import { visibleLogoGrid, MAX_PIXEL_LOGOS, fitsLogoBudget, bufferedLogoGrid } from "./pixelLogo.js";
import { readFileSync } from "node:fs";

test("visible logos remain anchored to source pixels as the photo pans", () => {
  const view = { w:100, h:100, x:0, y:0, size:20 };
  assert.deepEqual(visibleLogoGrid(10, 10, view),
    { sx:2, sy:2, ex:8, ey:8, cols:6, rows:6, left:-10, top:-10 });
  assert.deepEqual(visibleLogoGrid(10, 10, { ...view, x:20 }),
    { sx:1, sy:2, ex:7, ey:8, cols:6, rows:6, left:-10, top:-10 });
});

test("visible logos are clipped to image bounds and limited to the animation budget", () => {
  const view = { w:390, h:844, x:0, y:0, size:30 };
  assert.equal(visibleLogoGrid(100, 100, view), null);
  const large = visibleLogoGrid(100, 100, { ...view, size:100 });
  assert.ok(large.cols * large.rows <= MAX_PIXEL_LOGOS);
  assert.deepEqual(visibleLogoGrid(1, 1, { ...view, size:100 }),
    { sx:0, sy:0, ex:1, ey:1, cols:1, rows:1, left:145, top:372 });
  assert.equal(visibleLogoGrid(100, 100, { ...view, size:0 }), null);
});

test("budget does not flicker across source pixel boundaries", () => {
  const view = { w:390, h:844, x:0, y:0, size:60 };
  assert.equal(fitsLogoBudget(1000, 1000, view), true);
  assert.equal(fitsLogoBudget(1000, 1000, { ...view, size:30 }), false);
  const a = visibleLogoGrid(1000, 1000, view);
  const padded = bufferedLogoGrid(a, 1000, 1000);
  assert.ok(padded.cols * padded.rows <= MAX_PIXEL_LOGOS);
  assert.ok(padded.sx <= a.sx && padded.ex >= a.ex);
  const b = visibleLogoGrid(1000, 1000, { ...view, size:100 });
  const expanded = bufferedLogoGrid(b, 1000, 1000);
  assert.equal(expanded.sx, b.sx - 1);
  assert.equal(expanded.ey, b.ey + 1);
});

test("easter egg always uses the colored brand asset, including test deployment", () => {
  const assets = new URL("../../../../public/", import.meta.url);
  const brand = readFileSync(new URL("logo-main.svg", assets), "utf8");
  const stamp = readFileSync(new URL("pixel-logo.svg", assets), "utf8");
  assert.equal(stamp, brand);
  assert.match(stamp, /#f73031/);
  assert.match(stamp, /#42288d/);
});
