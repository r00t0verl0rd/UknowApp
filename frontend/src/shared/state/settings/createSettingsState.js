import { createSignal } from "solid-js";

export function createSettingsState() {
  const root = document.documentElement;
  const [theme, setTheme] = createSignal(root.dataset.theme === "light" ? "light" : "dark-soft");
  const toggleTheme = () => {
    const next = theme() === "dark-soft" ? "light" : "dark-soft";
    // All three values change in the same event, before the next paint.
    root.dataset.theme = next;
    document.querySelector('meta[name="color-scheme"]')?.setAttribute(
      "content", next === "light" ? "light" : "dark",
    );
    const color = getComputedStyle(root).getPropertyValue("--surface").trim();
    if (color) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
    setTheme(next);
    try { localStorage.setItem("uknowapp-theme-v2", next); } catch {
      // The selected theme remains usable even with disabled storage.
    }
  };
  return {
    get theme() {
      return theme();
    },
    toggleTheme,
  };
}
