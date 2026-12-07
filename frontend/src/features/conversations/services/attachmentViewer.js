// Same MIME classification for the history and its full-screen viewer.
export function attachmentKind(message) {
  const media = message.metadata?.media;
  const mime = String(media?.mime_type || "").toLowerCase();
  const kind = media?.kind || message.content_type;
  if (mime === "image/svg+xml" || /\.svg$/i.test(media?.file_name || "")) return "document";
  if (kind === "video_note" || kind === "animated_sticker") return kind;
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
