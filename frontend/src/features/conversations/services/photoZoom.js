// A continuous logarithmic curve: gain starts at 1 and approaches 2
// gradually, without a knee or acceleration tied to the image's maximum zoom.
export function zoomCurve(limit) {
  const maxLog = Math.log(Math.max(1, limit));
  return {
    position(scale) {
      const s = Math.min(maxLog, Math.max(0, Math.log(scale)));
      return s * (s + 2) / (2 * (s + 1));
    },
    scale(position) {
      const p = Math.max(0, position);
      return Math.exp(Math.min(maxLog, p + p * p / (Math.hypot(1, p) + 1)));
    },
  };
}

// A short time-based filter, independent of display refresh rate. Interpolate
// logarithmic scale so zoom-in and zoom-out feel equally responsive. Offsets
// follow the same scale fraction to keep the gesture's focal point stable.
export function smoothZoom(current, target, elapsed) {
  const delta = Math.log(target.scale / current.scale);
  if (Math.abs(delta) < 0.0005) return { ...target, settled: true };
  const alpha = -Math.expm1(-Math.max(1, Math.min(50, elapsed)) / 28);
  const fraction = Math.expm1(delta * alpha) / Math.expm1(delta);
  return {
    scale: current.scale * Math.exp(delta * alpha),
    x: current.x + (target.x - current.x) * fraction,
    y: current.y + (target.y - current.y) * fraction,
    settled: false,
  };
}
