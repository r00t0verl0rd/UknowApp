import { mixTheme, readThemeMix } from "./themeMixer.js";
import { createSignal } from "solid-js";

export function createSettingsState() {
  const root = document.documentElement;
  const [theme, setTheme] = createSignal(root.dataset.theme === "light" ? "light" : "dark-soft");
  const [mix, setMix] = createSignal(readThemeMix(theme()));
  mixTheme(root, theme(), mix(), false);
  const applyMix = step => {
    const value = Math.max(-180, Math.min(180, step));
    mixTheme(root, theme(), value);
    setMix(value);
  };
  // Keep the canvas and its controls in the same palette on the first frame.
  let frame;
  const applyTheme = next => {
    if (!["light", "dark-soft"].includes(next) || theme() === next) return theme();
    // All three values change in the same event, before the next paint.
    cancelAnimationFrame(frame);
    root.setAttribute("data-theme-switch", "");
    root.dataset.theme = next;
    const nextMix = readThemeMix(next);
    mixTheme(root, next, nextMix, false);
    setMix(nextMix);
    document.querySelector('meta[name="color-scheme"]')?.setAttribute(
      "content", next === "light" ? "light" : "dark",
    );
    const color = getComputedStyle(root).getPropertyValue("--surface").trim();
    if (color) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
    setTheme(next);
    // Keep transition suppression through one painted frame after all
    // theme values have been committed; do not create or resize edge layers.
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        root.removeAttribute("data-theme-switch");
        frame = undefined;
      });
    });
    try { localStorage.setItem("uknowapp-theme-v2", next); } catch {
      // The selected theme remains usable even with disabled storage.
    }
    return next;
  };
  const toggleTheme = () => applyTheme(theme() === "dark-soft" ? "light" : "dark-soft");
  return {
    applyTheme,
    applyMix,
    previewMix: value => mixTheme(root, theme(), value, false),
    restoreMix: () => mixTheme(root, theme(), mix(), false),
    get mix() { return mix(); },
    get theme() {
      return theme();
    },
    toggleTheme,
  };
}
