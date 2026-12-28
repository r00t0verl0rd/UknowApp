// Rotate chromatic tokens in OKLCH. Equal steps in either direction are reversible.
const tokenPattern = /^--(?:surface|app-|ink|muted|line|purple|red|role-|lesson-|ui-|button-)/;
const key = theme => "uknowapp-theme-mix-v2:" + theme;
const palettes = new WeakMap();
export function readThemeMix(theme) {
  try {
    const stored = localStorage.getItem(key(theme));
    const value = Number(stored);
    if (stored !== null && Number.isFinite(value) && Math.abs(value) <= 180) return value;
    const previous = Number(localStorage.getItem("uknowapp-theme-mix-v1:" + theme) || 0);
    return Number.isInteger(previous) && Math.abs(previous) <= 12 ? previous * 15 : 0;
  } catch { return 0; }
}
export function mixTheme(root, theme, step, save = true) {
  for (const name of root._mixedTokens || []) root.style.removeProperty(name);
  root._mixedTokens = [];
  if (step && CSS.supports("color", "oklch(from red l c h)")) {
    let themes = palettes.get(root);
    if (!themes) { themes = new Map(); palettes.set(root, themes); }
    let colors = themes.get(theme);
    if (!colors) {
      const computed = getComputedStyle(root);
      colors = [];
      for (let i = 0; i < computed.length; i++) {
        const name = computed[i];
        if (!tokenPattern.test(name)) continue;
        const value = computed.getPropertyValue(name).trim();
        if (CSS.supports("color", value) && !/^(?:transparent|currentcolor)$/i.test(value)) colors.push([name, value]);
      }
      themes.set(theme, colors);
    }
    for (const [name, value] of colors) {
      root.style.setProperty(name, `oklch(from ${value} l c calc(h + ${step}))`);
      root._mixedTokens.push(name);
    }
  }
  if (save) {
    try { localStorage.setItem(key(theme), String(step)); } catch { /* Storage may be disabled. */ }
  }
}
