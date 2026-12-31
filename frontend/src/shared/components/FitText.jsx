import { createEffect } from "solid-js";

// One observer and one animation frame for all mounted labels. Read all widths
// and font sizes before writing any style. Never reset every label on a resize:
// its current natural inline size and font size give the unscaled width.
const records = new Map();
const groups = new Map();
const pending = new Set();
let observer, frame = 0;

function schedule(record) {
  if (!records.has(record.box)) return;
  if (record.group) {
    for (const member of groups.get(record.group)) pending.add(member);
  } else pending.add(record);
  if (!frame) frame = requestAnimationFrame(fit);
}

function fit() {
  frame = 0;
  const batch = [...pending];
  pending.clear();
  const measurements = [];
  const groupSizes = new Map();
  for (const record of batch) {
    const { box, content, group } = record;
    if (records.get(box) !== record || !box.isConnected) continue;
    const available = box.clientWidth;
    if (available <= 0) continue; // Hidden panels get a fresh resize when opened.
    const base = parseFloat(getComputedStyle(box).fontSize);
    const current = parseFloat(getComputedStyle(content).fontSize);
    const width = content.getBoundingClientRect().width;
    if (!(base > 0 && current > 0 && width > 0)) continue;
    const natural = width * base / current;
    // Leave subpixel clearance for font hinting, fractional letter spacing
    // and rounded clientWidth. Font sizes are rounded down, never stretched.
    const size = natural <= available ? base
      : Math.max(.05, Math.floor(current * Math.max(.05, available - .75) / width * 20) / 20);
    const desired = Math.min(base, size);
    measurements.push({ record, base, current, natural, width, available, desired });
    if (group) groupSizes.set(group, Math.min(groupSizes.get(group) ?? Infinity, desired));
  }
  for (const { record, base, current, natural, width, available, desired } of measurements) {
    const size = record.group ? groupSizes.get(record.group) : desired;
    const { content } = record;
    // Attachment widths use the natural sender width, not its fitted width.
    if (!record.natural || Math.abs(natural - record.natural) > 1) {
      record.natural = natural;
      content.dataset.naturalWidth = String(natural);
    }
    const next = size >= base ? "" : size + "px";
    record.expectedWidth = width * size / current;
    // Ignore tiny oscillations caused by browser font-size rounding.
    if (content.style.fontSize !== next && (Math.abs(size - current) > .08 ||
      width > available || (!next && content.style.fontSize))) content.style.fontSize = next;
  }
}

function fontChanged() {
  for (const record of records.values()) schedule(record);
}

function observe(box, content, group) {
  const record = { box, content, group, width:-1, expectedWidth:-1, natural:0 };
  records.set(box, record);
  if (group) {
    if (!groups.has(group)) groups.set(group, new Set());
    groups.get(group).add(record);
  }
  if (!observer && typeof ResizeObserver === "function") {
    observer = new ResizeObserver(entries => {
      for (const { target, contentRect } of entries) {
        const owner = target.classList.contains("fit-text-content") ? target.parentElement : target;
        const item = records.get(owner);
        if (!item) continue;
        const width = contentRect.width;
        if (target === item.box) {
          if (width === item.width) continue; // Height-only changes cannot change the fit.
          item.width = width;
        } else if (Math.abs(width - item.expectedWidth) <= .75) continue;
        schedule(item);
      }
    });
    document.fonts?.addEventListener("loadingdone", fontChanged);
  }
  observer?.observe(box);
  // Detect font/weight changes even with a fixed-width parent.
  observer?.observe(content);
  schedule(record);
  return () => {
    observer?.unobserve(box);
    observer?.unobserve(content);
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
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    }
  };
}

export default function FitText(options) {
  let box, content;
  createEffect(() => options.text, () => {
    if (!box || !content) return;
    return observe(box, content, options.group ? box.closest(options.group) : null);
  });
  return (
    <span class={"fit-text" + (options.class ? " " + options.class : "")} ref={element => { box = element; }}
      title={options.text} aria-label={options.text}>
      <span class="fit-text-content" ref={element => { content = element; }}>{options.children}</span>
    </span>
  );
}
