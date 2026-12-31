import { createEffect } from "solid-js";

// A shared observer watches the available width, not the text itself: fitting
// text must never feed back into another measurement during ordinary scrolling.
const records = new Map();
const groups = new Map();
const pending = new Set();
let observer, frame = 0, viewportWidth = 0;
const rounded = size => Math.max(.05, Math.floor(size * 20) / 20);

function schedule(record) {
  if (records.get(record.box) !== record) return;
  if (record.group) {
    for (const member of groups.get(record.group)) pending.add(member);
  } else pending.add(record);
  if (!frame) frame = requestAnimationFrame(fit);
}

function fit() {
  frame = 0;
  const batch = [...pending];
  pending.clear();
  const visible = [];
  for (const record of batch) {
    const { box, content } = record;
    if (records.get(box) !== record || !box.isConnected || !box.clientWidth) continue;
    record.width = box.getBoundingClientRect().width;
    visible.push({ record, content, available:box.clientWidth, maximize:record.maximize });
  }
  // Measure at the real CSS font size, including nested spans and breakpoint
  // styles. Batch resets, reads and writes to avoid forced layout for each row.
  for (const { content } of visible) if (content.style.fontSize) content.style.fontSize = "";
  const groupSizes = new Map();
  for (const item of visible) {
    const { record, content, available } = item;
    const base = item.base = parseFloat(getComputedStyle(content).fontSize);
    const natural = content.getBoundingClientRect().width;
    item.natural = natural;
    item.size = natural <= available ? base : rounded(base * Math.max(.05, available - 1) / natural);
    if (record.group) groupSizes.set(record.group, Math.min(groupSizes.get(record.group) ?? Infinity, item.size));
  }
  for (const item of visible) {
    const { record, content, base, natural } = item;
    if (record.natural !== natural) {
      record.natural = natural;
      content.dataset.naturalWidth = String(natural);
    }
    item.applied = record.group ? groupSizes.get(record.group) : item.size;
    if (item.applied < base) content.style.fontSize = item.applied + "px";
  }
  // Width does not scale perfectly with font size (hinting, letter spacing,
  // and mobile font adjustment). Fill the available space as closely as
  // possible, then allow one final downward correction. No observer feedback.
  const corrections = new Map();
  for (const item of visible) {
    const width = item.content.getBoundingClientRect().width;
    item.corrected = item.maximize && item.applied < item.base && width > 0
      ? Math.min(item.base, rounded(item.applied * Math.max(.05, item.available - 1) / width))
      : width > item.available ? rounded(item.applied * Math.max(.05, item.available - 1) / width) : item.applied;
    if (item.record.group) corrections.set(item.record.group, Math.min(corrections.get(item.record.group) ?? Infinity, item.corrected));
  }
  for (const item of visible) {
    const size = item.record.group ? corrections.get(item.record.group) : item.corrected;
    if (Math.abs(size - item.applied) > .05) item.content.style.fontSize = size >= item.base ? "" : size + "px";
    item.grew = size > item.applied + .05;
    item.applied = size;
  }
  const limits = new Map();
  for (const item of visible) {
    if (!item.grew) continue;
    const width = item.content.getBoundingClientRect().width;
    item.corrected = width > item.available
      ? Math.min(item.applied, rounded(item.applied * Math.max(.05, item.available - 1) / width))
      : item.applied;
    if (item.record.group) limits.set(item.record.group, Math.min(limits.get(item.record.group) ?? Infinity, item.corrected));
  }
  for (const item of visible) {
    if (!item.grew) continue;
    const size = item.record.group ? limits.get(item.record.group) : item.corrected;
    if (size < item.applied) item.content.style.fontSize = size + "px";
  }
}

function fontChanged() {
  for (const record of records.values()) schedule(record);
}

function viewportChanged() {
  // Mobile browser chrome can change only the height during a swipe.
  if (window.innerWidth === viewportWidth) return;
  viewportWidth = window.innerWidth;
  fontChanged();
}

function observe(box, content, group, maximize) {
  const record = { box, content, group, maximize, width:-1, natural:-1 };
  records.set(box, record);
  if (group) {
    if (!groups.has(group)) groups.set(group, new Set());
    groups.get(group).add(record);
  }
  if (!observer && typeof ResizeObserver === "function") {
    observer = new ResizeObserver(entries => {
      for (const { target, contentRect } of entries) {
        const item = records.get(target);
        if (!item || Math.abs(contentRect.width - item.width) < .05) continue;
        item.width = contentRect.width;
        schedule(item);
      }
    });
    document.fonts?.addEventListener("loadingdone", fontChanged);
    viewportWidth = window.innerWidth;
    window.addEventListener("resize", viewportChanged);
  }
  observer?.observe(box);
  schedule(record);
  if (maximize) document.fonts?.ready.then(() => schedule(record));
  return () => {
    observer?.unobserve(box);
    records.delete(box);
    pending.delete(record);
    if (group) {
      const members = groups.get(group);
      members.delete(record);
      if (!members.size) groups.delete(group);
      else schedule(members.values().next().value);
    }
    if (!records.size) {
      observer?.disconnect();
      observer = undefined;
      document.fonts?.removeEventListener("loadingdone", fontChanged);
      window.removeEventListener("resize", viewportChanged);
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    }
  };
}

export default function FitText(options) {
  let box, content;
  // A reactive revision covers fixed-width style changes (e.g. unread weight).
  createEffect(() => [options.text, options.revision], () => {
    if (!box || !content) return;
    return observe(box, content, options.group ? box.closest(options.group) : null, options.maximize);
  });
  return (
    <span class={"fit-text" + (options.maximize ? " fit-text--centered" : "") + (options.class ? " " + options.class : "")} ref={element => { box = element; }}
      title={options.text} aria-label={options.text}>
      <span class="fit-text-content" ref={element => { content = element; }}>{options.children}</span>
    </span>
  );
}
