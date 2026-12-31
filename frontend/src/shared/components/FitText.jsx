import { createEffect } from "solid-js";

// Shared observer and frame for all mounted labels. Cache natural text width
// at its CSS font size. Ordinary resizes only compute a ratio from the cache;
// font writes cannot restart measurement on every animation frame.
const records = new Map();
const groups = new Map();
const pending = new Set();
let observer, frame = 0, writeVersion = 0;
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
  const version = ++writeVersion;
  const visible = [];
  // Read constraints before resetting any dirty natural measurements.
  for (const record of batch) {
    const { box, content } = record;
    if (records.get(box) !== record || !box.isConnected || !box.clientWidth) continue;
    const style = getComputedStyle(box);
    const base = parseFloat(style.fontSize);
    const signature = [style.fontFamily, style.fontWeight, style.fontStyle, style.fontSize, style.letterSpacing].join("|");
    if (signature !== record.signature) record.needsNatural = true;
    record.signature = signature;
    visible.push({ record, base, available:box.clientWidth, content });
  }
  // Clear only genuinely invalid natural widths, never every label on resize.
  // Read every natural size after all resets, then write every result.
  for (const { record, content } of visible) {
    if (record.needsNatural && content.style.fontSize) {
      record.ownWrite = version;
      content.style.fontSize = "";
    }
  }
  const groupSizes = new Map();
  for (const item of visible) {
    const { record, base, available, content } = item;
    if (record.needsNatural) {
      record.natural = content.getBoundingClientRect().width;
      record.needsNatural = false;
      record.correction = 0;
      record.correctedSize = Infinity;
      item.naturalChanged = true;
    }
    const natural = record.natural;
    let size = natural <= available ? base : rounded(base * Math.max(.05, available - .75) / natural);
    if (record.correction && record.correction > available && record.appliedSize) {
      // Correct residual font hinting/letter-spacing overflow only downward.
      // Do not grow again until a genuine width or font change invalidates it.
      record.correctedSize = Math.min(record.correctedSize, rounded(record.appliedSize * Math.max(.05, available - .75) / record.correction));
    }
    size = Math.min(size, record.correctedSize);
    record.correction = 0;
    item.size = Math.min(base, size);
    if (record.group) groupSizes.set(record.group, Math.min(groupSizes.get(record.group) ?? Infinity, item.size));
  }
  let wrote = false;
  for (const { record, base, size, content, naturalChanged } of visible) {
    // Attachment card layout consumes the unfitted sender width.
    if (naturalChanged && content.dataset.naturalWidth !== String(record.natural)) content.dataset.naturalWidth = String(record.natural);
    const target = record.group ? groupSizes.get(record.group) : size;
    const css = target >= base ? "" : target + "px";
    record.appliedSize = target;
    if (content.style.fontSize !== css) {
      record.ownWrite = version;
      content.style.fontSize = css;
    }
    wrote ||= record.ownWrite === version;
  }
  if (wrote) requestAnimationFrame(() => {
    // ResizeObserver delivers our own font-size change after this frame's
    // writes. Clear the flag before an unrelated later font/style change.
    for (const { record } of visible) if (record.ownWrite === version) record.ownWrite = 0;
  });
}

function fontChanged() {
  for (const record of records.values()) {
    record.needsNatural = true;
    schedule(record);
  }
}

function observe(box, content, group) {
  const record = { box, content, group, width:-1, natural:0, needsNatural:true, ownWrite:0, correction:0, correctedSize:Infinity };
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
          if (width === item.width) continue; // Ignore height-only callbacks.
          item.width = width;
          item.correction = 0;
          item.correctedSize = Infinity;
        } else {
          if (item.ownWrite) {
            // A fitted label changing its own width is not a new text or
            // container size. Correct only actual overflow, not rounding noise.
            if (item.width > 0 && width > item.width + .5) {
              item.correction = width;
              schedule(item);
            }
            continue;
          }
          item.needsNatural = true;
        }
        schedule(item);
      }
    });
    document.fonts?.addEventListener("loadingdone", fontChanged);
  }
  observer?.observe(box);
  observer?.observe(content); // Catch external font/weight changes at fixed width.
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
