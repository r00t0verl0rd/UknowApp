// Match the browser's chrome to the same CSS surface before the app loads.
const root = document.documentElement;
let theme = "dark-soft";
try {
  if (localStorage.getItem("uknowapp-theme-v2") === "light") theme = "light";
} catch {
  // Private or blocked storage must not interrupt first paint.
}
root.dataset.theme = theme;
document.querySelector('meta[name="color-scheme"]')?.setAttribute(
  "content", theme === "light" ? "light" : "dark",
);
const color = getComputedStyle(root).getPropertyValue("--surface").trim();
if (color) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
