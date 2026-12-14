import test from "node:test";
import assert from "node:assert/strict";
import { attachmentKind, viewerType, swipeDirection, carouselResistance, photoDisplayUrl } from "./attachmentViewer.js";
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

test("converted camera and raster files use the normal photo viewer", () => {
  for (const [file_name, mime_type] of [["IMG.DNG", "application/octet-stream"], ["camera.CR3", "image/x-canon-cr3"], ["a.nef", ""], ["a.heic", "image/heic"], ["a.tiff", "image/tiff"], ["untitled", "image/x-adobe-dng"]]) {
    assert.equal(viewerType(attachmentKind({content_type:"photo",metadata:{media:{file_name,mime_type}}})), "photo");
  }
  assert.equal(attachmentKind({content_type:"document",metadata:{media:{file_name:"a.dmg",mime_type:"application/octet-stream"}}}), "document");
});

test("photo display source uses conversion only when needed", () => {
  const url = "/api/panel/messages/123/media";
  assert.equal(photoDisplayUrl(url, "photo.png", "image/png"), url);
  assert.equal(photoDisplayUrl(url, "photo.jpg", "image/jpeg"), url);
  assert.equal(photoDisplayUrl(url, "photo.DNG", "application/octet-stream"), url + "?document_preview=true");
  assert.equal(photoDisplayUrl(url, "photo.heic", "image/heic"), url + "?document_preview=true");
  assert.equal(attachmentKind({content_type:"document",metadata:{media:{file_name:"large.dng",file_size:129*1024**2}}}), "document");
});

test("server-normalized image MIME takes precedence over document kind and misleading extension", () => {
  for (const mime_type of ["image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp", " IMAGE/JPEG; charset=binary "]) {
    const file_name = "misnamed.heic";
    assert.equal(attachmentKind({content_type:"document",metadata:{media:{file_name,mime_type}}}), "photo");
    assert.equal(photoDisplayUrl("/media", file_name, mime_type), "/media");
  }
  assert.equal(attachmentKind({content_type:"document",metadata:{media:{file_name:"unknown.bin",mime_type:"image/tiff"}}}), "photo");
  assert.equal(photoDisplayUrl("/media", "unknown.bin", "image/tiff"), "/media?document_preview=true");
});
