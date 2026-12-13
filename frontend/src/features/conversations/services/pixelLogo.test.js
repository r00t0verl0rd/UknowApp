import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { visiblePhotoCrop, paddedPhotoCrop, logoOpacity, logoMotion, renderBuffer,
  MAX_RENDER_PIXELS, advanceLogoTime } from "./pixelLogo.js";

test("source crop stays anchored during pan, including partial pixels", () => {
  const view = { w:100, h:100, x:0, y:0, size:20 };
  assert.deepEqual(visiblePhotoCrop(10, 10, view),
    { sx:2, sy:2, ex:8, ey:8, left:-50, top:-50 });
  assert.deepEqual(visiblePhotoCrop(10, 10, { ...view, x:20 }),
    { sx:1, sy:2, ex:7, ey:8, left:-30, top:-50 });
  assert.equal(visiblePhotoCrop(10, 10, { ...view, size:0 }), null);
});
test("overscan avoids uploads on small pans and clips to the original photo", () => {
  const b = visiblePhotoCrop(1000, 1000, { w:390, h:844, x:0, y:0, size:30 });
  assert.ok((b.ex-b.sx)*(b.ey-b.sy) > 150);
  const p = paddedPhotoCrop(b, 1000, 1000);
  assert.ok(p.sx < b.sx && p.sy < b.sy && p.ex > b.ex && p.ey > b.ey);
  assert.deepEqual(paddedPhotoCrop({ sx:0, sy:0, ex:1, ey:1 }, 1, 1),
    { sx:0, sy:0, ex:1, ey:1 });
});
test("fade has no count cutoff and follows zoom smoothly in both directions", () => {
  assert.equal(logoOpacity(12), 0);
  assert.equal(logoOpacity(30), 0);
  assert.equal(logoOpacity(37), .5);
  assert.equal(logoOpacity(44), 1);
  assert.equal(logoOpacity(1000), 1);
  assert.ok(logoOpacity(30.01) > 0 && logoOpacity(30.01) < .001);
});
test("rotation and opposite size pulses stay within 70–75 percent", () => {
  assert.deepEqual(logoMotion(0), { c:1, s:0, pulse:.025 });
  assert.equal(logoMotion(1.5).pulse, -.025);
  assert.deepEqual(logoMotion(123, true), { c:1, s:0, pulse:0 });
  for (let t = 0; t < 10; t += .05) {
    const { pulse } = logoMotion(t);
    for (const sign of [-1,1]) {
      const scale = .725 + sign * pulse;
      assert.ok(scale >= .699999 && scale <= .750001);
    }
  }
});
test("render buffer respects pixel and GPU limits", () => {
  for (const [w,h,dpr] of [[390,844,3],[844,390,3],[3840,2160,2],[100,100,1]]) {
    const b = renderBuffer(w,h,dpr);
    assert.ok(b.width*b.height <= MAX_RENDER_PIXELS);
    assert.ok(b.width <= 4096 && b.height <= 4096);
  }
});
test("easter egg always uses the colored brand asset, including test deployment", () => {
  const assets = new URL("../../../../public/", import.meta.url);
  const brand = readFileSync(new URL("logo-main.svg", assets), "utf8");
  const stamp = readFileSync(new URL("pixel-logo.svg", assets), "utf8");
  assert.equal(stamp, brand);
  assert.match(stamp, /#f73031/);
  assert.match(stamp, /#42288d/);
});

test("logo phase does not jump after missed frames or a hidden page", () => {
  assert.equal(advanceLogoTime(100,null,5000),100);
  assert.equal(advanceLogoTime(100,50,66),116);
  assert.ok(advanceLogoTime(100,50,5000) < 134);
  assert.equal(advanceLogoTime(100,50,40),100);
});
