export function mergeInboxSnapshot(snapshot, current, preserveIds) {
  if (!current.length || preserveIds?.size === 0) return snapshot;
  const liveById = new Map();
  for (const item of current) {
    const id = Number(item.id);
    if (!preserveIds || preserveIds.has(id)) liveById.set(id, item);
  }
  if (!liveById.size) return snapshot;
  const merged = snapshot.map(item => liveById.get(Number(item.id)) || item);
  const snapshotIds = new Set(snapshot.map(item => Number(item.id)));
  for (const item of liveById.values()) {
    if (!snapshotIds.has(Number(item.id))) merged.push(item);
  }
  return merged;
}
