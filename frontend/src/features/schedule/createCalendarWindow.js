import { createEffect, flush, onCleanup } from "solid-js";
import { calendarDefaultHour, calendarHourHeight } from "./calendarDates.js";

export const windowDays = 42;
const shiftDays = 14;
const edgeDays = 4;

export function createCalendarWindow(options) {
  let dayWidth = 0;
  let maxScroll = 0;
  let initialized = false;
  let initializedLink = false;
  let adjusting = false;
  let frame;
  let savedView;
  let observedElement;

  const windowBounds = () => {
    const { minDayOffset, maxDayOffset } = options.navigationBounds();
    return { minStart: minDayOffset, maxStart: maxDayOffset - windowDays + 1 };
  };
  // Browsers round scrollLeft even when responsive columns have fractional widths.
  const dayIndex = left => Math.floor((left + 0.5) / dayWidth);
  function position(start, left, resetTime = null, followScroll = false) {
    const { minStart, maxStart } = windowBounds();
    const clampedStart = Math.max(minStart, Math.min(maxStart, start));
    // Preserve the visible date if the final virtual window shifts by fewer
    // than fourteen days at either hard boundary.
    const clampedLeft = left + (start - clampedStart) * dayWidth;
    adjusting = true;
    const element = options.scrollElement();
    const previousStart = options.dayRangeStart();
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (element !== options.scrollElement() || !options.calendarActive()) {
        adjusting = false;
        return;
      }
      // Move the keyed columns and compensate the scroll position in the same
      // frame. Keep any travel that occurred while waiting for this frame.
      const nextLeft = followScroll ? element.scrollLeft + (previousStart - clampedStart) * dayWidth : clampedLeft;
      flush(() => options.setDayRangeStart(clampedStart));
      element.scrollLeft = nextLeft;
      if (resetTime !== null) element.scrollTop = resetTime;
      if (options.initialOffset != null && !initializedLink) {
        initializedLink = true;
        element.scrollIntoView({ block: "nearest", inline: "nearest" });
        options.onInitialDate?.();
      }
      adjusting = false;
      options.setVisibleDayOffset(clampedStart + dayIndex(element.scrollLeft));
    });
  }

  function setCalendarScale(scale) {
    const element = options.scrollElement();
    if ((Number(element.style.getPropertyValue("--schedule-scale")) || 1) === scale) return dayWidth;
    element.style.setProperty("--schedule-scale", scale);
    // Update before ResizeObserver runs so it won't scale the gesture offset twice.
    dayWidth = element.querySelector("[data-calendar-date]").getBoundingClientRect().width;
    maxScroll = element.scrollWidth - element.clientWidth;
    return dayWidth;
  }

  function goToToday(resetScale = true) {
    if (!dayWidth) return;
    if (resetScale !== false && options.scrollElement().style.getPropertyValue("--schedule-scale")) setCalendarScale(1);
    const today = options.navigationBounds().todayOffset;
    position(today - shiftDays, shiftDays * dayWidth, calendarDefaultHour * calendarHourHeight * (Number(options.scrollElement().style.getPropertyValue("--schedule-scale")) || 1));
  }

  function handleCalendarScroll() {
    if (!options.calendarActive() || !dayWidth || adjusting) return;
    const left = options.scrollElement().scrollLeft;
    const start = options.dayRangeStart();
    options.setVisibleDayOffset(start + dayIndex(left));
    if (options.activeDrag()) return;
    const { minStart, maxStart } = windowBounds();
    if (left < dayWidth * edgeDays && start > minStart) {
      position(start - shiftDays, left + shiftDays * dayWidth, null, true);
    } else if (maxScroll - left < dayWidth * edgeDays && start < maxStart) {
      position(start + shiftDays, left - shiftDays * dayWidth, null, true);
    }
  }

  createEffect(options.calendarActive, (active) => {
    if (!active) return;
    const element = options.scrollElement();
    if (savedView && observedElement !== element) {
      element.style.setProperty("--schedule-scale", savedView.scale);
      element.scrollTop = savedView.top;
      element.scrollLeft = savedView.left;
    }
    observedElement = element;
    const grid = element?.querySelector(".schedule-calendar");
    if (!grid) return;
    let measureFrame = null;
    const measure = () => {
      const width = grid.querySelector("[data-calendar-date]")?.getBoundingClientRect().width;
      if (!width || !element.clientWidth) return;
      // Classic scrollbars take up space; account for the horizontal one so
      // the last hour is visible without moving the default starting hour.
      const scrollbarHeight = `${Math.max(0, element.offsetHeight - element.clientHeight - element.clientTop)}px`;
      if (element.style.getPropertyValue("--schedule-horizontal-scrollbar-height") !== scrollbarHeight) {
        element.style.setProperty("--schedule-horizontal-scrollbar-height", scrollbarHeight);
      }
      const previous = dayWidth;
      dayWidth = width;
      maxScroll = element.scrollWidth - element.clientWidth;
      if (!initialized) {
        initialized = true;
        if (options.initialOffset != null) {
          const { minDayOffset, maxDayOffset } = options.navigationBounds();
          const offset = Math.max(minDayOffset, Math.min(maxDayOffset, options.initialOffset));
          position(offset - shiftDays, shiftDays * dayWidth,
            Math.max(0, options.initialMinute / 60 - 1) * calendarHourHeight);
        } else goToToday();
      } else if (!adjusting && previous && previous !== width) {
        element.scrollLeft *= width / previous;
        // Resizing is not navigation: preserve the visible day without shifting the virtual window.
        options.setVisibleDayOffset(options.dayRangeStart() + dayIndex(element.scrollLeft));
      }
    };
    const observer = new ResizeObserver(() => {
      if (measureFrame !== null) return;
      measureFrame = requestAnimationFrame(() => {
        measureFrame = null;
        measure();
      });
    });
    observer.observe(element);
    observer.observe(grid);
    measure();
    onCleanup(() => {
      observer.disconnect();
      if (measureFrame !== null) cancelAnimationFrame(measureFrame);
      cancelAnimationFrame(frame);
      adjusting = false;
      savedView = { scale: Number(element.style.getPropertyValue("--schedule-scale")) || 1, top: element.scrollTop, left: element.scrollLeft };
    });
  });
  // Update the limits when the local calendar day or selected timezone changes,
  // even if the workspace stays open across midnight.
  createEffect(() => [options.calendarActive(), options.navigationBounds().minDayOffset, options.navigationBounds().maxDayOffset], ([active]) => {
    if (!active || !dayWidth) return;
    const start = options.dayRangeStart();
    const { minStart, maxStart } = windowBounds();
    if (start < minStart || start > maxStart) position(start, options.scrollElement().scrollLeft);
  });
  onCleanup(() => cancelAnimationFrame(frame));

  return { goToToday, handleCalendarScroll, setCalendarScale };
}
