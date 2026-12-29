// Rotate chromatic tokens in OKLCH. Equal steps in either direction are reversible.
const tokenPattern = /^--(?:surface|app-|ink|muted|line|purple|red|role-|lesson-|ui-|button-)/;
// Preserve status colors and their backgrounds/borders across both mixer controls.
const semanticTokenPattern = /^--(?:red(?:-|$)|button-danger(?:-|$)|ui-(?:success|error|danger|warning|info)(?:-|$)|button-(?:success|error|warning|info)(?:-|$))/;
const key = theme => "uknowapp-theme-mix-v2:" + theme;
const palettes = new WeakMap();
export function normalizeMix(value) {
  const clamp = (n, limit) => Number.isFinite(n) ? Math.max(-limit, Math.min(limit, n)) : 0;
  if (typeof value === "number") value = { hue: value };
  return { hue: clamp(value?.hue, 180), variation: clamp(value?.variation, 100),
    seed: Number.isSafeInteger(value?.seed) ? value.seed : 1 };
}
function colorVariation(value, seed) {
  let hash = seed | 0;
  for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return ((hash >>> 0) / 4294967295) * 2 - 1;
}
export function readThemeMix(theme) {
  try {
    const stored = localStorage.getItem(key(theme));
    if (stored !== null) return normalizeMix(JSON.parse(stored));
    return normalizeMix(Number(localStorage.getItem("uknowapp-theme-mix-v1:" + theme) || 0) * 15);
  } catch { return normalizeMix(0); }
}
export function mixTheme(root, theme, settings, save = true) {
  const mix = normalizeMix(settings);
  const enabled = (mix.hue || mix.variation) && CSS.supports("color", "oklch(from red l c h)");
  // On the same theme each value is overwritten directly from the original palette.
  if (!enabled || root._mixedTheme !== theme) {
    for (const name of root._mixedTokens || []) root.style.removeProperty(name);
    root._mixedTokens = [];
    root._mixedTheme = theme;
  }
  if (enabled) {
    let themes = palettes.get(root);
    if (!themes) { themes = new Map(); palettes.set(root, themes); }
    let colors = themes.get(theme);
    if (!colors) {
      const computed = getComputedStyle(root);
      colors = [];
      for (let i = 0; i < computed.length; i++) {
        const name = computed[i];
        if (!tokenPattern.test(name) || semanticTokenPattern.test(name)) continue;
        const value = computed.getPropertyValue(name).trim();
        if (CSS.supports("color", value) && !/^(?:transparent|currentcolor)$/i.test(value)) colors.push([name, value]);
      }
      // Switches also participate when the settings stylesheet has not loaded yet.
      if (!colors.some(([name]) => name === "--ui-switch-on")) colors.push(["--ui-switch-on", "#329b60"]);
      themes.set(theme, colors);
    }
    if (!root._mixedTokens.length) root._mixedTokens = colors.map(([name]) => name);
    for (const [name, value] of colors) {
      const hue = mix.hue + colorVariation(value, mix.seed) * mix.variation * 1.8;
      const rotation = 1 - 0.22 * Math.abs(Math.sin(hue * Math.PI / 360));
      root.style.setProperty(name, `oklch(from ${value} l calc(c * ${rotation}) calc(h + ${hue}))`);
    }
  }
  if (save) {
    try { localStorage.setItem(key(theme), JSON.stringify(mix)); } catch { /* Storage may be disabled. */ }
  }
}
