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
      return width / height;
    }
  }
  if (type === "video") return 1;
  if (type === "photo") return 4 / 3;
  if (type === "audio") return 1.4;
  if (/\.pdf$/i.test(media.file_name || "") || media.mime_type === "application/pdf") return 1 / Math.SQRT2;
  if (/\.(docx?|odt|txt|md|rtf|py|js|ts|json|xml|csv)$/i.test(media.file_name || "")) return .85;
  return 1;
}

// A portrait must grow to match the width required by its header instead of
// sitting as a tiny image in a wide, short slot. Cap exceptionally tall files;
// the full original remains available in the viewer.
function singleAttachment(ratio, available, target, minimum) {
  const width = Math.min(Math.floor(available), Math.ceil(Math.max(minimum, 1, target * Math.min(ratio, 4))));
  const height = Math.max(.1, Math.min(480, width / ratio));
  return { width, tiles: [{ width, height: Math.floor(height * 10) / 10, row: 0 }] };
}

// Justified rows preserve order. Extreme aspect ratios may leave some unused
// horizontal space rather than crop, stretch, or create excessively tall rows.
export function layoutAttachmentRows(input, available, target = 216, gap = 3, minimum = 0, maxColumns = 5) {
  const ratios = input.map(value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 1.4);
  if (!ratios.length || !Number.isFinite(available) || available < 1) return { width: 0, tiles: [] };
  const n = ratios.length;
  if (n === 1) return singleAttachment(ratios[0], available, target, minimum);
  const rows = Math.ceil(n / Math.min(3, maxColumns));
  const preferred = ratios.reduce((sum, ratio) => sum + ratio, 0) * target / rows +
    gap * (n / rows - 1);
  const width = Math.max(1, Math.floor(Math.min(available, Math.max(minimum, preferred))));
  const cost = Array(n + 1).fill(Infinity), ends = Array(n);
  cost[n] = 0;
  for (let start = n - 1; start >= 0; start--) {
    let sum = 0;
    for (let end = start; end < Math.min(n, start + maxColumns); end++) {
      sum += ratios[end];
      const usable = width - gap * (end - start);
      if (usable <= 0) break;
      const row = ratios.slice(start, end + 1);
      const smallest = Math.min(...row), largest = Math.max(...row);
      // A very tall screenshot must not become a sliver next to a panorama.
      if (smallest < .25 && largest > 2.5) continue;
      const height = usable / sum;
      const extreme = smallest < .25 || largest > 4;
      const desired = extreme ? Math.min(target, width / largest) : target;
      const scoredHeight = extreme ? Math.min(height, target * 1.6) : height;
      const score = Math.log(scoredHeight / desired) ** 2 +
        (extreme ? .4 * (1 - Math.min(1, scoredHeight / height)) ** 2
          : Math.max(0, height / (target * 1.6) - 1) ** 2 * 4) + .12 +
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
    const height = Math.min(target * 1.6, usable / row.reduce((sum, ratio) => sum + ratio, 0));
    // Round down to prevent CSS subpixel rounding from wrapping the last tile.
    for (const ratio of row) tiles.push({
      width: Math.max(.1, Math.floor(height * ratio * 10) / 10),
      height: Math.max(.1, Math.floor(height * 10) / 10),
      row: start,
    });
    start = end;
  }
  const rowWidths = new Map();
  for (const tile of tiles) rowWidths.set(tile.row, (rowWidths.get(tile.row) || 0) + tile.width + gap);
  const actualWidth = Math.min(width, Math.ceil(Math.max(minimum, ...[...rowWidths.values()].map(value => value - gap))));
  // A capped row must still end at its chosen boundary.
  tiles.forEach((tile, i) => {
    if (i + 1 < tiles.length && tiles[i + 1].row !== tile.row) {
      tile.trailing = Math.max(0, actualWidth - (rowWidths.get(tile.row) - gap));
    }
  });
  return { width: actualWidth, tiles };
}

// Large mobile albums retain native horizontal scrolling. A wide tile becomes
// shorter to fit the screen rather than cropping its top and bottom.
export function layoutAttachmentRibbon(ratios, available, target = 220) {
  const width = Math.max(1, Math.floor(available));
  const tiles = ratios.map(value => {
    const ratio = Number.isFinite(value) && value > 0 ? value : 1.4;
    const w = Math.min(width * .88, target * ratio);
    return { width: w, height: w / ratio };
  });
  return { width, tiles };
}

// Small albums share one aspect-ratio-aware layout on every screen. Enumerate
// the few possible ordered rows (at most four files) and choose a compact width
// that balances readable previews, filled rows, and reasonable total height.
// Never inflate portrait slot weights just to fill a row.
export function layoutCompactAttachments(input, available, gap = 3, minimum = 0, target = 216) {
  if (!input.length || !Number.isFinite(available) || available < 1) return { width: 0, tiles: [] };
  const ratios = input.map(value => Number.isFinite(value) && value > 0 ? value : 1);
  if (ratios.length === 1) return singleAttachment(ratios[0], available, target, minimum);
  if (ratios.length > 4) return layoutAttachmentRows(ratios, available, target, gap, minimum);
  const maxWidth = Math.floor(available);
  const minWidth = Math.min(maxWidth, Math.max(1, Math.ceil(minimum)));
  const regular = ratios.every(ratio => ratio >= .25 && ratio <= 4);
  const partitions = [];
  const split = (start, rows) => {
    if (start === ratios.length) { partitions.push(rows); return; }
    for (let end = start + 1; end <= Math.min(ratios.length, start + 3); end++) {
      split(end, [...rows, ratios.slice(start, end)]);
    }
  };
  split(0, []);
  let best;
  const bounded = width => Math.max(minWidth, Math.min(maxWidth, Math.round(width)));
  for (const rows of partitions) {
    const sums = rows.map(row => row.reduce((sum, ratio) => sum + ratio, 0));
    const candidates = new Set([minWidth, maxWidth, ...sums.flatMap((sum, i) =>
      [target, target * .8, target * 1.25, 360].map(height =>
        bounded(sum * height + gap * (rows[i].length - 1))))]);
    for (const width of candidates) {
      let score = .24 * (rows.length - 1), totalHeight = 0, valid = true;
      const heights = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i], usable = width - gap * (row.length - 1);
        if (usable <= 0) { valid = false; break; }
        const naturalHeight = usable / sums[i];
        if (regular && naturalHeight > 360 && rows.length > 1) { valid = false; break; }
        const height = Math.min(360, naturalHeight);
        const wasted = 1 - height * sums[i] / usable;
        score += Math.log(Math.max(height, 1) / target) ** 2 +
          .12 * Math.max(0, height / target - 1) ** 2 + 5 * wasted ** 2;
        for (const ratio of row) {
          if (ratio >= .25 && ratio <= 4) score += 2 * Math.max(0, 1 - height * ratio / 100) ** 2;
        }
        if (row.length > 1 && Math.min(...row) < .25 && Math.max(...row) > 2.5) score += 10;
        heights.push(height);
        totalHeight += height;
      }
      if (!valid) continue;
      score += .12 * totalHeight / target;
      if (!best || score < best.score) best = { rows, width, heights, score };
    }
  }
  // A single row can always fit unless the header is wider than every
  // feasible preview; in that case preserve the header and bounded height.
  const tiles = [];
  let rowStart = 0;
  best.rows.forEach((row, i) => {
    const height = best.heights[i];
    let used = gap * (row.length - 1);
    row.forEach(ratio => {
      const width = Math.max(.1, Math.floor(height * ratio * 10) / 10);
      tiles.push({ width, height: Math.max(.1, Math.floor(height * 10) / 10), row: rowStart });
      used += width;
    });
    rowStart += row.length;
    if (rowStart < ratios.length) tiles.at(-1).trailing = Math.max(0, best.width - used);
  });
  return { width: best.width, tiles };
}
