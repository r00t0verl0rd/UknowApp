import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runInNewContext } from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = file => readFileSync(path.join(root, file), "utf8");

test("first paint does not wait for remote font requests", () => {
  const html = read("index.html");
  const entry = read("src/main.jsx");

  assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic|id="web-fonts"/);
  assert.doesNotMatch(entry, /web-fonts/);
  assert.match(html, /src="\/src\/main\.jsx"/);
});

test("installed iOS app paints beneath the status bar and browser chrome follows the saved theme", () => {
  const html = read("index.html");
  assert.match(html, /name="viewport" content="[^"]*viewport-fit=cover/);
  assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /name="apple-mobile-web-app-status-bar-style" content="black-translucent"/);
  assert.doesNotMatch(html, /browser-theme-edge/);
  const init = read("public/theme-init.js");
  const runtime = read("src/shared/state/settings/createSettingsState.js");
  const critical = read("src/shared/styles/critical.css");
  const tokens = read("src/shared/styles/core/tokens.scss");
  assert.doesNotMatch(critical, /browser-theme-edge|position\s*:\s*fixed/);
  assert.match(runtime, /frame = requestAnimationFrame\(\(\) => \{\s*frame = requestAnimationFrame\(\(\) => \{\s*root.removeAttribute\("data-theme-switch"\)/);
  const surface = (css, selector) => {
    const rule = css.slice(css.indexOf(selector) + selector.length);
    const color = rule.slice(0, rule.indexOf("}")).match(/--surface:\s*(#[\da-f]{6})\s*;/i)?.[1];
    assert.ok(color, "missing surface in " + selector);
    return color.toUpperCase();
  };
  const dark = surface(critical, "html {");
  const light = surface(critical, 'html[data-theme="light"] {');
  assert.equal(dark, surface(tokens, ':root[data-theme="dark-soft"] {'));
  assert.equal(light, surface(tokens, ":root {"));
  assert.notEqual(dark, light);

  // The initializer runs in a VM without a DOM. Model the two independent
  // meta elements and the computed CSS token, just as a real browser does.
  for (const [saved, theme, color, scheme] of [
    ["light", "light", light, "light"],
    ["dark-soft", "dark-soft", dark, "dark"],
    [null, "dark-soft", dark, "dark"],
    ["blocked", "dark-soft", dark, "dark"],
  ]) {
    const documentElement = { dataset: {} };
    const meta = new Map();
    runInNewContext(init, {
      localStorage: { getItem: () => {
        if (saved === "blocked") throw new Error("storage blocked");
        return saved;
      } },
      getComputedStyle: element => {
        assert.equal(element, documentElement);
        return { getPropertyValue: name => {
          assert.equal(name, "--surface");
          return element.dataset.theme === "light" ? light : dark;
        } };
      },
      document: {
        documentElement,
        querySelector: selector => ({ setAttribute: (name, value) => {
          assert.equal(name, "content");
          meta.set(selector, value);
        } }),
      },
    });
    assert.equal(documentElement.dataset.theme, theme);
    assert.equal(meta.get('meta[name="theme-color"]'), color);
    assert.equal(meta.get('meta[name="color-scheme"]'), scheme);
  }
  // Runtime reads the same token; real browser tests verify computed colors
  // after switching themes in the authenticated workspaces.
  assert.match(runtime, /getComputedStyle\(root\)\.getPropertyValue\("--surface"\)/);
  assert.match(runtime, /meta\[name="color-scheme"\]/);
});
