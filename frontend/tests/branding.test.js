import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("installable app icons match the sizes declared in the manifest", () => {
  const assets = new URL("../public/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("manifest.webmanifest", assets), "utf8"));
  for (const size of [192, 512]) {
    const icon = manifest.icons.find(item => item.type === "image/png" && item.sizes === `${size}x${size}`);
    assert.ok(icon, `Missing ${size}px install icon`);
    const png = readFileSync(new URL(icon.src.replace(/^\//, ""), assets));
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
});


test("the login screen, browser title and installable app share the UknowSchool brand", () => {
  const manifest = JSON.parse(readFileSync(new URL("../public/manifest.webmanifest", import.meta.url), "utf8"));
  assert.equal(manifest.name, "UknowSchool");
  assert.equal(manifest.short_name, "UknowSchool");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<title>UknowSchool<\/title>/);
  assert.match(html, /name="apple-mobile-web-app-title" content="UknowSchool"/);
  const login = readFileSync(new URL("../src/app/authentication/LoginPage.jsx", import.meta.url), "utf8");
  assert.match(login, /Uknow<span>School<\/span>/);
  assert.match(login, /aria-label="Вход в UknowSchool"/);
});
