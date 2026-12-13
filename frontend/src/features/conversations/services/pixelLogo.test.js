import assert from "node:assert/strict";
import test from "node:test";
import { visibleLogoGrid, MAX_PIXEL_LOGOS } from "./pixelLogo.js";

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
