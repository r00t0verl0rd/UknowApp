// One CSS-animated SVG per visible source pixel. The real photograph stays
// beneath the transparent overlay; there are no raster stamps or GPU shaders.
export const MAX_PIXEL_LOGOS = 150;
let preloadedLogo;
export function preparePixelLogo() {
  if (!preloadedLogo) {
    preloadedLogo = new Image();
    preloadedLogo.src = "/logo-main.svg";
  }
}

// Work in the unrotated photo coordinate system (the gallery rotates the
// entire stage). Keep parity tied to source pixels, including partial cells.
export function visibleLogoGrid(naturalWidth, naturalHeight, { w, h, x, y, size }) {
  if (![naturalWidth, naturalHeight, w, h, x, y, size].every(Number.isFinite) ||
      Math.min(naturalWidth, naturalHeight, w, h, size) <= 0) return null;
  const originX = (w - naturalWidth * size) / 2 + x;
  const originY = (h - naturalHeight * size) / 2 + y;
  const sx = Math.max(0, Math.floor(-originX / size));
  const sy = Math.max(0, Math.floor(-originY / size));
  const ex = Math.min(naturalWidth, Math.ceil((w - originX) / size));
  const ey = Math.min(naturalHeight, Math.ceil((h - originY) / size));
  const cols = ex - sx, rows = ey - sy;
  if (cols <= 0 || rows <= 0 || cols * rows > MAX_PIXEL_LOGOS) return null;
  return { sx, sy, ex, ey, cols, rows, left:originX + sx * size, top:originY + sy * size };
}

export function createPixelLogo(surface, image) {
  const grid = document.createElement("div");
  grid.className = "chat-pixel-logo-grid";
  grid.setAttribute("aria-hidden", "true");
  const cells = new Map();
  let disposed = false, previous = "";
  const start = performance.now();
  let pausedAt = document.hidden ? start : null, pausedDuration = 0;
  const visibility = () => {
    const now = performance.now();
    if (document.hidden) pausedAt ??= now;
    else if (pausedAt !== null) {
      pausedDuration += now - pausedAt;
      pausedAt = null;
    }
    grid.toggleAttribute("data-paused", document.hidden);
  };
  visibility();
  document.addEventListener("visibilitychange", visibility);
  function clear() {
    grid.remove();
    grid.replaceChildren();
    cells.clear();
    previous = "";
  }
  function update(view) {
    if (disposed) return;
    const bounds = visibleLogoGrid(image.naturalWidth, image.naturalHeight, view);
    if (!bounds) { clear(); return; }
    const { sx, sy, ex, ey, left, top } = bounds;
    const { size, strength } = view;
    grid.style.left = left + "px";
    grid.style.top = top + "px";
    grid.style.width = bounds.cols * size + "px";
    grid.style.height = bounds.rows * size + "px";
    grid.style.setProperty("--pixel-logo-size", size + "px");
    grid.style.opacity = String(strength * strength * (3 - 2 * strength));
    const key = [sx, sy, ex, ey].join();
    if (key !== previous) {
      const elapsed = ((pausedAt ?? performance.now()) - start - pausedDuration) / 1000;
      const next = new Set();
      for (let row = sy; row < ey; row++) {
        for (let col = sx; col < ex; col++) next.add(col + ":" + row);
      }
      // Remove old cells before adding new ones, so even during a pan the
      // number of mounted animations never exceeds the budget.
      for (const [id, cell] of cells) {
        if (!next.has(id)) { cell.remove(); cells.delete(id); }
      }
      const fragment = document.createDocumentFragment();
      for (let row = sy; row < ey; row++) {
        for (let col = sx; col < ex; col++) {
          const id = col + ":" + row;
          let cell = cells.get(id);
          if (!cell) {
            cell = document.createElement("span");
            cell.className = "chat-pixel-logo" + ((col + row) % 2 ? " is-counterclockwise" : "");
            cell.style.setProperty("--pixel-spin-delay", -(elapsed % 8) + "s");
            cell.style.setProperty("--pixel-pulse-delay", -(elapsed % 3) + "s");
            cells.set(id, cell);
            fragment.append(cell);
          }
          cell.style.left = "calc(var(--pixel-logo-size) * " + (col - sx) + ")";
          cell.style.top = "calc(var(--pixel-logo-size) * " + (row - sy) + ")";
        }
      }
      grid.append(fragment);
      previous = key;
    }
    if (!grid.isConnected) surface.append(grid);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    document.removeEventListener("visibilitychange", visibility);
    clear();
  }
  return { update, dispose };
}
