import { createEffect, createSignal, onCleanup } from "solid-js";
import { snapToCalendarStep, slotStart } from "./calendarDates.js";

export function createCalendarDrag(options) {
  const [activeDrag, setActiveDrag] = createSignal(null);
  let ignoreGridClick = false;
  let ignoreGridClickTimer;
  onCleanup(() => window.clearTimeout(ignoreGridClickTimer));
  createEffect(() => [activeDrag()?.id], ([dragId]) => {
    if (dragId == null) return;
    const root = document.documentElement;
    const body = document.body;
    const scrollY = window.scrollY;
    const touchDrag = activeDrag()?.lockPageScroll;
    const scrollbarWidth = window.innerWidth - root.clientWidth;
    const previousBodyStyles = {
      position: body.style.position,
      top: body.style.top,
      left: body.style.left,
      right: body.style.right,
      width: body.style.width,
      paddingRight: body.style.paddingRight,
    };
    root.classList.add("schedule-pointer-lock");
    body.classList.add("schedule-pointer-lock");
    if (touchDrag) {
      body.style.position = "fixed";
      body.style.top = `-${scrollY}px`;
      body.style.left = "0";
      body.style.right = "0";
      body.style.width = "100%";
    } else if (scrollbarWidth > 0) {
      body.style.paddingRight = `${scrollbarWidth}px`;
    }
    return () => {
      root.classList.remove("schedule-pointer-lock");
      body.classList.remove("schedule-pointer-lock");
      body.style.position = previousBodyStyles.position;
      body.style.top = previousBodyStyles.top;
      body.style.left = previousBodyStyles.left;
      body.style.right = previousBodyStyles.right;
      body.style.width = previousBodyStyles.width;
      body.style.paddingRight = previousBodyStyles.paddingRight;
      if (touchDrag) window.scrollTo(0, scrollY);
    };
  });
  const calendarPoint = (event) => {
    const track = activeDrag()
      ? document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-calendar-date]")
      : event.currentTarget;
    if (!track || !options.scrollElement()?.contains(track)) return null;
    const bounds = track.getBoundingClientRect();
    const pixelsToMinutes = 24 * 60 / bounds.height;
    return {
      dayKey: track.dataset.calendarDate,
      minute: (event.clientY - bounds.top) * pixelsToMinutes,
      pixelsToMinutes,
    };
  };
  const moveFreeTime = (event, point) => {
    const drag = activeDrag();
    if (!drag) return;
    const hasMoved = drag.hasMoved || Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) >= 4;
    if (!hasMoved) return;
    if (!drag.hasMoved) setActiveDrag({ ...drag, hasMoved: true });
    if (!point) return;
    const { dayKey, minute, pixelsToMinutes } = point;
    const startMinute = snapToCalendarStep(minute - drag.pointerOffsetY * pixelsToMinutes);
    if (Date.parse(slotStart(dayKey, startMinute)) <= options.now().getTime()) return;
    if (drag.target?.dayKey === dayKey && drag.target?.startMinute === startMinute) return;
    setActiveDrag({ ...drag, hasMoved: true, target: { dayKey, startMinute } });
  };
  const finishFreeTimeDrag = (event) => {
    const drag = activeDrag();
    if (!drag) return;
    const hasMoved = drag.hasMoved || Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) >= 4;
    if (hasMoved) {
      const point = calendarPoint(event);
      if (point) {
        const minute = snapToCalendarStep(point.minute - drag.pointerOffsetY * point.pixelsToMinutes);
        try {
          const start = slotStart(point.dayKey, minute);
          if (Date.parse(start) > options.now().getTime() && start !== new Date(drag.block.starts_at).toISOString()) {
            options.setFormError("");
            options.setConfirmation({ block: drag.block, action: "move", start });
          }
        } catch (error) {
          options.setScheduleNotice(error.message);
        }
      }
    } else options.openAction(drag.block);
    ignoreGridClick = true;
    window.clearTimeout(ignoreGridClickTimer);
    ignoreGridClickTimer = window.setTimeout(() => { ignoreGridClick = false; }, 100);
    setActiveDrag(null);
  };
  const startDrag = (event, block) => {
    event.preventDefault();
    event.stopPropagation();
    const lockPageScroll = event.pointerType === "touch" || window.matchMedia("(max-width: 640px)").matches;
    setActiveDrag({
      id: block.id,
      block: block,
      pointerOffsetY: lockPageScroll ? 0 : event.clientY - event.currentTarget.getBoundingClientRect().top,
      originX: event.clientX,
      originY: event.clientY,
      hasMoved: false,
      lockPageScroll,
    });
    event.currentTarget.parentElement.setPointerCapture(event.pointerId);
  };
  const consumeDragClick = () => {
    if (!ignoreGridClick) return false;
    ignoreGridClick = false;
    window.clearTimeout(ignoreGridClickTimer);
    return true;
  };
  return { activeDrag, setActiveDrag, startDrag, calendarPoint, moveFreeTime, finishFreeTimeDrag, consumeDragClick };
}
