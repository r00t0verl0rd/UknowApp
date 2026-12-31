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

test("login and workspace share the original theme colors and local brand typography", () => {
  const styles = new URL("../src/shared/styles/", import.meta.url);
  const tokens = readFileSync(new URL("core/tokens.scss", styles), "utf8");
  const workspace = readFileSync(new URL("core/participant-surfaces.scss", styles), "utf8");
  const login = readFileSync(new URL("features/login.scss", styles), "utf8");
  const layout = readFileSync(new URL("../src/workspaces/WorkspaceLayout.jsx", import.meta.url), "utf8");
  assert.match(layout, /Uknow<span class="brand-accent">School<\/span>/);
  assert.doesNotMatch(tokens, /--brand-(uknow|school):/);
  assert.match(tokens, /--font-family-brand: "Avenir Next", Avenir,/);
  assert.match(workspace, /\.brand\s*\{\s*color:var\(--purple\);/);
  assert.match(workspace, /\.brand \.brand-accent\s*\{\s*color:var\(--red\);/);
  assert.match(login, /\.login-brand h1\s*\{[^}]*color:var\(--purple\);/);
  assert.match(login, /\.login-brand h1 span\s*\{\s*color:var\(--red\);/);
  for (const style of [workspace, login]) {
    assert.match(style, /font-family:var\(--font-family-brand\);/);
    assert.match(style, /font-weight:var\(--brand-weight\);/);
    assert.match(style, /letter-spacing:var\(--brand-tracking\);/);
  }
});

test("light theme uses light lavender surfaces and readable brand accents", () => {
  const tokens = readFileSync(new URL("../src/shared/styles/core/tokens.scss", import.meta.url), "utf8");
  const light = tokens.split(':root[data-theme="dark-soft"]')[0];
  const rgb = name => {
    const color = light.match(new RegExp(`--${name}:\\s*#([0-9a-f]{6});`, "i"))?.[1];
    assert.ok(color, name);
    return color.match(/../g).map(value => parseInt(value, 16));
  };
  const luminance = name => rgb(name).map(value => value / 255)
    .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
    .reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
  for (const name of ["surface", "surface-input", "surface-soft", "canvas", "panel", "ui-control-bg", "workspace-chat-surface"]) {
    const [r, g, b] = rgb(name);
    assert.ok(b > r && r >= g && b - g >= 4 && g >= 215, `${name} must remain light lavender, not beige or white`);
  }
  const [sr, sg, sb] = rgb("role-student-soft");
  assert.ok(sr >= sg && sg > sb && sg - sb >= 35, "student surface must remain yellow");
  assert.ok(luminance("surface-input") > luminance("surface"));
  assert.ok(luminance("surface-soft") > luminance("panel"));
  assert.ok(luminance("panel") > luminance("surface"));
  assert.ok(luminance("surface") > luminance("canvas"));
  for (const [fg, bg] of [
    ["ink", "surface"], ["muted", "surface-soft"], ["placeholder", "surface-input"],
    ["purple", "surface"], ["red", "surface"], ["button-text", "button-bg"],
    ["ui-selected-text", "ui-selected-bg"], ["role-student", "role-student-soft"],
    ["role-teacher", "role-teacher-soft"], ["role-admin", "role-admin-soft"],
    ["button-danger-text", "button-danger-bg"], ["selection-grass-text", "selection-grass-bg"],
  ]) {
    const colors = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
    assert.ok((colors[0] + .05) / (colors[1] + .05) >= 4.5, `${fg} on ${bg} has insufficient contrast`);
  }
});
