import test from "node:test";
import assert from "node:assert/strict";
import { attachmentKind, viewerType, swipeDirection, carouselResistance } from "./attachmentViewer.js";
test("viewer routes by actual MIME and treats SVG as a document", () => {
  for (const [mime, type] of [["image/png", "photo"], ["image/svg+xml", "document"], ["video/mp4", "video"], ["audio/wav", "audio"], ["application/pdf", "document"]]) {
    assert.equal(viewerType(attachmentKind({content_type:"document",metadata:{media:{mime_type:mime}}})), type);
  }
});
test("horizontal swipe selects one direction and rejects short or vertical movement", () => {
  const start = {id: 1, x: 100, y: 100};
  const end = (x,y,id=1) => ({identifier:id,clientX:x,clientY:y});
  assert.equal(swipeDirection(start,end(20,105)),1);
  assert.equal(swipeDirection(start,end(180,105)),-1);
  assert.equal(swipeDirection(start,end(75,100)),0);
  assert.equal(swipeDirection(start,end(20,179)),1);
  assert.equal(swipeDirection(start,end(180,179)),-1);
  assert.equal(swipeDirection(start,end(20,180)),0);
  assert.equal(swipeDirection(start,end(20,181)),0);
  assert.equal(swipeDirection(start,end(20,105,2)),0);
});

test("carousel edge resistance is symmetric, diminishing and bounded", () => {
  assert.equal(carouselResistance(0, 390), 0);
  assert.ok(carouselResistance(40, 390) > 0);
  assert.equal(carouselResistance(-40, 390), -carouselResistance(40, 390));
  assert.ok(carouselResistance(80, 390) < 2 * carouselResistance(40, 390));
  assert.ok(carouselResistance(10000, 390) < 64);
  assert.ok(carouselResistance(10000, 100) < 18);
});
