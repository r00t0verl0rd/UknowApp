// Intrinsic media dimensions are available at decode/metadata time. Write a
// single CSS value; CSS fits it to the slot at every viewport/pane width.
export function setPreviewRatio(element, width = element.naturalWidth, height = element.naturalHeight) {
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    element.style.setProperty("--preview-ratio", String(width / height));
  }
}
