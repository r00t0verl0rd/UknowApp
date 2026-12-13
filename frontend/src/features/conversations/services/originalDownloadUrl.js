// A genuine same-origin file URL lets Safari/Android handle touch-and-hold
// natively. Never use a preview image or a blob thumbnail as a download target.
export function originalDownloadUrl(src) {
  return src ? src + (src.includes("?") ? "&" : "?") + "download=true" : undefined;
}

export const appleTouch = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const iosStandalone = () => navigator.standalone === true ||
  (appleTouch() && matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches);
// Some iOS home-screen apps navigate to the native file preview instead of
// downloading. Never intentionally replace the chat browsing context.
export const nativeDownloadTarget = () => iosStandalone() ? "_blank" : undefined;
