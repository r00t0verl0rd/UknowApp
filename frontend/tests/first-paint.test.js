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

test("initial mobile browser chrome follows the saved theme without forcing black iOS status bar", () => {
  const html = read("index.html");
  assert.doesNotMatch(html, /apple-mobile-web-app-status-bar-style/);
  const init = read("public/theme-init.js");
  const runtime = read("src/shared/state/settings/createSettingsState.js");
  for (const [saved, theme, color] of [
    ["light", "light", "#E7E3EB"],
    ["dark-soft", "dark-soft", "#202938"],
    [null, "dark-soft", "#202938"],
  ]) {
    const dataset = {};
    let actual;
    runInNewContext(init, {
      localStorage: { getItem: () => saved },
      document: {
        documentElement: { dataset },
        querySelector: () => ({ setAttribute: (name, value) => {
          assert.equal(name, "content");
          actual = value;
        } }),
      },
    });
    assert.equal(dataset.theme, theme);
    assert.equal(actual, color);
    assert.ok(runtime.includes(color), "runtime uses the same browser chrome color");
  }
});
