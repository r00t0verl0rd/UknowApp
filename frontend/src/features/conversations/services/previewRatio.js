// Intrinsic media dimensions are available at decode/metadata time. Write a
// single CSS value; CSS fits it to the slot at every viewport/pane width.
export function setPreviewRatio(element, width = element.naturalWidth, height = element.naturalHeight) {
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    const ratio = String(width / height);
    element.style.setProperty("--preview-ratio", ratio);
    const card = element.closest?.(".chat-attachment-item");
    if (card && card.style.getPropertyValue("--card-preview-ratio") !== ratio) {
      card.style.setProperty("--card-preview-ratio", ratio);
      card.dispatchEvent(new Event("attachment-preview-ratio", { bubbles: true }));
    }
  }
}
