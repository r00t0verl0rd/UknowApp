// A genuine same-origin file URL lets Safari/Android handle touch-and-hold
// natively. Never use a preview image or a blob thumbnail as a download target.
export function originalDownloadUrl(src) {
  return src ? src + (src.includes("?") ? "&" : "?") + "download=true" : undefined;
}
