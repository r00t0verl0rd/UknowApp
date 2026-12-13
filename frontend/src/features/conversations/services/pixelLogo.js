// One CSS-animated SVG per visible source pixel. Sample only the tiny visible
// source crop for sharp, solid-colored tiles; never rasterize the logo.
export const MAX_PIXEL_LOGOS = 150;
let preloadedLogo;
export function preparePixelLogo() {
  if (!preloadedLogo) {
    preloadedLogo = new Image();
    preloadedLogo.src = "/pixel-logo.svg";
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

// Use a conservative, pan-independent budget, so crossing a pixel boundary
// never repeatedly turns the entire effect on and off.
export function fitsLogoBudget(naturalWidth, naturalHeight, { w, h, size }) {
  if (!(size > 0) || !Number.isFinite(size)) return false;
  return Math.min(naturalWidth, Math.ceil(w / size) + 1) *
    Math.min(naturalHeight, Math.ceil(h / size) + 1) <= MAX_PIXEL_LOGOS;
}

export function bufferedLogoGrid(bounds, naturalWidth, naturalHeight) {
  const { sx, sy, ex, ey } = bounds;
  const padded = { sx:Math.max(0, sx - 1), sy:Math.max(0, sy - 1),
    ex:Math.min(naturalWidth, ex + 1), ey:Math.min(naturalHeight, ey + 1) };
  const cols = padded.ex - padded.sx, rows = padded.ey - padded.sy;
  return cols * rows <= MAX_PIXEL_LOGOS ? { ...padded, cols, rows } : bounds;
}

export function createPixelLogo(surface, image) {
  const grid = document.createElement("div");
  grid.className = "chat-pixel-logo-grid";
  grid.setAttribute("aria-hidden", "true");
  const crop = document.createElement("canvas");
  const ctx = crop.getContext("2d", { willReadFrequently:true });
  const cells = new Map();
  let disposed = false, moving = false, region, baseSize = 64;
  const start = performance.now();
  let pausedAt = null, pausedDuration = 0;
  const visibility = () => {
    const now = performance.now();
    const paused = document.hidden || moving;
    if (paused) pausedAt ??= now;
    else if (pausedAt !== null) {
      pausedDuration += now - pausedAt;
      pausedAt = null;
    }
    grid.toggleAttribute("data-paused", paused);
  };
  visibility();
  document.addEventListener("visibilitychange", visibility);
  function clear() {
    grid.remove();
    grid.replaceChildren();
    cells.clear();
    region = undefined;
  }
  function update(view) {
    if (disposed) return;
    if (moving !== Boolean(view.moving)) {
      moving = Boolean(view.moving);
      visibility();
    }
    const nw = image.naturalWidth, nh = image.naturalHeight;
    const bounds = visibleLogoGrid(nw, nh, view);
    if (!bounds || !fitsLogoBudget(nw, nh, view)) { clear(); return; }
    const { size, strength } = view;
    // Fixed-size tiles are scaled as a single layer. Rebase only at large
    // zoom changes to keep the SVG sharp rather than scaling a tiny bitmap.
    if (size > baseSize * 1.6 || size < baseSize * .65) {
      baseSize = 2 ** Math.round(Math.log2(size));
    }
    const contains = region && region.sx <= bounds.sx && region.sy <= bounds.sy &&
      region.ex >= bounds.ex && region.ey >= bounds.ey;
    if (!contains) {
      region = bufferedLogoGrid(bounds, nw, nh);
      const { sx, sy, ex, ey, cols, rows } = region;
      let colors;
      try {
        if (!ctx) throw Error("Pixel sampling unavailable");
        crop.width = cols;
        crop.height = rows;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(image, sx, sy, cols, rows, 0, 0, cols, rows);
        colors = ctx.getImageData(0, 0, cols, rows).data;
      } catch {
        // Cross-origin files without CORS must still remain viewable.
      }
      grid.toggleAttribute("data-sampled", Boolean(colors));
      const elapsed = ((pausedAt ?? performance.now()) - start - pausedDuration) / 1000;
      for (const [id, cell] of cells) {
        const [col, row] = id.split(":").map(Number);
        if (col < sx || col >= ex || row < sy || row >= ey) {
          cell.remove(); cells.delete(id);
        }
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
          if (colors) {
            const i = ((row - sy) * cols + col - sx) * 4;
            cell.style.backgroundColor = "rgba(" + colors[i] + "," + colors[i+1] + "," +
              colors[i+2] + "," + colors[i+3] / 255 + ")";
          } else cell.style.removeProperty("background-color");
        }
      }
      grid.append(fragment);
    }
    const left = bounds.left + (region.sx - bounds.sx) * size;
    const top = bounds.top + (region.sy - bounds.sy) * size;
    grid.style.setProperty("--pixel-logo-size", baseSize + "px");
    grid.style.width = region.cols * baseSize + "px";
    grid.style.height = region.rows * baseSize + "px";
    grid.style.transform = "translate3d(" + left + "px," + top + "px,0) scale(" + size / baseSize + ")";
    grid.style.setProperty("--pixel-logo-opacity", String(strength * strength * (3 - 2 * strength)));
    if (!grid.isConnected) surface.append(grid);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    document.removeEventListener("visibilitychange", visibility);
    clear();
    crop.width = crop.height = 0;
  }
  return { update, dispose };
}
