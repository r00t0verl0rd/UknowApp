// Raster photographs are sampled directly at screen pixel density. The
// native img remains mounted for selection, long-press and download.
export function createNearestPhoto(surface, image) {
  const canvas = document.createElement("canvas");
  canvas.className = "chat-photo-nearest";
  canvas.setAttribute("aria-hidden", "true");
  const ctx = canvas.getContext("2d", { alpha:true });
  if (!ctx) return { update() {}, dispose() {} };
  const root = document.documentElement;
  let view, key = "", disposed = false;
  function paint() {
    if (disposed || !view || !image.naturalWidth || !image.naturalHeight) return;
    const { w, h, x, y, size, borderScale } = view;
    if (![w, h, x, y, size].every(Number.isFinite) || Math.min(w, h, size) <= 0) return;
    const nw = image.naturalWidth, nh = image.naturalHeight;
    const ratio = window.devicePixelRatio || 1;
    const cw = Math.max(1, Math.round(w * ratio)), ch = Math.max(1, Math.round(h * ratio));
    const signature = [w,h,x,y,size,cw,ch,nw,nh,borderScale,root.dataset.theme].join();
    if (signature === key) return;
    key = signature;
    const left = (w - nw * size) / 2 + x, top = (h - nh * size) / 2 + y;
    const sx = Math.max(0, Math.floor(-left / size));
    const sy = Math.max(0, Math.floor(-top / size));
    const ex = Math.min(nw, Math.ceil((w - left) / size));
    const ey = Math.min(nh, Math.ceil((h - top) / size));
    try {
      if (canvas.width !== cw) canvas.width = cw;
      if (canvas.height !== ch) canvas.height = ch;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      ctx.setTransform(cw / w, 0, 0, ch / h, 0, 0);
      ctx.imageSmoothingEnabled = false;
      if (ex > sx && ey > sy) {
        const styles = getComputedStyle(image);
        const inset = (parseFloat(styles.outlineWidth) || 0) * borderScale;
        const radius = Math.max(0, (parseFloat(styles.borderTopLeftRadius) || 0) * borderScale - inset);
        const dw = nw * size - 2 * inset, dh = nh * size - 2 * inset;
        if (dw > 0 && dh > 0) {
          ctx.save();
          try {
            ctx.beginPath();
            if (ctx.roundRect) ctx.roundRect(left + inset, top + inset, dw, dh, Math.min(radius, dw / 2, dh / 2));
            else ctx.rect(left + inset, top + inset, dw, dh);
            ctx.clip();
            // The real image remains below this layer. Cover its interior
            // with the matching surface first so transparent pixels do not
            // get composited twice. Keep the native rounded outline visible.
            ctx.fillStyle = getComputedStyle(surface).getPropertyValue("--workspace-background").trim() || "#202938";
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(image, sx, sy, ex - sx, ey - sy,
              left + sx * size, top + sy * size, (ex - sx) * size, (ey - sy) * size);
          } finally { ctx.restore(); }
        }
      }
      if (!canvas.isConnected) surface.append(canvas);
    } catch {
      // A file that cannot be sampled still uses the original native image.
      canvas.remove();
      key = "";
    }
  }
  const theme = new MutationObserver(() => { key = ""; paint(); });
  theme.observe(root, { attributes:true, attributeFilter:["data-theme"] });
  return {
    update(next) { view = next; paint(); },
    dispose() {
      disposed = true;
      theme.disconnect();
      canvas.remove();
      canvas.width = canvas.height = 0;
    },
  };
}
