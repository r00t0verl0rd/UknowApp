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

test("login and workspace wordmarks share solid Cyber Fusion colors in both themes", () => {
  const styles = new URL("../src/shared/styles/", import.meta.url);
  const tokens = readFileSync(new URL("core/tokens.scss", styles), "utf8");
  const workspace = readFileSync(new URL("core/participant-surfaces.scss", styles), "utf8");
  const login = readFileSync(new URL("features/login.scss", styles), "utf8");
  const darkStart = tokens.indexOf(':root[data-theme="dark-soft"]');
  assert.ok(darkStart > 0);
  const light = tokens.slice(0, darkStart), dark = tokens.slice(darkStart);
  assert.match(light, /--brand-uknow: #42288D;/);
  assert.match(light, /--brand-school: #CF530F;/);
  assert.match(dark, /--brand-uknow: #C499FF;/);
  assert.match(dark, /--brand-school: #FF812E;/);
  assert.match(workspace, /\.brand\s*\{\s*color:var\(--brand-uknow\);/);
  assert.match(workspace, /\.brand span span\s*\{\s*color:var\(--brand-school\);/);
  assert.match(login, /\.login-brand h1\s*\{[^}]*color:var\(--brand-uknow\);/);
  assert.match(login, /\.login-brand h1 span\s*\{\s*color:var\(--brand-school\);/);
});

test("login form displays name and access code without changing authentication semantics", () => {
  const login = readFileSync(new URL("../src/app/authentication/LoginPage.jsx", import.meta.url), "utf8");
  assert.match(login, /autoComplete="username"\s+placeholder="Имя"\s+aria-label="Имя"/);
  assert.match(login, /autoComplete="current-password"\s+placeholder="Код доступа"\s+aria-label="Код доступа"/);
  assert.match(login, /type="password"\s+value=\{options.password\}/);
});
