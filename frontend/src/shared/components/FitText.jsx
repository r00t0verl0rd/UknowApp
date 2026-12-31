import { createEffect } from "solid-js";

// A shared observer watches the available width, not the text itself: fitting
// text must never feed back into another measurement during ordinary scrolling.
const records = new Map();
const groups = new Map();
const pending = new Set();
let observer, visibility, frame = 0, viewportWidth = 0;
const rounded = size => Math.floor(size * 20) / 20;

function schedule(record) {
  if (record.offscreen || records.get(record.box) !== record) return;
  if (record.group) {
    for (const member of groups.get(record.group)) pending.add(member);
  } else pending.add(record);
  if (!frame) frame = requestAnimationFrame(fit);
}

function fit() {
  frame = 0;
  const batch = [...pending];
  pending.clear();
  const visible = batch.filter(record => records.get(record.box) === record &&
    record.box.isConnected && record.box.getClientRects().length);
  // Restore the CSS font before measuring the intrinsic size. A hidden panel
  // is skipped; its observer will fit it when it has a layout again.
  for (const { box, content } of visible) {
    if (content.style.fontSize) content.style.fontSize = "";
    if (box.hasAttribute("data-fit-wrap")) box.removeAttribute("data-fit-wrap");
  }
  const metrics = visible.map(record => ({
    record,
    base:parseFloat(getComputedStyle(record.content).fontSize),
    natural:record.content.getBoundingClientRect().width,
  }));
  // Freeze the host's intrinsic inline size at the *unfitted* width. In an
  // auto-sized flex button/file chip, the fitted text must never feed back
  // into its parent's width (which previously shrank the label every frame).
  for (const { record, natural } of metrics) {
    if (record.natural !== natural) {
      record.natural = natural;
      record.box.style.setProperty("--fit-natural-width", Math.ceil(natural) + "px");
      record.content.dataset.naturalWidth = String(natural);
    }
  }
  // Read constraints only AFTER publishing all natural widths. This avoids
  // fitting against the transient zero-width box on first mount.
  const items = [];
  const groupSizes = new Map();
  for (const item of metrics) {
    const { record, base, natural } = item;
    const available = record.box.clientWidth;
    record.width = record.box.getBoundingClientRect().width;
    if (!(available > 0 && base > 0)) continue;
    const minimum = Math.min(base, 10);
    const size = natural <= available ? base
      : Math.max(minimum, rounded(base * Math.max(0, available - 1) / natural));
    items.push({ ...item, available, minimum, size });
    if (record.group) groupSizes.set(record.group, Math.min(groupSizes.get(record.group) ?? Infinity, size));
  }
  for (const item of items) {
    const { record, base, size } = item;
    item.applied = record.group ? groupSizes.get(record.group) : size;
    if (item.applied < base) record.content.style.fontSize = item.applied + "px";
  }
  // Font hinting and letter spacing aren't perfectly proportional. Perform
  // a bounded correction in batches; never observe the fitted content.
  const corrections = new Map();
  for (const item of items) {
    const { record, applied, base, available, minimum } = item;
    const width = record.content.getBoundingClientRect().width;
    item.corrected = width > available || (record.maximize && applied < base && width > 0)
      ? Math.min(base, Math.max(minimum, rounded(applied * Math.max(0, available - 1) / width)))
      : applied;
    if (record.group) corrections.set(record.group, Math.min(corrections.get(record.group) ?? Infinity, item.corrected));
  }
  for (const item of items) {
    const { record, base } = item;
    const size = record.group ? corrections.get(record.group) : item.corrected;
    if (Math.abs(size - item.applied) > .05) record.content.style.fontSize = size >= base ? "" : size + "px";
    item.applied = size;
  }
  // When a single line would become unreadable, keep the full text at a
  // readable size and allow a line break instead of clipping or shrinking
  // to a dot. Keep grouped counters at the same font size.
  const wrapping = items.filter(({ record, available }) =>
    record.content.getBoundingClientRect().width > available + .5);
  for (const { record } of wrapping) record.box.setAttribute("data-fit-wrap", "");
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

function observe(box, content, group, maximize, deferOffscreen) {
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
  // Only opt in for independent rows whose width is set by the list.
  if (deferOffscreen && !group && typeof IntersectionObserver === "function") {
    visibility ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        const item = records.get(entry.target);
        if (!item) continue;
        item.offscreen = !entry.isIntersecting;
        if (item.offscreen) pending.delete(item);
        else schedule(item);
      }
    });
    record.offscreen = true;
    visibility.observe(box);
  }
  observer?.observe(box);
  schedule(record);
  if (maximize) document.fonts?.ready.then(() => schedule(record));
  return () => {
    if (deferOffscreen) visibility?.unobserve(box);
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
      visibility?.disconnect();
      visibility = undefined;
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
    return observe(box, content, options.group ? box.closest(options.group) : null, options.maximize, options.deferOffscreen);
  });
  return (
    <span class={"fit-text" + (options.maximize ? " fit-text--centered" : "") + (options.class ? " " + options.class : "")} ref={element => { box = element; }}
      title={options.text} aria-label={options.text}>
      <span class="fit-text-content" ref={element => { content = element; }}>{options.children}</span>
    </span>
  );
}
