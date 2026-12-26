import { wallDate } from "../../shared/services/timezone.js";
import { createEffect, onCleanup } from "solid-js";
import { calendarDefaultHour, calendarHourHeight } from "./calendarDates.js";

export const windowDays = 42;
const shiftDays = 14;
const edgeDays = 4;
const utcDay = date => Math.floor(wallDate(date).getTime() / 86_400_000);

export function createCalendarWindow(options) {
  let dayWidth = 0;
  let maxScroll = 0;
  let initialized = false;
  let adjusting = false;
  let frame;

  function position(start, left, resetTime = false) {
    adjusting = true;
    options.setDayRangeStart(start);
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const element = options.scrollElement();
      element.scrollLeft = left;
      if (resetTime) element.scrollTop = calendarDefaultHour * calendarHourHeight;
      adjusting = false;
      options.setVisibleDayOffset(start + Math.floor(element.scrollLeft / dayWidth));
    });
  }

  function goToToday() {
    if (!dayWidth) return;
    const today = utcDay(new Date()) - utcDay(options.origin);
    position(today - shiftDays, shiftDays * dayWidth, true);
  }

  function handleCalendarScroll() {
    if (!options.calendarActive() || !dayWidth || adjusting) return;
    const left = options.scrollElement().scrollLeft;
    const start = options.dayRangeStart();
    options.setVisibleDayOffset(start + Math.floor(left / dayWidth));
    if (options.activeDrag()) return;
    if (left < dayWidth * edgeDays) {
      position(start - shiftDays, left + shiftDays * dayWidth);
    } else if (maxScroll - left < dayWidth * edgeDays) {
      position(start + shiftDays, left - shiftDays * dayWidth);
    }
  }

  createEffect(() => [options.calendarActive(), options.dayRangeStart()], ([active]) => {
    if (!active) return;
    const element = options.scrollElement();
    const firstDay = element?.querySelector("[data-calendar-date]");
    if (!firstDay) return;
    const measure = () => {
      const width = firstDay.getBoundingClientRect().width;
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
        goToToday();
      } else if (!adjusting && previous && previous !== width) {
        element.scrollLeft *= width / previous;
        handleCalendarScroll();
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(firstDay);
    measure();
    return () => observer.disconnect();
  });
  onCleanup(() => cancelAnimationFrame(frame));

  return { goToToday, handleCalendarScroll };
}
