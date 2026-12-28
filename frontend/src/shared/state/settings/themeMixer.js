// Rotate chromatic tokens in OKLCH. Equal steps in either direction are reversible.
const tokenPattern = /^--(?:surface|app-|ink|muted|line|purple|red|role-|lesson-|ui-|button-)/;
const key = theme => "uknowapp-theme-mix-v1:" + theme;
export function readThemeMix(theme) {
  try {
    const value = Number(localStorage.getItem(key(theme)) || 0);
    return Number.isInteger(value) && Math.abs(value) <= 12 ? value : 0;
  } catch { return 0; }
}
export function mixTheme(root, theme, step, save = true) {
  for (const name of root._mixedTokens || []) root.style.removeProperty(name);
  root._mixedTokens = [];
  if (step && CSS.supports("color", "oklch(from red l c h)")) {
    const computed = getComputedStyle(root);
    const colors = [];
    for (let i = 0; i < computed.length; i++) {
      const name = computed[i];
      if (!tokenPattern.test(name)) continue;
      const value = computed.getPropertyValue(name).trim();
      if (CSS.supports("color", value) && !/^(?:transparent|currentcolor)$/i.test(value)) colors.push([name, value]);
    }
    for (const [name, value] of colors) {
      root.style.setProperty(name, `oklch(from ${value} l c calc(h + ${step * 15}))`);
      root._mixedTokens.push(name);
    }
  }
  if (save) {
    try { localStorage.setItem(key(theme), String(step)); } catch { /* Storage may be disabled. */ }
  }
}
