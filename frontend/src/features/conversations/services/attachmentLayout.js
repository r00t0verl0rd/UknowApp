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
