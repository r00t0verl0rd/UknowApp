import { createEffect, createSignal, onCleanup } from "solid-js";
import { snapToCalendarStep, slotStart } from "./calendarDates.js";

const touchHoldMs = 450;
const swipeDistance = 6;

export function createCalendarDrag(options) {
  const [activeDrag, setActiveDrag] = createSignal(null);
  let ignoreGridClick = false;
  let ignoreGridClickTimer;
  let touchPress = null;
  let audioContext;
  const resetClickGuard = () => {
    ignoreGridClick = false;
    window.clearTimeout(ignoreGridClickTimer);
  };
  const suppressClick = () => {
    ignoreGridClick = true;
    window.clearTimeout(ignoreGridClickTimer);
    ignoreGridClickTimer = window.setTimeout(resetClickGuard, 500);
  };
  const prepareClick = () => {
    // Unlock Web Audio during the gesture where supported. The actual sound
    // is played only after the hold succeeds, never for a tap or swipe.
    try {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return;
      audioContext ??= new Audio();
      if (audioContext.state === "suspended") void audioContext.resume().catch(() => {});
    } catch { /* Audio availability is not required for dragging. */ }
  };
  const activationFeedback = () => {
    try { navigator.vibrate?.(12); } catch { /* Optional hardware feedback. */ }
    if (audioContext?.state !== "running") return;
    try {
      const t = audioContext.currentTime;
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      oscillator.type = "triangle";
      oscillator.frequency.setValueAtTime(1050, t);
      oscillator.frequency.exponentialRampToValueAtTime(480, t + 0.035);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.exponentialRampToValueAtTime(0.055, t + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.045);
      oscillator.connect(gain).connect(audioContext.destination);
      oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
      oscillator.start(t);
      oscillator.stop(t + 0.05);
    } catch { /* Silent fallback. */ }
  };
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
      tooltipSide: event.clientX < bounds.left + bounds.width / 2 ? "right" : "left",
    };
  };
  const moveFreeTime = (event, point) => {
    const drag = activeDrag();
    if (!drag || drag.pointerId !== event.pointerId) return;
    const hasMoved = drag.hasMoved || Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) >= 4;
    if (!hasMoved) return;
    if (!drag.hasMoved) setActiveDrag({ ...drag, hasMoved: true });
    if (!point) return;
    const { dayKey, minute, pixelsToMinutes, tooltipSide } = point;
    const startMinute = snapToCalendarStep(minute - drag.pointerOffsetY * pixelsToMinutes);
    if (Date.parse(slotStart(dayKey, startMinute)) <= options.now().getTime()) return;
    if (drag.target?.dayKey === dayKey && drag.target?.startMinute === startMinute && drag.tooltipSide === tooltipSide) return;
    setActiveDrag({ ...drag, hasMoved: true, tooltipSide, target: { dayKey, startMinute } });
  };
  const finishFreeTimeDrag = (event) => {
    const drag = activeDrag();
    if (!drag || drag.pointerId !== event.pointerId) return;
    const hasMoved = drag.hasMoved || Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) >= 4;
    if (drag.create) {
      const point = calendarPoint(event);
      if (point) options.createSlot?.(point.dayKey, snapToCalendarStep(point.minute));
    } else if (hasMoved) {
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
    } else if (!drag.touch) options.openAction(drag.block);
    suppressClick();
    setActiveDrag(null);
  };
  function clearTouchPress() {
    if (!touchPress) return;
    window.clearTimeout(touchPress.timer);
    document.removeEventListener("pointermove", touchPointerMove, true);
    document.removeEventListener("pointerup", touchPointerUp, true);
    document.removeEventListener("pointercancel", touchPointerCancel, true);
    document.removeEventListener("pointerdown", anotherPointer, true);
    touchPress = null;
  }
  function cancelDrag(event) {
    if (event && touchPress?.pointerId !== event.pointerId && activeDrag()?.pointerId !== event.pointerId) return;
    if (touchPress || activeDrag()) suppressClick();
    clearTouchPress();
    const drag = activeDrag();
    setActiveDrag(null);
    if (drag?.track?.hasPointerCapture(drag.pointerId)) drag.track.releasePointerCapture(drag.pointerId);
  }
  function touchPointerMove(event) {
    const press = touchPress;
    if (!press || event.pointerId !== press.pointerId) return;
    if (activeDrag()?.touch) {
      if (event.cancelable) event.preventDefault();
      moveFreeTime(event, calendarPoint(event));
    } else if (Math.hypot(event.clientX - press.originX, event.clientY - press.originY) >= swipeDistance) {
      window.clearTimeout(press.timer);
      press.swiping = true;
    }
  }
  function touchPointerUp(event) {
    const press = touchPress;
    if (!press || event.pointerId !== press.pointerId) return;
    if (activeDrag()?.touch) finishFreeTimeDrag(event);
    else if (press.create || press.swiping || performance.now() - press.startedAt >= touchHoldMs) suppressClick();
    // Some mobile browsers grant audio activation only on release.
    if (audioContext?.state === "suspended") prepareClick();
    clearTouchPress();
  }
  function touchPointerCancel(event) {
    if (event.pointerId === touchPress?.pointerId) cancelDrag(event);
  }
  function anotherPointer(event) {
    if (event.pointerId !== touchPress?.pointerId) cancelDrag();
  }
  const startDrag = (event, block = null) => {
    if (!event.isPrimary || event.button !== 0 || activeDrag() || touchPress) return;
    resetClickGuard();
    const touch = event.pointerType === "touch";
    const element = event.currentTarget;
    const bounds = element.getBoundingClientRect();
    const track = block ? element.parentElement : element;
    if (!block && !touch) return;
    const drag = {
      id: block?.id ?? "new-slot", create: !block, block, track, touch, pointerId: event.pointerId,
      pointerOffsetY: block ? event.clientY - bounds.top : 0,
      originX: event.clientX, originY: event.clientY,
      tooltipSide: event.clientX < track.getBoundingClientRect().left + track.getBoundingClientRect().width / 2 ? "right" : "left",
      hasMoved: false,
      lockPageScroll: touch || window.matchMedia("(max-width: 640px)").matches,
    };
    if (!touch) {
      event.preventDefault();
      event.stopPropagation();
      setActiveDrag(drag);
      track.setPointerCapture(event.pointerId);
      return;
    }
    prepareClick();
    const press = { ...drag, swiping: false, startedAt: performance.now() };
    touchPress = press;
    document.addEventListener("pointermove", touchPointerMove, true);
    document.addEventListener("pointerup", touchPointerUp, true);
    document.addEventListener("pointercancel", touchPointerCancel, true);
    document.addEventListener("pointerdown", anotherPointer, true);
    press.timer = window.setTimeout(() => {
      if (touchPress !== press || press.swiping || !element.isConnected || options.busy() || (block && !options.canMove(block))) return;
      try { track.setPointerCapture(press.pointerId); }
      catch { cancelDrag(); return; }
      // A held slot is lifted in place; retaining the original grab offset
      // avoids jumping to a different start time before the user moves it.
      const target = block ? { dayKey: block.dayKey, startMinute: block.startMinute }
        : { dayKey: track.dataset.calendarDate, startMinute: snapToCalendarStep((press.originY - track.getBoundingClientRect().top) * 1440 / track.getBoundingClientRect().height) };
      if (Date.parse(slotStart(target.dayKey, target.startMinute)) <= options.now().getTime()) { cancelDrag(); return; }
      setActiveDrag({ ...drag, target });
      activationFeedback();
    }, touchHoldMs);
  };
  // Keep the fence through any duplicated compatibility clicks; the next
  // deliberate pointer down clears it immediately.
  const consumeDragClick = () => ignoreGridClick;
  onCleanup(() => {
    clearTouchPress();
    window.clearTimeout(ignoreGridClickTimer);
    if (audioContext) void audioContext.close().catch(() => {});
  });
  return { activeDrag, cancelDrag, startDrag, calendarPoint, moveFreeTime, finishFreeTimeDrag,
    consumeDragClick, resetClickGuard, suppressClick, hasTouchPress: () => Boolean(touchPress) };
}
