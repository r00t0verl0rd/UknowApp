// Decoded dimensions are for painting/viewing only. They must never change
// the reserved history geometry or trigger a new mosaic layout.
export function setPreviewRatio(element, width = element.naturalWidth, height = element.naturalHeight) {
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    element.style.setProperty("--preview-ratio", String(width / height));
  }
}
