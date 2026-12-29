// API snapshots are JSON: equal nested data must not replace live UI state.
export function equalJson(left, right) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && equalJson(left[key], right[key]));
}

// Reuse unchanged API rows even when another participant moves in the list.
export function stableRows(previous, next) {
  if (!previous.length) return next;
  let byId;
  let unchanged = previous.length === next.length;
  const rows = next.map((row, i) => {
    let old = previous[i];
    if (old?.id !== row.id) {
      byId ??= new Map(previous.map(item => [item.id, item]));
      old = byId.get(row.id);
    }
    const result = equalJson(old, row) ? old : row;
    if (result !== previous[i]) unchanged = false;
    return result;
  });
  return unchanged ? previous : rows;
}
