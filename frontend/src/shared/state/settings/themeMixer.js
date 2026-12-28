// Rotate chromatic tokens in OKLCH. Equal steps in either direction are reversible.
const tokenPattern = /^--(?:surface|app-|ink|muted|line|purple|red|role-|lesson-|ui-|button-)/;
const key = theme => "uknowapp-theme-mix-v2:" + theme;
const palettes = new WeakMap();
export function normalizeMix(value) {
  const clamp = (n, limit) => Number.isFinite(n) ? Math.max(-limit, Math.min(limit, n)) : 0;
  if (typeof value === "number") value = { hue: value };
  return { hue: clamp(value?.hue, 180), variation: clamp(value?.variation, 100),
    relax: clamp(value?.relax, 100), seed: Number.isSafeInteger(value?.seed) ? value.seed : 1 };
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
  for (const name of root._mixedTokens || []) root.style.removeProperty(name);
  root._mixedTokens = [];
  if ((mix.hue || mix.variation || mix.relax) && CSS.supports("color", "oklch(from red l c h)")) {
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
      const hue = mix.hue + colorVariation(value, mix.seed) * mix.variation * 1.8;
      const relaxation = Math.max(0, mix.relax) / 100;
      const darkening = Math.max(0, -mix.relax) / 100;
      // Preserve source lightness and chroma at neutral. Never amplify chroma:
      // rotating saturated colors outside the display gamut looks harsh.
      const rotation = 1 - 0.22 * Math.abs(Math.sin(hue * Math.PI / 360));
      const chroma = (1 - relaxation) * rotation;
      const lightness = `clamp(0, calc(l * ${1 - relaxation * 0.12 - darkening * 0.08} + ${relaxation * 0.072}), 1)`;
      root.style.setProperty(name, `oklch(from ${value} ${lightness} calc(c * ${chroma}) calc(h + ${hue}))`);
      root._mixedTokens.push(name);
    }
  }
  if (save) {
    try { localStorage.setItem(key(theme), JSON.stringify(mix)); } catch { /* Storage may be disabled. */ }
  }
}
