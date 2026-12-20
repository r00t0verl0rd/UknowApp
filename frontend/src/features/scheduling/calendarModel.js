export const STEP = 300;
export const dateKey = (d) =>
  new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
export const dayAt = (key, offset = 0) => {
  const d = new Date(key + "T00:00");
  d.setDate(d.getDate() + offset);
  return d;
};
export const clock = (x) => new Date(x * 1000).toLocaleTimeString("ru-RU", {
  hour: "2-digit", minute: "2-digit",
});
export const inputTime = (x) => dateKey(new Date(x * 1000)) + "T" + clock(x);
export const monday = (d) => {
  const key = dateKey(d);
  return dateKey(dayAt(key, -((d.getDay() + 6) % 7)));
};

// Keep all positions on real timestamps, including days with a DST change.
export function calendarDays(key, count, data) {
  const lessons = data.lessons || [];
  const rules = data.rules || [];
  const slots = data.slots || [];
  return Array.from({ length: count }, (_, i) => {
    const day = dayAt(key, i);
    const begin = day.getTime() / 1000;
    const end = dayAt(key, i + 1).getTime() / 1000;
    const overlap = (item) => item.start < end && item.finish > begin;
    return {
      key: dateKey(day), day, begin, end,
      lessons: lessons.filter(overlap),
      rules: rules.filter(overlap),
      slots: slots.filter(x => x >= begin && x < end),
    };
  });
}
export function displayHours(days) {
  let first = 8, last = 21;
  for (const day of days) {
    for (const item of [...day.lessons, ...day.rules, ...day.slots.map(x => ({ start: x, finish: x + STEP }))]) {
      const start = new Date(Math.max(item.start, day.begin) * 1000);
      const finish = new Date(Math.min(item.finish, day.end) * 1000);
      first = Math.min(first, start.getHours());
      last = Math.max(last, item.finish >= day.end ? 24 : finish.getHours() + (finish.getMinutes() || finish.getSeconds() ? 1 : 0));
    }
  }
  return { first, last };
}
export function visibleRange(day, hours) {
  const from = new Date(day.day);
  const to = new Date(day.day);
  from.setHours(hours.first, 0, 0, 0);
  to.setHours(hours.last, 0, 0, 0);
  return { start: +from / 1000, end: +to / 1000 };
}
export function slotGroups(slots) {
  const groups = [];
  for (const x of slots) {
    const last = groups.at(-1);
    if (last && last.at(-1) + STEP === x) last.push(x);
    else groups.push([x]);
  }
  return groups;
}
export function nearestSlot(slots, target) {
  return slots.reduce((best, x) => Math.abs(x - target) < Math.abs(best - target) ? x : best, slots[0]);
}
// Divide overlapping events into lanes, but keep non-overlapping groups full width.
export function lessonLanes(lessons) {
  const sorted = [...lessons].sort((a, b) => a.start - b.start || b.finish - a.finish);
  const result = [];
  let group = [], ends = [], groupEnd = -Infinity;
  function flush() {
    for (const entry of group) result.push({ ...entry, columns: ends.length });
    group = []; ends = []; groupEnd = -Infinity;
  }
  for (const lesson of sorted) {
    if (lesson.start >= groupEnd) flush();
    let lane = ends.findIndex(end => end <= lesson.start);
    if (lane < 0) lane = ends.length;
    ends[lane] = lesson.finish;
    groupEnd = Math.max(groupEnd, lesson.finish);
    group.push({ lesson, lane });
  }
  flush();
  return result;
}
