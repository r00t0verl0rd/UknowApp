import test from "node:test";
import assert from "node:assert/strict";
import { zoomCurve, smoothZoom } from "./photoZoom.js";

test("zoom is continuous, reversible and has bounded gain over the entire range", () => {
  for (const limit of [1, 14, 1000, 100000]) {
    const curve = zoomCurve(limit);
    assert.equal(curve.scale(-1), 1);
    assert.ok(Math.abs(curve.scale(100) / limit - 1) < 1e-10);
    for (let i = 0; i <= 100; i++) {
      const scale = Math.exp(Math.log(limit) * i / 100);
      const p = curve.position(scale);
      assert.ok(Math.abs(curve.scale(p) / scale - 1) < 1e-10);
      if (scale * 1.01 < limit) {
        const gain = Math.log(curve.scale(p + 0.001) / scale) / 0.001;
        assert.ok(gain >= 0.999 && gain <= 2.001);
      }
    }
  }
});

test("zoom easing converges in both directions and keeps the anchor fixed", () => {
  for (const [from, to] of [[1, 10000], [10000, 1]]) {
    let current = { scale: from, x: 50 - 20 * from, y: 0 };
    const target = { scale: to, x: 50 - 20 * to, y: 0 };
    for (let i = 0; i < 80; i++) {
      const next = smoothZoom(current, target, 16.7);
      assert.ok(next.scale >= Math.min(current.scale, to) && next.scale <= Math.max(current.scale, to));
      assert.ok(Math.abs(next.x - (50 - 20 * next.scale)) < 1e-8);
      current = next;
    }
    assert.equal(current.scale, to);
    assert.equal(current.settled, true);
  }
  assert.equal(smoothZoom({ scale: 2, x: 0, y: 0 }, { scale: 2, x: 50, y: 20 }, 16).x, 50);
});
