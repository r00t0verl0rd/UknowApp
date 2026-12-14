const NATIVE_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"]);
const normalizeMime = mime => String(mime || "").split(";", 1)[0].trim().toLowerCase();
const CONVERTED_IMAGE_EXTENSIONS = new Set("dng cr2 cr3 nef nrw arw srf sr2 raf orf rw2 rwl pef srw raw kdc dcr mos mrw erf 3fr fff iiq heic heif hif tif tiff psd jp2 j2k jpf jpx ico tga dds avif".split(" "));
const CONVERTED_IMAGE_MIMES = {
  "image/x-adobe-dng": "dng",
  "image/dng": "dng",
  "image/x-canon-cr2": "cr2",
  "image/x-canon-cr3": "cr3",
  "image/x-nikon-nef": "nef",
  "image/x-nikon-nrw": "nrw",
  "image/x-sony-arw": "arw",
  "image/x-fuji-raf": "raf",
  "image/x-olympus-orf": "orf",
  "image/x-panasonic-rw2": "rw2",
  "image/x-pentax-pef": "pef",
  "image/x-samsung-srw": "srw",
  "image/x-raw": "raw",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/heic-sequence": "heic",
  "image/heif-sequence": "heif",
  "image/tiff": "tiff",
  "image/vnd.adobe.photoshop": "psd",
  "image/jp2": "jp2",
  "image/jpx": "jpx",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/x-tga": "tga",
  "image/vnd-ms.dds": "dds",
  "image/avif": "avif"
};

export function convertedImageExtension(name, mime) {
  const ext = String(name || "").toLowerCase().match(/\.([a-z0-9]{1,10})$/)?.[1];
  const normalized = normalizeMime(mime);
  if (NATIVE_IMAGE_MIMES.has(normalized)) return "";
  return Object.hasOwn(CONVERTED_IMAGE_MIMES, normalized) ? CONVERTED_IMAGE_MIMES[normalized] :
    CONVERTED_IMAGE_EXTENSIONS.has(ext) ? ext : "";
}

// Keep the original URL for download and gallery identity; only the image source changes.
export function photoDisplayUrl(src, name, mime) {
  if (!src || !convertedImageExtension(name, mime)) return src;
  return src + (src.includes("?") ? "&" : "?") + "document_preview=true";
}

// Same MIME classification for the history and its full-screen viewer.
export function attachmentKind(message) {
  const media = message.metadata?.media;
  const mime = normalizeMime(media?.mime_type);
  const kind = media?.kind || message.content_type;
  if (mime === "image/svg+xml" || /\.svg$/i.test(media?.file_name || "")) return "document";
  if (kind === "video_note" || kind === "animated_sticker") return kind;
  if (convertedImageExtension(media?.file_name, mime)) return media?.file_size > 128 * 1024 ** 2 ? "document" : "photo";
  if (mime.startsWith("image/")) return "photo";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return kind === "voice" ? "voice" : "audio";
  return kind;
}
export function viewerType(kind) {
  if (kind === "photo") return "photo";
  if (["voice", "audio"].includes(kind)) return "audio";
  if (["video", "video_note", "animation", "video_sticker"].includes(kind)) return "video";
  return "document";
}
// Positive direction advances the gallery, negative goes back. A vertical-dominant, tiny, or multi-finger movement must not change the active file.
export function swipeDirection(start, end) {
  if (!start || !end || start.id !== end.identifier) return 0;
  const dx = end.clientX - start.x, dy = end.clientY - start.y;
  if (Math.abs(dx) < 44 || Math.abs(dx) <= Math.abs(dy)) return 0;
  return dx < 0 ? 1 : -1;
}


// A bounded, diminishing resistance curve (no layout or scroll position
// changes at the edge). The sign follows the direction of the finger.
export function carouselResistance(distance, width) {
  const limit = Math.max(12, Math.min(64, width * .18));
  return Math.sign(distance) * limit * (1 - 1 / (1 + Math.abs(distance) / limit * .6));
}
