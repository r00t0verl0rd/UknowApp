import { attachmentKind, viewerType } from "./attachmentViewer.js";

// Layout is decided from the message envelope, never from a network/decode event.
// Old messages without dimensions use a predictable, type-specific placeholder.
export function attachmentLayoutRatio(message) {
  const media = message.metadata?.media || {};
  const kind = attachmentKind(message);
  const type = viewerType(kind);
  if (kind === "video_note") return 1;
  if (type === "photo" || type === "video" || type === "document") {
    const width = Number(media.width), height = Number(media.height);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return Math.min(3.2, Math.max(.35, width / height));
    }
  }
  if (type === "video") return 1;
  if (type === "photo") return 4 / 3;
  if (type === "audio") return 1.4;
  if (/\.pdf$/i.test(media.file_name || "") || media.mime_type === "application/pdf") return 1 / Math.SQRT2;
  if (/\.(docx?|odt|txt|md|rtf|py|js|ts|json|xml|csv)$/i.test(media.file_name || "")) return .85;
  return 1;
}

// Justified rows preserve attachment order and fill a shared width.
export function layoutAttachmentRows(input, available, target = 216, gap = 3, minimum = 0) {
  const ratios = input.map(value => Math.min(3.2, Math.max(.35, Number(value) || 1.4)));
  if (!ratios.length || !Number.isFinite(available) || available < 1) return { width: 0, tiles: [] };
  const n = ratios.length;
  const rows = Math.ceil(n / 3);
  const preferred = ratios.reduce((sum, ratio) => sum + ratio, 0) * target / rows +
    gap * (n / rows - 1);
  const width = Math.max(1, Math.floor(Math.min(available, Math.max(minimum, preferred))));
  const cost = Array(n + 1).fill(Infinity), ends = Array(n);
  cost[n] = 0;
  for (let start = n - 1; start >= 0; start--) {
    let sum = 0;
    for (let end = start; end < Math.min(n, start + 5); end++) {
      sum += ratios[end];
      const usable = width - gap * (end - start);
      if (usable <= 0) break;
      const height = usable / sum;
      const score = Math.log(height / target) ** 2 + .12 +
        (end === start && n > 1 ? .35 : 0) + cost[end + 1];
      if (score < cost[start]) {
        cost[start] = score;
        ends[start] = end + 1;
      }
    }
  }
  const tiles = [];
  for (let start = 0; start < n;) {
    const end = ends[start];
    const row = ratios.slice(start, end);
    const usable = width - gap * (row.length - 1);
    const height = usable / row.reduce((sum, ratio) => sum + ratio, 0);
    // Round down to prevent CSS subpixel rounding from wrapping the last tile.
    for (const ratio of row) tiles.push({
      width: Math.floor(height * ratio * 10) / 10,
      height: Math.floor(height * 10) / 10,
      row: start,
    });
    start = end;
  }
  return { width, tiles };
}
